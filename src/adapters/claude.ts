/**
 * claude adapter — Anthropic Claude Code CLI (`claude -p <prompt>`).
 * Verified against Claude Code 2.1.330 (`claude --help` and live `-p` runs).
 *
 * Non-interactive posture:
 *   - Default (writable): `--dangerously-skip-permissions` so headless jobs
 *     never hang waiting on a TTY permission prompt.
 *   - `opts.readOnly: true`: `--permission-mode plan` (structurally non-writing;
 *     `--dangerously-skip-permissions` is NOT emitted).
 *   - Stateless calls emit `--no-session-persistence` so one-shot sdd jobs do not
 *     clutter the user's `/resume` session list.
 *
 * Effort allowlist (verified against Claude Code 2.1.330):
 *   `low | medium | high | xhigh | max`.
 *   CRITICAL: the `claude` CLI prints a warning and SILENTLY IGNORES an unknown
 *   `--effort` value instead of exiting non-zero — so validating `opts.effort`
 *   here and throwing `TypeError` on invalid values is load-bearing.
 *
 * Output contract: joins the shared review contract (`VERDICT:` + `## Findings`,
 * `src/lib/review-contract.ts`) so `claude` drops directly into ensemble reviews
 * alongside `codex`, `grok`, `kimi`, `qwen`, and `mistral`.
 *
 * Account limits (`readLimits` / `parseLimits`):
 *   Runs `claude -p "/usage" --no-session-persistence --output-format text`
 *   (zero tokens, no model call) via `limits.ts`'s `"cli-stdout"` transport and
 *   parses weekly usage meters (`all models`, `Fable`, etc.) and, when present,
 *   the 5h `Current session` meter into UsageSnapshot.
 */
import { dirname, resolve } from "node:path";
import type { AdapterResult, DispatchOpts, ModelInfo, UsageRecord, UsageSnapshot, UsageWindow } from "../types.ts";
import type { FlatAdapterModule, LimitsProbe, RunContext } from "./types.ts";
import { parseClaudeUsage, toUsageRecord } from "../exec/usage.ts";
import { detectClaudeEnvelopeDenial, formatDenialSummary, scrubBypassHints } from "../lib/denial.ts";
import { classifyFailure } from "../lib/error-classify.ts";
import { resolveMediaPaths, resolveOptionalAddDir } from "../lib/path-barricade.ts";
import { injectReviewContract, parseReviewResult } from "../lib/review-contract.ts";

export const name = "claude";

/** Verified against Claude Code 2.1.352 (`--effort` help & live validation). */
export const effortLevels = ["low", "medium", "high", "xhigh", "max"] as const;
const CLAUDE_EFFORT_LEVELS: ReadonlySet<string> = new Set(effortLevels);

export const supportsSessions = true;
export const modalities = { image: true, pdf: true } as const;

/**
 * Curated CLI aliases documented by `claude --help` (`--model`). Full model IDs
 * (e.g. `claude-opus-5-5`, `claude-fable-5-2`) are also accepted directly via
 * `opts.model`.
 */
export const models: readonly ModelInfo[] = [
  { id: "opus", displayName: "Claude Opus 5.5 (latest alias)", effortLevels: [...effortLevels] },
  { id: "sonnet", displayName: "Claude Sonnet 5.5 (latest alias)", effortLevels: [...effortLevels] },
  { id: "fable", displayName: "Claude Fable 5.2 (latest alias)", effortLevels: [...effortLevels] },
  { id: "haiku", displayName: "Claude Haiku 5.5 (latest alias)", effortLevels: [...effortLevels] },
];

