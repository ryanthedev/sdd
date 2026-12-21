/**
 * `gemini-decisions`: a `DecisionProvider` for Google's Decisions API.
 *
 *     POST https://generativelanguage.googleapis.com/v1beta/decisions
 *     x-goog-api-key: <GEMINI_API_KEY>
 *     {"model": "gemini-decision-2", "input": [<block>...], "questions": {"<id>": {...}}}
 *
 * Wire shape (from the removed assets/gemini-decide.ts, verified live against
 * gemini-decision-1 on 2026-11-13/14; gemini-decision-2 is assumed to keep it):
 *   - question types: canonical `boolean` → `noul` (criteria
 *     `{true_description?, false_description?}`, optional), `choice` → `choice`
 *     (criteria `{label: description}`, an object; the API rejects a list),
 *     `score` → `score` (criteria ONE string rubric; the API rejects an object);
 *   - input blocks: `{type:"text", text}` or `{type: image|audio|video|document,
 *     data|uri, mime_type?, resolution? (image only)}` — canonical `pdf` is sent
 *     as `document`; a local `path` is read and sent inline as base64;
 *   - reply: `{answers: {"<id>": {noul, confidence} | {choice, probabilities,
 *     confidence} | {score, probabilities, legend?, confidence}}, usage:
 *     {total_input_tokens, total_output_tokens}, model?}`.
 *
 * ONLY `gemini-decision-2` is accepted. Any other id (gemini-decision-1
 * included) fails the item with `invalid_model` before a key is read or a
 * request is sent.
 *
 * Pricing: $0.10 per 1M input tokens, $0 output. A billed call whose usage is
 * missing (2xx without usage, unreadable body, timeout, caller abort in
 * flight) is charged UNKNOWN_COST_CHARGE_USD, never $0.
 *
 * KEY: A selected account file is exclusive. Otherwise use `GEMINI_API_KEY`
 * from the environment, else a `GEMINI_API_KEY=` line in
 * `$XDG_CONFIG_HOME/sdd/.env` (default `~/.config/sdd/.env`), read on every
 * call — never the job cwd's `.env`. The key lives only in a closure; it is
 * sent in a header (never the URL) and is redacted from every error text.
 *
 * One `evaluateItem` = one attempt per question chunk; retries are the
 * runner's, steered by `retryable`, `errorCode` and `retryAfterMs`. Never throws.
 * Redirects are never followed (the key header must not travel elsewhere).
 * An image part without `resolution` sends none, so the API default applies.
 *
 * DATA EGRESS: every part of the item, including the bytes of any local file
 * it names, is sent to Google.
 */
import { readAccountEnvFile } from "../../lib/accounts.ts";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { UNKNOWN_COST_CHARGE_USD } from "../../lib/ledger.ts";
import type {
  BooleanDecisionAnswer,
  ChoiceDecisionAnswer,
  DecisionAnswer,
  DecisionErrorCode,
  DecisionEvaluateInput,
  DecisionItemResult,
  DecisionMediaPart,
  DecisionModelPricing,
  DecisionPart,
  DecisionProvider,
  DecisionQuestion,
  DecisionUsage,
  ScoreDecisionAnswer,
} from "../types.ts";

export const GEMINI_DECISIONS_PROVIDER = "gemini-decisions";
export const GEMINI_DECISIONS_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions";
export const GEMINI_DECISION_MODEL = "gemini-decision-2";
export const GEMINI_DECISION_MODELS: readonly string[] = [GEMINI_DECISION_MODEL];
export const GEMINI_DECISION_PRICING: Readonly<Record<string, DecisionModelPricing>> = {
  [GEMINI_DECISION_MODEL]: { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0 },
};
export const GEMINI_MAX_QUESTIONS_PER_REQUEST = 1000;
export const GEMINI_DEFAULT_TIMEOUT_MS = 120_000;
/**
 * Raw media bytes per call sent inline (≈18.7 MB base64, under the 20 MB
 * request cap with room for questions). Larger items are refused per item:
 * Files API upload is not implemented by this provider.
 */
export const GEMINI_INLINE_MAX_BYTES = 14 * 1024 * 1024;
/** Upper bound on any error text this provider returns. */
export const GEMINI_ERROR_MAX_CHARS = 300;

/** The fetch subset this provider uses (injectable for hermetic tests). */
export type GeminiFetch = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal; redirect: "manual" },
) => Promise<Response>;

