/**
 * Makes or edits one picture through Vercel AI Gateway, for the sdd `image-api`
 * adapter (src/adapters/image-api.ts), which spawns it as:
 *
 *   bun --config=<empty bunfig> --no-env-file run image-api.ts
 *     --model <name> [--size WxH] [--quality q] [--aspect W:H] [--resolution r]
 *     --out <abs .png> [--image <path>]... -- <prompt>
 *
 * Prints (names in src/adapters/_image-api-shared.ts):
 *   SDD_IMAGE_API_USAGE:{json}   calls 0 at the start, calls 1 right before sending, then the real cost
 *   SDD_IMAGE_API_RESULT:{json}  the outcome
 *   IMAGE_SAVED: <path>          success only, last
 *
 * It sends exactly ONE request: no retry, no redirect, no other model. All text
 * from the gateway stays inside JSON, so it can never forge a marker line.
 */
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  GATEWAY_IDS,
  KEY_NAME,
  resolveSettings,
  RESULT_MARKER,
  SAVED_MARKER,
  sizeText,
  USAGE_MARKER,
  type ImageSettings,
  type Size,
} from "../src/adapters/_image-api-shared.ts";
import {
  at, checkInputs, errorText, Failure, formatOf, postOnce, requireKey, requireOkJson, runPaidJob, shortText, toDataUri,
} from "./_paid-media.ts";

/** Fixed for real runs. Only a test's own entry file can pass something else. */
export interface GatewayTarget {
  baseUrl: string;
  timeoutMs: number;
  /** Stop reading the reply past this many bytes. */
  maxReplyBytes: number;
}

const GATEWAY: GatewayTarget = { baseUrl: "https://ai-gateway.vercel.sh", timeoutMs: 10 * 60_000, maxReplyBytes: 200_000_000 };
/** Largest relative difference between nano-banana-3's shape and the requested aspect. */
const MAX_ASPECT_DRIFT = 0.02;

