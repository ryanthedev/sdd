/**
 * grok's media kinds: one picture or one clip per job through xAI's media API, paid by
 * `XAI_API_KEY`. The grok CLI is not involved: it lost the image marker
 * and refuses video for API-key users.
 *
 * Same shape as the `image-api` adapter: a bundled bun script, run out of reach
 * of the job cwd, sends exactly one paid request with the prompt unchanged and
 * prints the marker lines read here. `_`-prefixed so discovery does not load it.
 */
import { markerFor, resolveSavedFilePath, type SavedExtension } from "../lib/image-contract.ts";
import { resolveMediaPaths } from "../lib/path-barricade.ts";
import { InvalidParamsError, type DispatchOpts, type ParamSchema } from "../types.ts";
import {
  estimateImageUsd, estimateVideoUsd, GROK, IMAGE_ASPECTS, IMAGE_QUALITIES, IMAGE_RESOLUTIONS, IMAGE_SAVED_MARKER,
  recoveryHint, REQUEST_ID, REQUEST_MARKER, resolveImageSettings, resolveVideoSettings, RESULT_MARKER, USAGE_MARKER,
  VIDEO_ASPECTS, VIDEO_MODES, VIDEO_RESOLUTIONS, VIDEO_SAVED_MARKER, type GrokImageSettings, type GrokVideoSettings,
} from "./_grok-media-shared.ts";
import { paidResultParser, paidUsageParser, refuseAgentOpts, refuseOverwritingInput, scriptArgv } from "./_paid-media.ts";
import type { Capability } from "./types.ts";

const SCRIPT = "grok-media.ts";
const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg"] as const satisfies readonly SavedExtension[];
const VIDEO_EXTENSIONS = [".mp4"] as const satisfies readonly SavedExtension[];

/** How many paths the caller attached. Pure: touches no file. */
function countOf(raw: unknown, key: string): number {
  if (raw === undefined) return 0;
  if (!Array.isArray(raw)) throw new InvalidParamsError(`${GROK}: ${key} must be an array of paths`);
  return raw.length;
}

function requirePrompt(prompt: string): void {
  if (prompt.trim().length === 0) throw new InvalidParamsError(`${GROK}: the prompt must not be empty`);
}

/** `--name value` for every value that is set. */
function flagsOf(values: Readonly<Record<string, string | number | undefined>>): string[] {
  return Object.entries(values).flatMap(([name, value]) => (value === undefined ? [] : [`--${name}`, String(value)]));
}

// ── image ───────────────────────────────────────────────────────────────────

/** The checks a dry run shares with a real dispatch. */
function resolveImage(opts: DispatchOpts): { settings: GrokImageSettings; inputs: number } {
  refuseAgentOpts(GROK, "picture", opts);
  const inputs = countOf(opts.images, "images");
  return { settings: resolveImageSettings(opts.model, opts.params ?? {}, inputs), inputs };
}

const imageParams: ParamSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    aspect_ratio: { type: "string", enum: [...IMAGE_ASPECTS], description: "Shape of the picture; left out, xAI chooses." },
    resolution: { type: "string", enum: [...IMAGE_RESOLUTIONS], description: "Default 1k." },
    quality: { type: "string", enum: [...IMAGE_QUALITIES], description: "grok-imagine-image-2.0 only, default auto." },
  },
};

export const image: Capability = {
  paramSchema: imageParams,
  modalities: { image: true },
  estimateCost(_prompt, opts) {
    const { settings, inputs } = resolveImage(opts);
    return { costUsd: estimateImageUsd(settings, inputs) };
  },
  buildArgs(prompt, opts) {
    requirePrompt(prompt);
    const { settings } = resolveImage(opts);
    const out = resolveSavedFilePath(GROK, opts, IMAGE_EXTENSIONS);
    const images = resolveMediaPaths(GROK, opts.images, opts.cwd, "images") ?? [];
    refuseOverwritingInput(GROK, out, images, "pictures");
    const { model, resolution, quality, aspectRatio } = settings;
    return scriptArgv(SCRIPT, [
      "--kind", "image",
      ...flagsOf({ model, resolution, quality, aspect_ratio: aspectRatio, out }),
      ...images.flatMap((path) => ["--image", path]),
    ], prompt);
  },
  /** Identity: the prompt goes to the model exactly as the caller wrote it. */
  injectContract: (prompt) => prompt,
  parseResult: paidResultParser({
    name: GROK, savedMarker: markerFor(IMAGE_SAVED_MARKER), resultMarker: RESULT_MARKER, extensions: IMAGE_EXTENSIONS,
  }),
  parseUsage: paidUsageParser(USAGE_MARKER),
};

