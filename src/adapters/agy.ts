/**
 * agy adapter — general-purpose review/implement harness invoked as
 * `agy <flags...> --print <prompt>`.
 *
 * FLAG ORDER: `--print` takes the single argv element immediately following
 * it as the prompt, so `buildArgs` keeps that pairing structural rather than
 * conventional — the prompt is always the LAST array element pushed and
 * `--print` always the element immediately before it, with no code path able
 * to insert anything after the prompt.
 *
 * CORRECTION (verified against agy 1.1.5, 2026-07-21): this header used to
 * call the above a "LANDMINE", asserting a trailing flag is "silently
 * absorbed into the prompt string" and that "agy exits 0 on this misparse".
 * Both halves are false for 1.1.5 — measured, agy rejects an unknown trailing
 * flag with "flags provided but not defined" and exit 2, and an invalid value
 * with exit 1, both before any model call. The ordering rule stays because it
 * is the house rule for every adapter, not because agy misbehaves.
 *
 * `parseResult` still requires the `AGY_RESULT:` marker (injected via
 * `injectContract`) and classifies a job `failed` without it regardless of
 * exit code — the general silent-misparse backstop for any harness that exits
 * clean without doing the work. See the Adapter port docs
 * (src/adapters/types.ts).
 *
 * MARKER-COLLISION LANDMINE: `injectContract` embeds the literal strings
 * `AGY_RESULT: DONE` / `AGY_RESULT: FAILED` into the prompt as instructions.
 * A harness that echoes those instructions back (verbose logging, a nested
 * agent restating context) before printing its real, final verdict makes
 * BOTH strings appear in stdout — the earlier one is the echoed instruction,
 * not the outcome. The contract (see `injectContract` below) defines the
 * marker as "the last line of output," so `parseResult` must scan for the
 * LAST marker-shaped line, not the first — otherwise an echoed `DONE`
 * example can mask a real, later `FAILED` verdict. `lastMarkerMatch`
 * (`_agy-shared.ts`) scans every match and keeps the final one for exactly
 * this reason.
 *
 * The argv-order guarantee and `lastMarkerMatch` live in `_agy-shared.ts`
 * (shared with `_agy-image.ts` and `_agy-vision.ts`) so the flag-order and marker-collision fixes
 * exist exactly once.
 */
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import * as agyImage from "./_agy-image.ts";
import * as agyVision from "./_agy-vision.ts";
import { AGY_EFFORT_LEVELS, agyQuotaError, agyQuotaSummary, buildAgyArgv, lastMarkerMatch, pushAgyEffortFlag, pushAgyOptionalStringFlag } from "./_agy-shared.ts";
import { DEFAULT_KIND } from "./types.ts";
import type { Capability, LimitsProbe, ModelsProbe, MultiAdapterModule, RunContext } from "./types.ts";
import type { AdapterResult, DispatchOpts, ModelInfo, UsageRecord, UsageSnapshot, UsageWindow } from "../types.ts";
import { parseAgyUsage, toUsageRecord } from "../exec/usage.ts";
import { resolveContainedPath, resolveMediaPaths, resolveOptionalAddDir, resolveReadOnly } from "../lib/path-barricade.ts";

export const name = "agy";

/** Verified against agy 1.5.14 (`agy --help`). */
export const effortLevels = AGY_EFFORT_LEVELS;
export const supportsReadOnly = true;
/** Shown by `list_adapters` beside `readOnly`, so a caller knows what readOnly agy can still do. */
export const readOnlyNote = "reads files by exact path only; no shell, writes, MCP or URL fetches";
/** Native multimodal inputs agy can inspect via `read_file` (including under `readOnly: true`). */
export const modalities = { image: true, pdf: true, audio: true, video: true } as const;

