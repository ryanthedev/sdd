/**
 * image-api adapter: makes or edits ONE picture per job by API key, through
 * Vercel AI Gateway. Metered: every job spends real money.
 *
 * It runs the bundled `assets/image-api.ts` with bun. `--config` points at an
 * empty bunfig and `--no-env-file` turns off bun's automatic `.env` loading, so
 * nothing in the job cwd can run code in the script or hand it another key.
 *
 * KEY: `AI_GATEWAY_API_KEY` is the only extra variable in the child's
 * environment. JobStore fills it from the environment, else from
 * `~/.config/sdd/.env` (`buildChildEnv`). It is never in argv or output.
 *
 * PROMPT: sent to the image model unchanged. The script is a real program, not
 * an agent, so there is no contract text to inject; the script itself prints
 * the `IMAGE_SAVED:` marker the shared image contract checks.
 *
 * MONEY: one paid request per job, no retry and no fallback. The script prints
 * a `calls: 0` usage line first and `calls: 1` with an unknown cost right before
 * it sends, so a killed job is still charged and one that never sent is free.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isJsonObject } from "../lib/json-schema.ts";
import { markerFor, parseImageResult, resolveImageOutputPath } from "../lib/image-contract.ts";
import { realpathOrNearest, resolveMediaPaths, resolveReadOnly } from "../lib/path-barricade.ts";
import {
  ERROR_CODES,
  InvalidParamsError,
  type AdapterModalities,
  type AdapterResult,
  type CostEstimate,
  type DispatchOpts,
  type ModelInfo,
  type ParamSchema,
  type UsageRecord,
} from "../types.ts";
import {
  DEFAULT_MODEL,
  estimateUsd,
  GATEWAY_IDS,
  IMAGE_API,
  KEY_NAME,
  MAX_INPUT_IMAGES,
  MODEL_NAMES,
  QUALITIES,
  RESOLUTIONS,
  resolveSettings,
  RESULT_MARKER,
  SAVED_MARKER,
  sizeText,
  USAGE_MARKER,
  type ImageSettings,
} from "./_image-api-shared.ts";
import type { Capability, MultiAdapterModule, RunContext } from "./types.ts";
import { parseUsageMarker } from "./_usage-marker.ts";

export const name = IMAGE_API;
export const binary = "bun";
/** A probe would buy a picture. */
export const probeable = false;
export const envAllowlist: readonly string[] = [KEY_NAME];
export const modalities: AdapterModalities = { image: true };
export const defaultKind = "image";

export const models: readonly ModelInfo[] = MODEL_NAMES.map((id) => ({
  id,
  description: `Vercel AI Gateway ${GATEWAY_IDS[id]}`,
  ...(id === DEFAULT_MODEL ? { isDefault: true } : {}),
}));

export const paramSchema: ParamSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    size: {
      type: "string",
      description:
        'seedream-5.5 and gpt-image-2.6 only: "WIDTHxHEIGHT" in pixels, default 2048x864. ' +
        "gpt: edges multiples of 16, longest edge at most 3840, ratio at most 3:1, 655360 to 8294400 pixels. " +
        "seedream: 921600 to 8294400 pixels, ratio 1:16 to 16:1.",
    },
    aspect: { type: "string", description: 'nano-banana-3 only: aspect ratio such as "16:9", default 21:9.' },
    resolution: { type: "string", enum: [...RESOLUTIONS], description: "nano-banana-3 only, default 2K." },
    quality: { type: "string", enum: [...QUALITIES], description: "gpt-image-2.6 only, default high." },
  },
};

const SAVED_RE = markerFor(SAVED_MARKER);

function refuse(message: string): never {
  throw new InvalidParamsError(`${name}: ${message}`);
}

/** The checks a dry run shares with a real dispatch. Pure: touches no file. */
function resolveRequest(opts: DispatchOpts): { settings: ImageSettings; inputImages: number } {
  resolveReadOnly(name, opts, false);
  if (opts.outputSchema !== undefined) {
    refuse("outputSchema is not supported: it would change the prompt, and a picture cannot answer it");
  }
  if (opts.isolation !== undefined) {
    refuse("isolation is not supported: the paid picture would be deleted with the temporary worktree");
  }
  const images: unknown = opts.images ?? [];
  if (!Array.isArray(images)) return refuse("images must be an array of paths");
  if (images.length > MAX_INPUT_IMAGES) refuse(`at most ${MAX_INPUT_IMAGES} input pictures, got ${images.length}`);
  return { settings: resolveSettings(opts.model, opts.params), inputImages: images.length };
}

