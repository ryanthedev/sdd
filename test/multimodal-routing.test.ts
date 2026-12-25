/**
 * Multimodal routing: the visual/audio/video/transcribe built-in profiles, the
 * dispatch `images`/`audio`/`video` inputs (forwarded on DispatchOpts, used to
 * filter auto/fallback candidates by `adapter.modalities`, and refused with
 * `unsupported_modality` on an explicit adapter that can't take them), and the
 * `modalities` field / summary in list_adapters.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolveTargetOptions } from "../src/lib/task-profiles.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverAdapters } from "../src/adapters/discover.ts";
import { resolveWorkUnit, type WorkUnit } from "../src/adapters/types.ts";
import * as realAgy from "../src/adapters/agy.ts";
import * as realClaude from "../src/adapters/claude.ts";
import * as realCodex from "../src/adapters/codex.ts";
import * as realWhisper from "../src/adapters/whisper.ts";
import { clearCooldowns } from "../src/lib/cooldown.ts";
import { clearLimitsCache } from "../src/lib/limits.ts";
import { DEFAULT_TASK_PROFILES } from "../src/lib/task-profiles.ts";
import { createDispatchTool } from "../src/tools/dispatch.ts";
import { createListAdaptersTool } from "../src/tools/list-adapters.ts";
import { createRuntime, type Runtime } from "../src/tools/runtime.ts";
import type { AdapterModalities, DispatchOpts } from "../src/types.ts";

const tempDirs: string[] = [];
let savedApiKey: string | undefined;
beforeEach(() => {
  // A claude fixture under ANTHROPIC_API_KEY would be re-tiered as metered.
  savedApiKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
});
afterEach(() => {
  if (savedApiKey !== undefined) process.env.ANTHROPIC_API_KEY = savedApiKey;
  clearCooldowns();
  clearLimitsCache();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Mirror the REAL adapters' declared modalities so routing is tested against production capability data. */
const FIXTURE_MODALITIES: Record<string, AdapterModalities> = {
  claude: realClaude.modalities,
  codex: realCodex.modalities,
  agy: realAgy.modalities,
  whisper: realWhisper.modalities,
};

function adapterSrc(name: string, modalities: AdapterModalities | undefined): string {
  return `export const name = ${JSON.stringify(name)};
export const binary = ${JSON.stringify(process.execPath)};
export const supportsReadOnly = true;
export const effortLevels = ["low", "medium", "high", "xhigh", "max"];
${modalities !== undefined ? `export const modalities = ${JSON.stringify(modalities)};` : ""}
export function buildArgs(p) { return [${JSON.stringify(process.execPath)}, "-e", "console.log('OK')"]; }
export function injectContract(p) { return p; }
export function parseResult(s) { return { status: "done", summary: s.trim(), artifacts: [], raw: s }; }
`;
}

interface Fixture {
  rt: Runtime;
  dir: string;
  calls: { adapter: string; opts: DispatchOpts }[];
}

function setup(config: Record<string, unknown> = {}, extra: Record<string, AdapterModalities | undefined> = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "sdd-mm-"));
  tempDirs.push(dir);
  const adaptersDir = join(dir, "adapters");
  mkdirSync(adaptersDir);
  for (const [n, m] of Object.entries({ ...FIXTURE_MODALITIES, ...extra })) {
    writeFileSync(join(adaptersDir, `${n}.ts`), adapterSrc(n, m));
  }
  const cfgPath = join(dir, "router.json");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      billingTier: { claude: "prepaid", codex: "prepaid", agy: "prepaid", whisper: "local", plain: "prepaid" },
      ...config,
    }),
  );
  const rt = createRuntime({
    adaptersDir,
    routerConfigPath: cfgPath,
    routeHistoryPath: join(dir, "route-history.jsonl"),
    cooldownPath: join(dir, "cooldowns.json"),
    jobStoreOptions: { logDir: join(dir, "logs") },
  });
  const calls: Fixture["calls"] = [];
  rt.jobStore.dispatch = (unit, _prompt, o = {}) => {
    calls.push({ adapter: unit.name, opts: o });
    return `job_${calls.length}`;
  };
  return { rt, dir, calls };
}

function payload(r: { structuredContent?: unknown }): Record<string, unknown> {
  const sc = r.structuredContent;
  if (typeof sc !== "object" || sc === null) throw new Error("no structuredContent");
  return { ...sc };
}

