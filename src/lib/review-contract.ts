/**
 * Shared output contract for the "second-opinion / review" adapters (grok,
 * qwen, kimi, mistral). Review is the job they are ASKED to do, not a limit on
 * what they can do — each runs headlessly permissive and may edit the tree it
 * is given. These CLIs differ only in their binary and one-shot flag; the
 * contract they must satisfy — a `VERDICT:` line plus a `## Findings` section —
 * is identical, so it lives here rather than being copy-pasted four times. Mirrors the codex adapter's contract exactly (codex
 * predates this helper and keeps its own inline copy).
 *
 * Kept in src/lib/ (NOT src/adapters/) on purpose: the adapter directory scan
 * (discover.ts) would otherwise try to load this as an adapter, fail the port
 * validation, and log a spurious warning on every startup.
 */
import type { AdapterResult } from "../types.ts";

const CONTRACT_SUFFIX =
  '\n\nWhen you are done, end your final answer with a line starting exactly with "VERDICT:" followed by a ' +
  'one-line verdict, then a "## Findings" section (write "## Findings\nNone." if there are none).';

// Tolerant of leading markdown (`**VERDICT:**`, `### VERDICT:`, `> VERDICT:`)
// using a bounded non-backtracking prefix to avoid ReDoS on lines of dashes.
const MARKDOWN_PREFIX = "[ \\t]*(?:[*_#>]{1,4}[ \\t]*)?";
const VERDICT_RE = new RegExp(`^${MARKDOWN_PREFIX}VERDICT:`, "im");
const FINDINGS_RE = new RegExp(`^${MARKDOWN_PREFIX}Findings\\b`, "im");

/** Append the review output-contract markers to a caller's prompt. */
export function injectReviewContract(prompt: string): string {
  return `${prompt}${CONTRACT_SUFFIX}`;
}

/**
 * Validate a finished review CLI's stdout against the contract. A non-zero exit
 * or a missing `VERDICT:`/`## Findings` marker yields `failed` — the same
 * silent-misparse backstop codex uses, so a harness that exits 0 without
 * actually producing a structured review is caught rather than trusted. `name`
 * is the adapter name, only used to phrase the failure summary.
 */
export function parseReviewResult(
  name: string,
  stdout: string,
  exitCode: number,
  stderr = "",
): AdapterResult {
  if (exitCode !== 0) {
    const tail = stderrTail(stderr);
    const detail = tail ? `: ${tail}` : "";
    return { status: "failed", summary: `${name} exited ${exitCode}${detail}`, artifacts: [], raw: stdout };
  }
  if (!VERDICT_RE.test(stdout) || !FINDINGS_RE.test(stdout)) {
    return {
      status: "failed",
      summary: `${name} output is missing the required contract marker(s) (VERDICT:/## Findings)`,
      artifacts: [],
      raw: stdout,
    };
  }
  return { status: "done", summary: stdout.trim(), artifacts: [], raw: stdout };
}

/** Scrub common bearer/API-key tokens from diagnostic output before surfacing via MCP. */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|xai-[A-Za-z0-9_-]{12,})\b/g, "[REDACTED]")
    .replace(/([?&](?:api_?key|key|token)=)[^&\s]+/gi, "$1[REDACTED]");
}

function stderrTail(stderr: string): string {
  const lines = stderr.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  const raw = lines.slice(-3).join(" | ");
  const sanitized = redactSecrets(raw);
  return sanitized.length > 300 ? `…${sanitized.slice(-300)}` : sanitized;
}
