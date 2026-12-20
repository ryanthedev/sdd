/**
 * Validate and normalize raw decision-request JSON into a `DecisionRequest`.
 *
 * Two input shapes are accepted and produce the same normalized request:
 *
 *   CANONICAL
 *     { "questions": [ {"id", "type": "boolean"|"choice"|"score", "instructions",
 *                       "trueDescription"?, "falseDescription"?,      (boolean)
 *                       "options": [label | {label, description?}],   (choice)
 *                       "rubric": "..." } ],                          (score)
 *       "items": [ {"id", "parts": [ {"type":"text","text"} |
 *                    {"type":"json","data":object | object[]} |
 *                    {"type":"image"|"audio"|"video"|"pdf", "path"|"uri"|"data",
 *                     "mimeType"?, "resolution"? (image only)} ]} ],
 *       "provider"?, "model"?, "maxCostUsd"?, "dryRun"?, "concurrency"?, "resolution"? }
 *
 *   LEGACY (assets/gemini-decide.ts, removed in 0.15.0)
 *     { "questions": { "<id>": {"type": "noul"|"boolean"|"predicate"|"state"|"choice"|"score",
 *                               "instructions", "criteria"?} },
 *       "items": [ {"id", "input": string | block | block[]} | {"id", "state": ...} ],
 *       blocks use "document" for PDF and "mime_type" }
 *
 * Every LOCAL media path goes through the shared path barricade
 * (`resolveContainedPath`: no option injection, no control characters, no
 * credential directories) and then a realpath containment check against the
 * job cwd (and the request file's directory, when given). Containment is
 * never controllable from the (untrusted) request JSON: a legacy
 * `"allowOutsidePaths": true` field is refused. Only a trusted caller option
 * (`ParseDecisionRequestOpts.allowOutsidePaths`) lifts containment, and
 * credential-directory refusal is unconditional either way.
 */
import { statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { realpathOrNearest, resolveContainedPath } from "../lib/path-barricade.ts";
import {
  QUESTION_TYPE_ALIASES,
  type DecisionChoiceOption,
  type DecisionImageResolution,
  type DecisionItem,
  type DecisionMediaSource,
  type DecisionMediaType,
  type DecisionModalities,
  type DecisionModelPricing,
  type DecisionPart,
  type DecisionQuestion,
  type DecisionQuestionType,
  type DecisionRequest,
} from "./types.ts";

export class DecisionSchemaError extends TypeError {
  override name = "DecisionSchemaError";
}

export const DEFAULT_MAX_COST_USD = 1.0;
export const DEFAULT_CONCURRENCY = 16;
export const MAX_CONCURRENCY = 32;
export const DEFAULT_MAX_ITEMS = 500;
export const HARD_MAX_ITEMS = 10_000;
export const MAX_QUESTIONS = 1000;

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESOLUTIONS: ReadonlySet<string> = new Set(["low", "medium", "high", "ultra_high"]);
const BASE64_RE = /^[A-Za-z0-9+/=\r\n]+$/;
const YOUTUBE_HOST_RES: readonly RegExp[] = [/(^|\.)youtube\.com$/, /^(www\.)?youtu\.be$/];

/** Media part types, canonical plus the legacy `document` spelling of `pdf`. */
const MEDIA_TYPE_ALIASES: Readonly<Record<string, DecisionMediaType>> = {
  image: "image",
  audio: "audio",
  video: "video",
  pdf: "pdf",
  document: "pdf",
};

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
  ".gif": "image/gif", ".heic": "image/heic", ".heif": "image/heif",
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mpeg": "video/mpeg", ".mpg": "video/mpeg",
  ".mov": "video/mov", ".avi": "video/avi", ".webm": "video/webm", ".wmv": "video/wmv",
  ".flv": "video/x-flv", ".3gp": "video/3gpp",
  ".wav": "audio/wav", ".mp3": "audio/mp3", ".m4a": "audio/aac", ".aac": "audio/aac",
  ".ogg": "audio/ogg", ".flac": "audio/flac", ".aiff": "audio/aiff",
  ".pdf": "application/pdf",
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function fail(msg: string): never {
  throw new DecisionSchemaError(`decision request: ${msg}`);
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function isQuestionTypeKey(t: string): t is keyof typeof QUESTION_TYPE_ALIASES {
  return Object.hasOwn(QUESTION_TYPE_ALIASES, t);
}

/** Canonical type for an input type string, or null when unknown. */
export function normalizeQuestionType(t: unknown): DecisionQuestionType | null {
  return typeof t === "string" && isQuestionTypeKey(t) ? QUESTION_TYPE_ALIASES[t] : null;
}

// ── Questions ───────────────────────────────────────────────────────────────

const labelOf = (v: unknown): string | null =>
  nonEmptyString(v) ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : null;

function parseOptions(qid: string, raw: unknown): DecisionChoiceOption[] {
  let out: DecisionChoiceOption[] | null = null;
  if (isRecord(raw)) {
    const entries = Object.entries(raw);
    if (entries.every(([k, v]) => k.trim().length > 0 && typeof v === "string")) {
      out = entries.map(([label, d]) => ({ label: label.trim(), description: typeof d === "string" ? d : "" }));
    }
  } else if (Array.isArray(raw)) {
    const items: readonly unknown[] = raw;
    const opts: DecisionChoiceOption[] = [];
    let good = true;
    for (let i = 0; i < items.length; i++) {
      const x = items[i];
      const label = isRecord(x) ? labelOf(x.label) : labelOf(x);
      const d = isRecord(x) ? (x.description ?? "") : "";
      if (label === null || typeof d !== "string") {
        good = false;
        break;
      }
      opts.push({ label, description: d });
    }
    if (good) out = opts;
  }
  if (out === null || out.length < 2) {
    fail(`question "${qid}" (choice): options must list at least two labels, as [label | {label, description}] or {label: description}`);
  }
  const seen = new Set<string>();
  for (const o of out) {
    if (seen.has(o.label)) fail(`question "${qid}" (choice): duplicate option label "${o.label}"`);
    seen.add(o.label);
  }
  return out;
}

function parseRubric(qid: string, raw: unknown): string {
  let rubric: string | null = null;
  if (typeof raw === "string") rubric = raw;
  else if (isRecord(raw)) {
    const lines = Object.entries(raw).map(([k, v]) => (typeof v === "string" || typeof v === "number" ? `${k}: ${v}` : null));
    rubric = lines.length > 0 && lines.every((l) => l !== null) ? lines.join("\n") : null;
  } else if (Array.isArray(raw)) {
    const items: readonly unknown[] = raw;
    const lines: string[] = [];
    for (let i = 0; i < items.length; i++) {
      const x = items[i];
      if (typeof x === "string") {
        lines.push(x);
        continue;
      }
      const label = isRecord(x) ? labelOf(x.label ?? x.score ?? x.value) : null;
      if (!isRecord(x) || label === null || typeof x.description !== "string") {
        rubric = null;
        lines.length = 0;
        break;
      }
      lines.push(`${label}: ${x.description}`);
    }
    if (lines.length > 0) rubric = lines.join("\n");
  }
  if (rubric === null || rubric.trim().length === 0) {
    fail(`question "${qid}" (score): rubric must be a non-empty string (e.g. "1 = awful, 3 = fine, 5 = excellent")`);
  }
  return rubric;
}

function parseBooleanCriteria(qid: string, raw: unknown): { trueDescription?: string; falseDescription?: string } {
  if (raw === undefined) return {};
  const keys: Readonly<Record<string, "trueDescription" | "falseDescription">> = {
    true: "trueDescription",
    false: "falseDescription",
    true_description: "trueDescription",
    false_description: "falseDescription",
    trueDescription: "trueDescription",
    falseDescription: "falseDescription",
  };
  if (!isRecord(raw)) fail(`question "${qid}" (boolean): criteria must be an object {true_description?, false_description?}`);
  const out: { trueDescription?: string; falseDescription?: string } = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = Object.hasOwn(keys, k) ? keys[k] : undefined;
    if (key === undefined || typeof v !== "string") {
      fail(`question "${qid}" (boolean): criteria must hold only true_description / false_description strings`);
    }
    out[key] = v;
  }
  return out;
}

function parseQuestion(qid: string, q: unknown): DecisionQuestion {
  if (!ID_RE.test(qid)) fail(`question id "${qid}" must match [A-Za-z0-9_-] and be at most 64 chars`);
  if (!isRecord(q)) fail(`question "${qid}" must be an object`);
  const type = normalizeQuestionType(q.type);
  if (type === null) {
    fail(`question "${qid}" needs type "boolean", "choice" or "score" (legacy "noul"/"predicate" read as boolean, "state" as choice), got: ${JSON.stringify(q.type)}`);
  }
  const instructions = q.instructions ?? q.prompt;
  if (!nonEmptyString(instructions)) fail(`question "${qid}" needs non-empty instructions`);
  if (type === "boolean") {
    const fromCriteria = parseBooleanCriteria(qid, q.criteria);
    const td = q.trueDescription ?? fromCriteria.trueDescription;
    const fd = q.falseDescription ?? fromCriteria.falseDescription;
    if (td !== undefined && typeof td !== "string") fail(`question "${qid}" (boolean): trueDescription must be a string`);
    if (fd !== undefined && typeof fd !== "string") fail(`question "${qid}" (boolean): falseDescription must be a string`);
    return {
      id: qid,
      type,
      instructions,
      ...(td !== undefined ? { trueDescription: td } : {}),
      ...(fd !== undefined ? { falseDescription: fd } : {}),
    };
  }
  if (type === "choice") return { id: qid, type, instructions, options: parseOptions(qid, q.options ?? q.criteria) };
  return { id: qid, type, instructions, rubric: parseRubric(qid, q.rubric ?? q.criteria) };
}

function parseQuestions(raw: unknown): DecisionQuestion[] {
  const entries: Array<[string, unknown]> = [];
  if (Array.isArray(raw)) {
    const items: readonly unknown[] = raw;
    for (let i = 0; i < items.length; i++) {
      const q = items[i];
      if (!isRecord(q) || typeof q.id !== "string") fail(`questions[${i}] needs a string id`);
      entries.push([q.id, q]);
    }
  } else if (isRecord(raw)) {
    entries.push(...Object.entries(raw));
  } else {
    fail("questions must be a non-empty array (or legacy object of named questions)");
  }
  if (entries.length === 0) fail("questions must not be empty");
  if (entries.length > MAX_QUESTIONS) fail(`request has ${entries.length} questions; at most ${MAX_QUESTIONS} are allowed`);
  const seen = new Set<string>();
  return entries.map(([qid, q]) => {
    if (seen.has(qid)) fail(`duplicate question id "${qid}"`);
    seen.add(qid);
    return parseQuestion(qid, q);
  });
}

// ── Parts ───────────────────────────────────────────────────────────────────

interface PathPolicy {
  /** Base for relative paths. */
  baseDir: string;
  /** Real directories a media path may live in (unless allowOutside). */
  roots: string[];
  allowOutside: boolean;
}

function within(real: string, root: string): boolean {
  return real === root || real.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/**
 * Barricade one local media path: option-injection / control-char / credential
 * dir checks (shared path barricade), then realpath containment in the policy
 * roots. Returns the canonical real path.
 */
function resolveMediaPath(raw: unknown, policy: PathPolicy, label: string): string {
  let resolved: string;
  try {
    resolved = resolveContainedPath("decisions", raw, policy.baseDir, label);
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }
  const real = realpathOrNearest(resolved);
  if (!policy.allowOutside && !policy.roots.some((r) => within(real, r))) {
    fail(`${label} resolves to ${real}, outside the job cwd${policy.roots.length > 1 ? " and the request directory" : ""}; move or copy it inside`);
  }
  return real;
}

function validateMediaUri(uri: unknown, label: string): string {
  if (!nonEmptyString(uri)) fail(`${label}.uri must be a non-empty string`);
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    fail(`${label}.uri must be an absolute https:// URL, got: ${uri.slice(0, 80)}`);
  }
  if (parsed.protocol !== "https:") {
    fail(`${label}.uri must use https:// (local files go in "path", where the path barricade applies), got: ${parsed.protocol}`);
  }
  // URL lowercases the hostname, so apex/uppercase spellings can't slip past.
  if (YOUTUBE_HOST_RES.some((re) => re.test(parsed.hostname))) {
    fail(`${label}.uri: YouTube URLs are not accepted; download the video first (yt-dlp adapter) and pass its path`);
  }
  return uri;
}

function parseSource(b: Record<string, unknown>, policy: PathPolicy, label: string): DecisionMediaSource {
  const present = ["path", "uri", "data"].filter((k) => b[k] !== undefined);
  if (present.length !== 1) fail(`${label} needs exactly one of "path", "uri" or "data"`);
  if (b.path !== undefined) return { kind: "path", path: resolveMediaPath(b.path, policy, `${label}.path`) };
  if (b.uri !== undefined) return { kind: "uri", uri: validateMediaUri(b.uri, label) };
  const data = b.data;
  if (!nonEmptyString(data) || !BASE64_RE.test(data)) fail(`${label}.data must be a non-empty base64 string`);
  return { kind: "data", data };
}

function parsePart(b: unknown, policy: PathPolicy, defaultResolution: DecisionImageResolution | undefined, label: string): DecisionPart {
  if (!isRecord(b) || typeof b.type !== "string") fail(`${label} must be an object with a "type"`);
  if (b.type === "text") {
    if (typeof b.text !== "string") fail(`${label} text part needs a "text" string`);
    return { type: "text", text: b.text };
  }
  if (b.type === "json") {
    const data = b.data;
    if (isRecord(data) || (Array.isArray(data) && data.every(isRecord))) return { type: "json", data };
    fail(`${label} json part needs an object or array of objects in "data"`);
  }
  const type = Object.hasOwn(MEDIA_TYPE_ALIASES, b.type) ? MEDIA_TYPE_ALIASES[b.type] : undefined;
  if (type === undefined) fail(`${label} has unsupported type "${b.type}" (text, json, image, audio, video, pdf)`);
  const source = parseSource(b, policy, label);
  const rawMime = b.mimeType ?? b.mime_type;
  if (rawMime !== undefined && !nonEmptyString(rawMime)) fail(`${label} mimeType must be a non-empty string`);
  const mimeType = rawMime ?? (source.kind === "path" ? MIME_BY_EXT[extname(source.path).toLowerCase()] : undefined);
  const mime = mimeType !== undefined ? { mimeType } : {};
  if (b.resolution !== undefined && type !== "image") fail(`${label}: resolution applies to image parts only`);
  if (type === "image") {
    const r = b.resolution ?? defaultResolution;
    if (r !== undefined && !isResolution(r)) fail(`${label} resolution must be one of low, medium, high, ultra_high`);
    return { type, source, ...mime, ...(r !== undefined ? { resolution: r } : {}) };
  }
  return { type, source, ...mime };
}

function isResolution(v: unknown): v is DecisionImageResolution {
  return typeof v === "string" && RESOLUTIONS.has(v);
}

function parseItem(raw: unknown, i: number, policy: PathPolicy, defaultResolution: DecisionImageResolution | undefined): DecisionItem {
  if (!isRecord(raw) || !nonEmptyString(raw.id)) fail(`items[${i}] needs a non-empty string id`);
  const id = raw.id;
  const label = `item "${id}"`;
  // Canonical `parts`; legacy `input`, or legacy `state` read as the item's input.
  const input = raw.parts ?? raw.input ?? raw.state;
  if (typeof input === "string") {
    if (input.trim().length === 0) fail(`${label} has an empty input`);
    return { id, parts: [{ type: "text", text: input }] };
  }
  const blocks: readonly unknown[] | null = Array.isArray(input) ? input : isRecord(input) ? [input] : null;
  if (blocks === null || blocks.length === 0) fail(`${label} needs "parts" (or legacy "input"/"state"): a string, a part, or a non-empty array of parts`);
  const parts: DecisionPart[] = [];
  for (let j = 0; j < blocks.length; j++) parts.push(parsePart(blocks[j], policy, defaultResolution, `${label} parts[${j}]`));
  return { id, parts };
}

// ── Request ─────────────────────────────────────────────────────────────────

export interface ParseDecisionRequestOpts {
  /** The job cwd; relative paths resolve here unless `baseDir` is given. */
  cwd: string;
  /** The request file's directory (legacy: relative media paths resolve here). Also an allowed root. */
  baseDir?: string;
  /** Overrides `request.model`. */
  model?: string;
  /**
   * TRUSTED caller opt-in that lifts realpath containment (never read from the
   * request JSON). Credential-directory refusal still applies.
   */
  allowOutsidePaths?: boolean;
}

export function parseDecisionRequest(raw: unknown, opts: ParseDecisionRequestOpts): DecisionRequest {
  if (!isRecord(raw)) fail("must be a JSON object");
  const questions = parseQuestions(raw.questions);

  // Untrusted request JSON must never lift containment (legacy gemini-decide allowed it).
  if (raw.allowOutsidePaths !== undefined && raw.allowOutsidePaths !== false) {
    fail("allowOutsidePaths is not accepted in request JSON: media paths must stay inside the job cwd (or the request directory)");
  }
  const cwd = resolve(opts.cwd);
  const baseDir = opts.baseDir !== undefined ? resolve(cwd, opts.baseDir) : cwd;
  const roots = [...new Set([realpathOrNearest(cwd), realpathOrNearest(baseDir)])];
  const policy: PathPolicy = { baseDir, roots, allowOutside: opts.allowOutsidePaths === true };

  if (raw.resolution !== undefined && !isResolution(raw.resolution)) fail("resolution must be one of low, medium, high, ultra_high");
  const defaultResolution: DecisionImageResolution | undefined = isResolution(raw.resolution) ? raw.resolution : undefined;

  const itemsRaw = raw.items;
  if (!Array.isArray(itemsRaw) || itemsRaw.length === 0) fail("items must be a non-empty array");
  if (raw.maxItems !== undefined && (typeof raw.maxItems !== "number" || !Number.isInteger(raw.maxItems) || raw.maxItems < 1)) {
    fail("maxItems must be a positive integer");
  }
  const maxItems = Math.min(typeof raw.maxItems === "number" ? raw.maxItems : DEFAULT_MAX_ITEMS, HARD_MAX_ITEMS);
  const itemList: readonly unknown[] = itemsRaw;
  if (itemList.length > maxItems) {
    fail(`request has ${itemList.length} items, over the cap of ${maxItems} (set "maxItems" to raise it, up to ${HARD_MAX_ITEMS})`);
  }
  const seen = new Set<string>();
  const items: DecisionItem[] = [];
  for (let i = 0; i < itemList.length; i++) {
    const item = parseItem(itemList[i], i, policy, defaultResolution);
    if (seen.has(item.id)) fail(`duplicate item id "${item.id}"`);
    seen.add(item.id);
    items.push(item);
  }

  if (raw.maxCostUsd !== undefined && (typeof raw.maxCostUsd !== "number" || !Number.isFinite(raw.maxCostUsd) || !(raw.maxCostUsd > 0))) {
    fail("maxCostUsd must be a positive number");
  }
  if (raw.dryRun !== undefined && typeof raw.dryRun !== "boolean") fail("dryRun must be a boolean");
  if (raw.concurrency !== undefined && (typeof raw.concurrency !== "number" || !Number.isInteger(raw.concurrency) || raw.concurrency < 1)) {
    fail("concurrency must be a positive integer");
  }
  if (raw.provider !== undefined && !nonEmptyString(raw.provider)) fail("provider must be a non-empty string");
  const model = opts.model ?? raw.model;
  if (model !== undefined && !nonEmptyString(model)) fail("model must be a non-empty string");

  return {
    ...(typeof raw.provider === "string" ? { provider: raw.provider } : {}),
    ...(typeof model === "string" ? { model } : {}),
    questions,
    items,
    maxCostUsd: typeof raw.maxCostUsd === "number" ? raw.maxCostUsd : DEFAULT_MAX_COST_USD,
    dryRun: raw.dryRun === true,
    concurrency: typeof raw.concurrency === "number" ? Math.min(raw.concurrency, MAX_CONCURRENCY) : DEFAULT_CONCURRENCY,
  };
}

// ── Pure canonical validation (no filesystem I/O; safe in Restate workflows) ─

const CANONICAL_MEDIA_TYPES: ReadonlySet<string> = new Set(["image", "audio", "video", "pdf"]);

/**
 * Pure structural validation for already-canonical `DecisionQuestion[]` inputs
 * (e.g. from workflow JSON). Throws `DecisionSchemaError` on any violation.
 */
export function validateCanonicalDecisionQuestions(raw: unknown): void {
  if (!Array.isArray(raw) || raw.length === 0) {
    fail("questions must be a non-empty array");
  }
  if (raw.length > MAX_QUESTIONS) {
    fail(`request has ${raw.length} questions; at most ${MAX_QUESTIONS} are allowed`);
  }
  const seen = new Set<string>();
  const questions: readonly unknown[] = raw;
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    if (!isRecord(q)) fail(`questions[${i}] must be an object`);
    if (typeof q.id !== "string" || !ID_RE.test(q.id)) {
      fail(`questions[${i}].id must match [A-Za-z0-9_-] and be at most 64 chars`);
    }
    if (seen.has(q.id)) fail(`duplicate question id "${q.id}"`);
    seen.add(q.id);
    if (!nonEmptyString(q.instructions)) {
      fail(`question "${q.id}" needs non-empty instructions`);
    }
    switch (q.type) {
      case "boolean":
        if (q.trueDescription !== undefined && typeof q.trueDescription !== "string") {
          fail(`question "${q.id}" (boolean): trueDescription must be a string`);
        }
        if (q.falseDescription !== undefined && typeof q.falseDescription !== "string") {
          fail(`question "${q.id}" (boolean): falseDescription must be a string`);
        }
        break;
      case "choice": {
        if (!Array.isArray(q.options) || q.options.length < 2) {
          fail(`question "${q.id}" (choice): options must list at least two entries`);
        }
        const seenLabels = new Set<string>();
        const options: readonly unknown[] = q.options;
        for (let j = 0; j < options.length; j++) {
          const opt = options[j];
          if (!isRecord(opt) || !nonEmptyString(opt.label) || typeof opt.description !== "string") {
            fail(`question "${q.id}" (choice): options[${j}] must have a non-empty string label and string description`);
          }
          const label = opt.label.trim();
          if (seenLabels.has(label)) {
            fail(`question "${q.id}" (choice): duplicate option label "${label}"`);
          }
          seenLabels.add(label);
        }
        break;
      }
      case "score":
        if (!nonEmptyString(q.rubric)) {
          fail(`question "${q.id}" (score): rubric must be a non-empty string`);
        }
        break;
      default:
        fail(`question "${q.id}" needs type "boolean", "choice", or "score", got: ${JSON.stringify(q.type)}`);
    }
  }
}