function text(r: { content: { type: string; text?: string }[] }): string {
  return r.content.map((c) => c.text ?? "").join("\n");
}

describe("built-in multimodal profiles", () => {
  test("visual is read-only and spans claude/codex/agy with medium tiers", () => {
    const p = DEFAULT_TASK_PROFILES.visual;
    expect(p?.readOnly).toBe(true);
    expect(p?.kind).toBeUndefined();
    expect(p?.targets).toEqual([
      { adapter: "claude", model: "sonnet", effort: "medium" },
      { adapter: "codex", model: "gpt-6.3-astra", effort: "medium" },
      { adapter: "agy", model: "gemini-4-neon-medium" },
    ]);
  });

  test("audio and video are read-only agy gemini-4-carbon-high with no kind and no redundant effort", () => {
    for (const n of ["audio", "video"]) {
      const p = DEFAULT_TASK_PROFILES[n];
      expect(p?.name).toBe(n);
      expect(p?.readOnly).toBe(true);
      expect(p?.kind).toBeUndefined();
      expect(p?.targets).toEqual([{ adapter: "agy", model: "gemini-4-carbon-high" }]);
    }
  });

  test("transcribe routes to whisper", () => {
    expect(DEFAULT_TASK_PROFILES.transcribe?.targets).toEqual([{ adapter: "whisper" }]);
  });

  test("the existing vision (video-fusion) profile is unchanged", () => {
    expect(DEFAULT_TASK_PROFILES.vision).toEqual({
      name: "vision",
      description: "Fuse a transcript and keyframes into one understanding JSON.",
      kind: "vision",
      targets: [{ adapter: "agy", model: "gemini-4-carbon-high", kind: "vision" }],
    });
  });

  test("every profile target can accept its profile's media modality per the real adapters", () => {
    const need: Record<string, keyof AdapterModalities> = { visual: "image", audio: "audio", video: "video", transcribe: "audio" };
    for (const [p, m] of Object.entries(need)) {
      for (const t of DEFAULT_TASK_PROFILES[p]?.targets ?? []) expect(FIXTURE_MODALITIES[t.adapter]?.[m]).toBe(true);
    }
  });
});

