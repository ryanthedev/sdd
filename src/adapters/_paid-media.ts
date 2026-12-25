/**
 * The adapter half shared by the kinds that run a bundled paid-media script
 * (`image-api#image`, `grok#image`, `grok#video`): the hermetic argv, the
 * options they refuse, and reading back the script's lines. The scripts' own
 * shared half is `assets/_paid-media.ts`.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSavedFileResult, type SavedExtension } from "../lib/image-contract.ts";
import { isJsonObject } from "../lib/json-schema.ts";
import { realpathOrNearest, resolveReadOnly } from "../lib/path-barricade.ts";
import { ERROR_CODES, InvalidParamsError, type AdapterResult, type DispatchOpts, type UsageRecord } from "../types.ts";
import type { RunContext } from "./types.ts";
import { parseUsageMarker } from "./_usage-marker.ts";

/** Refuse dispatch options that only make sense for an agent. `noun` is what the kind makes. */
export function refuseAgentOpts(name: string, noun: string, opts: DispatchOpts): void {
  resolveReadOnly(name, opts, false);
  if (opts.outputSchema !== undefined) {
    throw new InvalidParamsError(`${name}: outputSchema is not supported: it would change the prompt, and a ${noun} cannot answer it`);
  }
  if (opts.isolation !== undefined) {
    throw new InvalidParamsError(`${name}: isolation is not supported: the paid ${noun} would be deleted with the temporary worktree`);
  }
}

export function refuseOverwritingInput(name: string, outPath: string, inputs: readonly string[], nouns: string): void {
  const realOut = realpathOrNearest(outPath);
  if (inputs.some((input) => realpathOrNearest(input) === realOut)) {
    throw new InvalidParamsError(`${name}: outputPath is one of the input ${nouns} and would overwrite it: ${outPath}`);
  }
}

/**
 * Run `assets/<script>` with bun, out of reach of the job cwd: `--config` points
 * at an empty bunfig and `--no-env-file` turns off bun's automatic `.env` loading.
 */
export function scriptArgv(script: string, flags: readonly string[], prompt: string): string[] {
  return [
    "bun",
    `--config=${assetPath("empty-bunfig.toml")}`,
    "--no-env-file",
    "run",
    assetPath(script),
    ...flags,
    "--", // the prompt may start with "-"
    prompt,
  ];
}

/** A file bundled in `assets/`: under $CLAUDE_PLUGIN_ROOT, else relative to this module. */
function assetPath(file: string): string {
  const root = process.env.CLAUDE_PLUGIN_ROOT;
  if (root) {
    const candidate = join(root, "assets", file);
    if (existsSync(candidate)) return candidate;
  }
  return fileURLToPath(new URL(`../../assets/${file}`, import.meta.url));
}

/** `parseResult` for a script that prints `resultMarker` JSON and, on success, `savedMarker` last. */
export function paidResultParser(spec: {
  name: string;
  savedMarker: RegExp;
  resultMarker: string;
  extensions: readonly SavedExtension[];
}): (stdout: string, stderr: string, exitCode: number, ctx?: RunContext) => AdapterResult {
  const { name, savedMarker, resultMarker, extensions } = spec;
  return (stdout, stderr, exitCode, ctx) => {
    const report = lastReport(stdout, resultMarker);
    if (exitCode !== 0 && typeof report?.message === "string") {
      const saved = report.path;
      return {
        status: "failed",
        summary: `${name}: ${report.message}`,
        artifacts: typeof saved === "string" && existsSync(saved) ? [saved] : [],
        raw: stdout,
        // Always set, so text from the provider can never be read as a quota wall.
        errorCode: ERROR_CODES.find((code) => code === report.errorCode) ?? "unknown",
      };
    }
    const result = parseSavedFileResult(name, savedMarker, extensions, stdout, exitCode, stderr, ctx);
    if (result.status !== "done") return result;
    if (typeof report?.message !== "string") {
      return {
        ...result,
        status: "failed",
        summary: `${name}: missing ${resultMarker} marker in output (silent-misparse backstop)`,
        errorCode: "contract_missing",
      };
    }
    return { ...result, summary: `${name}: ${report.message}` };
  };
}

function lastReport(stdout: string, marker: string): Record<string, unknown> | undefined {
  const prefix = `${marker}:`;
  const line = stdout.split("\n").findLast((candidate) => candidate.startsWith(prefix));
  if (line === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(line.slice(prefix.length));
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The script writes a usage line synchronously before it sends anything, so
 * output without one means nothing was sent. A line that is there but cannot be
 * read stays null, which the budget charges as an unknown cost.
 */
export function paidUsageParser(marker: string): (stdout: string) => UsageRecord | null {
  return (stdout) => {
    const usage = parseUsageMarker(stdout, marker);
    // A cost in the line is the one the provider charged, not an estimate.
    if (usage) return { ...usage, costIsEstimate: usage.costUsd === null };
    if (stdout.includes(marker)) return null;
    return {
      model: null, calls: 0, items: null, ok: null, failed: null,
      inputTokens: null, outputTokens: null, costUsd: null, costIsEstimate: true,
    };
  };
}
