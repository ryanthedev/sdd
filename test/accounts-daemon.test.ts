import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLimits } from "../src/adapters/codex.ts";
import { evaluateCandidate, mergeRouterConfig } from "../src/lib/credit-policy.ts";
import { warmSnapshot } from "../src/tools/gate.ts";
import { createRuntimeExecutor, snapshotToPoolState, type DaemonExecutor } from "../src/daemon/executor.ts";
import { emptyQuotaPoolObjectState } from "../src/daemon/quota-pool.ts";
import { bootstrapQuotaPolling } from "../src/daemon/worker.ts";
import { createSessionHandlers } from "../src/daemon/session.ts";
import { createRunWorkflowHandlers, type RunWorkflowCtx } from "../src/daemon/run-workflow.ts";
import type { HarnessDispatchInput, SessionState } from "../src/daemon/types.ts";
import { parseDecisionRequest } from "../src/decisions/index.ts";
import { saveAccounts } from "../src/lib/accounts.ts";
import { clearLimitsCache } from "../src/lib/limits.ts";
import { buildOverview } from "../src/lib/overview.ts";
import { createRuntime, type Runtime } from "../src/tools/runtime.ts";

let dir: string;
let rt: Runtime;
let exec: DaemonExecutor;
beforeEach(() => {
  clearLimitsCache();
  dir = mkdtempSync(join(tmpdir(), "accounts-daemon-"));
  const accountsConfigPath = join(dir, "accounts.json");
  const envFile = join(dir, "keys");
  writeFileSync(envFile, "GEMINI_API_KEY=secret-token", { mode: 0o600 });
  saveAccounts({ version: 1, active: { codex: "work" }, accounts: {
    codex: { work: { kind: "codex_home", dir: join(dir, "work") },
      spare: { kind: "codex_home", dir: join(dir, "spare") } },
    "gemini-decisions": { spare: { kind: "env_file", envFile } },
  } }, accountsConfigPath);
  writeFileSync(join(dir, "codex.ts"), `
    export const name = "codex", binary = "echo", supportsSessions = true;
    export const readLimits = { transport: "cli-stdout", binary: "printenv", args: ["CODEX_HOME"] };
    export function parseLimits(raw) {
      return { windows: [{ name: "weekly", usedPercent: raw.trim().endsWith("/work") ? 10 : 30,
        resetsAt: null, windowMinutes: 10080 }], plan: null, credits: null, limitReached: null };
    }
    export function buildArgs(p) { return ["echo", p]; }
    export function injectContract(p) { return p; }
    export function parseResult(raw) { return { status: "done", summary: "secret-summary", artifacts: [], raw }; }
  `);
  rt = createRuntime({ accountsConfigPath, adaptersDir: dir, quotaSamplesPath: join(dir, "samples"),
    cooldownPath: join(dir, "cooldown"), ledgerPath: join(dir, "ledger"), budgetPath: join(dir, "budget"),
    routeHistoryPath: join(dir, "routes"), jobStoreOptions: { logDir: dir } });
  exec = createRuntimeExecutor(rt);
});
afterEach(async () => {
  await rt.jobStore.shutdown();
  clearLimitsCache();
  rmSync(dir, { recursive: true, force: true });
});

test("pool probes, cooldowns and route exclusions isolate sibling accounts", async () => {
  expect((await exec.probeLimits("codex@work")).headroomPct).toBe(90);
  expect((await exec.probeLimits("codex@spare")).headroomPct).toBe(70);
  await exec.recordCooldown("codex@work", "limited", 60000);
  expect((await exec.probeLimits("codex@work")).healthy).toBe(false);
  expect((await exec.probeLimits("codex@spare")).healthy).toBe(true);
  await exec.clearCooldown!("codex@work");
  expect((await exec.probeLimits("codex@work")).healthy).toBe(true);
  expect(await exec.route({ candidates: ["codex"], exclude: ["codex@work"] }))
    .toMatchObject({ allow: true, recommendedAccount: "spare", target: { adapter: "codex", account: "spare" } });
});