function validateCanonicalDecisionPart(part: unknown, label: string): void {
  if (!isRecord(part) || typeof part.type !== "string") {
    fail(`${label} must be an object with a string "type"`);
  }
  if (part.type === "text") {
    if (typeof part.text !== "string") {
      fail(`${label} text part needs a string "text"`);
    }
    return;
  }
  if (part.type === "json") {
    const data = part.data;
    if (isRecord(data) || (Array.isArray(data) && data.every(isRecord))) return;
    fail(`${label} json part needs an object or array of objects in "data"`);
  }
  if (!CANONICAL_MEDIA_TYPES.has(part.type)) {
    fail(`${label} has unsupported type "${part.type}" (text, json, image, audio, video, pdf)`);
  }
  if (!isRecord(part.source) || typeof part.source.kind !== "string") {
    fail(`${label} ${part.type} part needs a "source" object with "kind"`);
  }
  switch (part.source.kind) {
    case "path":
      if (!nonEmptyString(part.source.path) || part.source.path.includes("\0")) {
        fail(`${label}.source.path must be a non-empty string`);
      }
      break;
    case "uri":
      validateMediaUri(part.source.uri, `${label}.source`);
      break;
    case "data":
      if (!nonEmptyString(part.source.data) || !BASE64_RE.test(part.source.data)) {
        fail(`${label}.source.data must be a non-empty base64 string`);
      }
      break;
    default:
      fail(`${label}.source.kind must be "path", "uri", or "data", got: ${JSON.stringify(part.source.kind)}`);
  }
  if (part.mimeType !== undefined && !nonEmptyString(part.mimeType)) {
    fail(`${label} mimeType must be a non-empty string`);
  }
  if (part.resolution !== undefined) {
    if (part.type !== "image") {
      fail(`${label}: resolution applies to image parts only`);
    }
    if (!isResolution(part.resolution)) {
      fail(`${label} resolution must be one of low, medium, high, ultra_high`);
    }
  }
}

