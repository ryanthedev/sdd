/**
 * Pure rules shared by the `image-api` adapter and its bundled script
 * (`assets/image-api.ts`): the model table, parameter validation, size limits,
 * the price estimate and the names of the lines the script prints. No I/O, so
 * the dispatch refusal, the dry-run estimate and the script always agree.
 */
import { InvalidParamsError } from "../types.ts";

export const IMAGE_API = "image-api";
export const KEY_NAME = "AI_GATEWAY_API_KEY";
export const MAX_INPUT_IMAGES = 10;

/** Line the script prints for `parseUsage`; the last one wins. */
export const USAGE_MARKER = "SDD_IMAGE_API_USAGE";
/** One JSON line describing the outcome, success or failure. */
export const RESULT_MARKER = "SDD_IMAGE_API_RESULT";
/** The shared image contract's marker (`src/lib/image-contract.ts`), success only. */
export const SAVED_MARKER = "IMAGE_SAVED";

export const MODEL_NAMES = ["nano-banana-3", "seedream-5.5", "gpt-image-2.6"] as const;
export type ImageModel = (typeof MODEL_NAMES)[number];
export const DEFAULT_MODEL: ImageModel = "nano-banana-3";

export const GATEWAY_IDS: Readonly<Record<ImageModel, string>> = {
  "nano-banana-3": "google/gemini-nano-banana-3",
  "seedream-5.5": "bytedance/seedream-5.5",
  "gpt-image-2.6": "openai/gpt-image-2.6-sunburst",
};

/** Parameters each model takes; anything else is refused, never ignored. */
const MODEL_PARAMS: Readonly<Record<ImageModel, readonly string[]>> = {
  "nano-banana-3": ["aspect", "resolution"],
  "seedream-5.5": ["size"],
  "gpt-image-2.6": ["size", "quality"],
};

export const RESOLUTIONS = ["1K", "2K", "4K"] as const;
export const QUALITIES = ["low", "medium", "high"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];
export type Quality = (typeof QUALITIES)[number];

export interface Size {
  width: number;
  height: number;
}

export type ImageSettings =
  | { model: "nano-banana-3"; aspect: string; ratio: number; resolution: Resolution }
  | { model: "seedream-5.5"; size: Size }
  | { model: "gpt-image-2.6"; size: Size; quality: Quality };

function refuse(message: string): never {
  throw new InvalidParamsError(`${IMAGE_API}: ${message}`);
}

export function sizeText({ width, height }: Size): string {
  return `${width}x${height}`;
}

function resolveModel(raw: unknown): ImageModel {
  if (raw === undefined) return DEFAULT_MODEL;
  return MODEL_NAMES.find((name) => name === raw) ??
    refuse(`unknown model ${JSON.stringify(raw)}; use one of: ${MODEL_NAMES.join(", ")}`);
}

function oneOf<T extends string>(name: string, raw: unknown, allowed: readonly T[], fallback: T): T {
  if (raw === undefined) return fallback;
  return allowed.find((value) => value === raw) ??
    refuse(`${name} must be one of ${allowed.join(", ")}, got ${JSON.stringify(raw)}`);
}

/** Two positive whole numbers around `separator`, or undefined. */
function parsePair(raw: unknown, separator: "x" | ":"): [number, number] | undefined {
  if (typeof raw !== "string" || !/^[1-9]\d{0,4}[x:][1-9]\d{0,4}$/.test(raw)) return undefined;
  const [first, second, extra] = raw.split(separator);
  if (first === undefined || second === undefined || extra !== undefined) return undefined;
  return [Number(first), Number(second)];
}

function resolveSize(model: "seedream-5.5" | "gpt-image-2.6", raw: unknown): Size {
  const pair = parsePair(raw ?? "2048x864", "x");
  if (!pair) return refuse(`size must look like "2048x864" (WIDTHxHEIGHT in pixels), got ${JSON.stringify(raw)}`);
  const [width, height] = pair;
  const longest = Math.max(width, height);
  const shortest = Math.min(width, height);
  const isGpt = model === "gpt-image-2.6";
  const bad = (rule: string): never => refuse(`size ${width}x${height} is not valid for ${model}: ${rule}`);
  if (isGpt && (width % 16 !== 0 || height % 16 !== 0)) bad("both edges must be multiples of 16");
  if (isGpt && longest > 3840) bad("the longest edge may be at most 3840");
  const maxRatio = isGpt ? 3 : 16;
  if (longest > shortest * maxRatio) bad(`the ratio may be at most ${maxRatio}:1 either way`);
  const minPixels = isGpt ? 655_360 : 921_600;
  const pixels = width * height;
  if (pixels < minPixels || pixels > 8_294_400) bad(`it has ${pixels} pixels, allowed are ${minPixels} to 8294400`);
  return { width, height };
}

/** Validate `model` + `params` and fill in the defaults. Throws an InvalidParamsError naming the problem. */
export function resolveSettings(rawModel: unknown, params: Readonly<Record<string, unknown>> = {}): ImageSettings {
  const model = resolveModel(rawModel);
  const allowed = MODEL_PARAMS[model];
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && !allowed.includes(name)) {
      refuse(`parameter "${name}" does not apply to ${model}, which takes: ${allowed.join(", ")}`);
    }
  }
  switch (model) {
    case "nano-banana-3": {
      const aspect = params.aspect ?? "21:9";
      const pair = parsePair(aspect, ":");
      if (typeof aspect !== "string" || !pair) return refuse(`aspect must look like "21:9", got ${JSON.stringify(aspect)}`);
      return { model, aspect, ratio: pair[0] / pair[1], resolution: oneOf("resolution", params.resolution, RESOLUTIONS, "2K") };
    }
    case "seedream-5.5":
      return { model, size: resolveSize(model, params.size) };
    case "gpt-image-2.6":
      return { model, size: resolveSize(model, params.size), quality: oneOf("quality", params.quality, QUALITIES, "high") };
  }
}

const NANO_PRICE: Readonly<Record<Resolution, number>> = { "1K": 0.06, "2K": 0.09, "4K": 0.16 };

/** Estimated USD for one picture. From prices measured 2026-12-24, rounded up; not a quote. */
export function estimateUsd(settings: ImageSettings, inputImages: number): number {
  if (settings.model === "nano-banana-3") return NANO_PRICE[settings.resolution];
  const pixels = settings.size.width * settings.size.height;
  const usd = settings.model === "seedream-5.5"
    ? (pixels <= 2_601_123 ? 0.02 : pixels <= 4_624_220 ? 0.035 : 0.06) + 0.01 * inputImages
    : (pixels <= 1_800_000 ? 0.03 : 0.07) + 0.015 * inputImages;
  return Math.round(usd * 1e6) / 1e6;
}
