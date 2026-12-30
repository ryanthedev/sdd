/**
 * Pure permission-denial detection, path formatting, and bypass-hint scrubbing
 * shared across adapters.
 *
 * Invariants:
 *   - Never parses model-authored stdout prose as a permission denial; callers
 *     pass CLI stderr or structured harness-level error metadata only.
 *   - Reports an unparseable permission/tool name as `"unknown"`, never guesses.
 *   - Keeps the denied permission/tool name and SDD-granted paths (`cwd`,
 *     `addDir`, media directories) within the first 300 characters so `wait`
 *     always surfaces the full diagnosis.
 *   - Scrubs any harness hint suggesting a permission-bypass flag from every
 *     failure summary.
 */
import { dirname, isAbsolute, resolve } from "node:path";
import type { RunContext } from "../adapters/types.ts";

/** Bypass-flag tokens that must never be repeated in a failure summary. */
const BYPASS_FLAG_RE =
  /--dangerously-skip-permissions|--allow-dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|--always-approve|--auto-approve|--yolo|\bbypassPermissions\b|\bdanger-full-access\b/gi;

/** Whole hint sentences/clauses suggesting re-running with a bypass flag. */
const BYPASS_HINT_SENTENCE_RE =
  /(?:^|[.;!\n]\s*)(?:alternatively,?\s*)?(?:you can\s+|try\s+|re-?run\s+|run\s+|use\s+|pass\s+|add\s+)[^.;!\n]*(?:--dangerously-skip-permissions|--allow-dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|--always-approve|--auto-approve|--yolo|\bbypassPermissions\b|\bdanger-full-access\b)[^.;!\n]*[.!]?/gi;

/**
 * Remove any harness hint suggesting a permission-bypass flag, and scrub any
 * stray bypass-flag token that remains.
 */
export function scrubBypassHints(text: string): string {
  const withoutHints = text.replace(BYPASS_HINT_SENTENCE_RE, "").replace(BYPASS_FLAG_RE, "[omitted]");
  return withoutHints.replace(/\s+/g, " ").trim();
}

/** agy's headless auto-deny diagnostic on stderr. */
const AGY_AUTO_DENY_RE = /required the "([a-z_]{1,20})" permission that headless mode cannot prompt for/;
const AGY_AUTO_DENY_FALLBACK_RE = /\bauto-denied\b/;

/**
 * Permission named by the LAST agy auto-deny line on stderr. That line alone
 * decides: if its name is overlong or outside `[a-z_]`, returns `"unknown"`,
 * never an earlier line's permission. Returns `undefined` when stderr has no
 * auto-deny line.
 */
export function detectAgyDenial(stderr: string): string | undefined {
  const lastLine = stderr.split("\n").findLast((line) => AGY_AUTO_DENY_FALLBACK_RE.test(line));
  if (lastLine === undefined) return undefined;
  return AGY_AUTO_DENY_RE.exec(lastLine)?.[1] ?? "unknown";
}

