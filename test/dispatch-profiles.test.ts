/**
 * dispatch profile/exclude routing: target defaults on auto, explicit-adapter
 * profile fill-in, no cross-harness leakage on fallback, and route-history
 * commits only after a successful spawn.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as creditPolicy from "../src/lib/credit-policy.ts";
import { clearCooldowns } from "../src/lib/cooldown.ts";
import { clearLimitsCache } from "../src/lib/limits.ts";
import { createDispatchTool } from "../src/tools/dispatch.ts";
import { createRuntime, type Runtime } from "../src/tools/runtime.ts";
import type { DispatchOpts } from "../src/types.ts";

const tempDirs: string[] = [];
afterEach(() => {
  clearCooldowns();
  clearLimitsCache();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function adapterSrc(name: string, extra = ""): string {
  return `export const name = ${JSON.stringify(name)};
export const binary = ${JSON.stringify(process.execPath)};
export const supportsReadOnly = true;
${extra}
export function buildArgs(p) { return [${JSON.stringify(process.execPath)}, "-e", "console.log('OK')"]; }
export function injectContract(p) { return p; }
export function parseResult(s) { return { status: "done", summary: s.trim(), artifacts: [], raw: s }; }
`;
}

interface Fixture {
  rt: Runtime;
  dir: string;
  historyPath: string;
  calls: { adapter: string; opts: DispatchOpts }[];
}

function setup(config: Record<string, unknown>, opts: { failDispatch?: boolean } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "sdd-dprof-"));
  tempDirs.push(dir);
  const adaptersDir = join(dir, "adapters");
  mkdirSync(adaptersDir);
  writeFileSync(join(adaptersDir, "alpha.ts"), adapterSrc("alpha", `export const effortLevels = ["low", "medium", "high"];`));
  writeFileSync(join(adaptersDir, "beta.ts"), adapterSrc("beta", `export const effortLevels = ["low", "medium", "high", "xhigh"];`));
  writeFileSync(join(adaptersDir, "gamma.ts"), adapterSrc("gamma"));
  const cfgPath = join(dir, "router.json");
  writeFileSync(cfgPath, JSON.stringify(config));
  const historyPath = join(dir, "route-history.jsonl");
  const rt = createRuntime({
    adaptersDir,
    routerConfigPath: cfgPath,
    routeHistoryPath: historyPath,
    jobStoreOptions: { logDir: join(dir, "logs") },
  });
  const calls: Fixture["calls"] = [];
  rt.jobStore.dispatch = (unit, _prompt, o = {}) => {
    if (opts.failDispatch) throw new Error("spawn exploded");
    calls.push({ adapter: unit.name, opts: o });
    return `job_${calls.length}`;
  };
  return { rt, dir, historyPath, calls };
}

const BASE = {
  billingTier: { alpha: "prepaid", beta: "prepaid", gamma: "prepaid" },
  profiles: {
    review: {
      targets: [
        { adapter: "alpha", model: "alpha-big", effort: "high", serviceTier: "priority" },
        { adapter: "beta", model: "beta-pro", effort: "xhigh", readOnly: true },
        { adapter: "gamma", model: "gamma-1" },
      ],
    },
  },
};

function payload(r: { structuredContent?: unknown }): Record<string, unknown> {
  return r.structuredContent as Record<string, unknown>;
}

function history(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("dispatch profiles", () => {
  test("auto dryRun selects a target without calling appendRouteSelection", async () => {
    const f = setup(BASE);
    const append = spyOn(creditPolicy, "appendRouteSelection");
    try {
      const r = await createDispatchTool(f.rt).handler({
        adapter: "auto", profile: "review", prompt: "p", cwd: f.dir, dryRun: true,
      });
      expect(payload(r)).toMatchObject({ adapter: "alpha", dryRun: true });
      expect(append).not.toHaveBeenCalled();
      expect(history(f.historyPath)).toEqual([]);
      expect(f.calls).toHaveLength(0);
    } finally {
      append.mockRestore();
    }
  });

  test("auto applies the winning target's defaults and commits route history after dispatch", async () => {
    const f = setup(BASE);
    const d = createDispatchTool(f.rt);
    const r = await d.handler({ adapter: "auto", profile: "review", prompt: "p", cwd: f.dir });
    expect(r.isError).toBeUndefined();
    expect(payload(r).adapter).toBe("alpha");
    expect(f.calls[0]?.opts).toMatchObject({ model: "alpha-big", effort: "high", serviceTier: "priority" });
    const h = history(f.historyPath);
    expect(h.length).toBe(1);
    expect(h[0]).toMatchObject({ profile: "review", adapter: "alpha", model: "alpha-big" });
  });

  test("explicit caller args override target defaults on the primary auto choice", async () => {
    const f = setup(BASE);
    const d = createDispatchTool(f.rt);
    const r = await d.handler({ adapter: "auto", profile: "review", model: "alpha-tiny", effort: "low", prompt: "p", cwd: f.dir });
    expect(r.isError).toBeUndefined();
    expect(f.calls[0]?.opts).toMatchObject({ model: "alpha-tiny", effort: "low", serviceTier: "priority" });
  });

  test("task is a backward-compatible alias for profile", async () => {
    const f = setup(BASE);
    const r = await createDispatchTool(f.rt).handler({ adapter: "auto", task: "review", prompt: "p", cwd: f.dir });
    expect(r.isError).toBeUndefined();
    expect(f.calls[0]?.opts.model).toBe("alpha-big");
  });

  test("exclude skips targets and the next target's own spec is applied", async () => {
    const f = setup(BASE);
    const r = await createDispatchTool(f.rt).handler({
      adapter: "auto",
      profile: "review",
      exclude: ["alpha"],
      prompt: "p",
      cwd: f.dir,
    });
    expect(r.isError).toBeUndefined();
    expect(payload(r).adapter).toBe("beta");
    expect(f.calls[0]?.opts).toEqual({ cwd: f.dir, model: "beta-pro", effort: "xhigh", readOnly: true });
    expect(history(f.historyPath)[0]).toMatchObject({ adapter: "beta" });
  });

  test("no route-history commit when jobStore.dispatch fails", async () => {
    const f = setup(BASE, { failDispatch: true });
    const r = await createDispatchTool(f.rt).handler({ adapter: "auto", profile: "review", prompt: "p", cwd: f.dir });
    expect(r.isError).toBe(true);
    expect(payload(r).code).toBe("dispatch_failed");
    expect(history(f.historyPath)).toEqual([]);
  });

  test("unknown profile is refused", async () => {
    const f = setup(BASE);
    const r = await createDispatchTool(f.rt).handler({ adapter: "alpha", profile: "nope", prompt: "p", cwd: f.dir });
    expect(r.isError).toBe(true);
    expect(payload(r).code).toBe("unknown_profile");
    expect(f.calls).toEqual([]);
  });

  test("explicit adapter with profile fills only unset opts from that adapter's target", async () => {
    const f = setup(BASE);
    const r = await createDispatchTool(f.rt).handler({ adapter: "beta", profile: "review", effort: "low", prompt: "p", cwd: f.dir });
    expect(r.isError).toBeUndefined();
    expect(payload(r).adapter).toBe("beta");
    expect(f.calls[0]?.opts).toEqual({ cwd: f.dir, model: "beta-pro", effort: "low", readOnly: true });
    // Explicit-adapter dispatch never writes auto-route history.
    expect(history(f.historyPath)).toEqual([]);
  });

  test("fallback switches to the fallback adapter's own target, never leaking the primary's model/serviceTier", async () => {
    const f = setup({ ...BASE, disabled: ["alpha"] });
    const r = await createDispatchTool(f.rt).handler({
      adapter: "alpha",
      profile: "review",
      fallback: ["beta"],
      model: "alpha-tiny",
      serviceTier: "fast",
      prompt: "p",
      cwd: f.dir,
    });
    expect(r.isError).toBeUndefined();
    expect(payload(r).adapter).toBe("beta");
    expect(payload(r).routedFrom).toBe("alpha");
    expect(f.calls[0]?.opts).toEqual({ cwd: f.dir, model: "beta-pro", effort: "xhigh", readOnly: true });
  });

  test("fallback without a profile drops the primary's model and serviceTier", async () => {
    const f = setup({ ...BASE, disabled: ["alpha"] });
    const r = await createDispatchTool(f.rt).handler({
      adapter: "alpha",
      fallback: ["gamma"],
      model: "alpha-big",
      serviceTier: "priority",
      effort: "medium",
      prompt: "p",
      cwd: f.dir,
    });
    expect(r.isError).toBeUndefined();
    expect(payload(r).adapter).toBe("gamma");
    expect(f.calls[0]?.opts).toEqual({ cwd: f.dir, effort: "medium" });
  });

  test("omitting profile preserves caller-only opts on explicit and auto dispatch", async () => {
    const f = setup(BASE);
    const d = createDispatchTool(f.rt);
    const r1 = await d.handler({ adapter: "alpha", model: "m1", prompt: "p", cwd: f.dir });
    expect(r1.isError).toBeUndefined();
    expect(f.calls[0]?.opts).toEqual({ cwd: f.dir, model: "m1" });
    const r2 = await d.handler({ adapter: "auto", fallback: ["gamma"], prompt: "p", cwd: f.dir });
    expect(r2.isError).toBeUndefined();
    expect(payload(r2).adapter).toBe("gamma");
    expect(f.calls[1]?.opts).toEqual({ cwd: f.dir });
  });
});
