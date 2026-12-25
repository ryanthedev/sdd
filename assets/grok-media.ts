/**
 * Makes or edits one picture through xAI's media API, for grok's
 * `image` kind (src/adapters/_grok-media.ts), which spawns it as:
 *
 *   bun --config=<empty bunfig> --no-env-file run grok-media.ts --kind image
 *     --model <name> --resolution r [--quality q] [--aspect_ratio W:H]
 *     --out <abs .png|.jpg|.jpeg> [--image <path>]... -- <prompt>
 *
 * Prints (names in src/adapters/_grok-media-shared.ts):
 *   SDD_GROK_USAGE:{json}   calls 0 at the start, calls 1 right before sending, then the real cost
 *   SDD_GROK_RESULT:{json}  the outcome
 *   IMAGE_SAVED: <path>     success only, last
 *
 * Exactly ONE paid POST per job, never retried.
 */
import { writeFileSync } from "node:fs";
import { extname } from "node:path";
import { parseArgs } from "node:util";
import {
  IMAGE_SAVED_MARKER, KEY_NAME, resolveImageSettings, RESULT_MARKER, USAGE_MARKER, type GrokImageSettings,
} from "../src/adapters/_grok-media-shared.ts";
import {
  at, checkInputs, errorText, Failure, formatOf, postOnce, requireKey, requireOkJson, runPaidJob, toDataUri, type PaidJob, type Reply,
} from "./_paid-media.ts";

/** Fixed for real runs. Only a test's own entry file can pass something else. */
export interface XaiTarget {
  baseUrl: string;
  /** Limit for the whole job. */
  timeoutMs: number;
  maxReplyBytes: number;
  /** Re-encode a picture as PNG; absent when this bun has no `Bun.Image`. */
  toPng?: (picture: Buffer) => Promise<Uint8Array>;
}

export const XAI: XaiTarget = {
  baseUrl: "https://api.x.ai",
  timeoutMs: 15 * 60_000,
  maxReplyBytes: 200_000_000,
  ...(typeof Bun.Image === "function" ? { toPng: (picture) => new Bun.Image(picture).png().bytes() } : {}),
};

const SERVICE = "xAI";
const TICKS_PER_USD = 10_000_000_000;

interface Args {
  prompt: string;
  out: string;
  model: string | undefined;
  images: string[];
  params: Record<string, unknown>;
}

/** What xAI says it charged, or null when it does not say. */
function costOf(reply: unknown): number | null {
  const ticks = at(reply, "usage", "cost_in_usd_ticks");
  return typeof ticks === "number" && Number.isFinite(ticks) && ticks >= 0 ? ticks / TICKS_PER_USD : null;
}

const asUrl = (url: string): { url: string } => ({ url });

function post(job: PaidJob, target: XaiTarget, path: string, body: object): Promise<Reply> {
  const { baseUrl, timeoutMs, maxReplyBytes } = target;
  return postOnce(job, { url: baseUrl + path, body: JSON.stringify(body), timeoutMs, maxReplyBytes, service: SERVICE }, () => []);
}

function succeed(job: PaidJob, marker: string, message: string, saved: string): void {
  job.print(`${RESULT_MARKER}:${JSON.stringify({ message })}`);
  job.print(`${marker}: ${saved}`);
}

// ── image ───────────────────────────────────────────────────────────────────

function imageRequest(settings: GrokImageSettings, prompt: string, images: string[]): { path: string; body: object } {
  const { model, resolution, quality, aspectRatio } = settings;
  return {
    path: images.length > 0 ? "/v1/images/edits" : "/v1/images/generations",
    body: {
      model,
      prompt,
      resolution,
      ...(quality ? { quality } : {}),
      ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
      ...(images.length > 0 ? { images: images.map(asUrl) } : {}),
      response_format: "b64_json",
    },
  };
}

async function makeImage(job: PaidJob, target: XaiTarget, args: Args): Promise<void> {
  const { out, images } = args;
  const settings = resolveImageSettings(args.model, args.params, images.length);
  job.model = settings.model;
  requireKey(job.key, KEY_NAME);
  const wanted = extname(out).toLowerCase() === ".png" ? "png" : "jpg";
  if (wanted === "png" && !target.toPng) {
    throw new Failure("xAI returns JPEG and this bun cannot turn it into a PNG (no Bun.Image): use a .jpg outputPath or a newer bun");
  }
  checkInputs(images);
  const request = imageRequest(settings, args.prompt, images.map(toDataUri));
  const temp = job.claim(out, images);

  const reply = await post(job, target, request.path, request.body);
  job.costUsd = costOf(reply.json);
  job.printUsage();
  const facts = (): string => job.facts();
  requireOkJson(job, reply, SERVICE, facts());

  const picture = at(reply.json, "data", 0);
  const base64 = at(picture, "b64_json");
  const bytes = Buffer.from(typeof base64 === "string" ? base64 : "", "base64");
  if (bytes.length === 0) {
    const blocked = at(picture, "respect_moderation") === false;
    throw new Failure(`the reply holds no picture${blocked ? ": xAI's moderation blocked it" : ""} (${facts()})`);
  }
  const save = (content: Uint8Array): void => {
    try {
      writeFileSync(temp, content);
    } catch (error) {
      throw new Failure(`the paid picture could not be saved (${facts()}): ${errorText(error)}`);
    }
  };
  save(bytes);

  const format = formatOf(bytes);
  let problem: string | undefined;
  if (!format) problem = "the reply is not a known picture format";
  else if (format !== wanted) {
    if (wanted === "png" && target.toPng) {
      try {
        const png = Buffer.from(await target.toPng(bytes));
        if (formatOf(png) !== "png") throw new Error("the converter returned no PNG");
        writeFileSync(temp, png);
      } catch (error) {
        problem = `the ${format} picture could not be turned into a PNG: ${errorText(error)}`;
        save(bytes); // a failed write may have left half a PNG
      }
    } else problem = `the reply is ${format}, not JPEG`;
  }
  const saved = job.settle(out, problem ? format ?? "bin" : undefined, "picture", facts);
  if (problem) throw new Failure(`${problem}; the original is kept at ${saved} (${facts()})`, "unknown", saved);
  const asked = [settings.resolution, ...(settings.quality ? [`quality ${settings.quality}`] : [])].join(", ");
  succeed(job, IMAGE_SAVED_MARKER, `${settings.model} ${asked} (${facts()}) saved to ${saved}`, saved);
}

// ── One job ─────────────────────────────────────────────────────────────────

export function run(argv: string[], target: XaiTarget): Promise<number> {
  return runPaidJob({ keyName: KEY_NAME, usageMarker: USAGE_MARKER, resultMarker: RESULT_MARKER }, async (job) => {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        kind: { type: "string" },
        model: { type: "string" },
        resolution: { type: "string" },
        quality: { type: "string" },
        aspect_ratio: { type: "string" },
        out: { type: "string" },
        image: { type: "string", multiple: true },
      },
    });
    const { kind, out, model, image: images = [], ...params } = values;
    const prompt = positionals[0];
    if (kind !== "image" || !out || prompt === undefined || positionals.length !== 1) {
      throw new Failure("usage: --kind image --out <path> ... -- <prompt>");
    }
    await makeImage(job, target, { prompt, out, model, images, params });
  });
}

// exit() rather than exitCode: a pending request timer must not keep a finished job alive.
if (import.meta.main) process.exit(await run(process.argv.slice(2), XAI));