/** Width and height from the PNG header chunk. */
function pngSize(bytes: Buffer): Size | undefined {
  if (bytes.length < 24 || bytes.toString("latin1", 12, 16) !== "IHDR") return undefined;
  const size = { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  return size.width > 0 && size.height > 0 ? size : undefined;
}

/** What is wrong with the shape of a returned picture, if anything. */
function shapeProblem(settings: ImageSettings, real: Size): string | undefined {
  if (settings.model !== "nano-banana-3") {
    const wanted = settings.size;
    if (real.width === wanted.width && real.height === wanted.height) return undefined;
    return `the picture is ${sizeText(real)}, not the requested ${sizeText(wanted)}`;
  }
  const drift = Math.abs(real.width / real.height / settings.ratio - 1);
  return drift > MAX_ASPECT_DRIFT
    ? `the picture is ${sizeText(real)}, more than 2% off the requested aspect ${settings.aspect}`
    : undefined;
}

// ── Gateway request and reply ───────────────────────────────────────────────

function buildRequest(settings: ImageSettings, prompt: string, images: string[]): { path: string; body: object } {
  const model = GATEWAY_IDS[settings.model];
  if (settings.model === "nano-banana-3") {
    const pictures = images.map((url) => ({ type: "image_url", image_url: { url } }));
    return {
      path: "/v1/chat/completions",
      body: {
        model,
        modalities: ["text", "image"],
        messages: [{ role: "user", content: [...pictures, { type: "text", text: prompt }] }],
        providerOptions: {
          gateway: { only: ["google"] },
          google: {
            responseModalities: ["image"],
            responseFormat: [
              { type: "image", aspectRatio: settings.aspect, imageSize: settings.resolution, mimeType: "image/png" },
            ],
          },
        },
      },
    };
  }
  return {
    path: images.length > 0 ? "/v1/images/edits" : "/v1/images/generations",
    body: {
      model,
      prompt,
      size: sizeText(settings.size),
      ...(settings.model === "seedream-5.5"
        ? { providerOptions: { bytedance: { watermark: false, outputFormat: "png" } } }
        : { quality: settings.quality, output_format: "png" }),
      ...(images.length > 0 ? { images: images.map((image_url) => ({ image_url })) } : {}),
    },
  };
}

function toUsd(raw: unknown): number | null {
  if (typeof raw !== "number" && (typeof raw !== "string" || raw.trim() === "")) return null;
  const usd = Number(raw);
  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}

function costOf(reply: unknown): number | null {
  return toUsd(at(reply, "providerMetadata", "gateway", "cost")) ??
    toUsd(at(reply, "usage", "cost")) ??
    toUsd(at(reply, "choices", 0, "message", "provider_metadata", "gateway", "cost"));
}

/** Works on a reply that was cut off too. */
function generationFact(replyText: string): string[] {
  const id = /"generationId"\s*:\s*"([A-Za-z0-9_-]{1,128})"/.exec(replyText)?.[1];
  return id ? [`generation ${id}`] : [];
}

/** The picture's bytes, or a Failure carrying the text the model sent instead. */
function pictureOf(settings: ImageSettings, reply: unknown, key: string): Buffer {
  let base64: unknown;
  let text = "";
  if (settings.model === "nano-banana-3") {
    const message = at(reply, "choices", 0, "message");
    const url = at(message, "images", 0, "image_url", "url");
    base64 = typeof url === "string" ? /^data:[^,]*;base64,(.+)$/s.exec(url)?.[1] : undefined;
    const content = at(message, "content");
    const parts: unknown[] = Array.isArray(content) ? content.map((part) => at(part, "text")) : [content];
    text = shortText(parts.filter((part) => typeof part === "string").join(" "), key);
  } else {
    base64 = at(reply, "data", 0, "b64_json");
  }
  const bytes = Buffer.from(typeof base64 === "string" ? base64 : "", "base64");
  if (bytes.length === 0) throw new Failure(`the reply holds no picture${text ? `; the model said: ${text}` : ""}`);
  return bytes;
}

// ── One job ─────────────────────────────────────────────────────────────────

export function run(argv: string[], target: GatewayTarget): Promise<number> {
  return runPaidJob({ keyName: KEY_NAME, usageMarker: USAGE_MARKER, resultMarker: RESULT_MARKER }, async (job) => {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        model: { type: "string" },
        size: { type: "string" },
        quality: { type: "string" },
        aspect: { type: "string" },
        resolution: { type: "string" },
        out: { type: "string" },
        image: { type: "string", multiple: true },
      },
    });
    const { out, image: images = [], model: requested, ...params } = values;
    const prompt = positionals[0];
    if (!out || prompt === undefined || positionals.length !== 1) throw new Failure("usage: --out <path> ... -- <prompt>");
    const settings = resolveSettings(requested, params);
    job.model = settings.model;
    requireKey(job.key, KEY_NAME);
    checkInputs(images);
    const request = buildRequest(settings, prompt, images.map(toDataUri));
    const temp = job.claim(out, images);

    const { timeoutMs, maxReplyBytes } = target;
    const reply = await postOnce(
      job,
      { url: target.baseUrl + request.path, body: JSON.stringify(request.body), timeoutMs, maxReplyBytes, service: "the gateway" },
      generationFact,
    );
    const facts = (): string => job.facts(...generationFact(reply.text));
    job.costUsd = costOf(reply.json);
    job.printUsage();
    requireOkJson(job, reply, "the gateway", facts());

    let bytes: Buffer;
    try {
      bytes = pictureOf(settings, reply.json, job.key);
    } catch (error) {
      throw new Failure(`${errorText(error)} (${facts()})`);
    }
    const format = formatOf(bytes);
    const size = format === "png" ? pngSize(bytes) : undefined;
    try {
      writeFileSync(temp, bytes);
    } catch (error) {
      throw new Failure(`the paid picture could not be saved (${facts()}): ${errorText(error)}`);
    }
    const saved = job.settle(out, size ? undefined : format === "png" ? "bin" : format ?? "bin", "picture", facts);
    if (!size) {
      throw new Failure(`the reply is ${format ?? "not a known picture format"}, not a readable PNG; kept at ${saved} (${facts()})`, "unknown", saved);
    }
    const problem = shapeProblem(settings, size);
    if (problem) throw new Failure(`${problem}; kept at ${saved} (${facts()})`, "unknown", saved);

    job.print(`${RESULT_MARKER}:${JSON.stringify({ message: `${job.model} ${sizeText(size)} (${facts()}) saved to ${saved}` })}`);
    job.print(`${SAVED_MARKER}: ${saved}`);
  });
}

// exit() rather than exitCode: a pending request timer must not keep a finished job alive.
if (import.meta.main) process.exit(await run(process.argv.slice(2), GATEWAY));
