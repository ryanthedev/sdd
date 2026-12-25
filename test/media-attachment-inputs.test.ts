/**
 * Single-input media harnesses (whisper, shazam, ffmpeg-frames) consume the
 * file the caller attaches via `opts.audio` / `opts.video`, keep the legacy
 * prompt-is-the-path contract when nothing is attached, and refuse multiple
 * attachments or a modality they cannot take. Also pins the per-capability
 * modality declarations discovery threads onto each kind.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverAdapters } from "../src/adapters/discover.ts";
import { resolveWorkUnit, type Adapter } from "../src/adapters/types.ts";
import * as whisper from "../src/adapters/whisper.ts";
import * as shazam from "../src/adapters/shazam.ts";
import * as ffmpegFrames from "../src/adapters/ffmpeg-frames.ts";
import type { DispatchOpts } from "../src/types.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function workDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sdd-media-in-"));
  tempDirs.push(dir);
  for (const f of ["clip.wav", "other.wav", "clip.mp4", "shot.png"]) writeFileSync(join(dir, f), "x");
  return dir;
}

interface Harness {
  name: string;
  accepted: "audio" | "video";
  file: string;
  other: string;
  outOpts: (dir: string) => DispatchOpts;
  build: (prompt: string, opts: DispatchOpts) => string[];
  inject: (prompt: string) => string;
}

const HARNESSES: Harness[] = [
  {
    name: "whisper",
    accepted: "audio",
    file: "clip.wav",
    other: "other.wav",
    outOpts: (dir) => ({ outputDir: join(dir, "out") }),
    build: whisper.buildArgs,
    inject: whisper.injectContract,
  },
  {
    name: "shazam",
    accepted: "audio",
    file: "clip.wav",
    other: "other.wav",
    outOpts: (dir) => ({ outputPath: join(dir, "song.json") }),
    build: shazam.buildArgs,
    inject: shazam.injectContract,
  },
  {
    name: "ffmpeg-frames",
    accepted: "video",
    file: "clip.mp4",
    other: "clip.wav",
    outOpts: (dir) => ({ outputDir: join(dir, "frames") }),
    build: ffmpegFrames.buildArgs,
    inject: ffmpegFrames.injectContract,
  },
];

for (const h of HARNESSES) {
  describe(`${h.name} attachment input`, () => {
    test(`uses opts.${h.accepted}[0] as the input file, never the instruction prompt`, () => {
      const dir = workDir();
      const prompt = h.inject("transcribe this");
      const argv = h.build(prompt, { cwd: dir, ...h.outOpts(dir), [h.accepted]: [h.file] });
      expect(argv).toContain(join(dir, h.file));
      expect(argv).not.toContain("transcribe this");
    });

    test("the attachment wins over a prompt that names a different file", () => {
      const dir = workDir();
      const argv = h.build(h.inject(h.other), { cwd: dir, ...h.outOpts(dir), [h.accepted]: [h.file] });
      expect(argv).toContain(join(dir, h.file));
      expect(argv).not.toContain(h.other);
      expect(argv).not.toContain(join(dir, h.other));
    });

    test("legacy call: no attachment → the prompt is still the input path", () => {
      const dir = workDir();
      expect(h.build(h.inject(h.file), { cwd: dir, ...h.outOpts(dir) })).toContain(h.file);
      // An empty list is "nothing attached", not an error.
      expect(h.build(h.inject(h.file), { cwd: dir, ...h.outOpts(dir), [h.accepted]: [] })).toContain(h.file);
    });

    test("multiple attachments are refused, not truncated to the first", () => {
      const dir = workDir();
      expect(() => h.build("p", { cwd: dir, ...h.outOpts(dir), [h.accepted]: [h.file, h.file] })).toThrow(
        /exactly one file/,
      );
    });

    test("a modality the harness cannot take is refused, never ignored", () => {
      const dir = workDir();
      expect(() => h.build(h.file, { cwd: dir, ...h.outOpts(dir), images: ["shot.png"] })).toThrow(/opts\.images/);
      const wrong = h.accepted === "audio" ? "video" : "audio";
      expect(() => h.build(h.file, { cwd: dir, ...h.outOpts(dir), [wrong]: ["x"] })).toThrow(`opts.${wrong}`);
    });

    test("the attachment goes through the path barricade", () => {
      const dir = workDir();
      expect(() => h.build("p", { cwd: dir, ...h.outOpts(dir), [h.accepted]: ["../../etc/passwd"] })).toThrow(TypeError);
      expect(() => h.build("p", { cwd: dir, ...h.outOpts(dir), [h.accepted]: ["-rf"] })).toThrow(TypeError);
    });
  });
}

describe("per-capability modalities on the real adapters", () => {
  const byName = new Map<string, Adapter>(
    discoverAdapters(join(import.meta.dir, "..", "src", "adapters")).map((a) => [a.name, a]),
  );
  const unitModalities = (adapter: string, kind?: string) => {
    const a = byName.get(adapter);
    if (!a) throw new Error(`${adapter} not discovered`);
    const unit = resolveWorkUnit(a, kind);
    if ("error" in unit) throw new Error(unit.error);
    return unit.modalities;
  };

  test("agy: only the default kind consumes attachments; image and vision do not", () => {
    expect(unitModalities("agy")).toEqual({ image: true, pdf: true, audio: true, video: true });
    expect(unitModalities("agy", "image")).toBeUndefined();
    expect(unitModalities("agy", "vision")).toBeUndefined();
  });

  test("codex: both kinds attach input images via -i", () => {
    expect(unitModalities("codex")).toEqual({ image: true });
    expect(unitModalities("codex", "image")).toEqual({ image: true });
  });

  test("grok: the media kinds declare what they send; the text kind declares nothing", () => {
    expect(unitModalities("grok")).toBeUndefined();
    expect(unitModalities("grok", "image")).toEqual({ image: true });
    expect(unitModalities("grok", "video")).toEqual({ image: true, video: true });
  });

  test("kimi and mistral take no attachments", () => {
    expect(unitModalities("kimi")).toBeUndefined();
    expect(unitModalities("mistral")).toBeUndefined();
  });

  test("flat adapters: the module declaration lands on their single capability", () => {
    expect(unitModalities("claude")).toEqual({ image: true, pdf: true });
    expect(unitModalities("whisper")).toEqual({ audio: true });
    expect(unitModalities("shazam")).toEqual({ audio: true });
    expect(unitModalities("ffmpeg-frames")).toEqual({ video: true });
    expect(unitModalities("yt-dlp")).toBeUndefined();
  });

  test("invariant: harness-level modalities == union of its capabilities' modalities", () => {
    // Advertised (list_adapters) must equal consumed (dispatch): a harness flag no
    // kind honours is a false promise; a kind flag the harness hides is invisible.
    for (const a of byName.values()) {
      const union: Record<string, true> = {};
      for (const cap of Object.values(a.capabilities)) {
        for (const [k, v] of Object.entries(cap.modalities ?? {})) if (v === true) union[k] = true;
      }
      const advertised = Object.fromEntries(Object.entries(a.modalities ?? {}).filter(([, v]) => v === true));
      expect(advertised, a.name).toEqual(union);
    }
  });

  test("discovery rejects a capability with a malformed modalities declaration", () => {
    const dir = mkdtempSync(join(tmpdir(), "sdd-capmod-"));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, "badcap.ts"),
      `export const name = "badcap";
const fns = { buildArgs: () => ["x"], injectContract: (p) => p, parseResult: () => ({ status: "done", summary: "", artifacts: [], raw: "" }) };
export const capabilities = { default: { ...fns, modalities: { audio: "yes" } } };
`,
    );
    expect(discoverAdapters(dir).map((a) => a.name)).not.toContain("badcap");
  });
});
