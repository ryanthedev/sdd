/**
 * Pure rules shared by grok's `image` and `video` kinds (`_grok-media.ts`) and
 * their bundled script (`assets/grok-media.ts`): models, parameters, prices and
 * the names of the lines the script prints. No I/O, so the dispatch refusal, the
 * dry-run estimate and the script always agree. Facts measured live 2026-12-25
 * or taken from xAI's docs.
 */
import { InvalidParamsError } from "../types.ts";

export const GROK = "grok";
/** The only key xAI takes; `GROK_API_KEY` is not read by the CLI or the API. */
export const KEY_NAME = "XAI_API_KEY";

/** Line the script prints for `parseUsage`; the last one wins. */
export const USAGE_MARKER = "SDD_GROK_USAGE";
/** One JSON line describing the outcome, success or failure. */
export const RESULT_MARKER = "SDD_GROK_RESULT";
/** The shared file contract's marker (`src/lib/image-contract.ts`), success only. */
export const IMAGE_SAVED_MARKER = "IMAGE_SAVED";

type Params = Readonly<Record<string, unknown>>;

function refuse(message: string): never {
  throw new InvalidParamsError(`${GROK}: ${message}`);
}

/** `raw` as one of `allowed`; undefined stays undefined. */
function oneOf<T extends string>(name: string, raw: unknown, allowed: readonly T[]): T | undefined {
  if (raw === undefined) return undefined;
  return allowed.find((value) => value === raw) ??
    refuse(`${name} must be one of ${allowed.join(", ")}, got ${JSON.stringify(raw)}`);
}

function refuseOtherParams(params: Params, allowed: readonly string[], target: string): void {
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && !allowed.includes(name)) {
      refuse(`parameter "${name}" does not apply to ${target}, which takes: ${allowed.join(", ") || "no parameters"}`);
    }
  }
}

const roundUsd = (usd: number): number => Math.round(usd * 1e6) / 1e6;

// ── Pictures ────────────────────────────────────────────────────────────────

export const IMAGE_MODELS = ["grok-imagine-image-2.0", "grok-imagine-image"] as const;
export const IMAGE_ASPECTS = [
  "1:1", "3:4", "4:3", "9:16", "16:9", "2:3", "3:2", "9:19.5", "19.5:9", "9:20", "20:9", "1:2", "2:1", "21:9", "5:2", "auto",
] as const;
export const IMAGE_RESOLUTIONS = ["1k", "1.5k", "2k"] as const;
/** xAI refuses "high". */
export const IMAGE_QUALITIES = ["low", "medium", "auto"] as const;
export const MAX_EDIT_IMAGES = 5;

export interface GrokImageSettings {
  model: (typeof IMAGE_MODELS)[number];
  resolution: (typeof IMAGE_RESOLUTIONS)[number];
  /** Only the 2.0 model has one. */
  quality?: (typeof IMAGE_QUALITIES)[number];
  aspectRatio?: string;
}

/** Validate `model`, `params` and the number of input pictures, and fill in the defaults. */
export function resolveImageSettings(rawModel: unknown, params: Params, inputImages: number): GrokImageSettings {
  if (inputImages > MAX_EDIT_IMAGES) refuse(`at most ${MAX_EDIT_IMAGES} input pictures, got ${inputImages}`);
  const model = oneOf("model for the image kind", rawModel, IMAGE_MODELS) ?? "grok-imagine-image-2.0";
  const hasQuality = model === "grok-imagine-image-2.0";
  refuseOtherParams(params, ["aspect_ratio", "resolution", ...(hasQuality ? ["quality"] : [])], model);
  const aspectRatio = oneOf("aspect_ratio", params.aspect_ratio, IMAGE_ASPECTS);
  return {
    model,
    resolution: oneOf("resolution", params.resolution, IMAGE_RESOLUTIONS) ?? "1k",
    ...(hasQuality ? { quality: oneOf("quality", params.quality, IMAGE_QUALITIES) ?? "auto" } : {}),
    ...(aspectRatio ? { aspectRatio } : {}),
  };
}

const IMAGE_PRICE = {
  low: { "1k": 0.04, "1.5k": 0.05, "2k": 0.06 },
  medium: { "1k": 0.06, "1.5k": 0.07, "2k": 0.08 },
} as const;

/** Estimated USD for one picture; not a quote. */
export function estimateImageUsd({ quality, resolution }: GrokImageSettings, inputImages: number): number {
  if (quality === undefined) return roundUsd(0.02 + 0.01 * inputImages);
  // "auto" is billed as medium when editing, as low otherwise.
  const tier = quality === "medium" || (quality === "auto" && inputImages > 0) ? "medium" : "low";
  return roundUsd(IMAGE_PRICE[tier][resolution] + 0.01 * inputImages);
}