test("overview reports only account metadata from dispatch and cached pools", async () => {
  const result = await exec.executeHarness({ adapter: "codex", account: "spare", prompt: "secret-prompt" });
  expect(result).toMatchObject({ status: "done", account: "spare", poolKey: "codex@spare" });
  const overview = await buildOverview(rt);
  expect(overview.jobs.recent[0]?.account).toBe("spare");
  expect(overview.pools.map(p => p.account).sort()).toEqual(["spare", "work"]);
  expect(JSON.stringify(overview)).not.toMatch(/secret|\//);
});

function session() {
  let state: SessionState | null = null;
  const calls: HarnessDispatchInput[] = [];
  const ctx = {
    key: "session", date: { now: async () => 1000 }, rand: { uuidv4: () => "uuid" },
    async get() { return state; },
    set(_: string, next: SessionState) { state = next; },
    async run<T>(_: string, action: () => Promise<T>) { return action(); },
    async sleep() { throw Error("unexpected sleep"); },
  };
  const handlers = createSessionHandlers({ ...exec,
    async executeHarness(input) {
      calls.push(input);
      const account = input.account ?? "work";
      const failed = input.prompt === "limited";
      return { adapter: input.adapter, account, poolKey: "codex@" + account, vendorSessionId: account + "-id",
        kind: "default", status: failed ? "failed" : "done", errorCode: failed ? "quota" : undefined,
        summary: "previous answer", artifacts: [], jobId: "job", logPath: "", exitCode: 0, startedAtMs: 1, finishedAtMs: 2 };
    },
  });
  return { calls, handlers, ctx };
}

test("implicit active account sticks, switches hand off, forks and resumes use the new identity", async () => {
  const { calls, handlers, ctx } = session();
  await handlers.turn(ctx, { adapter: "codex", prompt: "start" });
  await handlers.turn(ctx, { prompt: "next" });
  expect(calls[1]).toMatchObject({ account: "work", resumeSessionId: "work-id" });
  const result = await handlers.turn(ctx, { adapter: "codex", account: "spare", prompt: "switch" });
  expect(result.handoff).toBe(true);
  expect(calls[2]?.resumeSessionId).toBeUndefined();
  expect(calls[2]?.prompt).toContain("previous answer");
  expect(result.turn.account).toBe("spare");
  expect(await handlers.fork(ctx)).toMatchObject({ account: "spare", vendorSessionId: "spare-id" });
  await handlers.turn(ctx, { prompt: "again" });
  expect(calls[3]).toMatchObject({ account: "spare", resumeSessionId: "spare-id" });
});

test("quota handoff excludes the failed pool and keeps its sibling eligible", async () => {
  const { calls, handlers, ctx } = session();
  await handlers.turn(ctx, { adapter: "codex", account: "work", prompt: "start" });
  const result = await handlers.turn(ctx, { prompt: "limited", onQuota: "fallback", fallback: ["codex"] });
  expect(result).toMatchObject({ handoff: true, quotaShifts: ["codex@work"], turn: { account: "spare" } });
  expect(calls[2]?.resumeSessionId).toBeUndefined();
  expect(calls[2]?.prompt).toContain("previous answer");
  expect((await handlers.getState(ctx))?.currentAccount).toBe("spare");
});

const decision = {
  provider: "gemini-decisions", account: "spare",
  questions: [{ id: "q", type: "boolean" as const, instructions: "Valid?" }],
  items: [{ id: "i", parts: [{ type: "text" as const, text: "hello" }] }],
};

test("decision evaluation uses the runtime account file", async () => {
  const req = parseDecisionRequest({ ...decision, dryRun: true }, { cwd: dir });
  expect(await exec.evaluateDecision!(req, { cwd: dir })).toMatchObject({ ok: true, account: "spare" });
});

test("workflow forwards dispatch and decision pins", async () => {
  const ctx: RunWorkflowCtx = {
    key: "w", date: { now: async () => 1000 }, async get() { return null; }, set() {},
    async run(_, action) { return action(); }, async sleep() { throw Error(); },
    objectClient() { throw Error(); }, promise() { throw Error(); },
  };
  const seen: (string | undefined)[] = [];
  const workflow = createRunWorkflowHandlers({ ...exec,
    async executeHarness(input) { seen.push(input.account); return exec.executeHarness(input); },
    async evaluateDecision(req, opts) {
      seen.push(req.account);
      return exec.evaluateDecision!({ ...req, dryRun: true }, opts);
    },
  });
  await workflow.run(ctx, { cwd: dir, steps: [
    { kind: "dispatch", key: "a", adapter: "codex", account: "spare", prompt: "hi" },
    { kind: "dispatch", key: "b", adapter: "auto", account: "spare", prompt: "hi" },
    { kind: "decide", key: "c", ...decision },
  ] });
  expect(seen).toEqual(["spare", "spare", "spare"]);
});

test("an ambient quota wall still permits a named sibling", async () => {
  saveAccounts({ version: 1, active: {}, accounts: {
    codex: { spare: { kind: "codex_home", dir: join(dir, "spare") } },
  } }, rt.accountsConfigPath);
  const { ctx } = session();
  const handlers = createSessionHandlers({ ...exec,
    async executeHarness(input) {
      const result = await exec.executeHarness(input);
      return input.account ? result : { ...result, status: "failed", errorCode: "quota" };
    },
  });
  const result = await handlers.turn(ctx, { adapter: "codex", prompt: "start", onQuota: "fallback", fallback: ["codex"] });
  expect(result.turn.account).toBe("spare");
});

test("legacy ambient state cannot resume under a newly active account", async () => {
  const { ctx, handlers, calls } = session();
  ctx.set("state", { sessionId: ctx.key, currentAdapter: "codex", vendorSessionId: "old",
    turns: [], createdAtMs: 1, updatedAtMs: 1 });
  expect((await handlers.turn(ctx, { prompt: "next" })).handoff).toBe(true);
  expect(calls[0]?.account).toBe("work");
  expect(calls[0]?.resumeSessionId).toBeUndefined();
});

test("worker starts each pool once and cold overview reads warm Restate state without spawning", async () => {
  const paths: string[] = [];
  const snapshot = await exec.probeLimits("codex@spare");
  clearLimitsCache();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const path = decodeURIComponent(new URL(req.url).pathname);
    paths.push(path);
    if (path.endsWith("/send")) return Response.json({ invocationId: "inv_" + paths.length, status: "Accepted" });
    const key = path.split("/")[2]!;
    return Response.json({ ...emptyQuotaPoolObjectState(key), snapshot: key === "codex@spare" ? snapshot : null });
  } });
  const previous = process.env.SDD_RESTATE_URL;
  const spawn = spyOn(Bun, "spawn");
  try {
    process.env.SDD_RESTATE_URL = server.url.href;
    const results = await bootstrapQuotaPolling(server.url.origin, ["codex", "codex"], { accountsConfigPath: rt.accountsConfigPath });
    expect(results).toEqual([{ adapter: "codex@work", ok: true }, { adapter: "codex@spare", ok: true }]);
    const overview = await buildOverview(rt);
    expect(overview.pools.find(p => p.account === "spare")?.headroomPct).toBe(70);
    expect(overview.pools.find(p => p.account === "work")?.headroomPct).toBeNull();
    expect(paths.sort()).toEqual(["spare", "work"].flatMap(name => [
      "/QuotaPool/codex@" + name + "/getState", "/QuotaPool/codex@" + name + "/startPolling/send",
    ]));
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    spawn.mockRestore();
    if (previous === undefined) delete process.env.SDD_RESTATE_URL;
    else process.env.SDD_RESTATE_URL = previous;
    server.stop(true);
  }
});