/**
 * Pure structural validation for already-canonical `DecisionItem[]` inputs
 * (e.g. from workflow JSON). Performs no filesystem I/O so it is safe to run
 * inside deterministic Restate workflow code before `ctx.run`.
 */
export function validateCanonicalDecisionItems(raw: unknown): void {
  if (!Array.isArray(raw) || raw.length === 0) {
    fail("items must be a non-empty array");
  }
  if (raw.length > HARD_MAX_ITEMS) {
    fail(`request has ${raw.length} items, over the cap of ${HARD_MAX_ITEMS}`);
  }
  const seen = new Set<string>();
  const items: readonly unknown[] = raw;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!isRecord(item) || !nonEmptyString(item.id)) {
      fail(`items[${i}] needs a non-empty string id`);
    }
    if (seen.has(item.id)) fail(`duplicate item id "${item.id}"`);
    seen.add(item.id);
    if (!Array.isArray(item.parts) || item.parts.length === 0) {
      fail(`item "${item.id}" needs a non-empty parts array`);
    }
    const parts: readonly unknown[] = item.parts;
    for (let j = 0; j < parts.length; j++) {
      validateCanonicalDecisionPart(parts[j], `item "${item.id}" parts[${j}]`);
    }
  }
}

// ── Modalities ──────────────────────────────────────────────────────────────