export function buildArgs(prompt: string, opts: DispatchOpts): string[] {
  for (const key of ["audio", "video"] as const) {
    const files = opts[key];
    if (files !== undefined && (!Array.isArray(files) || files.length > 0)) {
      throw new TypeError(`claude: opts.${key} unsupported. Claude Code has no native audio/video ingestion. Use agy or whisper.`);
    }
  }
  const images = resolveMediaPaths(name, opts.images, opts.cwd, "images") ?? [];
  const addDir = resolveOptionalAddDir(name, opts);

  const argv: string[] = ["claude"];
  if (opts.strictMcpConfig === true) {
    argv.push("--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}');
  }
  const { stateful, sessionId, resumeSessionId, forkSession } = opts;
  if (stateful === true || sessionId !== undefined || resumeSessionId !== undefined) {
    for (const key of ["sessionId", "resumeSessionId"] as const) {
      const id = opts[key];
      if (id !== undefined && (typeof id !== "string" || !id.trim() || /^-|\p{Cc}/u.test(id))) {
        throw new TypeError(`claude: opts.${key} must be a non-empty string without a leading '-' or control characters`);
      }
    }
    if (resumeSessionId !== undefined) {
      if (sessionId !== undefined && forkSession !== true) {
        throw new TypeError("claude: setting both sessionId and resumeSessionId requires forkSession");
      }
      argv.push("--resume", resumeSessionId);
      if (forkSession === true) argv.push("--fork-session");
    }
    if (sessionId !== undefined) argv.push("--session-id", sessionId);
  } else {
    argv.push("--no-session-persistence");
  }
  // Always request the JSON envelope so parseUsage records real token/cost
  // telemetry on ordinary (stateless) dispatches as well as stateful sessions.
  argv.push("--output-format", "json");

  const { model, effort } = opts;
  if (model !== undefined) {
    if (typeof model !== "string" || model.length === 0) {
      throw new TypeError(`claude: opts.model must be a non-empty string if provided, got ${typeof model}`);
    }
    argv.push("--model", model);
  }
  if (effort !== undefined) {
    if (typeof effort !== "string" || !CLAUDE_EFFORT_LEVELS.has(effort)) {
      throw new TypeError(
        `claude: opts.effort must be ${effortLevels.map((e) => `"${e}"`).join(" | ")} if provided, got: ${JSON.stringify(effort)}`,
      );
    }
    argv.push("--effort", effort);
  }
  const directories = new Set<string>();
  if (addDir !== undefined) directories.add(resolve(addDir));
  for (const image of images) directories.add(resolve(dirname(image)));
  for (const directory of directories) argv.push("--add-dir", directory);

  if (images.length > 0) {
    prompt += `\n\nAttached image file(s) to inspect:\n- ${images.join("\n- ")}`;
  }

  // Structural flag order: `-p` and prompt are ALWAYS last.
  argv.push("-p", prompt);
  return argv;
}

export const injectContract = injectReviewContract;

export function parseResult(stdout: string, stderr: string, exitCode: number, ctx?: RunContext): AdapterResult {
  function parseText(text: string): AdapterResult {
    if (ctx?.opts.contract === "none" && exitCode === 0) {
      return { status: "done", summary: text.trim(), artifacts: [], raw: text };
    }
    return parseReviewResult(name, text, exitCode, stderr, ctx);
  }

  if (stdout.trimStart().startsWith("{")) {
    let envelope: unknown;
    try {
      envelope = JSON.parse(stdout);
    } catch {
      // Plain-text reviews may start with a JSON example.
      return parseText(stdout);
    }
    if (
      envelope !== null && typeof envelope === "object" &&
      "session_id" in envelope && typeof envelope.session_id === "string" &&
      "result" in envelope && typeof envelope.result === "string" &&
      "is_error" in envelope && typeof envelope.is_error === "boolean"
    ) {
      const review = parseText(envelope.result);
      if (envelope.is_error && exitCode === 0) {
        review.status = "failed";
        review.summary = scrubBypassHints(envelope.result.trim()) || "claude reported an error";
      }
      if (review.status !== "done") {
        const failureCode = classifyFailure(review.summary, stderr);
        if (failureCode !== "quota" && failureCode !== "rate_limit") {
          const denied = detectClaudeEnvelopeDenial(envelope as Record<string, unknown>);
          if (denied !== undefined) {
            review.summary = formatDenialSummary(name, denied, ctx);
          }
        }
      }
      return { ...review, raw: stdout, text: envelope.result, vendorSessionId: envelope.session_id };
    }
  }
  return parseText(stdout);
}

export function parseUsage(stdout: string, _stderr: string, ctx?: RunContext): UsageRecord | null {
  const model = typeof ctx?.opts.model === "string" && ctx.opts.model.length > 0 ? ctx.opts.model : undefined;
  return toUsageRecord(parseClaudeUsage(stdout, model ? { model } : undefined));
}

export const readLimits: LimitsProbe = {
  transport: "cli-stdout",
  binary: "claude",
  args: ["-p", "/usage", "--no-session-persistence", "--output-format", "text"],
};

const USAGE_LINE_RE =
  /Current\s+week\s*\(([^)]+)\):\s*(\d+(?:\.\d+)?)%\s*used(?:[^\r\n]*?·\s*resets\s+([^\r\n]+))?/gi;