describe("dispatch media inputs", () => {
  test("auto-routing with audio[] skips claude/codex and routes to agy", async () => {
    const f = setup();
    const r = await createDispatchTool(f.rt).handler({ adapter: "auto", prompt: "p", cwd: f.dir, audio: ["a.wav"] });
    expect(r.isError).toBeUndefined();
    expect(payload(r).adapter).toBe("agy");
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.opts.audio).toEqual(["a.wav"]);
  });

  test("auto with audio[] never considers claude/codex: excluding agy leaves no compatible candidate", async () => {
    const f = setup();
    const r = await createDispatchTool(f.rt).handler({
      adapter: "auto",
      prompt: "p",
      cwd: f.dir,
      exclude: ["agy"],
      audio: ["a.wav"],
    });
    expect(r.isError).toBe(true);
    expect(payload(r).code).toBe("no_healthy_adapter");
    expect(f.calls).toHaveLength(0);
    // Control: the same call without audio routes to claude/codex.
    const ok = await createDispatchTool(f.rt).handler({ adapter: "auto", prompt: "p", cwd: f.dir, exclude: ["agy"] });
    expect(ok.isError).toBeUndefined();
    expect(["claude", "codex"]).toContain(String(payload(ok).adapter));
  });

  test("auto with the audio profile applies its target defaults and readOnly", async () => {
    const f = setup();
    const r = await createDispatchTool(f.rt).handler({
      adapter: "auto",
      profile: "audio",
      prompt: "p",
      cwd: f.dir,
      audio: ["a.wav"],
    });
    expect(r.isError).toBeUndefined();
    expect(payload(r).adapter).toBe("agy");
    expect(f.calls[0]?.opts).toEqual({ cwd: f.dir, model: "gemini-4-carbon-high", readOnly: true, audio: ["a.wav"] });
  });

  test("auto with the video profile forwards video[] to agy read-only", async () => {
    const f = setup();
    const r = await createDispatchTool(f.rt).handler({ adapter: "auto", profile: "video", prompt: "p", cwd: f.dir, video: ["v.mp4"] });
    expect(r.isError).toBeUndefined();
    expect(f.calls[0]?.adapter).toBe("agy");
    expect(f.calls[0]?.opts).toMatchObject({ model: "gemini-4-carbon-high", readOnly: true, video: ["v.mp4"] });
  });

  test("auto with images[] on the visual profile routes to an image-capable target and applies its spec", async () => {
    // agy excluded: with cached-only limits the gate ranks probe-healthy agy ahead of
    // claude/codex ("limits not cached"), so exclusion pins the claude target under test.
    const f = setup();
    const r = await createDispatchTool(f.rt).handler({
      adapter: "auto",
      profile: "visual",
      exclude: ["agy"],
      prompt: "p",
      cwd: f.dir,
      images: ["shot.png"],
    });
    expect(r.isError).toBeUndefined();
    expect(payload(r).adapter).toBe("claude");
    expect(f.calls[0]?.opts).toEqual({
      cwd: f.dir,
      model: "sonnet",
      effort: "medium",
      readOnly: true,
      images: ["shot.png"],
    });
  });

  test("auto with images[] + audio[] needs both modalities and lands on agy", async () => {
    const f = setup();
    const r = await createDispatchTool(f.rt).handler({
      adapter: "auto",
      profile: "visual",
      prompt: "p",
      cwd: f.dir,
      images: ["shot.png"],
      audio: ["a.wav"],
    });
    expect(r.isError).toBeUndefined();
    expect(payload(r).adapter).toBe("agy");
    expect(f.calls[0]?.opts).toMatchObject({ images: ["shot.png"], audio: ["a.wav"], model: "gemini-4-neon-medium" });
  });

  test("auto with no compatible candidate fails cleanly without dispatching", async () => {
    const f = setup();
    const r = await createDispatchTool(f.rt).handler({
      adapter: "auto",
      profile: "visual",
      exclude: ["agy"],
      prompt: "p",
      cwd: f.dir,
      video: ["v.mp4"],
    });
    expect(r.isError).toBe(true);
    expect(payload(r).code).toBe("no_healthy_adapter");
    expect(f.calls).toHaveLength(0);
  });

  test("explicit adapter lacking the modality is refused with unsupported_modality listing supporters", async () => {
    const f = setup({}, { plain: undefined });
    const r = await createDispatchTool(f.rt).handler({ adapter: "codex", prompt: "p", cwd: f.dir, audio: ["a.wav"] });
    expect(r.isError).toBe(true);
    const p = payload(r);
    expect(p.code).toBe("unsupported_modality");
    expect(p.adapter).toBe("codex");
    expect(p.missing).toEqual(["audio"]);
    expect(p.supporting).toEqual(["agy", "whisper"]);
    expect(text(r)).toContain("agy, whisper");
    expect(f.calls).toHaveLength(0);
  });

  test("an adapter with no modalities export supports no media", async () => {
    const f = setup({}, { plain: undefined });
    const r = await createDispatchTool(f.rt).handler({ adapter: "plain", prompt: "p", cwd: f.dir, images: ["x.png"] });
    expect(payload(r).code).toBe("unsupported_modality");
    expect(payload(r).supporting).toEqual(["agy", "claude", "codex"]);
  });

  test("explicit adapter refusal fires even when a compatible fallback is listed", async () => {
    const f = setup();
    const r = await createDispatchTool(f.rt).handler({
      adapter: "claude",
      fallback: ["agy"],
      prompt: "p",
      cwd: f.dir,
      video: ["v.mp4"],
    });
    expect(payload(r).code).toBe("unsupported_modality");
    expect(f.calls).toHaveLength(0);
  });

  test("explicit adapter that supports the modality dispatches with media forwarded", async () => {
    const f = setup();
    const r = await createDispatchTool(f.rt).handler({ adapter: "codex", prompt: "p", cwd: f.dir, images: ["a.png", "b.png"] });
    expect(r.isError).toBeUndefined();
    expect(f.calls[0]).toEqual({ adapter: "codex", opts: { cwd: f.dir, images: ["a.png", "b.png"] } });
  });

  test("fallback routing skips candidates lacking the modality", async () => {
    // Primary agy is disabled, so the gate blocks it and fallbacks are walked in order.
    const f = setup({ disabled: ["agy"] });
    const r = await createDispatchTool(f.rt).handler({
      adapter: "agy",
      fallback: ["codex", "claude", "whisper"],
      prompt: "p",
      cwd: f.dir,
      audio: ["a.wav"],
    });
    expect(r.isError).toBeUndefined();
    expect(payload(r).adapter).toBe("whisper");
    expect(payload(r).routedFrom).toBe("agy");
    expect(f.calls[0]?.opts.audio).toEqual(["a.wav"]);
  });

  test("empty media arrays request no modality and do not constrain routing", async () => {
    const f = setup();
    const r = await createDispatchTool(f.rt).handler({ adapter: "codex", prompt: "p", cwd: f.dir, audio: [] });
    expect(r.isError).toBeUndefined();
    expect(f.calls[0]?.opts.audio).toEqual([]);
  });

  test("transcribe profile resolves to whisper on auto", async () => {
    const f = setup();
    const r = await createDispatchTool(f.rt).handler({ adapter: "auto", profile: "transcribe", prompt: "a.wav", cwd: f.dir });
    expect(r.isError).toBeUndefined();
    expect(payload(r).adapter).toBe("whisper");
  });
});