/** The media modalities a request needs a provider to accept (text is implicit). */
export function requiredModalities(req: DecisionRequest): DecisionModalities {
  const out: DecisionModalities = {};
  for (const item of req.items) {
    for (const p of item.parts) if (p.type !== "text") out[p.type] = true;
  }
  return out;
}

/** Required modalities the provider does not declare (empty = compatible). */
export function missingModalities(required: DecisionModalities, supported: DecisionModalities): (keyof DecisionModalities)[] {
  const kinds: (keyof DecisionModalities)[] = ["json", "image", "audio", "video", "pdf"];
  return kinds.filter((k) => required[k] === true && supported[k] !== true);
}

// ── Dry-run estimate ────────────────────────────────────────────────────────

/** Rough per-part token cost: text at 4 chars/token; media from byte size. */
export const ESTIMATE_RULES = {
  charsPerToken: 4,
  imageTokens: 600,
  videoBytesPerToken: 2500,
  audioBytesPerToken: 500,
  pdfBytesPerToken: 200,
} as const;

export interface DecisionEstimate {
  model: string;
  items: number;
  /** Provider calls: per item, ceil(questions / maxQuestionsPerRequest). */
  calls: number;
  inputTokens: number;
  /** null when the model has no known price — never a guessed $0. */
  costUsd: number | null;
  perItem: Array<{ id: string; inputTokens: number }>;
  /** Media that could not be sized (missing file etc.); their tokens are not counted. */
  problems: Array<{ id: string; error: string }>;
  note: string;
}