/**
 * Sessions (verified against agy 1.6.1, 2026-12-19): `--output-format json`
 * makes `--print` emit ONE JSON envelope on stdout,
 * `{"conversation_id","status","response",...}` (an unknown id also yields an
 * envelope, `status: "ERROR"` plus `error`, exit 1), and
 * `--conversation <id>` resumes that conversation (`num_turns` grew to 2).
 * agy has no fork flag and no way to choose a new conversation's id, so
 * `forkSession` and `sessionId` are refused rather than silently ignored.
 * Only the default kind takes part; `image`/`vision` stay stateless.
 */
export const supportsSessions = true;

/**
 * Permission rules denied under `readOnly` (agy 1.5.14, verified 2026-11-22).
 * Each is a `<namespace>(*)` rule in agy's permission syntax. Verified refused
 * (S7-S9): `command`, `write_file` (edit_file is checked as write_file), `mcp`,
 * and `unsandboxed` (run_workflow); subagents inherit the list. `read_url`,
 * `execute_url` and `download_url` are denied by rule but were not exercised.
 */
export const AGY_READ_ONLY_DENY = [
  "command(*)",
  "write_file(*)",
  "mcp(*)",
  "read_url(*)",
  "execute_url(*)",
  "download_url(*)",
  "unsandboxed(*)",
] as const;

/**
 * Constant `--settings` payload for readOnly runs. Deliberately carries no
 * `allow` key and is built from a fixed list: no caller input reaches it.
 */
export const AGY_READ_ONLY_SETTINGS = JSON.stringify({ permissions: { deny: [...AGY_READ_ONLY_DENY] } });

/**
 * Prepended to the prompt under readOnly so the model knows up front which
 * tools are refused and what to do instead. Ends with a blank line so the
 * original prompt (and its trailing marker contract) follows untouched.
 */
export const AGY_READ_ONLY_NOTICE =
  "READ-ONLY SESSION: this run cannot execute shell or terminal commands, write or edit files, " +
  "call MCP tools, or fetch URLs; any such call is refused with a permission error, so do not " +
  "attempt one. The only workspace tool that works is reading a file by its exact path; you cannot " +
  "list directories or search file contents. Work only from the file paths and content given in " +
  "this prompt. Answer directly in your response. If the task asks for a plan, write the plan in " +
  "your response; do not write plan files and do not wait for approval, because nobody can reply. " +
  "If the task cannot be done this way, say what is missing and end with AGY_RESULT: FAILED.\n\n";

/**
 * Marker line the harness must echo verbatim to confirm a real outcome.
 * Anchored to the WHOLE line (start-to-end, modulo surrounding whitespace) so
 * a marker mentioned mid-sentence doesn't collide; `g` so every occurrence in
 * stdout can be enumerated and the LAST one taken (see `lastMarkerMatch`).
 */
const RESULT_MARKER_RE = /^AGY_RESULT:\s*(DONE|FAILED)\s*$/gm;

function formatMediaNote(mediaPaths: readonly string[]): string {
  const lines = mediaPaths.map((p) => `- ${p}`).join("\n");
  return (
    "\n\nAttached media files (inspect natively via read_file using these exact absolute paths):\n" +
    lines
  );
}

interface ValidatedMediaEntry {
  readonly path: string;
  readonly parentDir: string;
}

/**
 * Validate media file paths via `resolveMediaPaths` and independently validate
 * each derived parent directory against the same containment and credential
 * restrictions before granting it via `--add-dir`.
 */
function resolveMediaEntries(
  raw: readonly string[] | undefined,
  cwd: string | undefined,
  key: "images" | "audio" | "video",
): ValidatedMediaEntry[] {
  const resolved = resolveMediaPaths(name, raw, cwd, key);
  if (!resolved || resolved.length === 0 || !raw) return [];
  const base = typeof cwd === "string" && cwd.length > 0 ? resolve(cwd) : process.cwd();
  return resolved.map((mediaPath, i) => {
    const rawItem = raw[i];
    const rawParent = dirname(mediaPath);
    let parentInput: string;
    if (rawItem !== undefined && isAbsolute(rawItem)) {
      parentInput = rawParent;
    } else {
      const rel = relative(base, rawParent);
      if (rel.length === 0) parentInput = ".";
      else parentInput = rel.startsWith("-") ? `.${sep}${rel}` : rel;
    }
    const parentDir = resolveContainedPath(name, parentInput, cwd, `opts.${key}[${i}] parent directory`);
    return { path: mediaPath, parentDir };
  });
}

