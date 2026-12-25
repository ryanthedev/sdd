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
export const VIDEO_SAVED_MARKER = "VIDEO_SAVED";
/** Printed as soon as xAI accepts a video job, so a killed job still names the clip it paid for. */
export const REQUEST_MARKER = "SDD_GROK_REQUEST";
export const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** How to get a clip whose job ended before it was saved. */
export function recoveryHint(requestId: string): string {
  return `the paid clip can be fetched later with GET https://api.x.ai/v1/videos/${requestId}`;
}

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

// ── Clips ───────────────────────────────────────────────────────────────────

const V15 = "grok-imagine-video-1.5";
const LITE = "grok-imagine-video-1.5-lite";
/** The only model that edits or extends a clip. */
const CLASSIC = "grok-imagine-video";
export const VIDEO_MODELS = [V15, LITE, CLASSIC] as const;
export type VideoModel = (typeof VIDEO_MODELS)[number];
export const VIDEO_MODES = ["text", "animate", "frames", "reference", "edit", "extend"] as const;
export type VideoMode = (typeof VIDEO_MODES)[number];
export const VIDEO_RESOLUTIONS = ["480p", "720p", "1080p"] as const;
type VideoResolution = (typeof VIDEO_RESOLUTIONS)[number];
export const VIDEO_ASPECTS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9", "5:2"] as const;
const DEFAULT_SECONDS = 6;
const MAX_VOICES = 3;

interface ModeRule {
  /** Input pictures and clips: fewest and most. */
  images: readonly [number, number];
  clips: 0 | 1;
  models: readonly VideoModel[];
  params: readonly string[];
}
/** Everything a mode takes; anything else is refused before spending, never ignored. */
const MODES: Readonly<Record<VideoMode, ModeRule>> = {
  text: { images: [0, 0], clips: 0, models: VIDEO_MODELS, params: ["duration", "resolution", "aspect_ratio"] },
  // The first frame sets the shape: xAI ignores aspect_ratio when it gets one.
  animate: { images: [1, 1], clips: 0, models: VIDEO_MODELS, params: ["duration", "resolution"] },
  frames: { images: [2, 2], clips: 0, models: [V15], params: ["duration", "resolution"] },
  reference: { images: [1, 14], clips: 0, models: [V15, CLASSIC], params: ["duration", "resolution", "aspect_ratio", "voices"] },
  edit: { images: [0, 0], clips: 1, models: [CLASSIC], params: [] },
  extend: { images: [0, 0], clips: 1, models: [CLASSIC], params: ["duration"] },
};

/** Length in seconds of the clip each mode accepts. */
export const SOURCE_SECONDS = { edit: [0, 8.7], extend: [2, 15] } as const;

export interface GrokVideoSettings {
  mode: VideoMode;
  model: VideoModel;
  /** Seconds to make; for `extend`, seconds added. Absent for `edit`. */
  duration?: number;
  resolution?: VideoResolution;
  aspectRatio?: string;
  voices: string[];
}

function resolveMode(raw: unknown, images: number, clips: number): VideoMode {
  const mode = oneOf("mode", raw, VIDEO_MODES);
  if (mode) return mode;
  if (clips > 0) return refuse('a video input needs params.mode: "edit" changes the clip, "extend" makes it longer');
  if (images > 1) {
    return refuse('two or more pictures need params.mode: "frames" (exactly two: first and last frame) or "reference" (style, character or product)');
  }
  return images === 1 ? "animate" : "text";
}

function resolveDuration(raw: unknown, [min, max]: readonly [number, number], target: string): number {
  if (raw === undefined) return DEFAULT_SECONDS;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    return refuse(`duration for ${target} must be a whole number of seconds from ${min} to ${max}, got ${JSON.stringify(raw)}`);
  }
  return raw;
}

function resolveVoices(raw: unknown, model: VideoModel): string[] {
  if (raw === undefined) return [];
  if (model !== V15) return refuse(`voices need ${V15}`);
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_VOICES) return refuse(`voices must be a list of 1 to ${MAX_VOICES} voice ids`);
  return raw.map((voice: unknown) =>
    typeof voice === "string" && REQUEST_ID.test(voice) ? voice : refuse(`not a voice id: ${JSON.stringify(voice)}`));
}

/** Validate `model`, `params` and the number of inputs against the mode, and fill in the defaults. */
export function resolveVideoSettings(rawModel: unknown, params: Params, images: number, clips: number): GrokVideoSettings {
  const { mode: rawMode, ...rest } = params;
  const mode = resolveMode(rawMode, images, clips);
  const rule = MODES[mode];
  const asked = oneOf("model for the video kind", rawModel, VIDEO_MODELS);
  const model = asked ?? (rule.models.includes(V15) ? V15 : CLASSIC);
  const target = `mode ${mode}`;
  if (!rule.models.includes(model)) refuse(`${target} does not work with ${model}; use ${rule.models.join(" or ")}`);
  refuseOtherParams(rest, rule.params, target);

  if (clips !== rule.clips) refuse(`${target} takes ${rule.clips === 1 ? "exactly one" : "no"} video input, got ${clips}`);
  const reference = mode === "reference";
  const [fewest] = rule.images;
  const most = reference && model === CLASSIC ? 7 : rule.images[1];
  if (images < fewest || images > most) {
    const range = most === 0 ? "no" : fewest === most ? `exactly ${most}` : `${fewest} to ${most}`;
    refuse(`${target} with ${model} takes ${range} input picture${most === 1 ? "" : "s"}, got ${images}`);
  }

  const resolution = oneOf("resolution", rest.resolution, VIDEO_RESOLUTIONS) ?? "720p";
  if (resolution === "1080p" && (reference || model === CLASSIC)) refuse(`${target} with ${model} goes up to 720p`);
  const seconds: readonly [number, number] = mode === "extend" ? [2, 10] : [1, reference && model === CLASSIC ? 10 : 15];
  const aspectRatio = oneOf("aspect_ratio", rest.aspect_ratio, VIDEO_ASPECTS);
  return {
    mode,
    model,
    ...(rule.params.includes("duration") ? { duration: resolveDuration(rest.duration, seconds, `${target} with ${model}`) } : {}),
    ...(rule.params.includes("resolution") ? { resolution } : {}),
    ...(aspectRatio ? { aspectRatio } : {}),
    voices: resolveVoices(rest.voices, model),
  };
}

/** USD per second. lite above 480p is unknown, so it is priced like 1.5: an estimate must not be too low. */
const VIDEO_PRICE: Readonly<Record<VideoModel, Readonly<Record<VideoResolution, number>>>> = {
  [V15]: { "480p": 0.08, "720p": 0.14, "1080p": 0.25 },
  [LITE]: { "480p": 0.02, "720p": 0.14, "1080p": 0.25 },
  [CLASSIC]: { "480p": 0.05, "720p": 0.07, "1080p": 0.07 }, // 1080p is refused above
};

/** Estimated USD for one clip; not a quote. The length of an edited clip is unknown here, so the longest is assumed. */
export function estimateVideoUsd({ mode, model, duration = 0, resolution = "720p" }: GrokVideoSettings, inputImages: number): number {
  if (mode === "edit") return roundUsd(0.08 * SOURCE_SECONDS.edit[1]);
  if (mode === "extend") return roundUsd(0.08 * duration + 0.15);
  return roundUsd(VIDEO_PRICE[model][resolution] * duration + 0.01 * inputImages);
}