export interface EstimateOpts {
  model: string;
  pricing: Readonly<Record<string, DecisionModelPricing>>;
  /** Questions per provider call; the question text is re-sent on every call. */
  maxQuestionsPerRequest: number;
  /** File size lookup; defaults to `statSync(path).size`. */
  sizeOf?: (path: string) => number;
}

function sourceBytes(source: DecisionMediaSource, sizeOf: (p: string) => number): number | null {
  if (source.kind === "path") return sizeOf(source.path);
  if (source.kind === "data") return Math.floor((source.data.replace(/[\r\n]/g, "").length * 3) / 4);
  return null; // remote: size unknown without a fetch
}

function partTokens(p: DecisionPart, sizeOf: (path: string) => number): number {
  const r = ESTIMATE_RULES;
  if (p.type === "json") return Math.ceil(JSON.stringify(p.data).length / r.charsPerToken);
  if (p.type === "text") return Math.ceil(p.text.length / r.charsPerToken);
  // Images are a flat token charge, but a local file must still exist to be sent.
  if (p.type === "image") {
    if (p.source.kind === "path") sizeOf(p.source.path);
    return r.imageTokens;
  }
  const bytes = sourceBytes(p.source, sizeOf);
  if (bytes === null) throw new Error(`cannot size remote ${p.type} ${p.source.kind === "uri" ? p.source.uri : ""} for an estimate`);
  if (p.type === "video") return Math.ceil(bytes / r.videoBytesPerToken);
  if (p.type === "audio") return Math.ceil(bytes / r.audioBytesPerToken);
  return Math.ceil(bytes / r.pdfBytesPerToken);
}