describe("list_adapters modalities", () => {
  test("structured output carries modalities and summary lines name them after the PATH prefix", async () => {
    const f = setup({}, { plain: undefined });
    const r = await createListAdaptersTool(f.rt).handler({});
    const adapters = payload(r).adapters;
    if (!Array.isArray(adapters)) throw new Error("adapters missing");
    const byName = new Map<string, Record<string, unknown>>();
    for (const a of adapters) if (typeof a === "object" && a !== null && "name" in a) byName.set(String(a.name), { ...a });
    expect(byName.get("agy")?.modalities).toEqual({ image: true, pdf: true, audio: true, video: true });
    expect(byName.get("codex")?.modalities).toEqual({ image: true });
    expect(byName.get("plain")).toBeDefined();
    expect("modalities" in (byName.get("plain") ?? {})).toBe(false);

    const lines = text(r).split("\n");
    const line = (n: string) => lines.find((l) => l.startsWith(`${n} — `)) ?? "";
    expect(line("agy")).toMatch(/^agy — binary present on PATH — .*modalities: image, pdf, audio, video/);
    expect(line("claude")).toContain("modalities: image, pdf");
    expect(line("whisper")).toContain("modalities: audio");
    expect(line("plain")).toMatch(/^plain — binary present on PATH/);
    expect(line("plain")).not.toContain("modalities");
  });
});

describe("profile specs are dispatchable on the REAL adapters", () => {
  test("each multimodal profile target's resolved opts + its media build a valid argv", () => {
    const cwd = mkdtempSync(join(tmpdir(), "sdd-mm-real-"));
    tempDirs.push(cwd);
    for (const file of ["shot.png", "clip.wav", "clip.mp4"]) writeFileSync(join(cwd, file), "x");
    const media: Record<string, Partial<DispatchOpts>> = {
      visual: { images: ["shot.png"] },
      audio: { audio: ["clip.wav"] },
      video: { video: ["clip.mp4"] },
    };
    const adapters = discoverAdapters(join(import.meta.dir, "..", "src", "adapters"));
    for (const [profileName, extra] of Object.entries(media)) {
      const profile = DEFAULT_TASK_PROFILES[profileName];
      if (!profile) throw new Error(`missing profile ${profileName}`);
      for (const target of profile.targets) {
        const adapter = adapters.find((a) => a.name === target.adapter);
        if (!adapter) throw new Error(`real adapter ${target.adapter} not discovered`);
        const { adapter: _a, kind, ...spec } = resolveTargetOptions(target, {}, profile);
        expect(spec.readOnly).toBe(true);
        const unit = resolveWorkUnit(adapter, kind);
        if ("error" in unit) throw new Error(unit.error);
        const argv = unit.buildArgs(unit.injectContract("describe the attachment"), { cwd, ...spec, ...extra });
        expect(argv.length, `${profileName}/${target.adapter}`).toBeGreaterThan(0);
      }
    }
  });
});

/**
 * Dispatch over the REAL adapters dir, capturing the resolved WorkUnit instead
 * of spawning, so the test then builds the argv the JobStore would run. This is
 * what catches a capability that accepts the dispatch but drops the media.
 */
