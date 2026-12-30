/**
 * grok adapter. The `default` kind (text) runs the xAI Grok Build CLI; the media
 * kinds call xAI's media API directly and live in `_grok-media.ts`.
 *
 * The CLI kind was verified against `grok --help`
 * (Grok 0.2.93): the non-interactive one-shot form is `grok -p/--single
 * "<prompt>"`, with the answer on stdout in the default (text) output format.
 * Auth: XAI_API_KEY in the environment, the only key that logs the CLI in
 * (never handled here — the JobStore passes process.env through).
 *
 * Always emits `--always-approve` so the agent can act headlessly, which means
 * it may modify the tree it is dispatched into. Whether that is safe right now
 * — and whether two jobs may share one tree — is the CALLER's decision, not
 * this adapter's. No `danger-full-access`/full-access knob is ever emitted.
 *
 * Model selection: `opts.model` (e.g. "grok-4.5") is passed through as
 * `-m <model>`. Omitting it keeps the CLI's default model
 * (grok-4.20-*-non-reasoning today). Available ids come from `grok models`.
 */
import type { AdapterModalities, AdapterResult, DispatchOpts, ModelInfo } from "../types.ts";
import { DEFAULT_KIND } from "./types.ts";
import type { Capability, ModelsProbe, MultiAdapterModule, RunContext } from "./types.ts";
import { injectReviewContract, parseReviewResult } from "../lib/review-contract.ts";
import { resolveOptionalAddDir, resolveReadOnly } from "../lib/path-barricade.ts";
import { image, video } from "./_grok-media.ts";

export const name = "grok";
export const supportsReadOnly = true;
export const readOnlyNote = "temp dirs and the grok home folder stay writable";

export function buildArgs(prompt: string, opts: DispatchOpts): string[] {
  const readOnly = resolveReadOnly(name, opts, true);
  const addDir = resolveOptionalAddDir(name, opts);
  // All flags precede `-p` so the prompt stays the LAST argv element (a flag
  // placed after the prompt is absorbed as prompt text).
  // Plan mode alone does not stop a shell write (measured: `touch` succeeded); the sandbox does.
  const argv = readOnly
    ? ["grok", "--sandbox", "read-only", "--permission-mode", "plan"]
    : ["grok"];
  const { model } = opts;
  if (model !== undefined) {
    if (typeof model !== "string" || model.length === 0) {
      throw new TypeError(`grok: opts.model must be a non-empty string if provided, got ${typeof model}`);
    }
    argv.push("-m", model);
  }
  if (addDir !== undefined) argv.push("--add-dir", addDir);
  argv.push("-p", prompt);
  return argv;
}

/**
 * NOT wired, deliberately: `opts.effort`.
 *
 * grok 0.2.93 does expose `--reasoning-effort` (alias `--effort`), so this
 * looks like an easy passthrough. It is not: grok does NOT validate the value.
 * Measured — `grok --reasoning-effort definitely-not-valid -p "x"` is accepted
 * and the turn runs anyway. Forwarding a value grok may silently ignore would
 * make the opt LOOK honored while changing nothing, which is worse than not
 * forwarding it. Wire this only once grok's accepted value set is actually
 * known, not inferred from the flag's existence.
 */

export const injectContract = injectReviewContract;

export function parseResult(stdout: string, stderr: string, exitCode: number, ctx?: RunContext): AdapterResult {
  return parseReviewResult(name, stdout, exitCode, stderr, ctx);
}

/**
 * Live model-catalog probe via `grok models`. Verified against grok 1.0.77. It
 * also lists the `grok-imagine-*` models, which only the media kinds take.
 */
export const readModels: ModelsProbe = {
  transport: "cli-stdout",
  binary: "grok",
  args: ["models"],
};

/**
 * Parse `grok models` stdout (`* <id> (default)` and `- <id>` lines).
 * Tolerant: skips headers and blank lines.
 */
export function parseModels(raw: unknown): ModelInfo[] {
  if (typeof raw !== "string") return [];
  const out: ModelInfo[] = [];
  for (const line of raw.split("\n")) {
    const match = /^\s*([*-])\s+([a-z0-9][a-z0-9._/-]*)(?:\s+\(([^)]+)\))?\s*$/i.exec(line);
    if (!match) continue;
    const isDefault = match[1] === "*" || match[3]?.toLowerCase() === "default";
    out.push({ id: match[2]!, ...(isDefault ? { isDefault: true } : {}) });
  }
  return out;
}

export const capabilities: Record<string, Capability> = {
  [DEFAULT_KIND]: { buildArgs, injectContract, parseResult },
  image,
  video,
};

/** Review / second opinion is what `grok` means with no `kind`. */
export const defaultKind = DEFAULT_KIND;

export const envAllowlist: readonly string[] = ["XAI_*", "GROK_*"];

/** Union over the kinds. The text kind declares none: the CLI has no flag to attach a file. */
export const modalities: AdapterModalities = { image: true, video: true };

/** A priced kind turns automatic probing off for the whole harness (`discover.ts`); said here so the file does not mislead. */
export const probeable = false;

const _check: MultiAdapterModule = {
  name,
  capabilities,
  defaultKind,
  supportsReadOnly,
  readOnlyNote,
  envAllowlist,
  readModels,
  parseModels,
  modalities,
  probeable,
};
void _check;