/** Control characters a session id may never carry. */
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

/**
 * Validate the session opts and return the structured-output / session flags
 * for the default kind: always `--output-format json` (so `parseUsage` records
 * real token telemetry on ordinary stateless runs too), plus
 * `--conversation <id>` when resuming.
 */
function sessionFlags(opts: DispatchOpts): string[] {
  if (opts.forkSession !== undefined && opts.forkSession !== false) {
    throw new TypeError(`${name}: opts.forkSession is not supported (agy has no fork flag), got: ${JSON.stringify(opts.forkSession)}`);
  }
  if (opts.sessionId !== undefined) {
    throw new TypeError(
      `${name}: opts.sessionId is not supported (agy assigns conversation ids itself; use stateful: true and read vendorSessionId)`,
    );
  }
  if (opts.stateful !== undefined && typeof opts.stateful !== "boolean") {
    throw new TypeError(`${name}: opts.stateful must be a boolean if provided, got: ${JSON.stringify(opts.stateful)}`);
  }
  const resume = opts.resumeSessionId;
  if (resume !== undefined) {
    if (typeof resume !== "string" || resume.length === 0 || resume.startsWith("-") || CONTROL_CHARS_RE.test(resume)) {
      throw new TypeError(
        `${name}: opts.resumeSessionId must be a non-empty string with no leading "-" and no control characters, got: ${JSON.stringify(resume)}`,
      );
    }
    return ["--output-format", "json", "--conversation", resume];
  }
  return ["--output-format", "json"];
}

export function buildArgs(prompt: string, opts: DispatchOpts): string[] {
  const session = sessionFlags(opts);
  const readOnly = resolveReadOnly(name, opts, true);
  const addDir = resolveOptionalAddDir(name, opts);
  const mediaEntries = [
    ...resolveMediaEntries(opts.images, opts.cwd, "images"),
    ...resolveMediaEntries(opts.audio, opts.cwd, "audio"),
    ...resolveMediaEntries(opts.video, opts.cwd, "video"),
  ];
  const mediaPaths = mediaEntries.map((entry) => entry.path);

  const flags: string[] = [];
  pushAgyOptionalStringFlag(flags, opts, "model", "--model");
  pushAgyEffortFlag(flags, opts);

  const grantedDirs = new Set<string>();
  if (addDir !== undefined) {
    flags.push("--add-dir", addDir);
    grantedDirs.add(resolve(addDir));
  }
  for (const { parentDir } of mediaEntries) {
    const key = resolve(parentDir);
    if (!grantedDirs.has(key)) {
      grantedDirs.add(key);
      flags.push("--add-dir", parentDir);
    }
  }

  // SECURITY / headless posture (verified against agy 1.5.14, 2026-11-22):
  //   - Default (writable): `--sandbox --dangerously-skip-permissions`.
  //   - `readOnly: true`: `--sandbox --mode plan --settings <deny list>`.
  // Plan mode alone is NOT read-only. Headless plan mode honours the user's
  // global agy allow list (`command(*)`, `mcp(*)` ran shell and MCP calls), and
  // the OS sandbox still allows writes into temp directories. agy evaluates
  // rules Deny > Ask > Allow, so the deny list in AGY_READ_ONLY_SETTINGS beats
  // every allow rule; a refused call comes back to the model as a tool error
  // and the turn goes on. Verified refused: command, write_file (incl.
  // edit_file), mcp and unsandboxed (run_workflow), inherited by subagents.
  // We never add allow rules (they cannot keep a shell read-only) and never
  // pass `allow: []` (a refused call then ends the turn with no verdict).
  // Under readOnly the notice goes first so the marker contract stays the tail.
  // Structural flag order: `buildAgyArgv` always pushes `--print` and the
  // prompt last, in that order — nothing lands after the prompt.
  const modeFlags = readOnly
    ? ["--sandbox", "--mode", "plan", "--settings", AGY_READ_ONLY_SETTINGS]
    : ["--sandbox", "--dangerously-skip-permissions"];
  const mediaNote = mediaPaths.length > 0 ? formatMediaNote(mediaPaths) : "";
  const finalPrompt = (readOnly ? AGY_READ_ONLY_NOTICE + prompt : prompt) + mediaNote;
  return buildAgyArgv([...modeFlags, ...flags, ...session], finalPrompt, opts.noServer);
}

