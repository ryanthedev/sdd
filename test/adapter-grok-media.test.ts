/** grok's media kinds: the pure half (argv, parameter rules, estimates) and their place in dispatch and routing. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverAdapters } from "../src/adapters/discover.ts";
import * as grok from "../src/adapters/grok.ts";
import { resolveWorkUnit } from "../src/adapters/types.ts";
import { DEFAULT_TASK_PROFILES } from "../src/lib/task-profiles.ts";
import { createDispatchTool } from "../src/tools/dispatch.ts";
import { createRuntime } from "../src/tools/runtime.ts";
import type { DispatchOpts } from "../src/types.ts";

const dir = mkdtempSync(join(tmpdir(), "sdd-grok-adapter-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function kind(name: string) {
  const adapter = discoverAdapters(join(import.meta.dir, "../src/adapters")).find((a) => a.name === "grok");
  if (!adapter) throw new Error("grok was not discovered");
  const unit = resolveWorkUnit(adapter, name);
  if ("error" in unit) throw new Error(unit.error);
  return {
    unit,
    /** The script's own arguments. */
    flags(opts: DispatchOpts, prompt = "a cat") {
      const argv = unit.buildArgs(prompt, { cwd: dir, ...opts });
      return argv.slice(argv.findIndex((a) => a.endsWith("assets/grok-media.ts")) + 1);
    },
    usd: (opts: DispatchOpts) => unit.estimateCost?.("a cat", opts).costUsd,
  };
}

test("grok is in no automatic routing profile", () => {
  for (const profile of Object.values(DEFAULT_TASK_PROFILES)) {
    expect(profile.targets.map((t) => t.adapter)).not.toContain("grok");
  }
});

describe("image", () => {
  const image = kind("image");
  const out = join(dir, "out.jpg");

  test("runs the bundled script hermetically, prompt last and unchanged", () => {
    const argv = image.unit.buildArgs("--model $(x)", { cwd: dir, outputPath: "out.jpg", images: ["a.png", "/b.jpg"] });
    expect(argv.slice(0, 4)).toEqual(["bun", expect.stringMatching(/^--config=.*assets\/empty-bunfig\.toml$/), "--no-env-file", "run"]);
    expect(argv.slice(5)).toEqual([
      "--kind", "image", "--model", "grok-imagine-image-2.0", "--resolution", "1k", "--quality", "auto", "--out", out,
      "--image", join(dir, "a.png"), "--image", "/b.jpg", "--", "--model $(x)",
    ]);
    expect(image.unit.injectContract("p")).toBe("p");
  });

  test("refuses what the model or the kind does not take", () => {
    const cases: [DispatchOpts, RegExp][] = [
      [{ model: "grok-4.5" }, /model for the image kind must be one of grok-imagine-image-2\.0, grok-imagine-image/],
      [{ model: "grok-imagine-video-1.5" }, /model for the image kind/],
      [{ model: "" }, /model for the image kind/],
      [{ params: { quality: "high" } }, /quality must be one of low, medium, auto/],
      [{ model: "grok-imagine-image", params: { quality: "low" } }, /"quality" does not apply to grok-imagine-image/],
      [{ params: { resolution: "4k" } }, /resolution must be one of/],
      [{ params: { aspect_ratio: "7:3" } }, /aspect_ratio must be one of/],
      [{ images: ["1", "2", "3", "4", "5", "6"] }, /at most 5 input pictures/],
      [{ readOnly: true }, /readOnly/],
      [{ outputSchema: {} }, /outputSchema/],
      [{ isolation: "worktree" }, /isolation/],
    ];
    for (const [opts, why] of cases) {
      expect(() => image.usd({ outputPath: "out.jpg", ...opts })).toThrow(why);
      expect(() => image.flags({ outputPath: "out.jpg", ...opts })).toThrow(why);
    }
    expect(() => image.flags({ outputPath: "out.webp" })).toThrow(/must end with \.png or \.jpg or \.jpeg/);
    expect(() => image.flags({})).toThrow(/outputPath/);
    expect(() => image.flags({ outputPath: "a.png", images: ["./a.png"] })).toThrow(/overwrite/);
    expect(() => image.flags({ outputPath: "out.jpg" }, " ")).toThrow(/prompt/);
  });

  test("estimates", () => {
    const cases: [DispatchOpts, number][] = [
      [{}, 0.04],
      [{ params: { quality: "low", resolution: "1.5k" } }, 0.05],
      [{ params: { resolution: "2k" } }, 0.06],
      [{ params: { quality: "medium" } }, 0.06],
      [{ params: { quality: "medium", resolution: "2k" } }, 0.08],
      [{ images: ["a.png"] }, 0.07],
      [{ images: ["a.png", "b.png"], params: { quality: "low" } }, 0.06],
      [{ images: ["a.png"], params: { resolution: "1.5k" } }, 0.08],
      [{ model: "grok-imagine-image", images: ["a.png", "b.png"], params: { resolution: "2k" } }, 0.04],
    ];
    for (const [opts, usd] of cases) expect([opts, image.usd(opts)]).toEqual([opts, usd]);
  });
});