/**
 * 5h session meter. Not present in Claude Code's `-p /usage` text as of
 * 2026-12-21 (verified live: weekly lines only), so this is deliberately
 * tolerant and LINE-ANCHORED: the same output carries `· 105 sessions` chips,
 * which a loose "session" match would misread.
 */
const SESSION_LINE_RE =
  /^[ \t]*Current\s+(?:session|5h(?:\s+session)?)(?:\s*\([^)]*\))?:\s*(\d+(?:\.\d+)?)%\s*used(?:[^\r\n]*?·\s*resets\s+([^\r\n]+))?/gim;
const RESET_DATE_RE =
  /([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:\s+at\s+(\d{1,2})(?::(\d{2}))?\s*([ap]m))?(?:\s*\(([^)]+)\))?/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Compute UTC offset in ms for an IANA timezone at a given UTC instant (or 0 if invalid). */
function tzOffsetMs(utcMs: number, timeZone: string): number | null {
  try {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const parts = Object.fromEntries(dtf.formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]));
    const asUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
    return asUtc - utcMs;
  } catch {
    return null;
  }
}

/** Convert a wall-clock date in an optional IANA timezone into UTC epoch ms. */
function zonedToUtcMs(
  year: number,
  monthIdx: number,
  day: number,
  hour: number,
  min: number,
  timeZone?: string,
): number {
  const guess = Date.UTC(year, monthIdx, day, hour, min, 0);
  if (!timeZone) return guess;
  const off1 = tzOffsetMs(guess, timeZone);
  if (off1 === null) return guess;
  // Refine once around DST boundaries.
  const refined = guess - off1;
  const off2 = tzOffsetMs(refined, timeZone);
  return off2 === null ? refined : guess - off2;
}

export function parseClaudeResetEpoch(text: string | undefined, nowMs: number = Date.now()): number | null {
  if (!text) return null;
  const m = RESET_DATE_RE.exec(text);
  if (!m) return null;
  const monthIdx = MONTHS.indexOf(m[1]!.toLowerCase());
  if (monthIdx < 0) return null;
  const day = Number.parseInt(m[2]!, 10);
  const rawHour = m[3] ? Number.parseInt(m[3], 10) : 0;
  const min = m[4] ? Number.parseInt(m[4], 10) : 0;
  const ampm = m[5]?.toLowerCase();
  const timeZone = m[6]?.trim();
  const hour = ampm ? (rawHour % 12) + (ampm === "pm" ? 12 : 0) : rawHour;
  if (!Number.isFinite(day) || day < 1 || day > 31 || hour > 23 || min > 59) return null;

  // Evaluate candidate in year-1, year, year+1 and pick the closest one not >30d in the past,
  // avoiding Dec 31 / Jan 1 UTC vs local timezone year-boundary drift.
  const baseYear = new Date(nowMs).getUTCFullYear();
  let best: number | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const y of [baseYear - 1, baseYear, baseYear + 1]) {
    const candidate = zonedToUtcMs(y, monthIdx, day, hour, min, timeZone);
    if (!Number.isFinite(candidate)) continue;
    if (nowMs - candidate > 30 * 86_400_000) continue;
    const dist = Math.abs(candidate - nowMs);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best !== null ? Math.floor(best / 1000) : null;
}

/** The Fable weekly meter, absent from the report of a plan that does not include Fable. */
const FABLE_WINDOW = "weekly-fable";
/** Start of the advisory block below the meters; free text there (skill names, tips) is not a meter. */
const CONTRIBUTION_HEADER_RE = /^[ \t]*What's contributing to your usage/im;
/** A line that reads like a meter, whether or not this parser can quantify it. */
const METER_LIKE_RE = /%\s*used|^[ \t]*Current\s/i;
/** Model-specific weekly meters known NOT to be Fable's (e.g. `Sonnet only`). */
const OTHER_MODEL_WINDOW_RE = /^weekly-(?:opus|sonnet|haiku)(?:-|$)/;

/**
 * True only when the report POSITIVELY shows there is no Fable meter: the
 * all-models weekly meter was read (so the format is understood), every
 * meter-like line became a window, every window is one we can name, and no
 * line of the meter block mentions Fable. A renamed (`Fable 5.2`), unquantified
 * (`Fable: unlimited`) or unrecognized line fails this, so it is never mistaken
 * for a missing meter.
 */