export function injectContract(prompt: string): string {
  return (
    `${prompt}\n\n` +
    "When you have completed the review/implementation above, end your response " +
    "with exactly one line, the last line of output, in one of these two exact forms:\n" +
    "AGY_RESULT: DONE\n" +
    "AGY_RESULT: FAILED\n" +
    "Do not include this line unless it reflects the true outcome."
  );
}

/** Collapse whitespace runs so a summary renders on one line (as `wait` does). */
const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();
/** Last `n` chars of the whitespace-collapsed text. */
const tail = (text: string, n: number): string => dropLoneLow(collapse(text).slice(-n)).trimStart();

/** agy's headless auto-deny diagnostic, e.g. `... required the "command" permission that headless mode cannot prompt for ...`. */
const AUTO_DENY_RE = /required the "([a-z_]{1,20})" permission that headless mode cannot prompt for/;
/**
 * Matches any stderr line containing "auto-denied": the loose test that a line is
 * an auto-deny diagnostic at all, even when AUTO_DENY_RE cannot read a permission
 * name from it (then the permission is reported as `unknown`).
 */
const AUTO_DENY_FALLBACK_RE = /\bauto-denied\b/;

/** Why a permission is refused under readOnly, for the auto-deny summary. */
function blockedClause(permission: string): string {
  if (permission === "command") return "shell commands are blocked there";
  if (permission === "write_file") return "file writes are blocked there";
  return "that tool is blocked there";
}

/**
 * Permission named by the LAST auto-deny line on stderr. That line alone
 * decides: if its name is overlong or outside [a-z_] the answer is `unknown`,
 * never an earlier line's permission. Undefined when stderr has no auto-deny line.
 */
function autoDeniedPermission(stderr: string): string | undefined {
  const lastLine = stderr.split("\n").findLast((line) => AUTO_DENY_FALLBACK_RE.test(line));
  if (lastLine === undefined) return undefined;
  return AUTO_DENY_RE.exec(lastLine)?.[1] ?? "unknown";
}

/** Drop a UTF-16 surrogate half left dangling at a cut edge, so a pair is never split. */
const dropLoneHigh = (t: string): string => (/[\ud800-\udbff]$/.test(t) ? t.slice(0, -1) : t);
const dropLoneLow = (t: string): string => (/^[\udc00-\udfff]/.test(t) ? t.slice(1) : t);

/**
 * Head + tail of the model's stated cause, whole when it fits in `max` chars.
 * The refusal usually opens the text and the request closes it, so a pure tail
 * would lose the reason. Each cut backs off to the nearest space when there is
 * one (otherwise it cuts mid-token) and never splits a surrogate pair.
 */
