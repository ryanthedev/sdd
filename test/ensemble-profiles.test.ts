import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createEnsembleTool, inputShape } from "../src/tools/ensemble.ts";
import { createRuntime, type Runtime } from "../src/tools/runtime.ts";

let rt: Runtime;
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "ensemble-profiles-"));
  const routerConfigPath = join(dir, "router.json");
  writeFileSync(routerConfigPath, JSON.stringify({
    disabled: ["offline"],
    billingTier: { second: "prepaid", offline: "prepaid" },
    profiles: { custom: { targets: [
      { adapter: "agy", model: "gemini-4-neon-high" },
      { adapter: "second", model: "other", effort: "low", readOnly: false, serviceTier: "fast" },
      { adapter: "offline" },
    ] } },
  }));
  for (const name of ["agy", "second", "offline"]) {
    writeFileSync(join(dir, name + ".ts"), `
export const name = ${JSON.stringify(name)};
export const binary = process.execPath;
export function buildArgs() { return [binary, "-e", "console.log('VERDICT: OK')"]; }
export function injectContract(p) { return p; }
export function parseResult(s) { return { status: "done", summary: s.trim(), artifacts: [], raw: s }; }
`);
  }
  rt = createRuntime({ adaptersDir: dir, routerConfigPath, jobStoreOptions: { logDir: join(dir, "logs") } });
});

afterEach(async () => {
  await rt.jobStore.shutdown();
  rmSync(rt.adaptersDir, { recursive: true, force: true });
});

function run(options: Record<string, unknown>) {
  return createEnsembleTool(rt).handler(z.object(inputShape).parse({ prompt: "review", ...options }));
}

test("profile dispatches calibrated healthy targets and protects pinned agy effort", async () => {
  const dispatch = spyOn(rt.jobStore, "dispatch");
  const result = await run({ profile: "custom", effort: "persistent" });
  expect(result.isError).toBeUndefined();
  expect(dispatch.mock.calls.map(([unit, , opts]) => [unit.name, opts])).toEqual([
    ["agy", { model: "gemini-4-neon-high", readOnly: true }],
    ["second", { model: "other", effort: "low", readOnly: false, serviceTier: "fast" }],
  ]);
});

test("explicit candidates narrow a profile and one healthy reviewer suffices", async () => {
  const dispatch = spyOn(rt.jobStore, "dispatch");
  await run({ profile: "custom", adapters: ["second", "offline"], readOnly: true });
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[0]?.[2]).toMatchObject({ model: "other", readOnly: true });
});

test("profile excludes named reviewers", async () => {
  const dispatch = spyOn(rt.jobStore, "dispatch");
  await run({ profile: "custom", exclude: ["second"] });
  expect(dispatch.mock.calls.map(([unit]) => unit.name)).toEqual(["agy"]);
});

test("missing selection, unknown profiles and empty panels return errors without dispatch", async () => {
  const dispatch = spyOn(rt.jobStore, "dispatch");
  for (const args of [{}, { profile: "missing" }, { profile: "custom", exclude: ["second", "agy"] }]) {
    expect((await run(args)).isError).toBe(true);
  }
  expect(dispatch).not.toHaveBeenCalled();
  expect(inputShape.adapters.safeParse(["agy"]).success).toBe(false);
});

test("explicit adapters still accept shared effort including persistent", async () => {
  const dispatch = spyOn(rt.jobStore, "dispatch");
  await run({ adapters: ["second", "agy"], effort: "persistent" });
  expect(dispatch.mock.calls.map(([, , opts]) => opts?.effort)).toEqual(["persistent", "persistent"]);
});

test("built-in review can run a single agy reviewer after exclusions", async () => {
  const dispatch = spyOn(rt.jobStore, "dispatch");
  const result = await run({ profile: "review", exclude: ["claude", "codex"], effort: "low" });
  expect(result.structuredContent?.results).toMatchObject([{ adapter: "agy", verdict: "OK" }]);
  expect(dispatch.mock.calls[0]?.[2]).toEqual({ model: "gemini-4-neon-high", readOnly: true });
});