function realSetup(config: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sdd-mm-realdispatch-"));
  tempDirs.push(dir);
  for (const file of ["shot.png", "clip.wav", "other.wav", "clip.mp4"]) writeFileSync(join(dir, file), "x");
  const cfgPath = join(dir, "router.json");
  writeFileSync(cfgPath, JSON.stringify(config));
  const rt = createRuntime({
    adaptersDir: join(import.meta.dir, "..", "src", "adapters"),
    routerConfigPath: cfgPath,
    routeHistoryPath: join(dir, "route-history.jsonl"),
    cooldownPath: join(dir, "cooldowns.json"),
    jobStoreOptions: { logDir: join(dir, "logs") },
  });
  const units: { unit: WorkUnit; prompt: string; opts: DispatchOpts }[] = [];
  rt.jobStore.dispatch = (unit, prompt, o = {}) => {
    units.push({ unit, prompt, opts: o });
    return `job_${units.length}`;
  };
  const argvOf = (i: number): string[] => {
    const u = units[i];
    if (!u) throw new Error(`no dispatch #${i}`);
    return u.unit.buildArgs(u.unit.injectContract(u.prompt), { ...u.opts, cwd: dir });
  };
  return { rt, dir, units, argvOf };
}

describe("modality checks follow the RESOLVED capability, not the harness", () => {
  test("explicit whisper transcribes the attached audio, not the instruction prompt", async () => {
    const f = realSetup();
    const r = await createDispatchTool(f.rt).handler({
      adapter: "whisper",
      prompt: "transcribe this",
      cwd: f.dir,
      outputDir: join(f.dir, "out"),
      audio: ["clip.wav"],
    });
    expect(r.isError).toBeUndefined();
    const argv = f.argvOf(0);
    expect(argv).toContain(join(f.dir, "clip.wav"));
    expect(argv).not.toContain("transcribe this");
  });

  test("whisper: an attachment wins over a prompt naming a different file", async () => {
    const f = realSetup();
    await createDispatchTool(f.rt).handler({
      adapter: "whisper",
      prompt: "other.wav",
      cwd: f.dir,
      outputDir: join(f.dir, "out"),
      audio: ["clip.wav"],
    });
    const argv = f.argvOf(0);
    expect(argv).toContain(join(f.dir, "clip.wav"));
    expect(argv.some((a) => a.endsWith("other.wav"))).toBe(false);
  });

  test("whisper legacy prompt-as-path dispatch still builds", async () => {
    const f = realSetup();
    const r = await createDispatchTool(f.rt).handler({
      adapter: "whisper",
      prompt: "clip.wav",
      cwd: f.dir,
      outputDir: join(f.dir, "out"),
    });
    expect(r.isError).toBeUndefined();
    expect(f.argvOf(0)).toContain("clip.wav");
  });

  test("whisper with two audio attachments: the built argv refuses (never truncates)", async () => {
    const f = realSetup();
    await createDispatchTool(f.rt).handler({
      adapter: "whisper",
      prompt: "p",
      cwd: f.dir,
      outputDir: join(f.dir, "out"),
      audio: ["clip.wav", "other.wav"],
    });
    expect(() => f.argvOf(0)).toThrow(/exactly one file/);
  });

  test("whisper with two audio attachments through the REAL JobStore fails before spawn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sdd-mm-realstore-"));
    tempDirs.push(dir);
    for (const file of ["clip.wav", "other.wav"]) writeFileSync(join(dir, file), "x");
    const cfgPath = join(dir, "router.json");
    writeFileSync(cfgPath, "{}");
    const rt = createRuntime({
      adaptersDir: join(import.meta.dir, "..", "src", "adapters"),
      routerConfigPath: cfgPath,
      routeHistoryPath: join(dir, "route-history.jsonl"),
      cooldownPath: join(dir, "cooldowns.json"),
      jobStoreOptions: { logDir: join(dir, "logs") },
    });
    const r = await createDispatchTool(rt).handler({
      adapter: "whisper",
      prompt: "transcribe",
      cwd: dir,
      outputDir: join(dir, "out"),
      audio: ["clip.wav", "other.wav"],
    });
    expect(r.isError).toBe(true);
    expect(payload(r).code).toBe("dispatch_failed");
    expect(text(r)).toContain("exactly one file");
    expect(rt.jobStore.list()).toHaveLength(0);
  });

  test("agy kind image + audio[] is refused with unsupported_modality naming the kind", async () => {
    const f = realSetup();
    const r = await createDispatchTool(f.rt).handler({
      adapter: "agy",
      kind: "image",
      prompt: "p",
      cwd: f.dir,
      outputPath: join(f.dir, "o.png"),
      audio: ["clip.wav"],
    });
    expect(r.isError).toBe(true);
    const p = payload(r);
    expect(p.code).toBe("unsupported_modality");
    expect(p.adapter).toBe("agy");
    expect(p.kind).toBe("image");
    expect(p.missing).toEqual(["audio"]);
    expect(p.supporting).toContain("agy");
    expect(p.supporting).toContain("whisper");
    expect(p.supporting).not.toContain("agy#image");
    expect(text(r)).toContain('kind "image"');
    expect(f.units).toHaveLength(0);
  });

  test("agy kind vision + video[] is refused (vision ignores the media arrays)", async () => {
    const f = realSetup();
    const r = await createDispatchTool(f.rt).handler({
      adapter: "agy",
      kind: "vision",
      prompt: "p",
      cwd: f.dir,
      video: ["clip.mp4"],
    });
    expect(payload(r).code).toBe("unsupported_modality");
    expect(payload(r).kind).toBe("vision");
    expect(f.units).toHaveLength(0);
  });

  test("the vision PROFILE (kind from profile, not caller) with video[] is refused too", async () => {
    const f = realSetup();
    const r = await createDispatchTool(f.rt).handler({
      adapter: "agy",
      profile: "vision",
      prompt: "p",
      cwd: f.dir,
      video: ["clip.mp4"],
    });
    expect(payload(r).code).toBe("unsupported_modality");
    expect(payload(r).kind).toBe("vision");
    expect(f.units).toHaveLength(0);
  });

  test("legacy vision calls without media arrays still dispatch", async () => {
    const f = realSetup();
    const r = await createDispatchTool(f.rt).handler({ adapter: "agy", kind: "vision", prompt: "p", cwd: f.dir });
    expect(r.isError).toBeUndefined();
    expect(f.units[0]?.unit.kind).toBe("vision");
    const viaProfile = await createDispatchTool(f.rt).handler({ adapter: "agy", profile: "vision", prompt: "p", cwd: f.dir });
    expect(viaProfile.isError).toBeUndefined();
    expect(f.units[1]?.unit.kind).toBe("vision");
  });

  test("agy default kind with audio[] dispatches and the argv names the attachment", async () => {
    const f = realSetup();
    const r = await createDispatchTool(f.rt).handler({ adapter: "agy", prompt: "p", cwd: f.dir, audio: ["clip.wav"] });
    expect(r.isError).toBeUndefined();
    expect(f.argvOf(0).join("\n")).toContain(join(f.dir, "clip.wav"));
  });

  test("codex kind image accepts reference images (shares the -i attachment path)", async () => {
    const f = realSetup();
    const r = await createDispatchTool(f.rt).handler({
      adapter: "codex",
      kind: "image",
      prompt: "p",
      cwd: f.dir,
      outputPath: join(f.dir, "o.png"),
      images: ["shot.png"],
    });
    expect(r.isError).toBeUndefined();
    const argv = f.argvOf(0);
    expect(argv[argv.indexOf("-i") + 1]).toBe(join(f.dir, "shot.png"));
  });

  test("kimi + images[] is refused, and so is grok's text kind; grok's image kind is named instead", async () => {
    const f = realSetup();
    for (const adapter of ["kimi", "grok"]) {
      const r = await createDispatchTool(f.rt).handler({ adapter, prompt: "p", cwd: f.dir, images: ["shot.png"] });
      expect(payload(r).code).toBe("unsupported_modality");
      expect(payload(r).supporting).not.toContain(adapter);
      expect(payload(r).supporting).toContain("grok#image");
    }
  });
});