function excerpt(text: string, max = 270, head = 130, tailLen = 135): string {
  if (text.length <= max) return text;
  const headCut = dropLoneHigh(text.slice(0, head));
  const headPart = text[head] === " " ? headCut : headCut.replace(/\s*\S*$/, "") || headCut;
  const tailCut = dropLoneLow(text.slice(-tailLen));
  const tailPart = text[text.length - tailLen - 1] === " " ? tailCut : tailCut.replace(/^\S*\s*/, "") || tailCut;
  return `${headPart.trimEnd()} … ${tailPart.trimStart()}`;
}

/**
 * Stdout tail for the generic summary. Model-authored stdout may quote agy's
 * auto-deny message, and a summary must never read as an auto-deny diagnosis
 * when it is not one. So the check runs on the exact text that would be
 * emitted (the collapsed tail): a copy lowercased with every non a-z character
 * removed is searched for `autodenied` or `permission`, which is immune to
 * spacing, line wraps, markdown, casing and hyphen variants. On a hit the whole
 * tail is replaced by a fixed placeholder (the full text stays in `raw`). This
 * is a heuristic on the 70 emitted chars only; it can also omit an innocent
 * tail that mentions "permission".
 */
function safeStdoutTail(stdout: string, n: number): string {
  const out = tail(stdout, n);
  const letters = out.toLowerCase().replace(/[^a-z]/g, "");
  return letters.includes("autodenied") || letters.includes("permission")
    ? "(stdout tail omitted: it quotes agy's permission message; see raw)"
    : out;
}

/**
 * Failure summaries keep their cause inside the first 300 chars, which is all
 * `wait` renders. Two no-marker shapes: auto-deny and generic. With a marker:
 * non-zero exit is `failed`, a FAILED marker is `failed` with the model's
 * excerpt (the third cause-bearing shape), and DONE on exit 0 is `done`.
 */
export function parseResult(stdout: string, stderr: string, exitCode: number): AdapterResult {
  const envelope = parseSessionEnvelope(stdout);
  if (envelope === undefined) return parseText(stdout, stdout, stderr, exitCode);
  const result = parseText(envelope.response, stdout, stderr, exitCode, envelope.error);
  return {
    ...result,
    text: envelope.response,
    ...(envelope.conversationId === undefined ? {} : { vendorSessionId: envelope.conversationId }),
  };
}

interface SessionEnvelope {
  readonly conversationId: string | undefined;
  readonly response: string;
  /** agy's own error text on a `status: "ERROR"` envelope. */
  readonly error: string | undefined;
}

/**
 * Recognize agy's `--output-format json` envelope by shape alone (parseResult
 * gets no opts): stdout must be exactly one JSON object whose
 * `conversation_id`, `status` and `response` are all strings. Anything else is
 * a plain-text run and parses exactly as before. A conversation id that is
 * empty, flag-like or holds control characters is not reported, since it
 * could never be handed back to `--conversation`.
 */
function parseSessionEnvelope(stdout: string): SessionEnvelope | undefined {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const { conversation_id: id, status, response, error } = record;
  if (typeof id !== "string" || typeof status !== "string" || typeof response !== "string") return undefined;
  const usableId = id.length > 0 && !id.startsWith("-") && !CONTROL_CHARS_RE.test(id) ? id : undefined;
  const errorText =
    status.toUpperCase() === "ERROR" ? (typeof error === "string" && error.trim() ? error : `agy reported status ${status}`) : undefined;
  return { conversationId: usableId, response, error: errorText };
}

/**
 * Classify one run from the model's text (`stdout` for a plain run, the
 * envelope's `response` for a session run). `raw` is always the full stdout.
 * `envelopeError` is set when a JSON envelope reported `status: "ERROR"`.
 */