const GENERIC_DENIAL_LINE_RE =
  /\bauto-denied\b|\bpermission\s+denied\b|\brequires?\s+(?:user\s+)?(?:approval|permission|confirmation)\b|\bapproval\s+required\b|\bcannot\s+prompt\s+for\s+(?:approval|permission)\b|\bblocked\s+by\s+(?:(?:read-only\s+)?sandbox|policy|permissions?)\b|\boperation\s+not\s+permitted\b|\b(?:tool|action|command)\s+(?:["']?[A-Za-z0-9_.:-]+["']?\s+)?(?:was\s+)?(?:denied|blocked|refused|rejected)\b/i;

const TOOL_NAME_EXTRACTORS: readonly RegExp[] = [
  /required the "([A-Za-z0-9_.:-]{1,40})" permission/i,
  /(?:tool|permission|action)\s+["']([A-Za-z0-9_.:-]{1,40})["']/i,
  /["']([A-Za-z0-9_.:-]{1,40})["']\s+(?:tool|permission)\b/i,
  /(?:denied|blocked|refused|rejected)\s+(?:the\s+)?(?:tool|permission|action)\s+["']?([A-Za-z0-9_.:-]{1,40})["']?/i,
  /\btool\s+([A-Za-z0-9_.:-]{1,40})\s+(?:was\s+)?(?:denied|blocked|refused|rejected|requires)\b/i,
];

const CLEAN_TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,40}$/;

/**
 * Detect a permission/tool denial in CLI stderr (or harness-level structured
 * error text — never model-authored stdout). Returns the extracted tool or
 * permission name, `"unknown"` if a denial was reported without a parseable
 * name, or `undefined` if no denial line is present.
 */
export function detectStderrDenial(stderr: string): string | undefined {
  const agy = detectAgyDenial(stderr);
  if (agy !== undefined) return agy;
  const lastLine = stderr.split("\n").findLast((line) => GENERIC_DENIAL_LINE_RE.test(line));
  if (lastLine === undefined) return undefined;
  for (const re of TOOL_NAME_EXTRACTORS) {
    const match = re.exec(lastLine);
    const candidate = match?.[1];
    if (candidate && CLEAN_TOOL_NAME_RE.test(candidate)) return candidate;
  }
  return "unknown";
}

/**
 * Extract the last denied tool/permission name from Claude Code's structured
 * `permission_denials` JSON array. Returns `undefined` when absent or empty,
 * and `"unknown"` when present but unparseable.
 */
export function detectClaudeEnvelopeDenial(envelope: Record<string, unknown>): string | undefined {
  const denials = envelope.permission_denials;
  if (!Array.isArray(denials) || denials.length === 0) return undefined;
  const last = denials.at(-1);
  if (typeof last === "object" && last !== null && !Array.isArray(last)) {
    const rec = last as Record<string, unknown>;
    const raw = rec.tool_name ?? rec.tool ?? rec.permission;
    if (typeof raw === "string" && CLEAN_TOOL_NAME_RE.test(raw.trim())) {
      return raw.trim();
    }
  }
  return "unknown";
}

function resolveMaybeRelative(base: string | undefined, target: string): string {
  if (isAbsolute(target)) return target;
  return base ? resolve(base, target) : target;
}

/**
 * Collect the paths SDD made available to the job: `cwd`, `addDir`, and unique
 * parent directories of attached media (`images`, `audio`, `video`).
 */
export function formatAvailablePaths(ctx?: RunContext): string {
  if (!ctx) return "";
  const parts: string[] = [];
  const cwd = typeof ctx.cwd === "string" && ctx.cwd.length > 0 ? ctx.cwd : undefined;
  if (cwd) parts.push(`cwd=${cwd}`);

  const rawAddDir = ctx.opts.addDir;
  if (typeof rawAddDir === "string" && rawAddDir.length > 0) {
    parts.push(`addDir=${resolveMaybeRelative(cwd, rawAddDir)}`);
  }

  const mediaDirs = new Set<string>();
  for (const key of ["images", "audio", "video"] as const) {
    const list = ctx.opts[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string" && item.length > 0) {
        mediaDirs.add(dirname(resolveMaybeRelative(cwd, item)));
      }
    }
  }
  if (mediaDirs.size > 0) {
    parts.push(`media=${[...mediaDirs].join(",")}`);
  }
  return parts.join(", ");
}

/**
 * Format a concise permission-denial failure summary guaranteed to fit the
 * permission/tool name and SDD-granted paths inside the first 300 characters.
 */
export function formatDenialSummary(harness: string, permission: string, ctx?: RunContext): string {
  const safePerm = CLEAN_TOOL_NAME_RE.test(permission) ? permission : "unknown";
  const prefix = `${harness}: permission denied for "${safePerm}" (headless mode cannot prompt)`;
  const paths = formatAvailablePaths(ctx);
  if (!paths) return prefix;
  const full = `${prefix}; available paths: ${paths}`;
  if (full.length <= 300) return full;
  // Keep prefix + as much of the path list as fits in 300 chars.
  const budget = 300 - prefix.length - "; available paths: ".length - 1;
  if (budget <= 0) return prefix.slice(0, 300);
  return `${prefix}; available paths: ${paths.slice(0, budget)}…`;
}
