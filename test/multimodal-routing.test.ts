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
import { resolveWorkUnit } from "../src/adapters/types.ts";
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
