/**
 * Media modality declarations on the shipped adapters: whisper and shazam
 * (audio), ffmpeg-frames (video), and grok (the union of its media kinds; its text
 * kind takes none). Checks both the raw module export
 * and what discovery threads onto the `Adapter` from the real adapters dir.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { discoverAdapters } from "../src/adapters/discover.ts";
import type { Adapter } from "../src/adapters/types.ts";
import type { AdapterModalities } from "../src/types.ts";
import * as grok from "../src/adapters/grok.ts";
import * as whisper from "../src/adapters/whisper.ts";
import * as shazam from "../src/adapters/shazam.ts";
import * as ffmpegFrames from "../src/adapters/ffmpeg-frames.ts";

const ADAPTERS_DIR = join(import.meta.dir, "..", "src", "adapters");

const EXPECTED: ReadonlyArray<{ name: string; exported: AdapterModalities | undefined; want: AdapterModalities }> = [
  { name: "whisper", exported: whisper.modalities, want: { audio: true } },
  { name: "shazam", exported: shazam.modalities, want: { audio: true } },
  { name: "grok", exported: grok.modalities, want: { image: true, video: true } },
  { name: "ffmpeg-frames", exported: ffmpegFrames.modalities, want: { video: true } },
];

function discovered(): Map<string, Adapter> {
  return new Map(discoverAdapters(ADAPTERS_DIR).map((a) => [a.name, a]));
}

for (const { name, exported, want } of EXPECTED) {
  test(`${name}: module exports exactly ${JSON.stringify(want)}`, () => {
    expect(exported).toEqual(want);
  });

  test(`${name}: discovery threads ${JSON.stringify(want)} onto the adapter`, () => {
    const adapter = discovered().get(name);
    expect(adapter).toBeDefined();
    expect(adapter?.modalities).toEqual(want);
  });
}

test("discovery: modality declarations do not leak onto other media adapters", () => {
  const byName = discovered();
  expect(byName.get("whisper")?.modalities?.video).toBeUndefined();
  expect(byName.get("ffmpeg-frames")?.modalities?.audio).toBeUndefined();
  expect(byName.get("grok")?.modalities?.audio).toBeUndefined();
  // yt-dlp fetches by URL, not a local media file: no modality declared.
  expect(byName.get("yt-dlp")?.modalities).toBeUndefined();
});

test("kimi and mistral declare no input modalities", () => {
  for (const name of ["kimi", "mistral"]) expect(discovered().get(name)?.modalities).toBeUndefined();
});

test("discovery: grok keeps its kinds", () => {
  const adapter = discovered().get("grok");
  expect(Object.keys(adapter?.capabilities ?? {}).sort()).toEqual(["default", "image", "video"]);
});