test("executor refuses an unbound vendor id when an active account is configured", async () => {
  await expect(exec.executeHarness({ adapter: "codex", prompt: "next", resumeSessionId: "ambient-id" }))
    .rejects.toThrow("Cannot resume");
  expect(rt.jobStore.list()).toHaveLength(0);
});

test("a recommendation for another adapter never inherits the preferred account", async () => {
  exec.route = async () => ({ allow: true, profile: "default", adapter: "claude", account: "private",
    recommendedAdapter: "codex", reason: "shift", headroomPct: 20 });
  const { handlers, calls, ctx } = session();
  await handlers.turn(ctx, { prompt: "start" });
  expect(calls[0]?.adapter).toBe("codex");
  expect(calls[0]?.account).toBeUndefined();
});

test("warm Codex accounts retain plan and enforce the same secondary weekly stop as live probes", async () => {
  const now = Date.now();
  const account = { adapter: "codex", account: "work", poolKey: "codex@work" };
  for (const weekly of [20, 100]) {
    const live = { adapter: "codex", account: "work", fetchedAt: now, ...parseLimits({
      rateLimits: { planType: "plus" },
      rateLimitsByLimitId: {
        codex: { primary: { usedPercent: 10, windowDurationMins: 300 },
          secondary: { usedPercent: weekly, windowDurationMins: 10080 } },
        spark: { primary: { usedPercent: 100, windowDurationMins: 300 } },
      },
    }) };
    const snapshot = snapshotToPoolState(live, undefined, now);
    const state = { ...emptyQuotaPoolObjectState(account.poolKey), snapshot };
    const warm = await warmSnapshot({ getQuotaPoolState: async () => JSON.parse(JSON.stringify(state)) },
      { ...account, kind: "codex_home", extraArgs: [] });
    expect(warm?.snapshot.plan).toBe("plus");
    expect(warm?.snapshot.windows).toEqual(live.windows);
    const obs = { ...account, binaryPresent: true };
    const config = mergeRouterConfig({});
    const decision = evaluateCandidate({ ...obs, snapshot: live }, [], config, now);
    expect(evaluateCandidate({ ...obs, snapshot: warm?.snapshot }, [], config, now)).toEqual(decision);
    expect(decision.status).toBe(weekly === 100 ? "STOP" : "RUN");
  }
});
