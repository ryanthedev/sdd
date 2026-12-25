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

  test("a wrong model or parameter is an invalid_params refusal", async () => {
    for (const extra of [{ model: "grok-4.5" }, { params: { quality: "high" } }, { params: { seed: 1 } }]) {
      expect(await dispatch(budget, { ...picture, ...extra, dryRun: false })).toMatchObject({ code: "invalid_params" });
    }
  });
});