describe("video", () => {
  const video = kind("video");
  const V15 = "grok-imagine-video-1.5";
  const LITE = "grok-imagine-video-1.5-lite";
  const CLASSIC = "grok-imagine-video";
  const pics = (n: number) => Array.from({ length: n }, (_, i) => `${i}.png`);
  const clip = ["in.mp4"];

  test("argv: mode and model spelled out, only the flags the mode takes", () => {
    const out = join(dir, "out.mp4");
    const cases: [DispatchOpts, string[]][] = [
      [{}, ["--mode", "text", "--model", V15, "--duration", "6", "--resolution", "720p", "--out", out]],
      [{ model: LITE, images: ["a.png"] }, [
        "--mode", "animate", "--model", LITE, "--duration", "6", "--resolution", "720p", "--out", out, "--image", join(dir, "a.png"),
      ]],
      [{ images: ["a.png"], params: { mode: "reference", voices: ["eve"], aspect_ratio: "1:1" } }, [
        "--mode", "reference", "--model", V15, "--duration", "6", "--resolution", "720p", "--aspect_ratio", "1:1", "--out", out,
        "--voice", "eve", "--image", join(dir, "a.png"),
      ]],
      [{ video: clip, params: { mode: "edit" } }, ["--mode", "edit", "--model", CLASSIC, "--out", out, "--video", join(dir, "in.mp4")]],
      [{ video: clip, params: { mode: "extend" } }, [
        "--mode", "extend", "--model", CLASSIC, "--duration", "6", "--out", out, "--video", join(dir, "in.mp4"),
      ]],
    ];
    for (const [opts, flags] of cases) {
      expect(video.flags({ outputPath: "out.mp4", ...opts })).toEqual(["--kind", "video", ...flags, "--", "a cat"]);
    }
  });

  test("every combination a mode or model does not take is refused", () => {
    const cases: [DispatchOpts, RegExp][] = [
      [{ model: "grok-4.5" }, /model for the video kind must be one of/],
      [{ model: "grok-imagine-image-2.0" }, /model for the video kind/],
      [{ images: pics(2) }, /"frames".*"reference"/],
      [{ video: clip }, /"edit".*"extend"/],
      [{ params: { mode: "remix" } }, /mode must be one of/],
      [{ params: { mode: "text" }, images: pics(1) }, /mode text .* takes no input pictures/],
      [{ params: { mode: "text" }, video: clip }, /mode text takes no video input/],
      [{ params: { mode: "animate" } }, /exactly 1 input picture, got 0/],
      [{ images: pics(1), params: { aspect_ratio: "1:1" } }, /"aspect_ratio" does not apply to mode animate/],
      [{ images: pics(1), params: { mode: "frames" } }, /exactly 2 input pictures, got 1/],
      [{ images: pics(3), params: { mode: "frames" } }, /exactly 2 input pictures, got 3/],
      [{ images: pics(2), params: { mode: "frames", aspect_ratio: "1:1" } }, /does not apply to mode frames/],
      [{ images: pics(2), model: LITE, params: { mode: "frames" } }, /mode frames does not work with grok-imagine-video-1\.5-lite/],
      [{ images: pics(2), model: CLASSIC, params: { mode: "frames" } }, /mode frames does not work/],
      [{ params: { mode: "reference" } }, /1 to 14 input pictures, got 0/],
      [{ images: pics(15), params: { mode: "reference" } }, /1 to 14/],
      [{ images: pics(8), model: CLASSIC, params: { mode: "reference" } }, /1 to 7/],
      [{ images: pics(1), model: LITE, params: { mode: "reference" } }, /does not work with/],
      [{ images: pics(1), params: { mode: "reference", resolution: "1080p" } }, /up to 720p/],
      [{ images: pics(1), model: CLASSIC, params: { mode: "reference", duration: 11 } }, /from 1 to 10/],
      [{ images: pics(1), model: CLASSIC, params: { mode: "reference", voices: ["eve"] } }, /voices need/],
      [{ images: pics(1), params: { mode: "reference", voices: [] } }, /1 to 3 voice ids/],
      [{ images: pics(1), params: { mode: "reference", voices: ["a", "b", "c", "d"] } }, /1 to 3 voice ids/],
      [{ images: pics(1), params: { mode: "reference", voices: ["a b"] } }, /not a voice id/],
      [{ params: { voices: ["eve"] } }, /"voices" does not apply to mode text/],
      [{ model: CLASSIC, params: { resolution: "1080p" } }, /up to 720p/],
      ...[0, 16, 1.5, "6"].map((duration): [DispatchOpts, RegExp] => [{ params: { duration } }, /whole number of seconds from 1 to 15/]),
      [{ params: { mode: "edit" } }, /exactly one video input, got 0/],
      [{ video: ["a.mp4", "b.mp4"], params: { mode: "edit" } }, /exactly one video input, got 2/],
      [{ video: clip, images: pics(1), params: { mode: "edit" } }, /no input pictures/],
      [{ video: clip, model: V15, params: { mode: "edit" } }, /mode edit does not work with grok-imagine-video-1\.5; use grok-imagine-video$/],
      [{ video: clip, model: LITE, params: { mode: "extend" } }, /mode extend does not work/],
      ...["duration", "resolution", "aspect_ratio"].map((name): [DispatchOpts, RegExp] =>
        [{ video: clip, params: { mode: "edit", [name]: 5 } }, /does not apply to mode edit, which takes: no parameters/]),
      [{ video: clip, params: { mode: "extend", resolution: "720p" } }, /does not apply to mode extend/],
      ...[1, 11].map((duration): [DispatchOpts, RegExp] => [{ video: clip, params: { mode: "extend", duration } }, /from 2 to 10/]),
      [{ readOnly: true }, /readOnly/],
      [{ outputSchema: {} }, /outputSchema/],
      [{ isolation: "worktree" }, /isolation/],
    ];
    for (const [opts, why] of cases) {
      expect(() => video.usd({ outputPath: "out.mp4", ...opts })).toThrow(why);
      expect(() => video.flags({ outputPath: "out.mp4", ...opts })).toThrow(why);
    }
    expect(() => video.flags({})).toThrow(/outputPath/);
    expect(() => video.flags({ outputPath: "out.mov" })).toThrow(/must end with \.mp4/);
    expect(() => video.flags({ outputPath: "in.mp4", video: clip, params: { mode: "edit" } })).toThrow(/overwrite/);
  });

  test("estimates", () => {
    const cases: [DispatchOpts, number][] = [
      [{}, 0.84],
      [{ params: { duration: 1, resolution: "480p" } }, 0.08],
      [{ params: { duration: 15, resolution: "1080p" } }, 3.75],
      [{ model: LITE, params: { duration: 10, resolution: "480p" } }, 0.2],
      [{ model: LITE, params: { duration: 10 } }, 1.4],
      [{ model: CLASSIC, params: { duration: 10, resolution: "480p" } }, 0.5],
      [{ model: CLASSIC, images: pics(1), params: { duration: 10 } }, 0.71],
      [{ images: pics(2), params: { mode: "frames", duration: 1 } }, 0.16],
      [{ images: pics(14), params: { mode: "reference", duration: 1 } }, 0.28],
      [{ video: clip, params: { mode: "edit" } }, 0.696],
      [{ video: clip, params: { mode: "extend", duration: 5 } }, 0.55],
    ];
    for (const [opts, usd] of cases) expect([opts, video.usd(opts)]).toEqual([opts, usd]);
  });

  test("done needs the marker, the result line, the requested path and a real, fresh MP4", () => {
    const out = join(dir, "clip.mp4");
    const good = `SDD_GROK_RESULT:{"message":"clip ok"}\nVIDEO_SAVED: ${out}\n`;
    const parse = (stdout: string, outputPath = out, startedAtMs = Date.now()) =>
      video.unit.parseResult(stdout, "", 0, { cwd: dir, opts: { outputPath }, startedAtMs });
    expect(parse(good).status).toBe("failed");
    writeFileSync(out, "not a clip at all");
    expect(parse(good).summary).toContain("not a valid MP4");
    writeFileSync(out, "\0\0\0\x18ftypisom");
    expect(parse(good)).toMatchObject({ status: "done", summary: "grok: clip ok", artifacts: [out] });
    expect(parse(good.replace("VIDEO_SAVED", "IMAGE_SAVED")).summary).toContain("missing VIDEO_SAVED");
    expect(parse(`VIDEO_SAVED: ${out}`).summary).toContain("missing SDD_GROK_RESULT");
    expect(parse(good, join(dir, "other.mp4")).summary).toContain("does not match");
    expect(parse(good, out, Date.now() + 60_000).summary).toContain("predates");
  });
});