/** Estimate input tokens and USD for a dry run. Pure apart from `sizeOf`. Never throws per part. */
export function estimateDecisionRequest(req: DecisionRequest, opts: EstimateOpts): DecisionEstimate {
  if (!Number.isInteger(opts.maxQuestionsPerRequest) || opts.maxQuestionsPerRequest < 1) {
    throw new RangeError("estimateDecisionRequest: maxQuestionsPerRequest must be a positive integer");
  }
  const sizeOf = opts.sizeOf ?? ((p: string) => statSync(p).size);
  const callsPerItem = Math.ceil(req.questions.length / opts.maxQuestionsPerRequest);
  const qTokens = Math.ceil(JSON.stringify(req.questions).length / ESTIMATE_RULES.charsPerToken);
  const problems: Array<{ id: string; error: string }> = [];
  const perItem = req.items.map((item) => {
    let t = qTokens;
    let partsTokens = 0;
    for (const p of item.parts) {
      try {
        partsTokens += partTokens(p, sizeOf);
      } catch (e) {
        problems.push({ id: item.id, error: e instanceof Error ? e.message : String(e) });
      }
    }
    // Each call re-sends the item's parts plus its share of the question text.
    t += partsTokens * callsPerItem;
    return { id: item.id, inputTokens: t };
  });
  const inputTokens = perItem.reduce((n, x) => n + x.inputTokens, 0);
  const price = Object.hasOwn(opts.pricing, opts.model) ? opts.pricing[opts.model] : undefined;
  const costUsd = price === undefined ? null : (inputTokens * price.inputPerMTokUsd) / 1_000_000;
  return {
    model: opts.model,
    items: req.items.length,
    calls: callsPerItem * req.items.length,
    inputTokens,
    costUsd,
    perItem,
    problems,
    note: "rough: text at 4 chars/token, image 600 tokens, video/audio/pdf from byte size; output tokens not counted",
  };
}