function fableMeterConfirmedAbsent(raw: string, windows: readonly UsageWindow[], parsedAt: ReadonlySet<number>): boolean {
  if (!windows.some((w) => w.name === "weekly")) return false;
  if (!windows.every((w) => w.name === "weekly" || w.name === "5h" || OTHER_MODEL_WINDOW_RE.test(w.name))) return false;
  const header = CONTRIBUTION_HEADER_RE.exec(raw);
  const meterBlock = header ? raw.slice(0, header.index) : raw;
  let offset = 0;
  for (const line of meterBlock.split("\n")) {
    const start = offset;
    offset += line.length + 1;
    const mentionsFable = /fable/i.test(line);
    if (!mentionsFable && !METER_LIKE_RE.test(line)) continue;
    let parsed = false;
    for (let i = start; i < start + line.length; i++) {
      if (parsedAt.has(i)) { parsed = true; break; }
    }
    // A Fable mention never counts as parsed here: a parsed Fable meter is a
    // `fable` window and was already ruled out above.
    if (mentionsFable || !parsed) return false;
  }
  return true;
}

function windowNameForLabel(label: string): string {
  const norm = label.trim().toLowerCase();
  if (norm === "all models" || norm === "all") return "weekly";
  const slug = norm.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return slug ? `weekly-${slug}` : "weekly";
}

/**
 * Pure parser for `claude -p "/usage"` stdout. Tolerates extra chips like
 * `· day 4 of 7 ·` between `% used` and `resets ...`, and degrades cleanly on
 * unrecognized or empty output without throwing.
 */
export function parseLimits(raw: unknown): Omit<UsageSnapshot, "adapter" | "fetchedAt"> {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return {
      plan: null,
      windows: [],
      credits: null,
      limitReached: null,
      individualLimit: null,
      spendControlReached: null,
      resetCredits: null,
    };
  }

  const windows: UsageWindow[] = [];
  const seen = new Set<string>();
  /** Offsets of the matches that became windows (which report lines were understood). */
  const parsedAt = new Set<number>();
  const re = new RegExp(USAGE_LINE_RE.source, USAGE_LINE_RE.flags);
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    const label = match[1] ?? "";
    const pct = Number.parseFloat(match[2] ?? "");
    if (!Number.isFinite(pct) || pct < 0) continue;
    const wName = windowNameForLabel(label);
    if (seen.has(wName)) continue;
    seen.add(wName);
    parsedAt.add(match.index);
    windows.push({
      name: wName,
      usedPercent: pct,
      windowMinutes: 10080,
      resetsAt: parseClaudeResetEpoch(match[3]?.trim()),
    });
  }

  // Appended after the weekly windows so index-based readers keep their order.
  const sessionRe = new RegExp(SESSION_LINE_RE.source, SESSION_LINE_RE.flags);
  while ((match = sessionRe.exec(raw)) !== null) {
    const pct = Number.parseFloat(match[1] ?? "");
    if (!Number.isFinite(pct) || pct < 0 || seen.has("5h")) continue;
    seen.add("5h");
    // The line-anchored match may start at the line's indentation; that is still inside the line.
    parsedAt.add(match.index);
    // A time-only reset ("resets 3pm") has no date to anchor; it stays null.
    windows.push({ name: "5h", usedPercent: pct, windowMinutes: 300, resetsAt: parseClaudeResetEpoch(match[2]?.trim()) });
  }

  const plan = /using your subscription/i.test(raw) ? "subscription" : null;
  const primary = windows.find((w) => w.name === "weekly");
  const session = windows.find((w) => w.name === "5h");
  const limitReached = primary && primary.usedPercent >= 100
    ? "weekly"
    : session && session.usedPercent >= 100 ? "5h" : null;
  return {
    plan,
    windows,
    credits: null,
    limitReached,
    individualLimit: null,
    spendControlReached: null,
    resetCredits: null,
    ...(fableMeterConfirmedAbsent(raw, windows, parsedAt) && { confirmedAbsent: [FABLE_WINDOW] }),
  };
}

export const envAllowlist: readonly string[] = [
  "ANTHROPIC_*",
  "CLAUDE_*",
  "AWS_*",
  "CLOUD_ML_REGION",
  "VERTEX_REGION_*",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "API_TIMEOUT_MS",
  "MAX_THINKING_TOKENS",
  "DISABLE_TELEMETRY",
];

const _check: FlatAdapterModule = {
  name,
  effortLevels,
  supportsSessions,
  modalities,
  models,
  readLimits,
  parseLimits,
  envAllowlist,
  buildArgs,
  injectContract,
  parseResult,
  parseUsage,
};
void _check;