function parseText(text: string, raw: string, stderr: string, exitCode: number, envelopeError?: string): AdapterResult {
  const stdout = text;
  const match = lastMarkerMatch(RESULT_MARKER_RE, stdout);
  const failed = (summary: string): AdapterResult => ({ status: "failed", summary, artifacts: [], raw });
  if (envelopeError !== undefined && !match) {
    const quota = agyQuotaError(stdout, stderr, exitCode);
    if (quota) return failed(agyQuotaSummary("agy", quota));
    return failed(`agy: session run failed (exit ${exitCode}): ${tail(envelopeError, 200)}`);
  }
  if (!match) {
    const quota = agyQuotaError(stdout, stderr, exitCode);
    if (quota) return failed(agyQuotaSummary("agy", quota));
    // stderr only: a model may quote the auto-deny sentence in stdout.
    const permission = autoDeniedPermission(stderr);
    if (permission !== undefined) {
      return failed(
        `agy: stopped with no verdict: it auto-denied a tool needing the "${permission}" permission (headless mode cannot prompt). ` +
          `If this job ran readOnly, ${blockedClause(permission)}. ` +
          "Name the exact files to read, or paste the diff or command output, into the prompt. (missing AGY_RESULT marker)",
      );
    }
    const err = tail(stderr, 130);
    const out = safeStdoutTail(stdout, 70);
    return failed(
      `agy: missing AGY_RESULT marker (exit ${exitCode})` +
        (err ? `: ${err}` : "") +
        ". If this job ran readOnly, name the exact files, or paste the diff or command output, into the prompt." +
        (out ? ` stdout: ${out}` : ""),
    );
  }
  if (exitCode !== 0) return failed(`agy: exited with code ${exitCode}`);
  if (envelopeError !== undefined) return failed(`agy: session run failed: ${tail(envelopeError, 200)}`);
  if (match[1] === "FAILED") {
    const cause = excerpt(collapse(stdout.slice(0, match.index)));
    return failed(cause ? `agy: reported FAILED: ${cause}` : "agy: reported FAILED");
  }
  return { status: "done", summary: stdout.trim(), artifacts: [], raw };
}

/**
 * Live model-catalog probe via `agy models`. Pure data; executed by
 * `src/lib/models.ts`. Verified against agy 1.5.14.
 */
export const readModels: ModelsProbe = {
  transport: "cli-stdout",
  binary: "agy",
  args: ["models"],
};

/**
 * Parse `agy models` stdout (`<id>   <Display Name>` per line, stripping any
 * leading `\r`-delimited spinner frames). Tolerant: skips non-matching lines.
 */
export function parseModels(raw: unknown): ModelInfo[] {
  if (typeof raw !== "string") return [];
  const out: ModelInfo[] = [];
  for (const rawLine of raw.split("\n")) {
    // Strip trailing \r (CRLF) before splitting on spinner \r frames so the
    // final segment is never empty on CRLF input.
    const segment = rawLine.replace(/\r+$/, "").split("\r").at(-1)?.trim() ?? "";
    if (!segment) continue;
    const match = /^([a-z0-9][a-z0-9._-]+)(?:\t|\s{2,})(.+)$/.exec(segment);
    if (!match) continue;
    const id = match[1]!;
    const displayName = match[2]!.trim();
    out.push({ id, displayName, effortLevels: [...effortLevels] });
  }
  return out;
}

/**
 * Account-limits probe via `agy usage`. Pure data; executed by
 * `src/lib/limits.ts`. Verified against agy 1.6.1 (2026-12-19): no model call,
 * exit 0, and over a pipe (how `runCliStdout` runs it) it prints tab-separated
 * rows with ISO-8601 UTC resets.
 */
export const readLimits: LimitsProbe = {
  transport: "cli-stdout",
  binary: "agy",
  args: ["usage"],
};

/**
 * `agy usage` row label -> normalized window. "Claude and GPT models" is agy's
 * third-party pool (the same pool `agyQuotaError` calls "third-party").
 */
