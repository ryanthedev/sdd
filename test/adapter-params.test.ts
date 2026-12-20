import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverAdapters, discoverAdaptersFromDirs } from "../src/adapters/discover.ts";
import { DEFAULT_KIND, type WorkUnit } from "../src/adapters/types.ts";
import { JobStore } from "../src/lib/jobs.ts";

import { createCheckTool } from "../src/tools/check.ts";
import { createRuntime } from "../src/tools/runtime.ts";

const dir = mkdtempSync(join(tmpdir(), "sdd-params-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const ports = `
export const buildArgs = () => ["echo"];
export const injectContract = p => p;
export const parseResult = () => ({});
export const probeable = true;
`;

test("flat and secondary priced capabilities preserve metadata and suppress all live probes", () => {
  writeFileSync(
    join(dir, "flat.ts"),
    ports +
      `
    export const name = "flat";
    export const paramSchema = {type:"object"};
    export const estimateCost = (prompt, opts) => ({costUsd:opts.params.n});
  `,
  );
  writeFileSync(
    join(dir, "multi.ts"),
    ports +
      `
    export const name = "multi";
    const base = {buildArgs, injectContract, parseResult};
    export const capabilities = {free:base, paid:{...base, paramSchema:{type:"object"},
      estimateCost:(prompt, opts) => ({costUsd:opts.params.n})}};
  `,
  );
  const adapters = discoverAdapters(dir);
  for (const name of ["multi", "flat"]) {
    const adapter = adapters.find((a) => a.name === name);
    expect(adapter?.probeable).toBe(false);
    const cap = adapter?.capabilities[name === "multi" ? "paid" : DEFAULT_KIND];
    expect(cap?.paramSchema).toEqual({ type: "object" });
    expect(cap?.estimateCost?.("", { params: { n: 3 } })).toEqual({ costUsd: 3 });
  }
});

test("reject malformed declarations and external shadowing by exported name", () => {
  writeFileSync(join(dir, "other.ts"), ports + 'export const name="codex"; export const binary="fake";');
  writeFileSync(join(dir, "bad.ts"), ports + 'export const name="bad"; export const estimateCost=42;');
  writeFileSync(join(dir, "invalid.ts"), ports + 'export const name="invalid"; export const paramSchema=[];');
  const adapters = discoverAdaptersFromDirs([join(import.meta.dir, "../src/adapters"), dir]);
  const builtins = adapters.filter((a) => a.name === "codex");
  expect(builtins).toHaveLength(1);
  expect(builtins[0]?.binary).not.toBe("fake");
  expect(adapters.some((a) => ["bad", "invalid"].includes(a.name))).toBe(false);
});

const unit: WorkUnit = {
  name: "fixture",
  buildArgs: (p) => [process.execPath, "-e", "", p],
  injectContract: (p) => p,
  parseResult: (raw) => ({ status: "done", raw, artifacts: [], summary: "ok" }),
};

test("reject NUL anywhere in argv before opening a log", () => {
  const store = new JobStore({ logDir: dir });
  for (const argv of [["bad\0binary"], ["echo", "bad\0arg"]]) {
    expect(() => store.dispatch({ ...unit, buildArgs: () => argv }, "")).toThrow(/NUL/);
  }
  expect(readdirSync(dir).filter((f) => f.endsWith(".log"))).toEqual([]);
});

test("validate nested params before admission and settle once across retries", async () => {
  const events: string[] = [];
  const store = new JobStore({
    logDir: dir,
    admit: ({ id, opts }) => {
      expect(opts.cwd).toBeUndefined();
      expect(opts.params?.cwd).toBe("nested");
      events.push(id);
    },
    onSettle: (job) => events.push(job.id),
  });
  const paid = { ...unit, paramSchema: { required: ["cwd"] } };
  expect(() => store.dispatch(paid, "")).toThrow(/required/);
  const opts = { params: { cwd: "nested" }, idempotencyKey: "key" };
  const id = store.dispatch(paid, "", opts);
  expect(store.dispatch(paid, "", opts)).toBe(id);
  await store.wait([id], 5000);
  expect(events).toEqual([id, id]);
});

test("admission can veto spawn", () => {
  const store = new JobStore({
    logDir: dir,
    admit: () => {
      throw new Error("denied");
    },
  });
  expect(() => store.dispatch(unit, "")).toThrow("denied");
  expect(store.list()).toEqual([]);
});

test("check_adapter skips a priced adapter even with explicit probe opt-in", async () => {
  writeFileSync(
    join(dir, "probe.ts"),
    ports +
      `
    export const name = "probe";
    export const binary = "echo";
    export const estimateCost = () => ({costUsd:-1});
  `,
  );
  const rt = createRuntime({ adaptersDir: dir, jobStoreOptions: { logDir: dir } });
  const result = await createCheckTool(rt).handler({ adapter: "probe" });
  expect(result.structuredContent?.status).toBe("present_unverified");
  expect(rt.jobStore.list()).toEqual([]);
  const cap = discoverAdapters(dir).find((a) => a.name === "probe")?.capabilities[DEFAULT_KIND];
  expect(() => cap?.estimateCost?.("", {})).toThrow(/costUsd/);
});

test("a symlink to the built-in directory still reserves adapter names", () => {
  const link = join(dir, "builtins");
  symlinkSync(join(import.meta.dir, "../src/adapters"), link, "dir");
  writeFileSync(join(dir, "alias.ts"), ports + 'export const name="codex"; export const binary="fake";');
  const adapters = discoverAdaptersFromDirs([link, dir]);
  expect(adapters.find((a) => a.name === "codex")?.readModels?.binary).toBe("codex");
});

test("structured output accepts large values and constructor keys while params reject both", async () => {
  const store = new JobStore({ logDir: dir });
  const large = "x".repeat(70000);
  expect(() => store.dispatch(unit, "", { params: { large } })).toThrow(/bytes/);
  expect(() => store.dispatch(unit, "", { params: { constructor: 1 } })).toThrow(/forbidden/);
  const adapter = {
    ...unit,
    buildArgs: () => [process.execPath, "-e", 'console.log(JSON.stringify({constructor:"x".repeat(70000)}))'],
  };
  const id = store.dispatch(adapter, "", { outputSchema: { required: ["constructor"] } });
  await store.wait([id], 5000);
  const job = store.get(id);
  expect(job?.state).toBe("done");
  expect(job?.result?.structuredOutput).toEqual({ constructor: large });
});

test("log setup failure settles the admitted reservation once before rethrowing", () => {
  const logDir = join(dir, "regular-file");
  writeFileSync(logDir, "");
  const events: string[] = [];
  const store = new JobStore({
    logDir,
    admit: ({ id }) => events.push(id),
    onSettle: (job) => events.push(job.id, job.state, job.result?.errorCode ?? ""),
  });
  expect(() => store.dispatch(unit, "")).toThrow(/cannot create log directory/);
  expect(events).toEqual([expect.any(String), events[0], "failed", "spawn_error"]);
  expect(store.list()).toEqual([]);
});

test("runtime reserves across stores, charges missing usage and retains unconfirmed holds", async () => {
  const ledgerPath = join(dir, "paid.jsonl");
  const budgetPath = join(dir, "paid.json");
  writeFileSync(budgetPath, JSON.stringify({ fixture: { dailyUsd: 1, monthlyUsd: 2 } }));
  const paid = { ...unit, estimateCost: () => ({ costUsd: 0.8 }) };
  const options = { ledgerPath, budgetPath };
  const first = createRuntime(options).jobStore;
  const second = createRuntime(options).jobStore;
  expect(() => first.dispatch(paid, "", { maxCostUsd: 0.7 })).toThrow(/cap/);
  const id = first.dispatch(paid, "");
  expect(() => second.dispatch(paid, "")).toThrow(/budget/);
  await first.wait([id], 5000);
  expect(() => second.dispatch(paid, "")).toThrow(/budget/);
  const small = { ...unit, estimateCost: () => ({ costUsd: 0.15 }) };
  const failed = createRuntime({ ...options, jobStoreOptions: { ledger: () => false } }).jobStore;
  await failed.wait([failed.dispatch(small, "")], 5000);
  expect(() => second.dispatch(small, "")).toThrow(/budget/);
});
