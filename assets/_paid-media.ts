/**
 * What the bundled paid-media scripts (`image-api.ts`, `grok-media.ts`) share:
 * the job frame (usage and result lines, key handling, cleanup), the single
 * paid POST, input checks and safe file moves. Provider rules stay in each script.
 *
 * Everything a provider says is printed inside JSON, so it can never forge a
 * marker line, and the key is redacted from every line.
 */
import { randomUUID } from "node:crypto";
import {
  constants, copyFileSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import type { ErrorCode } from "../src/types.ts";

const MAX_INPUT_BYTES = 30_000_000;
const MAX_INPUT_TOTAL_BYTES = 60_000_000;
const TEXT_LIMIT = 300;
/** Connection errors that prove the request never left. */
const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ConnectionRefused", "FailedToOpenSocket"]);

export class Failure extends Error {
  constructor(message: string, readonly errorCode: ErrorCode = "unknown", readonly path?: string) {
    super(message);
  }
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Read a nested field of untrusted JSON; undefined when any step is missing. */
export function at(value: unknown, ...path: (string | number)[]): unknown {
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
export function shortText(text: string, key: string): string {
  return redact(text, key).replace(/\s+/g, " ").trim().slice(0, TEXT_LIMIT);
}

// ── Pictures ────────────────────────────────────────────────────────────────

export type Format = "png" | "jpg" | "webp";
const MIME: Readonly<Record<Format, string>> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };

/** The format the bytes really have, whatever a file name or MIME type says. */
export function formatOf(bytes: Buffer): Format | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "jpg";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "webp";
  return undefined;
}

/** Refuse unusable or oversized input pictures from their metadata, before any is read. */
export function checkInputs(paths: string[]): void {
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

export function toDataUri(path: string): string {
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

// ── The job frame ───────────────────────────────────────────────────────────

/** Mutable facts of one job, and the only place that prints. */
export class PaidJob {
  /** Named in the usage line and in front of a failure. */
  model: string | null = null;
  calls = 0;
  /** What the provider says it charged; null = unknown. */
  costUsd: number | null = null;
  #sentAt = 0;
  #seconds: number | undefined;
  /** Empty file claimed next to the output before paying, so an unwritable folder costs nothing. */
  #temp: string | undefined;

  constructor(readonly key: string, private readonly usageMarker: string) {}

  /** Synchronous: a line is out before the next step runs, even if the job is killed. */
  print(line: string): void {
    writeSync(1, `${redact(line, this.key)}\n`);
  }

  printUsage(): void {
    this.print(`${this.usageMarker}:${JSON.stringify({ model: this.model, calls: this.calls, costUsd: this.costUsd })}`);
  }

  /** From here on the job is charged, unless the request provably never left. */
  markSent(): void {
    this.calls = 1;
    this.printUsage();
    this.#sentAt = performance.now();
  }

  markNeverSent(): void {
    this.calls = 0;
    this.printUsage();
  }

  stopClock(): void {
    this.#seconds = (performance.now() - this.#sentAt) / 1000;
  }

  /** Cost, time and `extra` for a message; the time runs until `stopClock`. */
  facts(...extra: string[]): string {
    const seconds = this.#seconds ?? (performance.now() - this.#sentAt) / 1000;
    return [this.costUsd === null ? "cost unknown" : `$${this.costUsd}`, `${seconds.toFixed(1)}s`, ...extra].join(", ");
  }

  text(value: string): string {
    return shortText(value, this.key);
  }

  claim(out: string, inputs: string[], nouns = "pictures"): string {
    this.#temp = claimTemp(out, inputs, nouns);
    return this.#temp;
  }

  /** The temporary file is the only copy of something paid for: do not clean it up. */
  keepTemp(): void {
    this.#temp = undefined;
  }

  /** Move the claimed file to `out`, or next to it under `otherExtension` when its content is not what `out` promises. */
  settle(out: string, otherExtension: string | undefined, noun: string, facts: () => string): string {
    const temp = this.#temp;
    if (!temp) throw new Error("no file was claimed");
    try {
      if (otherExtension !== undefined) return moveBeside(temp, out, otherExtension);
      renameSync(temp, out);
      return out;
    } catch (error) {
      this.keepTemp();
      throw new Failure(`could not move the ${noun} into place; kept at ${temp} (${facts()}): ${errorText(error)}`, "unknown", temp);
    }
  }

  cleanUp(): void {
    if (this.#temp) rmSync(this.#temp, { force: true });
    this.#temp = undefined;
  }
}

/** Run one job: usage line first, then `work`, then the result line on failure. Resolves to the exit code. */
export async function runPaidJob(
  spec: { keyName: string; usageMarker: string; resultMarker: string },
  work: (job: PaidJob) => Promise<void>,
): Promise<number> {
  const job = new PaidJob(process.env[spec.keyName]?.trim() ?? "", spec.usageMarker);
  const onSignal = (): void => {
    job.cleanUp();
    process.exit(143);
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  try {
    job.printUsage();
    await work(job);
    return 0;
  } catch (error) {
    const failure = error instanceof Failure ? error : new Failure(errorText(error));
    const message = redact(`${job.model ? `${job.model}: ` : ""}${failure.message}`, job.key);
    job.print(`${spec.resultMarker}:${JSON.stringify({ message, errorCode: failure.errorCode, path: failure.path })}`);
    return 1;
  } finally {
    job.cleanUp();
  }
}

export function requireKey(key: string, keyName: string): void {
  if (!key) {
    throw new Failure(
      `${keyName} is not set. Set it in the environment, or as a line in ~/.config/sdd/.env ` +
        "(your own regular file, not writable by group or others)",
      "auth",
    );
  }
  if (/[^\x21-\x7e]/.test(key)) {
    throw new Failure(`${keyName} is not a usable key: it contains whitespace, control or non-ASCII characters`, "auth");
  }
}

// ── The paid request ────────────────────────────────────────────────────────

export interface Reply {
  status: number;
  text: string;
  json: unknown;
}

/** Read a body as text, stopping past `maxBytes`. */
export async function readText(response: Response, maxBytes: number, onText: (text: string) => void): Promise<boolean> {
  const decoder = new TextDecoder();
  let bytes = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      onText(decoder.decode(chunk, { stream: true }));
      bytes += chunk.byteLength;
      if (bytes > maxBytes) break; // also cancels the download
    }
  }
  onText(decoder.decode());
  return bytes <= maxBytes;
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export const isOk = (status: number): boolean => status >= 200 && status <= 299;

/**
 * Send the job's ONE paid request: no retry, no redirect. `service` names the
 * provider in messages; `extraFacts` reads more facts from the reply so far.
 * Returns any complete reply, whatever its status.
 */
export async function postOnce(
  job: PaidJob,
  request: { url: string; body: string; timeoutMs: number; maxReplyBytes: number; service: string },
  extraFacts: (replySoFar: string) => string[],
): Promise<Reply> {
  let text = "";
  let status: number;
  let whole: boolean;
  const facts = (): string => job.facts(...extraFacts(text));
  job.markSent();
  try {
    // `timeout: false` lifts bun's own limit; the signal is the only one.
    const init: RequestInit & { timeout: false } = {
      method: "POST",
      headers: { Authorization: `Bearer ${job.key}`, "Content-Type": "application/json" },
      body: request.body,
      redirect: "manual",
      signal: AbortSignal.timeout(request.timeoutMs),
      timeout: false,
    };
    const response = await fetch(request.url, init);
    status = response.status;
    whole = await readText(response, request.maxReplyBytes, (part) => {
      text += part;
    });
  } catch (error) {
    job.stopClock();
    const code = at(error, "code");
    if (typeof code === "string" && NEVER_SENT.has(code)) {
      job.markNeverSent();
      throw new Failure(`could not reach ${request.service} (${code}); nothing was sent or billed`, "transient");
    }
    const timedOut = at(error, "name") === "TimeoutError";
    throw new Failure(
      `${timedOut ? "no complete reply in time" : "the connection failed"} after the request was sent, ` +
        `so it may have been billed (${facts()}): ${job.text(errorText(error))}`,
      timedOut ? "timeout" : "transient",
    );
  }
  job.stopClock();
  if (!whole) {
    throw new Failure(
      `the reply is larger than ${request.maxReplyBytes} bytes, so reading stopped; the request may have been billed (${facts()})`,
    );
  }
  return { status, text, json: parseJson(text) };
}

/** Throw unless the reply is a 2xx with valid JSON. */
export function requireOkJson(job: PaidJob, reply: Reply, service: string, facts: string): void {
  const { status, json } = reply;
  if (!isOk(status)) {
    const detail = at(json, "error", "message") ?? at(json, "message") ?? at(json, "error");
    throw new Failure(
      `${service} answered HTTP ${status}${status >= 500 ? ", and the request may have been billed" : ""} ` +
        `(${facts})${typeof detail === "string" ? `: ${job.text(detail)}` : ""}`,
      httpErrorCode(status),
    );
  }
  if (json === undefined) throw new Failure(`the reply is not valid JSON; the request may have been billed (${facts})`);
}

export function httpErrorCode(status: number): ErrorCode {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "quota";
  if (status === 429) return "rate_limit";
  return status >= 500 ? "transient" : "unknown";
}

// ── Files ───────────────────────────────────────────────────────────────────

/** Refuse an unusable output before paying, then claim a temporary file beside it. */
function claimTemp(out: string, inputs: string[], nouns: string): string {
  const existing = statSync(out, { throwIfNoEntry: false });
  if (existing?.isDirectory()) throw new Failure(`the output path is a folder: ${out}`);
  for (const path of inputs) {
    // Same file under another name: a hard link, or other letter case on macOS.
    const input = statSync(path);
    if (existing && input.dev === existing.dev && input.ino === existing.ino) {
      throw new Failure(`the output path is one of the input ${nouns}: ${out}`);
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
export function moveBeside(temp: string, out: string, extension: string): string {
  const stem = out.slice(0, out.length - extname(out).length);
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