const AGY_LIMIT_WINDOWS: ReadonlyArray<{ pool: RegExp; period: RegExp; name: string; windowMinutes: number }> = [
  { pool: /^gemini\b/i, period: /^weekly\b/i, name: "gemini-weekly", windowMinutes: 10080 },
  { pool: /^gemini\b/i, period: /^five\s+hour\b/i, name: "gemini-5h", windowMinutes: 300 },
  { pool: /^claude\b/i, period: /^weekly\b/i, name: "third-party-weekly", windowMinutes: 10080 },
  { pool: /^claude\b/i, period: /^five\s+hour\b/i, name: "third-party-5h", windowMinutes: 300 },
];

/**
 * One `agy usage` row: `<pool>  <period> Limit Remaining  <n>%  [reset]`,
 * columns split by a tab (piped) or 2+ spaces (TTY).
 */
const AGY_USAGE_ROW_RE = /^(.+?)(?:\t|\s{2,})\s*(.+?\s+Limit\s+Remaining)(?:\t|\s{2,})\s*(\d{1,3}(?:\.\d+)?)%(?:\s+(.*))?$/i;

/** ANSI CSI / OSC escape sequences (agy's TTY output carries `ESC[K` after its spinner). */
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

/**
 * Fixed abbreviation -> UTC offset (minutes) for the TTY form's local-time
 * resets. Never the machine's local zone, so parsing stays pure. Verified:
 * agy printed `2026-12-26 18:44 CST` for `2026-12-27T00:44:47Z`, so CST is
 * US Central (-6), not China Standard Time. An unknown abbreviation leaves
 * `resetsAt` null rather than guessing.
 */
const TZ_OFFSET_MINUTES: Readonly<Record<string, number>> = {
  UTC: 0,
  GMT: 0,
  Z: 0,
  EST: -300,
  EDT: -240,
  CST: -360,
  CDT: -300,
  MST: -420,
  MDT: -360,
  PST: -480,
  PDT: -420,
  AKST: -540,
  AKDT: -480,
  HST: -600,
};

/**
 * Reset cell -> epoch seconds. Accepts the piped ISO-8601 form
 * (`2026-12-27T00:44:47Z`, or with a numeric offset) and the TTY form
 * (`2026-12-26 18:44 CST`, or `+HH:MM`/`+HHMM`). Anything else is null.
 */
export function parseAgyResetEpoch(text: string | undefined): number | null {
  const cell = text?.trim();
  if (!cell) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[A-Za-z]{1,5}|[+-]\d{2}:?\d{2})$/.exec(cell);
  if (!m) return null;
  const [year, month, day, hour, minute] = [m[1], m[2], m[3], m[4], m[5]].map((v) => Number.parseInt(v ?? "", 10));
  const second = m[6] ? Number.parseInt(m[6], 10) : 0;
  if (year === undefined || month === undefined || day === undefined || hour === undefined || minute === undefined) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const zone = m[7] ?? "";
  let offset: number | undefined;
  const numeric = /^([+-])(\d{2}):?(\d{2})$/.exec(zone);
  if (numeric) {
    const hh = Number.parseInt(numeric[2] ?? "", 10);
    const mm = Number.parseInt(numeric[3] ?? "", 10);
    if (hh > 14 || mm > 59) return null;
    offset = (numeric[1] === "-" ? -1 : 1) * (hh * 60 + mm);
  } else {
    offset = TZ_OFFSET_MINUTES[zone.toUpperCase()];
  }
  if (offset === undefined) return null;
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  // Reject a calendar overflow such as Feb 31 (Date.UTC would roll it into March).
  if (new Date(utcMs).getUTCDate() !== day) return null;
  return Math.floor((utcMs - offset * 60_000) / 1000);
}

/**
 * Pure parser for `agy usage` stdout (agy 1.6.1). Strips ANSI escapes and
 * `\r`-delimited spinner frames, then reads each recognized row. "Remaining"
 * is inverted to `usedPercent = 100 - remaining`. A row with a missing or
 * out-of-range percentage, or an unknown pool/period, is dropped (never
 * reported as 0% used); unrecognized input yields no windows. Never throws.
 */
