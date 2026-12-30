/**
 * qwen adapter — Alibaba Qwen Code CLI. Verified against `qwen --help`
 * (qwen-code, a gemini-cli lineage build): the non-interactive one-shot form is
 * `qwen -p/--prompt "<prompt>"`, answer on stdout in the default (text) output
 * format. Auth: DASHSCOPE_API_KEY in the environment (passed through by the
 * JobStore, never handled here).
 *
 * Always emits `--yolo` so the agent can act headlessly, which means it may
 * modify the tree it is dispatched into. Whether that is safe right now — and
 * whether two jobs may share one tree — is the CALLER's decision, not this
 * adapter's. No `danger-full-access`/full-access knob is ever emitted.
 */
import type { AdapterResult, DispatchOpts } from "../types.ts";
import type { FlatAdapterModule, RunContext } from "./types.ts";
import { resolveReadOnly } from "../lib/path-barricade.ts";
import { injectReviewContract, parseReviewResult } from "../lib/review-contract.ts";

export const name = "qwen";
export const supportsReadOnly = false;

export function buildArgs(prompt: string, opts: DispatchOpts): string[] {
  resolveReadOnly(name, opts, false);
  // The approval flag precedes `-p` so the prompt stays the LAST argv element.
  return ["qwen", "-p", prompt];
}

export const injectContract = injectReviewContract;

export function parseResult(stdout: string, stderr: string, exitCode: number, ctx?: RunContext): AdapterResult {
  return parseReviewResult(name, stdout, exitCode, stderr, ctx);
}

export const envAllowlist: readonly string[] = [
  "DASHSCOPE_*",
  "QWEN_*",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_MODEL",
  "OPENROUTER_API_KEY",
  "BAILIAN_TOKEN_PLAN_API_KEY",
];

const _check: FlatAdapterModule = { name, supportsReadOnly, envAllowlist, buildArgs, injectContract, parseResult };
void _check;