describe("auto/fallback routing filters by the kind each candidate would run", () => {
  const MULTI_SRC = (name: string) => `export const name = ${JSON.stringify(name)};
export const binary = ${JSON.stringify(process.execPath)};
export const supportsReadOnly = true;
export const modalities = { image: true, audio: true, video: true };
const fns = {
  buildArgs: () => [${JSON.stringify(process.execPath)}, "-e", "console.log('OK')"],
  injectContract: (p) => p,
  parseResult: (s) => ({ status: "done", summary: s.trim(), artifacts: [], raw: s }),
};
export const capabilities = { default: { ...fns, modalities }, gen: { ...fns } };
export const defaultKind = "default";
`;

  test("auto with a profile whose target pins a media-blind kind skips it", async () => {
    const f = setup({
      billingTier: { multi: "prepaid", agy: "prepaid", claude: "prepaid", codex: "prepaid", whisper: "local" },
      profiles: { gen: { targets: [{ adapter: "multi", kind: "gen" }, { adapter: "agy" }] } },
    });
    writeFileSync(join(f.dir, "adapters", "multi.ts"), MULTI_SRC("multi"));
    const r = await createDispatchTool(f.rt).handler({ adapter: "auto", profile: "gen", prompt: "p", cwd: f.dir, audio: ["a.wav"] });
    expect(r.isError).toBeUndefined();
    expect(payload(r).adapter).toBe("agy");
    // Control: same profile without media picks the gen-kind target.
    const ctl = await createDispatchTool(f.rt).handler({ adapter: "auto", profile: "gen", prompt: "p", cwd: f.dir, exclude: ["agy"] });
    expect(payload(ctl).adapter).toBe("multi");
    expect(payload(ctl).kind).toBe("gen");
  });

  test("auto with a caller kind that drops media has no compatible candidate", async () => {
    const f = setup({ billingTier: { multi: "prepaid" } });
    writeFileSync(join(f.dir, "adapters", "multi.ts"), MULTI_SRC("multi"));
    const r = await createDispatchTool(f.rt).handler({
      adapter: "auto",
      kind: "gen",
      fallback: ["multi"],
      prompt: "p",
      cwd: f.dir,
      audio: ["a.wav"],
    });
    expect(r.isError).toBe(true);
    expect(f.calls).toHaveLength(0);
  });

  test("fallback skips a candidate whose profile-pinned kind drops the media", async () => {
    const f = setup({
      disabled: ["agy"],
      profiles: { gen: { targets: [{ adapter: "multi", kind: "gen" }, { adapter: "whisper" }] } },
    });
    writeFileSync(join(f.dir, "adapters", "multi.ts"), MULTI_SRC("multi"));
    const r = await createDispatchTool(f.rt).handler({
      adapter: "agy",
      profile: "gen",
      fallback: ["multi", "whisper"],
      prompt: "p",
      cwd: f.dir,
      audio: ["a.wav"],
    });
    expect(r.isError).toBeUndefined();
    expect(payload(r).adapter).toBe("whisper");
    expect(payload(r).routedFrom).toBe("agy");
  });

  test("explicit kind that drops media is refused; supporting lists only consuming kinds", async () => {
    const f = setup();
    writeFileSync(join(f.dir, "adapters", "multi.ts"), MULTI_SRC("multi"));
    const r = await createDispatchTool(f.rt).handler({ adapter: "multi", prompt: "p", cwd: f.dir, audio: ["a.wav"] });
    // The default kind consumes audio, so the harness default is fine.
    expect(r.isError).toBeUndefined();
    const refused = await createDispatchTool(f.rt).handler({ adapter: "multi", kind: "gen", prompt: "p", cwd: f.dir, audio: ["a.wav"] });
    expect(payload(refused).code).toBe("unsupported_modality");
    expect(payload(refused).supporting).toContain("multi");
    expect(payload(refused).supporting).not.toContain("multi#gen");
  });
});

