/** image-api adapter: the pure half (argv, parameter rules, estimates, parsing) and its place in routing. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as imageApi from "../src/adapters/image-api.ts";
import { discoverAdapters } from "../src/adapters/discover.ts";
import { resolveWorkUnit } from "../src/adapters/types.ts";
import { DEFAULT_ROUTER_CONFIG } from "../src/lib/credit-policy.ts";
import { readAdapterModels } from "../src/lib/models.ts";
import { createDispatchTool } from "../src/tools/dispatch.ts";
import { createRuntime } from "../src/tools/runtime.ts";
import type { DispatchOpts } from "../src/types.ts";

const { buildArgs, estimateCost, injectContract, parseResult, parseUsage } = imageApi;
const dir = mkdtempSync(join(tmpdir(), "sdd-image-api-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const out = join(dir, "out.png");
const args = (opts: DispatchOpts = {}, prompt = "a cat") => buildArgs(prompt, { cwd: dir, outputPath: out, ...opts });
const afterScript = (argv: string[]) => argv.slice(argv.findIndex((a) => a.endsWith("assets/image-api.ts")) + 1);

function adapter() {
  const found = discoverAdapters(join(import.meta.dir, "../src/adapters")).find((a) => a.name === "image-api");
  if (!found) throw new Error("image-api was not discovered");
  return found;
}

describe("registration", () => {
  test("is discovered with one kind, image, which is the default and reads pictures", () => {
    const unit = resolveWorkUnit(adapter());
    if ("error" in unit) throw new Error(unit.error);
    expect(unit.kind).toBe("image");
    expect(unit.modalities).toEqual({ image: true });
    expect(unit.envAllowlist).toEqual(["AI_GATEWAY_API_KEY"]);
    expect(adapter().modalities).toEqual({ image: true });
    expect(adapter().probeable).toBe(false);
    expect(Object.keys(adapter().capabilities)).toEqual(["image"]);
  });

  test("is metered and in no built-in profile", () => {
    expect(DEFAULT_ROUTER_CONFIG.billingTier["image-api"]).toBe("metered");
    for (const profile of Object.values(DEFAULT_ROUTER_CONFIG.profiles)) {
      expect(profile.targets.map((t) => t.adapter)).not.toContain("image-api");
    }
  });

  test("list_models names the three models", async () => {
    const result = await readAdapterModels(adapter());
    if (!result.ok) throw new Error(result.error);
    expect(result.snapshot.models.map((m) => [m.id, m.isDefault ?? false])).toEqual([
      ["nano-banana-3", true], ["seedream-5.5", false], ["gpt-image-2.6", false],
    ]);
  });
});

describe("buildArgs", () => {
  test("runs the bundled script hermetically, flags first, prompt last and unchanged", () => {
    const prompt = "--not a flag\n$(rm -rf /) `x`";
    const argv = args({}, injectContract(prompt));
    expect(argv[0]).toBe("bun");
    expect(argv[1]).toMatch(/^--config=.*assets\/empty-bunfig\.toml$/);
    expect(argv.slice(2, 4)).toEqual(["--no-env-file", "run"]);
    expect(afterScript(argv)).toEqual([
      "--model", "nano-banana-3", "--aspect", "21:9", "--resolution", "2K", "--out", out, "--", prompt,
    ]);
  });

  test("resolves defaults per model and passes input pictures in order", () => {
    expect(afterScript(args({ model: "seedream-5.5", images: ["a.png", "/tmp/b.jpg"] }))).toEqual([
      "--model", "seedream-5.5", "--size", "2048x864", "--out", out,
      "--image", join(dir, "a.png"), "--image", "/tmp/b.jpg", "--", "a cat",
    ]);
    expect(afterScript(args({ model: "gpt-image-2.6", params: { quality: "low", size: "1024x1024" } }))).toEqual([
      "--model", "gpt-image-2.6", "--size", "1024x1024", "--quality", "low", "--out", out, "--", "a cat",
    ]);
  });

  test("refuses an unknown model with the list", () => {
    expect(() => args({ model: "dall-e" })).toThrow(/unknown model "dall-e".*nano-banana-3, seedream-5.5, gpt-image-2.6/);
  });

  test("refuses a parameter that does not apply to the model", () => {
    const wrong: [string | undefined, Record<string, unknown>][] = [
      [undefined, { size: "2048x864" }], [undefined, { quality: "high" }],
      ["seedream-5.5", { quality: "high" }], ["seedream-5.5", { aspect: "1:1" }],
      ["gpt-image-2.6", { resolution: "2K" }], ["gpt-image-2.6", { aspect: "1:1" }],
    ];
    for (const [model, params] of wrong) {
      expect(() => args({ ...(model ? { model } : {}), params })).toThrow(/does not apply to/);
    }
  });

  test("refuses bad values, options that would waste money, and more than 10 pictures", () => {
    for (const aspect of ["21x9", "0:1", "wide", "1:2:3"]) expect(() => args({ params: { aspect } })).toThrow(/aspect/);
    expect(() => args({ params: { resolution: "8K" } })).toThrow(/resolution must be one of/);
    expect(() => args({ readOnly: true })).toThrow(/readOnly/);
    expect(() => args({ outputSchema: { type: "object" } })).toThrow(/outputSchema/);
    expect(() => args({ isolation: "worktree" })).toThrow(/isolation/);
    expect(() => args({}, "  ")).toThrow(/prompt/);
    expect(() => args({ images: Array.from({ length: 11 }, (_, i) => `${i}.png`) })).toThrow(/at most 10/);
    expect(args({ images: Array.from({ length: 10 }, (_, i) => `${i}.png`) }).filter((a) => a === "--image")).toHaveLength(10);
  });

  test("requires a contained .png outputPath that is not an input picture", () => {
    expect(() => args({ outputPath: undefined })).toThrow(/outputPath/);
    expect(() => args({ outputPath: "x.jpg" })).toThrow(/\.png/);
    expect(() => args({ outputPath: "../x.png" })).toThrow(/escapes/);
    expect(() => args({ outputPath: "in.png", images: [join(dir, "in.png")] })).toThrow(/input pictures/);
  });

  test("size rules", () => {
    const check = (model: string, size: string) => () => args({ model, params: { size } });
    for (const size of ["1024x640", "3840x2160", "3840x1280", "1280x3840"]) expect(check("gpt-image-2.6", size)).not.toThrow();
    for (const [size, why] of [
      ["1025x1024", /multiples of 16/], ["3856x2000", /multiples of 16|3840/], ["3856x2160", /at most 3840/],
      ["3200x1024", /3:1/], ["1024x624", /pixels/], ["3840x2176", /pixels/], ["big", /WIDTHxHEIGHT/], ["1024X1024", /WIDTHxHEIGHT/],
    ] as const) expect(check("gpt-image-2.6", size)).toThrow(why);
    for (const size of ["960x960", "3840x240", "240x3840", "2881x2879"]) expect(check("seedream-5.5", size)).not.toThrow();
    for (const [size, why] of [
      ["960x959", /pixels/], ["2881x2880", /pixels/], ["3856x240", /16:1/],
    ] as const) expect(check("seedream-5.5", size)).toThrow(why);
  });
});

describe("estimateCost", () => {
  const usd = (opts: DispatchOpts) => estimateCost("p", opts).costUsd;
  const images = ["a.png", "b.png"];
  test("seedream by pixels plus $0.01 per input picture", () => {
    expect(usd({ model: "seedream-5.5" })).toBe(0.02);
    expect(usd({ model: "seedream-5.5", images })).toBe(0.04);
    expect(usd({ model: "seedream-5.5", params: { size: "2048x1270" } })).toBe(0.02);
    expect(usd({ model: "seedream-5.5", params: { size: "2048x1271" } })).toBe(0.035);
    expect(usd({ model: "seedream-5.5", params: { size: "2720x1700" } })).toBe(0.035);
    expect(usd({ model: "seedream-5.5", params: { size: "2720x1701" } })).toBe(0.06);
  });
  test("gpt by pixels plus $0.015 per input picture", () => {
    expect(usd({ model: "gpt-image-2.6" })).toBe(0.03);
    expect(usd({ model: "gpt-image-2.6", images })).toBe(0.06);
    expect(usd({ model: "gpt-image-2.6", images, params: { size: "2048x1152" } })).toBe(0.1);
  });
  test("nano-banana-3 by resolution", () => {
    expect(usd({})).toBe(0.09);
    expect(usd({ params: { resolution: "1K" } })).toBe(0.06);
    expect(usd({ params: { resolution: "4K" } })).toBe(0.16);
  });
  test("prices nothing that a dispatch would refuse", () => {
    expect(() => usd({ params: { size: "2048x864" } })).toThrow(/does not apply/);
    expect(() => usd({ outputSchema: {} })).toThrow(/outputSchema/);
  });
});

describe("parseResult", () => {
  const report = (value: object) => `SDD_IMAGE_API_RESULT:${JSON.stringify(value)}\n`;
  const ctx = (outputPath: string) => ({ cwd: dir, opts: { outputPath }, startedAtMs: Date.now() });
  const png = (name: string) => {
    const path = join(dir, name);
    writeFileSync(path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    return path;
  };

  test("done: the summary is the script's facts and the picture is the artifact", () => {
    const path = png("ok.png");
    const message = "nano-banana-3 3168x1344 ($0.0901, 24.0s) saved";
    const result = parseResult(`${report({ message })}IMAGE_SAVED: ${path}\n`, "", 0, ctx(path));
    expect(result).toMatchObject({ status: "done", summary: `image-api: ${message}`, artifacts: [path] });
  });

  test("exit 0 is not enough: marker, report, path, file and freshness are all checked", () => {
    const path = png("half.png");
    const both = (p: string) => `${report({ message: "m" })}IMAGE_SAVED: ${p}\n`;
    expect(parseResult("", "", 0, ctx(path)).summary).toContain("missing IMAGE_SAVED marker");
    expect(parseResult(`IMAGE_SAVED: ${path}\n`, "", 0, ctx(path))).toMatchObject({ status: "failed", errorCode: "contract_missing" });
    expect(parseResult(both(path), "", 0, ctx(join(dir, "other.png"))).summary).toContain("does not match");
    expect(parseResult(both(join(dir, "gone.png")), "", 0, ctx(join(dir, "gone.png"))).summary).toContain("does not exist");
    utimesSync(path, 1, 1);
    expect(parseResult(both(path), "", 0, ctx(path)).summary).toContain("stale");
  });

  test("failed: keeps the paid file and the script's error code, whatever the text says", () => {
    const path = png("wrong.png");
    expect(parseResult(report({ message: "wrong size", path, errorCode: "unknown" }), "", 1)).toMatchObject({
      status: "failed", summary: "image-api: wrong size", artifacts: [path], errorCode: "unknown",
    });
    expect(parseResult(report({ message: "the model said: quota exceeded, 429" }), "", 1).errorCode).toBe("unknown");
    expect(parseResult(report({ message: "x", path: join(dir, "gone.png") }), "", 1).artifacts).toEqual([]);
    expect(parseResult("", "boom", 1)).toMatchObject({ status: "failed", summary: "image-api: exited with code 1: boom" });
  });
});

describe("parseUsage", () => {
  const line = (value: object) => `SDD_IMAGE_API_USAGE:${JSON.stringify(value)}\n`;
  test("takes the last line, so a killed job counts as one call of unknown cost", () => {
    const start = line({ model: "seedream-5.5", calls: 0, costUsd: null });
    const sent = line({ model: "seedream-5.5", calls: 1, costUsd: null });
    expect(parseUsage(start)).toMatchObject({ calls: 0 });
    expect(parseUsage(start + sent)).toMatchObject({ model: "seedream-5.5", calls: 1, costUsd: null, costIsEstimate: true });
    expect(parseUsage(start + sent + line({ model: "seedream-5.5", calls: 1, costUsd: 0.0351 }))).toMatchObject({ calls: 1, costUsd: 0.0351, costIsEstimate: false });
  });
  test("no line means nothing was sent; an unreadable line stays unknown", () => {
    expect(parseUsage("")).toMatchObject({ calls: 0, costUsd: null });
    expect(parseUsage("SDD_IMAGE_API_USAGE:{oops")).toBeNull();
  });
});

describe("dispatch", () => {
  // No key and no user config, so a refusal that ever broke could still not buy a picture.
  const saved = { key: process.env.AI_GATEWAY_API_KEY, xdg: process.env.XDG_CONFIG_HOME };
  beforeAll(() => {
    delete process.env.AI_GATEWAY_API_KEY;
    process.env.XDG_CONFIG_HOME = join(dir, "no-config");
  });
  afterAll(() => {
    if (saved.key !== undefined) process.env.AI_GATEWAY_API_KEY = saved.key;
    if (saved.xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved.xdg;
  });

  const dry = async (budget: object, extra: object = {}) => {
    mkdirSync(join(dir, "state"), { recursive: true });
    const budgetPath = join(dir, "budget.json");
    writeFileSync(budgetPath, JSON.stringify(budget));
    const rt = createRuntime({
      budgetPath, ledgerPath: join(dir, "state", "ledger.jsonl"), routerConfigPath: join(dir, "router.json"),
      cooldownPath: join(dir, "cooldowns.json"), jobStoreOptions: { logDir: join(dir, "logs") },
    });
    const result = await createDispatchTool(rt).handler({
      adapter: "image-api", prompt: "a cat", cwd: dir, outputPath: out, dryRun: true, ...extra,
    });
    expect(rt.jobStore.list()).toEqual([]);
    return { ...result.structuredContent, content: result.content };
  };

  test("prices the job against the image-api budget block", async () => {
    expect(await dry({ "image-api": { dailyUsd: 2, monthlyUsd: 20 } })).toMatchObject({
      dryRun: true, kind: "image", estimateUsd: 0.09, budget: { allowed: true },
    });
  });
  test("is refused without a budget block", async () => {
    const result = await dry({});
    expect(result).toMatchObject({ budget: { allowed: false } });
    expect(JSON.stringify(result)).toContain("budget not configured");
  });
  test("a real dispatch is refused without a budget block: no job, no ledger line", async () => {
    const result = await dry({}, { dryRun: false });
    expect(result).toMatchObject({ code: "budget_refused" });
    expect(JSON.stringify(result)).toContain("budget not configured");
    expect(existsSync(join(dir, "state", "ledger.jsonl"))).toBe(false);
  });
  test("a wrong parameter or model is reported as such, not as a budget problem, and never runs", async () => {
    const budget = { "image-api": { dailyUsd: 2, monthlyUsd: 20 } };
    for (const [extra, why] of [
      [{ params: { size: "1024x1024" } }, "does not apply to nano-banana-3"], [{ model: "dall-e" }, "unknown model"],
    ] as const) {
      for (const dryRun of [true, false]) {
        const result = await dry(budget, { ...extra, dryRun });
        expect(result).toMatchObject({ code: "invalid_params" });
        expect(JSON.stringify(result)).toContain(why);
        expect(JSON.stringify(result)).not.toContain("budget");
      }
    }
  });
  test("auto routing takes it only with allowMetered, even when a profile lists it", async () => {
    writeFileSync(join(dir, "router.json"), JSON.stringify({ profiles: { pics: { targets: ["image-api"] } } }));
    const budget = { "image-api": { dailyUsd: 2, monthlyUsd: 20 } };
    const auto = { adapter: "auto", profile: "pics" };
    expect(await dry(budget, auto)).toMatchObject({ code: "no_healthy_adapter" });
    expect(await dry(budget, { ...auto, allowMetered: true })).toMatchObject({ adapter: "image-api", kind: "image" });
    rmSync(join(dir, "router.json"));
  });
  test("an unknown parameter is refused by the schema", async () => {
    expect(await dry({}, { params: { seed: 1 } })).toMatchObject({ code: "invalid_params" });
  });
});