export function estimateCost(_prompt: string, opts: DispatchOpts): CostEstimate {
  const { settings, inputImages } = resolveRequest(opts);
  return { costUsd: estimateUsd(settings, inputImages) };
}

export function buildArgs(prompt: string, opts: DispatchOpts): string[] {
  if (prompt.trim().length === 0) refuse("the prompt must not be empty");
  const { settings } = resolveRequest(opts);
  const outPath = resolveImageOutputPath(name, opts);
  const images = resolveMediaPaths(name, opts.images, opts.cwd, "images") ?? [];
  const realOut = realpathOrNearest(outPath);
  if (images.some((image) => realpathOrNearest(image) === realOut)) {
    refuse(`outputPath is one of the input pictures and would overwrite it: ${outPath}`);
  }

  const flags = ["--model", settings.model];
  if (settings.model === "nano-banana-3") flags.push("--aspect", settings.aspect, "--resolution", settings.resolution);
  else flags.push("--size", sizeText(settings.size));
  if (settings.model === "gpt-image-2.6") flags.push("--quality", settings.quality);
  flags.push("--out", outPath);
  for (const image of images) flags.push("--image", image);

  return [
    "bun",
    `--config=${assetPath("empty-bunfig.toml")}`,
    "--no-env-file",
    "run",
    assetPath("image-api.ts"),
    ...flags,
    "--", // the prompt may start with "-"
    prompt,
  ];
}

/** Identity: the prompt goes to the image model exactly as the caller wrote it. */
export function injectContract(prompt: string): string {
  return prompt;
}

export function parseResult(stdout: string, stderr: string, exitCode: number, ctx?: RunContext): AdapterResult {
  const report = lastReport(stdout);
  if (exitCode !== 0 && typeof report?.message === "string") {
    const saved = report.path;
    return {
      status: "failed",
      summary: `${name}: ${report.message}`,
      artifacts: typeof saved === "string" && existsSync(saved) ? [saved] : [],
      raw: stdout,
      // Always set, so text from the image model can never be read as a quota wall.
      errorCode: ERROR_CODES.find((code) => code === report.errorCode) ?? "unknown",
    };
  }
  const result = parseImageResult(name, SAVED_RE, stdout, exitCode, stderr, ctx);
  if (result.status !== "done") return result;
  if (typeof report?.message !== "string") {
    return {
      ...result,
      status: "failed",
      summary: `${name}: missing ${RESULT_MARKER} marker in output (silent-misparse backstop)`,
      errorCode: "contract_missing",
    };
  }
  return { ...result, summary: `${name}: ${report.message}` };
}

/**
 * The script writes a usage line synchronously before it sends anything, so
 * output without one means nothing was sent. A line that is there but cannot be
 * read stays null, which the budget charges as an unknown cost.
 */
export function parseUsage(stdout: string): UsageRecord | null {
  const usage = parseUsageMarker(stdout, USAGE_MARKER);
  // A cost in the line is the one the gateway charged, not an estimate.
  if (usage) return { ...usage, costIsEstimate: usage.costUsd === null };
  if (stdout.includes(USAGE_MARKER)) return null;
  return {
    model: null, calls: 0, items: null, ok: null, failed: null,
    inputTokens: null, outputTokens: null, costUsd: null, costIsEstimate: true,
  };
}

function lastReport(stdout: string): Record<string, unknown> | undefined {
  const prefix = `${RESULT_MARKER}:`;
  const line = stdout.split("\n").findLast((candidate) => candidate.startsWith(prefix));
  if (line === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(line.slice(prefix.length));
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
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

const image: Capability = { paramSchema, estimateCost, buildArgs, injectContract, parseResult, parseUsage, modalities };
export const capabilities: Record<string, Capability> = { image };

const _check: MultiAdapterModule = { name, binary, probeable, envAllowlist, modalities, defaultKind, models, capabilities };
void _check;