export function parseLimits(raw: unknown): Omit<UsageSnapshot, "adapter" | "fetchedAt"> {
  const windows: UsageWindow[] = [];
  if (typeof raw === "string") {
    const seen = new Set<string>();
    for (const rawLine of raw.replace(ANSI_RE, "").split("\n")) {
      const line = rawLine.replace(/\r+$/, "").split("\r").at(-1)?.trim() ?? "";
      const row = AGY_USAGE_ROW_RE.exec(line);
      if (!row) continue;
      const pool = (row[1] ?? "").trim();
      const period = (row[2] ?? "").trim();
      const remaining = Number.parseFloat(row[3] ?? "");
      if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) continue;
      const spec = AGY_LIMIT_WINDOWS.find((w) => w.pool.test(pool) && w.period.test(period));
      if (!spec || seen.has(spec.name)) continue;
      seen.add(spec.name);
      windows.push({
        name: spec.name,
        usedPercent: Math.round((100 - remaining) * 1000) / 1000,
        windowMinutes: spec.windowMinutes,
        resetsAt: parseAgyResetEpoch(row[4]),
      });
    }
  }
  const exhausted = windows.find((w) => w.usedPercent >= 100);
  return {
    plan: null,
    windows,
    credits: null,
    limitReached: exhausted ? exhausted.name : null,
    individualLimit: null,
    spendControlReached: null,
    resetCredits: null,
  };
}

/**
 * Everything agy can be asked for, under ONE adapter name.
 *
 * These used to be three separate adapters — `agy`, `agy-image`, `agy-vision` —
 * which meant a caller had to know that "generate a picture with agy" was
 * spelled as a different harness. That is an internal file-layout detail, not
 * something the caller should carry. Same binary, same auth, same account: one
 * name, three kinds.
 *
 * The implementations still live in their own modules (`_agy-image.ts`,
 * `_agy-vision.ts`) — each is a few hundred lines of path barricades and
 * contract parsing, and the leading `_` keeps discovery from loading them as
 * adapters in their own right. Splitting the FILES was never the problem;
 * splitting the NAMES was.
 */
export function parseUsage(stdout: string, _stderr: string, ctx?: RunContext): UsageRecord | null {
  const model = typeof ctx?.opts.model === "string" && ctx.opts.model.length > 0 ? ctx.opts.model : undefined;
  return toUsageRecord(parseAgyUsage(stdout, model ? { model } : undefined));
}

export const capabilities: Record<string, Capability> = {
  // Only the default kind reads `opts.images`/`audio`/`video` (formatMediaNote).
  // `image` generates a picture and `vision` fuses its own frame set; neither
  // consumes attachments, so neither declares modalities and dispatch refuses
  // media sent to them instead of letting them silently drop it.
  [DEFAULT_KIND]: { buildArgs, injectContract, parseResult, parseUsage, modalities },
  image: { buildArgs: agyImage.buildArgs, injectContract: agyImage.injectContract, parseResult: agyImage.parseResult },
  vision: {
    buildArgs: agyVision.buildArgs,
    injectContract: agyVision.injectContract,
    parseResult: agyVision.parseResult,
  },
};

/** Review/implement is what `agy` means with no `kind` — the other two are opt-in. */
export const defaultKind = DEFAULT_KIND;

// Compile-time-only proof that this module's exports satisfy the multi-
// capability port shape — discoverAdapters duck-types at runtime, so this is
export const envAllowlist: readonly string[] = ["AGY_*", "ANTIGRAVITY_*", "GEMINI_*", "GOOGLE_*"];

const _check: MultiAdapterModule = {
  name,
  capabilities,
  defaultKind,
  effortLevels,
  supportsReadOnly,
  readOnlyNote,
  modalities,
  envAllowlist,
  readModels,
  parseModels,
  readLimits,
  parseLimits,
  supportsSessions,
};
void _check;
