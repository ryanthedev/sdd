/**
 * Makes or edits one picture or one clip through xAI's media API, for grok's
 * `image` and `video` kinds (src/adapters/_grok-media.ts), which spawn it as:
 *
 *   bun --config=<empty bunfig> --no-env-file run grok-media.ts
 *     --kind image --model <name> --resolution r [--quality q] [--aspect_ratio W:H]
 *       --out <abs .png|.jpg|.jpeg> [--image <path>]... -- <prompt>
 *     --kind video --mode <mode> --model <name> [--duration s] [--resolution r] [--aspect_ratio W:H]
 *       --out <abs .mp4> [--voice <id>]... [--image <path>]... [--video <path>] -- <prompt>
 *
 * Prints (names in src/adapters/_grok-media-shared.ts):
 *   SDD_GROK_USAGE:{json}   calls 0 at the start, calls 1 right before sending, then the real cost
 *   SDD_GROK_RESULT:{json}  the outcome
 *   SDD_GROK_REQUEST:<id>   video only, as soon as xAI accepts the job
 *   IMAGE_SAVED: <path>     success only, last (VIDEO_SAVED for a clip)
 *
 * Exactly ONE paid POST per job, never retried. Asking for a clip's state and
 * downloading it cost nothing, so those are.
 */
import { appendFileSync, closeSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { extname } from "node:path";
import { parseArgs } from "node:util";
import {
  IMAGE_SAVED_MARKER, KEY_NAME, recoveryHint, REQUEST_ID, REQUEST_MARKER, resolveImageSettings, resolveVideoSettings,
  RESULT_MARKER, SOURCE_SECONDS, USAGE_MARKER, VIDEO_SAVED_MARKER, type GrokImageSettings, type GrokVideoSettings,
} from "../src/adapters/_grok-media-shared.ts";
import { isMp4 } from "../src/lib/image-contract.ts";
import {
  at, checkInputs, errorText, Failure, formatOf, parseJson, postOnce, readText, requireKey, requireOkJson, runPaidJob, toDataUri,
  type PaidJob, type Reply,
} from "./_paid-media.ts";

/** Fixed for real runs. Only a test's own entry file can pass something else. */
export interface XaiTarget {
  baseUrl: string;
  /** Limit for the whole job. */
  timeoutMs: number;
  maxReplyBytes: number;
  /** Pause before each look at a clip's state. */
  pollMs: number;
  /** The only protocol a clip is downloaded over. */
  clipProtocol: "https:" | "http:";
  maxClipBytes: number;
  /** Re-encode a picture as PNG; absent when this bun has no `Bun.Image`. */
  toPng?: (picture: Buffer) => Promise<Uint8Array>;
}

export const XAI: XaiTarget = {
  baseUrl: "https://api.x.ai",
  timeoutMs: 15 * 60_000,
  maxReplyBytes: 200_000_000,
  pollMs: 4_000,
  clipProtocol: "https:",
  maxClipBytes: 1_000_000_000,
  ...(typeof Bun.Image === "function" ? { toPng: (picture) => new Bun.Image(picture).png().bytes() } : {}),
};

const SERVICE = "xAI";
const TICKS_PER_USD = 10_000_000_000;
const MAX_SOURCE_BYTES = 100_000_000;
/** One look at a clip's state may take this long. */
const POLL_TIMEOUT_MS = 30_000;
/** A clip that is ready late still gets this long to download. */
const MIN_DOWNLOAD_MS = 60_000;
const DOWNLOAD_TRIES = 3;
/** Clip lengths are not exact: a "2 second" clip can be a few frames short. */
const LENGTH_SLACK_SECONDS = 0.1;

interface Args {
  prompt: string;
  out: string;
  model: string | undefined;
  images: string[];
  clips: string[];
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

// ── video ───────────────────────────────────────────────────────────────────

/** The first box of `type` between `start` and `end`. */
function findBox(bytes: Buffer, type: string, start: number, end: number): { body: number; end: number } | undefined {
  for (let offset = start; offset + 8 <= end;) {
    let size = bytes.readUInt32BE(offset);
    let header = 8;
    if (size === 1 && offset + 16 <= end) {
      size = Number(bytes.readBigUInt64BE(offset + 8));
      header = 16;
    } else if (size === 0) size = end - offset;
    if (size < header || offset + size > end) return undefined;
    if (bytes.toString("latin1", offset + 4, offset + 8) === type) return { body: offset + header, end: offset + size };
    offset += size;
  }
  return undefined;
}

/** Length of an MP4 from its movie header, or undefined when it cannot be read. */
function secondsOf(bytes: Buffer): number | undefined {
  const moov = findBox(bytes, "moov", 0, bytes.length);
  const mvhd = moov && findBox(bytes, "mvhd", moov.body, moov.end);
  if (!mvhd) return undefined;
  const long = bytes[mvhd.body] === 1;
  const scaleAt = mvhd.body + (long ? 20 : 12);
  if (scaleAt + 4 + (long ? 8 : 4) > mvhd.end) return undefined;
  const scale = bytes.readUInt32BE(scaleAt);
  const units = long ? Number(bytes.readBigUInt64BE(scaleAt + 4)) : bytes.readUInt32BE(scaleAt + 4);
  return scale > 0 && units > 0 ? units / scale : undefined;
}

/** The source clip as a data URI, refused here when xAI would refuse it anyway. */
function readClip(path: string, mode: "edit" | "extend"): string {
  let bytes: Buffer;
  try {
    const info = statSync(path);
    if (!info.isFile()) throw new Error("it is not a regular file");
    if (info.size > MAX_SOURCE_BYTES) throw new Error(`it is ${info.size} bytes, at most 100 MB is allowed`);
    bytes = readFileSync(path);
  } catch (error) {
    throw new Failure(`cannot use input video ${path}: ${errorText(error)}`);
  }
  if (!isMp4(bytes)) throw new Failure(`input video is not an MP4 file: ${path}`);
  const [min, max] = SOURCE_SECONDS[mode];
  const seconds = secondsOf(bytes);
  if (seconds !== undefined && (seconds < min - LENGTH_SLACK_SECONDS || seconds > max + LENGTH_SLACK_SECONDS)) {
    throw new Failure(`input video is ${seconds.toFixed(1)} s long, mode ${mode} takes ${min > 0 ? `${min} to ${max}` : `up to ${max}`} s: ${path}`);
  }
  return `data:video/mp4;base64,${bytes.toString("base64")}`;
}

function videoRequest(settings: GrokVideoSettings, prompt: string, images: string[], clips: string[]): { path: string; body: object } {
  const { mode, model, duration, resolution, aspectRatio, voices } = settings;
  const body = {
    model,
    prompt,
    ...(duration !== undefined ? { duration } : {}),
    ...(resolution ? { resolution } : {}),
    ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
  };
  const pictures = images.map(toDataUri).map(asUrl);
  const [first, last] = pictures;
  switch (mode) {
    case "text":
      return { path: "/v1/videos/generations", body };
    case "animate":
      return { path: "/v1/videos/generations", body: { ...body, image: first } };
    case "frames":
      return { path: "/v1/videos/generations", body: { ...body, image: first, last_frame: last } };
    case "reference":
      return {
        path: "/v1/videos/generations",
        body: {
          ...body,
          reference_images: pictures,
          ...(voices.length > 0 ? { reference_audios: voices.map((voice_id) => ({ voice_id })) } : {}),
        },
      };
    case "edit":
    case "extend":
      return {
        path: mode === "edit" ? "/v1/videos/edits" : "/v1/videos/extensions",
        body: { ...body, video: asUrl(readClip(clips[0] ?? "", mode)) },
      };
  }
}

const worthRetrying = (status: number): boolean => status === 429 || status >= 500;

/** Ask for the clip's state until xAI is finished with it. Returns the final reply, `done` or not. */
async function waitForClip(job: PaidJob, target: XaiTarget, id: string, deadline: number, facts: () => string): Promise<unknown> {
  let trouble = "";
  for (;;) {
    await Bun.sleep(target.pollMs);
    const left = deadline - performance.now();
    if (left <= 0) throw new Failure(`the clip was not ready in time${trouble}; ${recoveryHint(id)} (${facts()})`, "timeout");
    let status: number;
    let text = "";
    try {
      const response = await fetch(`${target.baseUrl}/v1/videos/${id}`, {
        headers: { Authorization: `Bearer ${job.key}` },
        redirect: "manual",
        signal: AbortSignal.timeout(Math.min(left, POLL_TIMEOUT_MS)),
      });
      status = response.status;
      await readText(response, target.maxReplyBytes, (part) => {
        text += part;
      });
    } catch (error) {
      trouble = `, last problem: ${job.text(errorText(error))}`;
      continue;
    }
    if (worthRetrying(status)) {
      trouble = `, last problem: HTTP ${status}`;
      continue;
    }
    const json = parseJson(text);
    requireOkJson(job, { status, text, json }, SERVICE, `${facts()}; ${recoveryHint(id)}`);
    if (at(json, "status") !== "pending") return json;
  }
}

/** Download the clip into `temp`. The key is not sent: the link is not xAI's API. */
async function download(job: PaidJob, target: XaiTarget, link: string, temp: string, deadline: number, fail: (why: string) => Failure): Promise<void> {
  if (URL.parse(link)?.protocol !== target.clipProtocol) throw fail(`its link is not an ${target.clipProtocol}// address`);
  const signal = AbortSignal.timeout(Math.max(deadline - performance.now(), MIN_DOWNLOAD_MS));
  for (let tries = 1; ; tries++) {
    let trouble: string;
    try {
      const response = await fetch(link, { redirect: "manual", signal });
      if (response.status === 200 && response.body) {
        writeFileSync(temp, "");
        let bytes = 0;
        for await (const chunk of response.body) {
          bytes += chunk.byteLength;
          if (bytes > target.maxClipBytes) throw fail(`it is larger than ${target.maxClipBytes} bytes`);
          try {
            appendFileSync(temp, chunk);
          } catch (error) {
            throw fail(`it could not be written: ${errorText(error)}`);
          }
        }
        return;
      }
      trouble = `HTTP ${response.status}`;
      if (!worthRetrying(response.status)) throw fail(trouble);
    } catch (error) {
      if (error instanceof Failure) throw error;
      trouble = job.text(errorText(error));
    }
    if (tries >= DOWNLOAD_TRIES || signal.aborted) throw fail(trouble);
    await Bun.sleep(target.pollMs);
  }
}

function startsLikeMp4(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(12);
    return isMp4(head.subarray(0, readSync(fd, head, 0, head.length, 0)));
  } finally {
    closeSync(fd);
  }
}

async function makeVideo(job: PaidJob, target: XaiTarget, args: Args): Promise<void> {
  const { out, images, clips } = args;
  const settings = resolveVideoSettings(args.model, args.params, images.length, clips.length);
  job.model = settings.model;
  requireKey(job.key, KEY_NAME);
  checkInputs(images);
  const request = videoRequest(settings, args.prompt, images, clips);
  const temp = job.claim(out, [...images, ...clips], "files");

  const deadline = performance.now() + target.timeoutMs;
  const accepted = await post(job, target, request.path, request.body);
  requireOkJson(job, accepted, SERVICE, job.facts());
  const id = at(accepted.json, "request_id");
  if (typeof id !== "string" || !REQUEST_ID.test(id)) {
    throw new Failure(`xAI accepted the job but sent no usable request_id; it may have been billed (${job.facts()})`);
  }
  job.print(`${REQUEST_MARKER}:${id}`);
  const facts = (): string => {
    job.stopClock();
    return job.facts(`request ${id}`);
  };

  const reply = await waitForClip(job, target, id, deadline, facts);
  job.costUsd = costOf(reply);
  job.printUsage();
  const status = at(reply, "status");
  if (status !== "done") {
    const said = [at(reply, "error", "code"), at(reply, "error", "message")].filter((part) => typeof part === "string").join(": ");
    throw new Failure(`xAI did not make the clip, status ${job.text(JSON.stringify(status) ?? "missing")}${said ? `: ${job.text(said)}` : ""} (${facts()})`);
  }
  const link = at(reply, "video", "url");
  if (typeof link !== "string" || link === "") {
    const blocked = at(reply, "video", "respect_moderation") === false;
    throw new Failure(`${blocked ? "xAI's moderation blocked the clip" : "xAI's reply holds no link to the clip"} (${facts()})`);
  }
  await download(job, target, link, temp, deadline, (why) =>
    new Failure(`the clip is made but could not be downloaded: ${why}; ${recoveryHint(id)} (${facts()})`, "transient"));

  const usable = startsLikeMp4(temp);
  const saved = job.settle(out, usable ? undefined : "bin", "clip", facts);
  if (!usable) throw new Failure(`the downloaded file is not an MP4; kept at ${saved}; ${recoveryHint(id)} (${facts()})`, "unknown", saved);
  const made = at(reply, "video", "duration");
  const seconds = typeof made === "number" ? `${made}s` : "length not reported";
  succeed(
    job, VIDEO_SAVED_MARKER,
    `${settings.model} ${settings.mode}, ${seconds}, ${settings.resolution ?? "resolution of the source"} (${facts()}) saved to ${saved}`, saved,
  );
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
        mode: { type: "string" },
        duration: { type: "string" },
        voice: { type: "string", multiple: true },
        video: { type: "string", multiple: true },
      },
    });
    const { kind, out, model, image: images = [], video: clips = [], voice: voices, duration, ...rest } = values;
    const prompt = positionals[0];
    if ((kind !== "image" && kind !== "video") || !out || prompt === undefined || positionals.length !== 1) {
      throw new Failure("usage: --kind image|video --out <path> ... -- <prompt>");
    }
    const params = { ...rest, voices, duration: duration === undefined ? undefined : Number(duration) };
    await (kind === "image" ? makeImage : makeVideo)(job, target, { prompt, out, model, images, clips, params });
  });
}

// exit() rather than exitCode: a pending request timer must not keep a finished job alive.
if (import.meta.main) process.exit(await run(process.argv.slice(2), XAI));
