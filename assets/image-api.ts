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
import { randomUUID } from "node:crypto";
import {
  constants, copyFileSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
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
import type { ErrorCode } from "../src/types.ts";

/** Fixed for real runs. Only a test's own entry file can pass something else. */
export interface GatewayTarget {
  baseUrl: string;
  timeoutMs: number;
  /** Stop reading the reply past this many bytes. */
  maxReplyBytes: number;
}

const GATEWAY: GatewayTarget = { baseUrl: "https://ai-gateway.vercel.sh", timeoutMs: 10 * 60_000, maxReplyBytes: 200_000_000 };
const MAX_INPUT_BYTES = 30_000_000;
const MAX_INPUT_TOTAL_BYTES = 60_000_000;
/** Largest relative difference between nano-banana-3's shape and the requested aspect. */
const MAX_ASPECT_DRIFT = 0.02;
const TEXT_LIMIT = 300;
/** Connection errors that prove the request never left. */
const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ConnectionRefused", "FailedToOpenSocket"]);

class Failure extends Error {
  constructor(message: string, readonly errorCode: ErrorCode = "unknown", readonly path?: string) {
    super(message);
  }
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Read a nested field of untrusted JSON; undefined when any step is missing. */
function at(value: unknown, ...path: (string | number)[]): unknown {
  let current = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = Reflect.get(current, key);
  }
  return current;
}

function redact(text: string, key: string): string {
  return key ? text.replaceAll(key, "[REDACTED]") : text;
}

/** Redacts BEFORE cutting: a key cut at the limit would no longer match and would leak in part. */
function shortText(text: string, key: string): string {
  return redact(text, key).replace(/\s+/g, " ").trim().slice(0, TEXT_LIMIT);
}

// ── Pictures ────────────────────────────────────────────────────────────────

type Format = "png" | "jpg" | "webp";
const MIME: Readonly<Record<Format, string>> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };

/** The format the bytes really have, whatever a file name or MIME type says. */
function formatOf(bytes: Buffer): Format | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "jpg";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "webp";
  return undefined;
}

