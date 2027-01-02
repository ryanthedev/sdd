import { resolveOptionalAddDir } from "../lib/path-barricade.ts";
import { injectReviewContract, parseReviewResult } from "../lib/review-contract.ts";
import { InvalidParamsError, type DispatchOpts } from "../types.ts";
import { scriptArgv } from "./_paid-media.ts";
import type { ModelsProbe, RunContext } from "./types.ts";
export { grok5Models as parseModels } from "./_grok-models.ts";

export const name = "grok5";
export const binary = "grok";
export const effortLevels: readonly string[] = [];
export const envAllowlist: readonly string[] = [];
export const readModels: ModelsProbe = { transport: "cli-stdout", binary, args: ["models"] };
export const injectContract = injectReviewContract;

export function buildArgs(prompt: string, opts: DispatchOpts) {
  if (opts.effort !== undefined) throw new InvalidParamsError("grok5: effort unsupported");
  const addDir = resolveOptionalAddDir(name, opts);
  return scriptArgv("grok5.ts", [JSON.stringify({ model: opts.model, addDir })], prompt);
}

export function parseResult(stdout: string, stderr: string, code: number, ctx?: RunContext) {
  const lines = stdout.split("\n");
  const verdict = lines.findLastIndex(line => /^[ \t]*(?:[*_#>]{1,4}[ \t]*)?VERDICT:/.test(line));
  const findings = lines.findLastIndex(line => /^[ \t]*## Findings\b/.test(line));
  const result = parseReviewResult(name, stdout, code, stderr, ctx);
  if (result.status === "done" && (verdict < 0 || findings < verdict)) {
    return {
      ...result,
      status: "failed" as const,
      errorCode: "contract_missing" as const,
      summary: "grok5: expected VERDICT: followed by ## Findings",
    };
  }
  return result;
}