// ── video ───────────────────────────────────────────────────────────────────

function resolveVideo(opts: DispatchOpts): { settings: GrokVideoSettings; inputs: number } {
  refuseAgentOpts(GROK, "clip", opts);
  const inputs = countOf(opts.images, "images");
  return { settings: resolveVideoSettings(opts.model, opts.params ?? {}, inputs, countOf(opts.video, "video")), inputs };
}

const videoParams: ParamSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    mode: {
      type: "string",
      enum: [...VIDEO_MODES],
      description:
        "text (default without media); animate (default with one image: its first frame); frames (two images: first and last frame); " +
        "reference (1 to 14 images of a style, character or product, named <IMAGE_0>, <IMAGE_1> in the prompt); " +
        "edit (one video, up to 8.7 s); extend (one video, 2 to 15 s).",
    },
    duration: { type: "integer", description: "Whole seconds, default 6: 1 to 15, extend 2 to 10 (the added part). Not for edit." },
    resolution: { type: "string", enum: [...VIDEO_RESOLUTIONS], description: "Default 720p. Not for edit and extend." },
    aspect_ratio: { type: "string", enum: [...VIDEO_ASPECTS], description: "text and reference only." },
    voices: {
      type: "array", items: { type: "string" },
      description: 'reference on grok-imagine-video-1.5 only: 1 to 3 preset voice ids such as "eve", named <AUDIO_0> in the prompt.',
    },
  },
};

export const video: Capability = {
  paramSchema: videoParams,
  modalities: { image: true, video: true },
  estimateCost(_prompt, opts) {
    const { settings, inputs } = resolveVideo(opts);
    return { costUsd: estimateVideoUsd(settings, inputs) };
  },
  buildArgs(prompt, opts) {
    requirePrompt(prompt);
    const { settings } = resolveVideo(opts);
    const out = resolveSavedFilePath(GROK, opts, VIDEO_EXTENSIONS);
    const images = resolveMediaPaths(GROK, opts.images, opts.cwd, "images") ?? [];
    const clips = resolveMediaPaths(GROK, opts.video, opts.cwd, "video") ?? [];
    refuseOverwritingInput(GROK, out, [...images, ...clips], "files");
    const { mode, model, duration, resolution, aspectRatio, voices } = settings;
    return scriptArgv(SCRIPT, [
      "--kind", "video",
      ...flagsOf({ mode, model, duration, resolution, aspect_ratio: aspectRatio, out }),
      ...voices.flatMap((voice) => ["--voice", voice]),
      ...images.flatMap((path) => ["--image", path]),
      ...clips.flatMap((path) => ["--video", path]),
    ], prompt);
  },
  injectContract: (prompt) => prompt,
  parseResult: paidResultParser({
    name: GROK, savedMarker: markerFor(VIDEO_SAVED_MARKER), resultMarker: RESULT_MARKER, extensions: VIDEO_EXTENSIONS,
  }),
  parseUsage: paidUsageParser(USAGE_MARKER),
  terminatedNote(stdout) {
    const prefix = `${REQUEST_MARKER}:`;
    const id = stdout.split("\n").findLast((line) => line.startsWith(prefix))?.slice(prefix.length);
    return id !== undefined && REQUEST_ID.test(id) ? `request ${id}: ${recoveryHint(id)}` : undefined;
  },
};