/** Width and height from the PNG header chunk. */
function pngSize(bytes: Buffer): Size | undefined {
  if (bytes.length < 24 || bytes.toString("latin1", 12, 16) !== "IHDR") return undefined;
  const size = { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  return size.width > 0 && size.height > 0 ? size : undefined;
}

/** Refuse unusable or oversized input pictures from their metadata, before any is read. */
function checkInputs(paths: string[]): void {
  let total = 0;
  for (const path of paths) {
    let info: ReturnType<typeof statSync>;
    try {
      info = statSync(path);
    } catch (error) {
      throw new Failure(`cannot read input picture ${path}: ${errorText(error)}`);
    }
    if (!info.isFile()) throw new Failure(`input picture is not a regular file: ${path}`);
    if (info.size > MAX_INPUT_BYTES) throw new Failure(`input picture is ${info.size} bytes, at most 30 MB is allowed: ${path}`);
    total += info.size;
  }
  if (total > MAX_INPUT_TOTAL_BYTES) throw new Failure(`the input pictures are ${total} bytes together, at most 60 MB is allowed`);
}

function toDataUri(path: string): string {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    throw new Failure(`cannot read input picture ${path}: ${errorText(error)}`);
  }
  const format = formatOf(bytes);
  if (!format) throw new Failure(`input picture is not a PNG, JPEG or WebP file: ${path}`);
  return `data:${MIME[format]};base64,${bytes.toString("base64")}`;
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
function generationIdOf(replyText: string): string | undefined {
  return /"generationId"\s*:\s*"([A-Za-z0-9_-]{1,128})"/.exec(replyText)?.[1];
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

function httpErrorCode(status: number): ErrorCode {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "quota";
  if (status === 429) return "rate_limit";
  return status >= 500 ? "transient" : "unknown";
}

// ── One job ─────────────────────────────────────────────────────────────────

export async function run(argv: string[], target: GatewayTarget): Promise<number> {
  const key = process.env[KEY_NAME]?.trim() ?? "";
  let model: string | null = null;
  let calls = 0;
  let costUsd: number | null = null;
  let generationId: string | undefined;
  let sentAt = 0;
  let seconds = 0;
  /** Empty file claimed next to the output before paying, so an unwritable folder costs nothing. */
  let temp: string | undefined;

  // Synchronous writes: a line is out before the next step runs, even if the job is killed.
  const print = (line: string): void => {
    writeSync(1, `${redact(line, key)}\n`);
  };
  const printUsage = (): void => print(`${USAGE_MARKER}:${JSON.stringify({ model, calls, costUsd })}`);
  const removeTemp = (): void => {
    if (temp) rmSync(temp, { force: true });
    temp = undefined;
  };
  const facts = (): string => [
    costUsd === null ? "cost unknown" : `$${costUsd}`,
    `${seconds.toFixed(1)}s`,
    ...(generationId ? [`generation ${generationId}`] : []),
  ].join(", ");
  const onSignal = (): void => {
    removeTemp();
    process.exit(143);
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  try {
    printUsage();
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
    model = settings.model;
    if (!key) {
      throw new Failure(
        `${KEY_NAME} is not set. Set it in the environment, or as a line in ~/.config/sdd/.env ` +
          "(your own regular file, not writable by group or others)",
        "auth",
      );
    }
    if (/[^\x21-\x7e]/.test(key)) {
      throw new Failure(`${KEY_NAME} is not a usable key: it contains whitespace, control or non-ASCII characters`, "auth");
    }
    checkInputs(images);
    const request = buildRequest(settings, prompt, images.map(toDataUri));
    temp = claimTemp(out, images);

    calls = 1;
    printUsage();
    sentAt = performance.now();
    let status: number;
    let replyText = "";
    let replyBytes = 0;
    try {
      // `timeout: false` lifts bun's own limit; the signal below is the only one.
      const init: RequestInit & { timeout: false } = {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify(request.body),
        redirect: "manual",
        signal: AbortSignal.timeout(target.timeoutMs),
        timeout: false,
      };
      const response = await fetch(target.baseUrl + request.path, init);
      status = response.status;
      const decoder = new TextDecoder();
      if (response.body) {
        for await (const chunk of response.body) {
          replyText += decoder.decode(chunk, { stream: true });
          replyBytes += chunk.byteLength;
          if (replyBytes > target.maxReplyBytes) break; // also cancels the download
        }
      }
      replyText += decoder.decode();
    } catch (error) {
      seconds = (performance.now() - sentAt) / 1000;
      const code = at(error, "code");
      if (typeof code === "string" && NEVER_SENT.has(code)) {
        calls = 0;
        printUsage();
        throw new Failure(`could not reach the gateway (${code}); nothing was sent or billed`, "transient");
      }
      generationId = generationIdOf(replyText);
      const timedOut = at(error, "name") === "TimeoutError";
      throw new Failure(
        `${timedOut ? "no complete reply in time" : "the connection failed"} after the request was sent, ` +
          `so it may have been billed (${facts()}): ${shortText(errorText(error), key)}`,
        timedOut ? "timeout" : "transient",
      );
    }
    seconds = (performance.now() - sentAt) / 1000;
    generationId = generationIdOf(replyText);
    if (replyBytes > target.maxReplyBytes) {
      throw new Failure(
        `the reply is larger than ${target.maxReplyBytes} bytes, so reading stopped; the request may have been billed (${facts()})`,
      );
    }

    let reply: unknown;
    try {
      reply = JSON.parse(replyText);
    } catch {
      reply = undefined;
    }
    costUsd = costOf(reply);
    printUsage();
    if (status < 200 || status > 299) {
      const detail = at(reply, "error", "message") ?? at(reply, "message") ?? at(reply, "error");
      throw new Failure(
        `the gateway answered HTTP ${status}${status >= 500 ? ", and the request may have been billed" : ""} ` +
          `(${facts()})${typeof detail === "string" ? `: ${shortText(detail, key)}` : ""}`,
        httpErrorCode(status),
      );
    }
    if (reply === undefined) throw new Failure(`the reply is not valid JSON; the request may have been billed (${facts()})`);

    let bytes: Buffer;
    try {
      bytes = pictureOf(settings, reply, key);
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
    let saved: string;
    try {
      if (size) {
        renameSync(temp, out);
        saved = out;
      } else {
        saved = moveBeside(temp, out, format === "png" ? "bin" : format ?? "bin");
      }
    } catch (error) {
      const kept = temp;
      temp = undefined; // the only copy of a paid picture: do not clean it up
      throw new Failure(`could not move the picture into place; kept at ${kept} (${facts()}): ${errorText(error)}`, "unknown", kept);
    }
    if (!size) {
      throw new Failure(`the reply is ${format ?? "not a known picture format"}, not a readable PNG; kept at ${saved} (${facts()})`, "unknown", saved);
    }
    const problem = shapeProblem(settings, size);
    if (problem) throw new Failure(`${problem}; kept at ${saved} (${facts()})`, "unknown", saved);

    print(`${RESULT_MARKER}:${JSON.stringify({ message: `${model} ${sizeText(size)} (${facts()}) saved to ${saved}` })}`);
    print(`${SAVED_MARKER}: ${saved}`);
    return 0;
  } catch (error) {
    const failure = error instanceof Failure ? error : new Failure(errorText(error));
    const message = redact(`${model ? `${model}: ` : ""}${failure.message}`, key);
    print(`${RESULT_MARKER}:${JSON.stringify({ message, errorCode: failure.errorCode, path: failure.path })}`);
    return 1;
  } finally {
    removeTemp();
  }
}

/** Refuse an unusable output before paying, then claim a temporary file beside it. */
function claimTemp(out: string, images: string[]): string {
  const existing = statSync(out, { throwIfNoEntry: false });
  if (existing?.isDirectory()) throw new Failure(`the output path is a folder: ${out}`);
  for (const image of images) {
    // Same file under another name: a hard link, or other letter case on macOS.
    const input = statSync(image);
    if (existing && input.dev === existing.dev && input.ino === existing.ino) {
      throw new Failure(`the output path is one of the input pictures: ${out}`);
    }
  }
  const temp = join(dirname(out), `.${basename(out)}.${randomUUID()}.tmp`);
  try {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(temp, "", { flag: "wx" });
  } catch (error) {
    throw new Failure(`cannot write to ${dirname(out)}: ${errorText(error)}`);
  }
  return temp;
}

/**
 * Move `temp` next to `out` under another extension. Creating the name is
 * exclusive, so a file that appears at any moment is never overwritten.
 */
function moveBeside(temp: string, out: string, extension: string): string {
  const stem = out.slice(0, -".png".length);
  const plain = `${stem}.${extension}`;
  try {
    moveExclusive(temp, plain);
    return plain;
  } catch (error) {
    if (at(error, "code") !== "EEXIST") throw error;
  }
  const unique = `${stem}-${randomUUID().slice(0, 8)}.${extension}`;
  moveExclusive(temp, unique);
  return unique;
}

/** rename() would replace an existing file; link() and an exclusive copy fail with EEXIST instead. */
function moveExclusive(temp: string, path: string): void {
  try {
    linkSync(temp, path);
  } catch (error) {
    if (at(error, "code") === "EEXIST") throw error;
    copyFileSync(temp, path, constants.COPYFILE_EXCL); // a file system without hard links
  }
  rmSync(temp, { force: true });
}

// exit() rather than exitCode: a pending request timer must not keep a finished job alive.
if (import.meta.main) process.exit(await run(process.argv.slice(2), GATEWAY));