test("auto and fallback validate params on the selected capability before spawn", async () => {
  const f = setup({ disabled: ["agy"] });
  writeFileSync(join(f.dir, "adapters", "agy.ts"), adapterSrc("agy", realAgy.modalities) +
    'export const paramSchema = { required: ["model"] };');
  const tool = createDispatchTool(f.rt);
  const args = { prompt: "p", cwd: f.dir, params: { model: "nested" } };
  const auto = await tool.handler({ ...args, adapter: "auto" });
  expect(payload(auto).code).toBe("invalid_params");
  const fallback = await tool.handler({ ...args, adapter: "agy", fallback: ["codex"] });
  expect(payload(fallback).code).toBe("invalid_params");
  expect(f.calls).toHaveLength(0);
});

test("list_adapters reports schemas only on the capabilities that declare them", async () => {
  const f = setup();
  writeFileSync(join(f.dir, "adapters", "multi.ts"), adapterSrc("multi", undefined) + `
    const base = { buildArgs, injectContract, parseResult };
    export const capabilities = { free: base, paid: { ...base, paramSchema: { required: ["n"] } } };
  `);
  const list = await createListAdaptersTool(f.rt).handler({});
  expect(payload(list).adapters).toContainEqual(expect.objectContaining({
    name: "multi",
    capabilities: [
      { kind: "free", modalities: {} },
      { kind: "paid", modalities: {}, paramSchema: { required: ["n"] } },
    ],
  }));
});