describe("dispatch", () => {
  // No key and no user config, so a refusal that ever broke could still not buy anything.
  const saved = { key: process.env.XAI_API_KEY, xdg: process.env.XDG_CONFIG_HOME };
  beforeAll(() => {
    delete process.env.XAI_API_KEY;
    process.env.XDG_CONFIG_HOME = join(dir, "no-config");
  });
  afterAll(() => {
    if (saved.key !== undefined) process.env.XAI_API_KEY = saved.key;
    if (saved.xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved.xdg;
  });

  const dispatch = async (budget: object, extra: object) => {
    mkdirSync(join(dir, "state"), { recursive: true });
    const budgetPath = join(dir, "budget.json");
    writeFileSync(budgetPath, JSON.stringify(budget));
    const rt = createRuntime({
      budgetPath, ledgerPath: join(dir, "state", "ledger.jsonl"), routerConfigPath: join(dir, "router.json"),
      cooldownPath: join(dir, "cooldowns.json"), jobStoreOptions: { logDir: join(dir, "logs") },
    });
    const result = await createDispatchTool(rt).handler({ adapter: "grok", prompt: "a cat", cwd: dir, dryRun: true, ...extra });
    expect(rt.jobStore.list()).toEqual([]);
    return { ...result.structuredContent, content: result.content };
  };
  const budget = { grok: { dailyUsd: 5, monthlyUsd: 20 } };
  const picture = { kind: "image", outputPath: join(dir, "out.jpg") };

  test("prices the job against the grok budget block and is refused without one", async () => {
    expect(await dispatch(budget, picture)).toMatchObject({ dryRun: true, kind: "image", estimateUsd: 0.04, budget: { allowed: true } });
    expect(await dispatch({}, picture)).toMatchObject({ budget: { allowed: false } });
    expect(await dispatch({}, { ...picture, dryRun: false })).toMatchObject({ code: "budget_refused" });
    expect(existsSync(join(dir, "state", "ledger.jsonl"))).toBe(false);
  });

  test("video is priced, and refused as invalid before the budget is looked at", async () => {
    const clip = { kind: "video", outputPath: join(dir, "out.mp4") };
    expect(await dispatch(budget, clip)).toMatchObject({ kind: "video", estimateUsd: 0.84, budget: { allowed: true } });
    expect(await dispatch({}, { ...clip, dryRun: false })).toMatchObject({ code: "budget_refused" });
    for (const extra of [{ images: ["a.png", "b.png"] }, { params: { duration: 1.5 } }, { model: "grok-4.5" }]) {
      expect(await dispatch(budget, { ...clip, ...extra, dryRun: false })).toMatchObject({ code: "invalid_params" });
    }
  });

  test("a grok budget block also covers text jobs: refused unless it allows unpriced ones", async () => {
    expect(await dispatch({}, {})).toMatchObject({ dryRun: true, kind: "default", budget: null });
    expect(await dispatch(budget, {})).toMatchObject({ estimateUsd: null, budget: { allowed: false } });
    expect(await dispatch({ grok: { ...budget.grok, allowUnpricedModels: true } }, {})).toMatchObject({ budget: { allowed: true } });
  });

  test("a wrong model or parameter is an invalid_params refusal", async () => {
    for (const extra of [{ model: "grok-4.5" }, { params: { quality: "high" } }, { params: { seed: 1 } }]) {
      expect(await dispatch(budget, { ...picture, ...extra, dryRun: false })).toMatchObject({ code: "invalid_params" });
    }
  });
});