/** Returns the API key, or null when none is configured. May throw (treated as "no key"). */
export type GeminiKeyResolver = () => string | null;

export interface GeminiDecisionProviderOpts {
  envFile?: string;
  fetch?: GeminiFetch;
  resolveKey?: GeminiKeyResolver;
  /** Reads a local media file (default `readFileSync`). */
  readFile?: (path: string) => Uint8Array;
  /** Size of a local media file in bytes, checked BEFORE it is read (default `statSync(path).size`). */
  fileSize?: (path: string) => number;
  endpoint?: string;
  timeoutMs?: number;
}

// ── Key resolution ──────────────────────────────────────────────────────────

export interface GeminiKeySources {
  accountEnvFile?: string;
  env?: Readonly<Record<string, string | undefined>>;
  /** The .env file to read when the env has no key. */
  envFile?: string;
  readText?: (path: string) => string;
}

/** `$XDG_CONFIG_HOME/sdd/.env`, else `~/.config/sdd/.env`. */
export function geminiEnvFilePath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const xdg = env.XDG_CONFIG_HOME;
  return join(xdg !== undefined && xdg.length > 0 ? xdg : join(homedir(), ".config"), "sdd", ".env");
}

// Horizontal whitespace only ([ \t]): `\s` would match a newline, so an empty
// `GEMINI_API_KEY=` could capture the NEXT line's value as the key.
const ENV_LINE_RE = /^[ \t]*(?:export[ \t]+)?GEMINI_API_KEY[ \t]*=[ \t]*["']?([^"'\s#]+)["']?[ \t]*(?:#.*)?$/m;

/** An account file is exclusive. Otherwise check the environment then the user .env. Never throws. */
export function resolveGeminiApiKey(sources: GeminiKeySources = {}): string | null {
  if (sources.accountEnvFile !== undefined) {
    try {
      return ENV_LINE_RE.exec(readAccountEnvFile(sources.accountEnvFile))?.[1] ?? null;
    } catch {
      return null;
    }
  }
  const env = sources.env ?? process.env;
  const fromEnv = env.GEMINI_API_KEY?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  const file = sources.envFile ?? geminiEnvFilePath(env);
  const readText = sources.readText ?? ((p: string) => readFileSync(p, "utf8"));
  let text: string;
  try {
    text = readText(file);
  } catch {
    return null; // a missing or unreadable file reads as "no key"
  }
  const m = ENV_LINE_RE.exec(text);
  const key = m?.[1];
  return key !== undefined && key.length > 0 ? key : null;
}

// ── Sanitizing ──────────────────────────────────────────────────────────────

/** Google API keys, and any `key=` query parameter. */
const GOOGLE_KEY_RE = /AIza[0-9A-Za-z_-]{20,}/g;
const KEY_PARAM_RE = /([?&]key=)[^&\s"']+/gi;
const CONTROL_RE = /[\u0000-\u001f\u007f]+/g;

/** Redact the key (and anything key-shaped), strip control characters, collapse whitespace, then bound the length. */
export function sanitizeGeminiText(text: string, key: string | null, max: number = GEMINI_ERROR_MAX_CHARS): string {
  let s = text;
  if (key !== null && key.length > 0) s = s.split(key).join("[REDACTED]");
  s = s.replace(GOOGLE_KEY_RE, "[REDACTED]").replace(KEY_PARAM_RE, "$1[REDACTED]");
  s = s.replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

// ── Error classification ────────────────────────────────────────────────────

export interface GeminiErrorClass {
  code: DecisionErrorCode;
  retryable: boolean;
}

/** Upper bound on a server-suggested wait. */
export const GEMINI_MAX_RETRY_AFTER_MS = 60_000;

/** A bounded wait hint from `Retry-After` (seconds or HTTP date) or the body's RetryInfo, else null. Pure given `now`. */
export function geminiRetryAfterMs(headers: Headers, body: string, now: number = Date.now()): number | null {
  const h = headers.get("retry-after");
  let ms: number | null = null;
  if (h !== null && h.trim().length > 0) {
    const secs = Number(h);
    ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(h) - now;
  }
  if (ms === null || !Number.isFinite(ms)) ms = googleError(body)?.retryDelayMs ?? null;
  return ms === null || !Number.isFinite(ms) ? null : Math.max(0, Math.min(Math.round(ms), GEMINI_MAX_RETRY_AFTER_MS));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

interface GoogleError {
  status: string;
  message: string;
  /** `details[].reason` plus every `details[].violations[].quotaId` / `quotaMetric`. */
  reasons: string[];
  /** `google.rpc.RetryInfo.retryDelay` ("12s", "1.5s") in ms, when present. */
  retryDelayMs: number | null;
}

/** `{error: {code, message, status, details}}` → its status / message / reasons / retry delay, when present. */
function googleError(body: string): GoogleError | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const err = isRecord(parsed) ? parsed.error : undefined;
  if (!isRecord(err)) return null;
  const reasons: string[] = [];
  let retryDelayMs: number | null = null;
  if (Array.isArray(err.details)) {
    const details: readonly unknown[] = err.details;
    for (const d of details) {
      if (!isRecord(d)) continue;
      if (typeof d.reason === "string") reasons.push(d.reason);
      if (Array.isArray(d.violations)) {
        const violations: readonly unknown[] = d.violations;
        for (const v of violations) {
          if (!isRecord(v)) continue;
          if (typeof v.quotaId === "string") reasons.push(v.quotaId);
          if (typeof v.quotaMetric === "string") reasons.push(v.quotaMetric);
        }
      }
      const m = typeof d.retryDelay === "string" ? /^(\d+(?:\.\d+)?)s$/.exec(d.retryDelay) : null;
      if (m?.[1] !== undefined) retryDelayMs = Number(m[1]) * 1000;
    }
  }
  return {
    status: typeof err.status === "string" ? err.status : "",
    message: typeof err.message === "string" ? err.message : "",
    reasons,
    retryDelayMs,
  };
}

const AUTH_TEXT_RE = /api[ _-]?key (?:not valid|invalid|expired)|API_KEY_INVALID|API_KEY_EXPIRED|unauthenticated|permission denied/i;
/**
 * Quota (vs. throttling) on a 429 / RESOURCE_EXHAUSTED. Google reports both as
 * RESOURCE_EXHAUSTED and its standard 429 text ("You exceeded your current
 * quota, please check your plan and billing details") is the same for a
 * per-minute throttle, so neither "quota" nor "billing" alone decides it. A
 * 429 is `rate_limit` (retryable, like the legacy script) UNLESS the body
 * carries a positive exhaustion signal: a per-day quota id/metric
 * (`…PerDay…`), "daily"/"per day", a billing account / prepayment problem or
 * depleted credits — then `quota` (retrying soon won't help).
 */
const QUOTA_TEXT_RE = /per[ _-]?day|daily|billing account|prepa(?:y|id)|insufficient (?:credit|balance|funds)|credits? (?:are |is |have been )?(?:depleted|exhausted)/i;

/** Classify a non-2xx reply. Pure. */
export function classifyGeminiHttpError(status: number, body: string): GeminiErrorClass {
  const g = googleError(body);
  const text = g !== null ? `${g.status} ${g.message} ${g.reasons.join(" ")}` : body;
  if (status === 401 || status === 403 || g?.status === "UNAUTHENTICATED" || (status === 400 && AUTH_TEXT_RE.test(text))) {
    // A 403 for an exhausted quota or disabled billing is still a quota problem, not a bad key.
    if (status === 403 && QUOTA_TEXT_RE.test(text) && !AUTH_TEXT_RE.test(text)) return { code: "quota", retryable: false };
    return { code: "auth", retryable: false };
  }
  if (status === 429 || g?.status === "RESOURCE_EXHAUSTED") {
    return QUOTA_TEXT_RE.test(text) ? { code: "quota", retryable: false } : { code: "rate_limit", retryable: true };
  }
  if (status === 408) return { code: "timeout", retryable: true };
  if (status >= 500) return { code: "transient", retryable: true };
  if (status === 404 && /model/i.test(text)) return { code: "invalid_model", retryable: false };
  return { code: "invalid_request", retryable: false };
}

// ── Request building ────────────────────────────────────────────────────────

type WireQuestion =
  | { type: "noul"; instructions: string; criteria?: { true_description?: string; false_description?: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string };

/** Canonical question → Decisions API question (boolean→noul, choice→choice, score→score). Pure. */
export function toWireQuestion(q: DecisionQuestion): WireQuestion {
  if (q.type === "boolean") {
    const criteria: { true_description?: string; false_description?: string } = {};
    if (q.trueDescription !== undefined) criteria.true_description = q.trueDescription;
    if (q.falseDescription !== undefined) criteria.false_description = q.falseDescription;
    return Object.keys(criteria).length > 0 ? { type: "noul", instructions: q.instructions, criteria } : { type: "noul", instructions: q.instructions };
  }
  if (q.type === "choice") {
    // fromEntries defines own properties, so a "__proto__" label is kept, never swallowed by the prototype setter.
    const criteria: Record<string, string> = Object.fromEntries(q.options.map((o) => [o.label, o.description]));
    return { type: "choice", instructions: q.instructions, criteria };
  }
  return { type: "score", instructions: q.instructions, criteria: q.rubric };
}

type WireBlock =
  | { type: "text"; text: string }
  | { type: "image" | "audio" | "video" | "document"; data?: string; uri?: string; mime_type?: string; resolution?: string };

class InputError extends Error {}

function wireMediaType(p: DecisionMediaPart): "image" | "audio" | "video" | "document" {
  return p.type === "pdf" ? "document" : p.type;
}

/** Canonical parts → wire blocks; local files are read and inlined. Throws InputError on a part it cannot send. */
function toWireBlocks(parts: DecisionPart[], readFile: (path: string) => Uint8Array, fileSize: (path: string) => number): WireBlock[] {
  const out: WireBlock[] = [];
  let inlineBytes = 0;
  for (const p of parts) {
    if (p.type === "text" || p.type === "json") {
      out.push({ type: "text", text: p.type === "json" ? JSON.stringify(p.data) : p.text });
      continue;
    }
    const block: WireBlock = { type: wireMediaType(p) };
    if (p.mimeType !== undefined) block.mime_type = p.mimeType;
    if (p.type === "image" && p.resolution !== undefined) block.resolution = p.resolution;
    const src = p.source;
    if (src.kind === "uri") {
      block.uri = src.uri;
    } else {
      if (p.mimeType === undefined) {
        throw new InputError(`${p.type} part has no mimeType and none could be inferred; set "mimeType" on the part`);
      }
      if (src.kind === "data") {
        const data = src.data.replace(/[\r\n]/g, "");
        inlineBytes += Math.floor((data.length * 3) / 4);
        block.data = data;
      } else {
        const readErr = (e: unknown): InputError => {
          const code = isRecord(e) && typeof e.code === "string" ? e.code : "read error";
          return new InputError(`cannot read ${p.type} file ${src.path} (${code})`);
        };
        // Size first, so an oversize file is refused without being buffered.
        let size: number;
        try {
          size = fileSize(src.path);
        } catch (e) {
          throw readErr(e);
        }
        inlineBytes += size;
        if (inlineBytes <= GEMINI_INLINE_MAX_BYTES) {
          let bytes: Uint8Array;
          try {
            bytes = readFile(src.path);
          } catch (e) {
            throw readErr(e);
          }
          // The file may have grown between stat and read.
          inlineBytes += bytes.byteLength - size;
          if (inlineBytes <= GEMINI_INLINE_MAX_BYTES) block.data = Buffer.from(bytes).toString("base64");
        }
      }
    }
    if (inlineBytes > GEMINI_INLINE_MAX_BYTES) {
      throw new InputError(
        `inline media exceeds the ${GEMINI_INLINE_MAX_BYTES / 1048576} MB per-call cap; large files need the Files API, which this provider does not implement — pass a "uri" or split the item`,
      );
    }
    out.push(block);
  }
  return out;
}

// ── Reply parsing ───────────────────────────────────────────────────────────

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const isProb = (v: number | null): v is number => v !== null && v >= 0 && v <= 1;

/** A probabilities payload — object `{label: p}` or array `[{label|choice|score|name, p|probability|value}]` — as a record, or null. */
function probabilityRecord(raw: unknown): Record<string, number> | null {
  const pairs: Array<[string, number]> = [];
  if (isRecord(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      const p = num(v);
      if (!isProb(p)) return null;
      pairs.push([k, p]);
    }
  } else if (Array.isArray(raw)) {
    const entries: readonly unknown[] = raw;
    for (const e of entries) {
      if (!isRecord(e)) return null;
      const label = e.label ?? e.choice ?? e.score ?? e.name;
      const p = num(e.p ?? e.probability ?? e.value);
      if ((typeof label !== "string" && typeof label !== "number") || !isProb(p)) return null;
      pairs.push([String(label), p]);
    }
  } else {
    return null;
  }
  return pairs.length > 0 ? Object.fromEntries(pairs) : null;
}

/** One wire answer → canonical answer, or an error string. Never fabricates a missing field. */
export function parseGeminiAnswer(q: DecisionQuestion, raw: unknown): DecisionAnswer | string {
  if (!isRecord(raw)) return `question "${q.id}": answer missing`;
  const confRaw = num(raw.confidence);
  const confidence = isProb(confRaw) ? confRaw : null;
  if (q.type === "boolean") {
    const p = num(raw.noul ?? raw.probability);
    if (!isProb(p)) return `question "${q.id}": noul answer has no probability in [0, 1]`;
    const a: BooleanDecisionAnswer = { type: "boolean", probability: p, answer: p >= 0.5, confidence };
    return a;
  }
  const probabilities = probabilityRecord(raw.probabilities);
  if (probabilities === null) return `question "${q.id}": ${q.type} answer has no valid probabilities`;
  if (q.type === "choice") {
    const allowed = new Set(q.options.map((o) => o.label));
    if (typeof raw.choice !== "string" || !allowed.has(raw.choice)) {
      return `question "${q.id}": choice answer's label is missing or not one of the question's options`;
    }
    if (!Object.hasOwn(probabilities, raw.choice)) {
      return `question "${q.id}": choice answer's label is not among its probabilities`;
    }
    for (const label of Object.keys(probabilities)) {
      if (!allowed.has(label)) return `question "${q.id}": choice probabilities carry a label that is not one of the question's options`;
    }
    const a: ChoiceDecisionAnswer = { type: "choice", choice: raw.choice, probabilities, confidence };
    return a;
  }
  let weighted = 0;
  let mass = 0;
  for (const [label, p] of Object.entries(probabilities)) {
    const value = Number(label);
    if (label.trim().length === 0 || !Number.isFinite(value)) return `question "${q.id}": score label "${label.slice(0, 40)}" is not numeric`;
    weighted += value * p;
    mass += p;
  }
  if (!(mass > 0)) return `question "${q.id}": score probabilities sum to 0`;
  const a: ScoreDecisionAnswer = { type: "score", expectedScore: weighted / mass, probabilities, confidence };
  return a;
}

// ── Usage ───────────────────────────────────────────────────────────────────

const ZERO_USAGE: DecisionUsage = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };

function unknownUsage(): DecisionUsage {
  return { calls: 1, inputTokens: null, outputTokens: null, costUsd: UNKNOWN_COST_CHARGE_USD, unknownCalls: 1 };
}

function knownUsage(price: DecisionModelPricing, inputTokens: number, outputTokens: number | null): DecisionUsage {
  const cost = (inputTokens * price.inputPerMTokUsd + (outputTokens ?? 0) * price.outputPerMTokUsd) / 1_000_000;
  return { calls: 1, inputTokens, outputTokens, costUsd: cost };
}

function addUsage(a: DecisionUsage, b: DecisionUsage): DecisionUsage {
  const add = (x: number | null, y: number | null): number | null => (x === null || y === null ? null : x + y);
  const unknownCalls = (a.unknownCalls ?? 0) + (b.unknownCalls ?? 0);
  return {
    calls: a.calls + b.calls,
    inputTokens: add(a.inputTokens, b.inputTokens),
    outputTokens: add(a.outputTokens, b.outputTokens),
    costUsd: add(a.costUsd, b.costUsd),
    ...(unknownCalls > 0 ? { unknownCalls } : {}),
  };
}

/** Usage from a 2xx reply: tokens priced at list, or the fail-closed unknown charge. */
function usageOf(data: Record<string, unknown>, price: DecisionModelPricing): DecisionUsage {
  const u = isRecord(data.usage) ? data.usage : isRecord(data.usageMetadata) ? data.usageMetadata : null;
  const inTok = u === null ? null : num(u.total_input_tokens ?? u.input_tokens ?? u.promptTokenCount);
  const outTok = u === null ? null : num(u.total_output_tokens ?? u.output_tokens ?? u.candidatesTokenCount);
  if (inTok === null || inTok < 0) return unknownUsage();
  return knownUsage(price, inTok, outTok !== null && outTok >= 0 ? outTok : 0);
}

// ── Provider ────────────────────────────────────────────────────────────────

type CallOutcome =
  | { ok: true; answers: Array<[string, DecisionAnswer]>; usage: DecisionUsage }
  | { ok: false; error: string; errorCode: DecisionErrorCode; retryable: boolean; usage: DecisionUsage; retryAfterMs?: number };

/** Read through a call so TypeScript does not keep an earlier `aborted` check's narrowing. */
const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

function chunk<T>(xs: readonly T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

export function createGeminiDecisionProvider(opts: GeminiDecisionProviderOpts = {}): DecisionProvider {
  const doFetch: GeminiFetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const resolveKey: GeminiKeyResolver = opts.envFile !== undefined
    ? () => resolveGeminiApiKey({ accountEnvFile: opts.envFile })
    : opts.resolveKey ?? (() => resolveGeminiApiKey());
  const readFile = opts.readFile ?? ((p: string): Uint8Array => readFileSync(p));
  const fileSize = opts.fileSize ?? ((p: string): number => statSync(p).size);
  const endpoint = opts.endpoint ?? GEMINI_DECISIONS_ENDPOINT;
  const timeoutMs = opts.timeoutMs ?? GEMINI_DEFAULT_TIMEOUT_MS;

  const safeKey = (): string | null => {
    try {
      const k = resolveKey();
      return typeof k === "string" && k.trim().length > 0 ? k.trim() : null;
    } catch {
      return null;
    }
  };

  async function callOnce(
    key: string,
    model: string,
    price: DecisionModelPricing,
    questions: DecisionQuestion[],
    input: WireBlock[],
    signal: AbortSignal | undefined,
  ): Promise<CallOutcome> {
    const wireQuestions: Record<string, WireQuestion> = Object.fromEntries(questions.map((q) => [q.id, toWireQuestion(q)]));
    const body = JSON.stringify({ model, input, questions: wireQuestions });
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout;
    const fail = (errorCode: DecisionErrorCode, retryable: boolean, msg: string, usage: DecisionUsage = ZERO_USAGE): CallOutcome => ({
      ok: false,
      errorCode,
      retryable,
      error: sanitizeGeminiText(`${errorCode}: ${msg}`, key),
      usage,
    });

    let res: Response;
    try {
      res = await doFetch(endpoint, {
        method: "POST",
        headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
        body,
        signal: combined,
        // Never follow a redirect: it would forward the key header to another location.
        redirect: "manual",
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // An aborted or timed-out request may already have been processed (and billed) server-side.
      if (signal?.aborted === true) return fail("cancelled", false, "request aborted by the caller", unknownUsage());
      if (timeout.aborted || (e instanceof Error && e.name === "TimeoutError")) {
        return fail("timeout", true, `no reply within ${timeoutMs} ms`, unknownUsage());
      }
      return fail("transient", true, `network error: ${msg}`);
    }

    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (res.status >= 200 && res.status <= 299) {
        // The request reached the server (2xx): bill it at the unknown charge whatever the cause.
        if (signal?.aborted === true) return fail("cancelled", false, "response body read aborted by the caller", unknownUsage());
        if (timeout.aborted || (e instanceof Error && e.name === "TimeoutError")) {
          return fail("timeout", true, `response body not read within ${timeoutMs} ms`, unknownUsage());
        }
        return fail("bad_response", false, `could not read the response body (HTTP ${res.status}): ${msg}`, unknownUsage());
      }
      const c = classifyGeminiHttpError(res.status, "");
      return fail(c.code, c.retryable, `HTTP ${res.status} (body unreadable)`);
    }

    // Redirects are never followed (`redirect: "manual"`), so a 3xx lands here too and is rejected.
    if (res.status < 200 || res.status > 299) {
      const c = classifyGeminiHttpError(res.status, text);
      const g = googleError(text);
      const detail = g !== null ? [g.status, g.message].filter((s) => s.length > 0).join(": ") : text;
      const out = fail(c.code, c.retryable, `HTTP ${res.status}${detail.length > 0 ? `: ${detail}` : ""}`);
      const wait = geminiRetryAfterMs(res.headers, text);
      return !out.ok && wait !== null ? { ...out, retryAfterMs: wait } : out;
    }

    // A 2xx reply that echoes the key must never reach a result (answers are serialized verbatim).
    if (text.includes(key)) return fail("bad_response", false, "response echoed the API key; discarded", unknownUsage());

    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return fail("bad_response", false, "response was not valid JSON", unknownUsage());
    }
    if (!isRecord(data)) return fail("bad_response", false, "response was not a JSON object", unknownUsage());
    const usage = usageOf(data, price);
    if (!isRecord(data.answers)) return fail("bad_response", false, "response carried no answers object", usage);
    const pairs: Array<[string, DecisionAnswer]> = [];
    for (const q of questions) {
      const raw = Object.hasOwn(data.answers, q.id) ? data.answers[q.id] : undefined;
      const a = parseGeminiAnswer(q, raw);
      if (typeof a === "string") return fail("bad_response", false, a, usage);
      pairs.push([q.id, a]);
    }
    // Backstop for an escaped echo (e.g. `\u0041Iza…`) that the raw-text check cannot see.
    if (JSON.stringify(pairs).includes(key)) return fail("bad_response", false, "response echoed the API key; discarded", usage);
    return { ok: true, answers: pairs, usage };
  }

  return {
    withEnvFile: envFile => createGeminiDecisionProvider({ ...opts, envFile }),
    name: GEMINI_DECISIONS_PROVIDER,
    defaultModel: GEMINI_DECISION_MODEL,
    models: GEMINI_DECISION_MODELS,
    modalities: { image: true, audio: true, video: true, pdf: true, json: true },
    pricing: GEMINI_DECISION_PRICING,
    supportsCaching: false,
    maxQuestionsPerRequest: GEMINI_MAX_QUESTIONS_PER_REQUEST,

    isConfigured(): boolean {
      return safeKey() !== null;
    },

    async evaluateItem(input: DecisionEvaluateInput): Promise<DecisionItemResult> {
      let id = input.item.id;
      const t0 = performance.now();
      const failItem = (errorCode: DecisionErrorCode, retryable: boolean, error: string, usage?: DecisionUsage, retryAfterMs?: number): DecisionItemResult => ({
        id,
        ok: false,
        error,
        errorCode,
        retryable,
        ...(retryable && retryAfterMs !== undefined ? { retryAfterMs } : {}),
        ...(usage !== undefined && usage.calls > 0 ? { usage } : {}),
      });

      const price = Object.hasOwn(GEMINI_DECISION_PRICING, input.model) ? GEMINI_DECISION_PRICING[input.model] : undefined;
      if (!GEMINI_DECISION_MODELS.includes(input.model) || price === undefined) {
        return failItem(
          "invalid_model",
          false,
          sanitizeGeminiText(`invalid_model: unsupported Gemini decision model "${input.model}"; supported: ${GEMINI_DECISION_MODELS.join(", ")}`, null),
        );
      }
      if (input.questions.length === 0) return failItem("invalid_request", false, "invalid_request: no questions to ask");
      if (input.signal?.aborted === true) return failItem("cancelled", false, "cancelled: aborted before the request was sent");

      const key = safeKey();
      if (key === null) {
        if (opts.envFile !== undefined) return failItem("auth", false, "auth: account GEMINI_API_KEY missing or unreadable");
        return failItem("auth", false, `auth: GEMINI_API_KEY is not set in the environment or in ${sanitizeGeminiText(geminiEnvFilePath(), null)}`);
      }

      if (id.includes(key)) id = "[redacted]";
      let blocks: WireBlock[];
      try {
        blocks = toWireBlocks(input.item.parts, readFile, fileSize);
      } catch (e) {
        const msg = e instanceof InputError ? e.message : "could not prepare the item's parts";
        return failItem("invalid_request", false, sanitizeGeminiText(`invalid_request: ${msg}`, key));
      }

      let usage: DecisionUsage = ZERO_USAGE;
      const answers: Array<[string, DecisionAnswer]> = [];
      for (const qs of chunk(input.questions, GEMINI_MAX_QUESTIONS_PER_REQUEST)) {
        // An abort between chunks stops here: the unsent chunks are never dispatched nor billed.
        if (isAborted(input.signal)) return failItem("cancelled", false, "cancelled: aborted between request chunks", usage);
        const r = await callOnce(key, input.model, price, qs, blocks, input.signal);
        usage = addUsage(usage, r.usage);
        if (!r.ok) return failItem(r.errorCode, r.retryable, r.error, usage, r.retryAfterMs);
        answers.push(...r.answers);
      }
      return { id, ok: true, answers: Object.fromEntries(answers), usage, seconds: (performance.now() - t0) / 1000 };
    },
  };
}
