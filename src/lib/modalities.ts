import type { WorkUnit } from "../adapters/types.ts";
import type { AdapterModalities, DispatchOpts } from "../types.ts";

export interface DispatchMedia extends Pick<DispatchOpts, "images" | "audio" | "video"> {
  outputPath?: string;
  outputDir?: string;
}

/** Preserve media and artifact destinations independently of target-specific options. */
export function dispatchMedia(input: DispatchMedia): DispatchMedia {
  return {
    ...(input.images !== undefined ? { images: input.images } : {}),
    ...(input.audio !== undefined ? { audio: input.audio } : {}),
    ...(input.video !== undefined ? { video: input.video } : {}),
    ...(input.outputPath !== undefined ? { outputPath: input.outputPath } : {}),
    ...(input.outputDir !== undefined ? { outputDir: input.outputDir } : {}),
  };
}

export type MediaModality = "image" | "audio" | "video";

/** Media modalities the caller attached (non-empty `images`/`audio`/`video`), in a stable order. */
export function requestedModalities(args: DispatchMedia): MediaModality[] {
  const out: MediaModality[] = [];
  if (args.images !== undefined && args.images.length > 0) out.push("image");
  if (args.audio !== undefined && args.audio.length > 0) out.push("audio");
  if (args.video !== undefined && args.video.length > 0) out.push("video");
  return out;
}

/**
 * Requested modalities the RESOLVED capability does NOT consume. Checked per
 * kind, not per harness: agy's default kind reads attachments but its `image`
 * kind ignores them, so an adapter-wide check would let a dispatch succeed
 * without ever processing the media. Absent flag = unsupported.
 */
export function missingModalities(unit: WorkUnit, wanted: readonly MediaModality[]): MediaModality[] {
  const declared: AdapterModalities = unit.modalities ?? {};
  return wanted.filter((m) => declared[m] !== true);
}
