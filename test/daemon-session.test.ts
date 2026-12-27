import { expect, test } from "bun:test";
import { SessionError } from "../src/daemon/session.ts";
import { buildHandoffPrompt, DaemonExecutorError, type DaemonExecutor } from "../src/daemon/executor.ts";
import { createSessionHandlers } from "../src/daemon/session.ts";
import type { HarnessDispatchInput, HarnessDispatchOutput, RouteRequest, SessionState } from "../src/daemon/types.ts";

function fixture(...results: Partial<HarnessDispatchOutput>[]) {
  let state: SessionState | null = null;
  const calls: HarnessDispatchInput[] = [];
  const routes: RouteRequest[] = [];
  const sleeps: number[] = [];
  const runs: string[] = [];
  const ctx = {
    key: "s1",
    date: { now: async () => 1000 },
    rand: { uuidv4: () => "generated" },
    async get() { return structuredClone(state); },
    set(key: string, value: SessionState) {
      expect(key).toBe("state");
      state = structuredClone(value);
    },
    async run<T>(name: string, fn: () => Promise<T>) {
      runs.push(name);
      return structuredClone(await fn());
    },
    async sleep(ms: number) {
      expect(state?.status).toBe("waiting_quota");
      sleeps.push(ms);
    },
  };
  const exec: DaemonExecutor = {
    async executeHarness(input) {
      calls.push(input);
      return {
        jobId: String(calls.length), adapter: input.adapter, kind: "default", status: "done",
        summary: "finished", artifacts: [], logPath: "", exitCode: 0, startedAtMs: 1, finishedAtMs: 2,
        vendorSessionId: input.adapter + "-id", ...results.shift(),
      };
    },
    async route(req) {
      routes.push(req);
      const adapter = req.exclude ? "codex" : "claude";
      return { allow: true, profile: "dev", adapter, target: { adapter, model: adapter + "-model" },
        reason: "ok", headroomPct: 90 };
    },
    async probeLimits(adapter) {
      return { adapter, healthy: false, headroomPct: 0, windows: [], cooldownUntilMs: null,
        limitReached: "quota", reason: "limited", probedAtMs: 1000 };
    },
    async recordRouteCommit() {},
    async recordCooldown() { throw Error("unexpected cooldown"); },
    async listAdapters() { return []; },
  };
  const handlers = createSessionHandlers(exec, { maxQuotaWaitMs: 30000 });
  return { ctx, exec, calls, routes, sleeps, runs, handlers };
}

const first = { prompt: "start", adapter: "auto", profile: "dev", cwd: "/repo" };
const quota = { status: "failed", errorCode: "quota", summary: "resets in 30s" } as const;

test("Session routes once, resumes the returned id and forks a portable snapshot", async () => {
  const { ctx, exec, handlers, calls, routes, runs } = fixture();
  expect(await handlers.getState(ctx)).toBeNull();
  await handlers.turn(ctx, first);
  const seed = await handlers.fork(ctx, { targetSessionId: "branch" });
  expect(seed).toMatchObject({ targetSessionId: "branch", cwd: "/repo", adapter: "claude",
    vendorSessionId: "claude-id", profile: "dev" });
  expect(JSON.parse(JSON.stringify(seed))).toEqual(seed);
  const result = await handlers.turn(ctx, { prompt: "continue" });
  expect(routes).toHaveLength(1);
  expect(runs).toEqual(expect.arrayContaining(["route", "turn-1", "turn-2"]));
  expect(calls[0]).toMatchObject({ stateful: true, sessionId: "generated", model: "claude-model" });
  expect(calls[1]).toMatchObject({ stateful: true, resumeSessionId: "claude-id", cwd: "/repo", model: "claude-model" });
  expect(calls[1]?.sessionId).toBeUndefined();
  expect(result.turn.index).toBe(2);
  expect(seed.turns).toHaveLength(1);
  expect((await handlers.getState(ctx))?.turns).toHaveLength(2);
});

test("rate limit sleeps at the cap and retries once, even if still limited", async () => {
  const { ctx, handlers, calls, sleeps } = fixture({ ...quota, errorCode: "rate_limit" }, quota);
  const result = await handlers.turn(ctx, { ...first, onQuota: "wait" });
  expect(sleeps).toEqual([30000]);
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual(calls[0]);
  expect(result.quotaWaitedMs).toBe(30000);
  expect(result.turn.status).toBe("failed");
  expect((await handlers.getState(ctx))?.status).toBe("active");
});

test("over-cap reset fails terminally before sleeping", async () => {
  const { ctx, handlers, sleeps, calls } = fixture({ ...quota, summary: "resets in 31s" });
  await expect(handlers.turn(ctx, { ...first, quotaPolicy: "wait" })).rejects.toBeInstanceOf(SessionError);
  expect(sleeps).toEqual([]);
  expect(calls).toHaveLength(1);
});

for (const policy of [{ onQuota: "fallback" }, { allowHandoff: true }] as const) {
  test("quota handoff transfers history and replaces resume identity " + JSON.stringify(policy), async () => {
    const { ctx, handlers, calls, routes } = fixture({}, quota);
    const prior = await handlers.turn(ctx, first);
    const result = await handlers.turn(ctx, { prompt: "next", ...policy });
    expect(routes[1]?.exclude).toEqual(["claude"]);
    expect(calls[2]).toMatchObject({ adapter: "codex", stateful: true, prompt: buildHandoffPrompt([prior.turn], "next") });
    expect(calls[2]?.resumeSessionId).toBeUndefined();
    expect(calls[2]?.sessionId).toBeUndefined();
    expect(result.turn.handedOffFrom).toBe("claude");
    expect(result.quotaShifts).toEqual(["claude"]);
    expect(await handlers.getState(ctx)).toMatchObject({ currentAdapter: "codex", vendorSessionId: "codex-id" });
    await handlers.turn(ctx, { prompt: "again" });
    expect(calls[3]?.resumeSessionId).toBe("codex-id");
  });
}

test("fail policy preserves the prior successful identity", async () => {
  const { ctx, handlers, calls } = fixture({}, { ...quota, vendorSessionId: "failed-id" });
  await handlers.turn(ctx, first);
  expect((await handlers.turn(ctx, { prompt: "next", onQuota: "fail" })).turn.status).toBe("failed");
  expect(calls).toHaveLength(2);
  expect((await handlers.getState(ctx))?.vendorSessionId).toBe("claude-id");
});

test("cwd mismatch and closed turns fail before dispatch, close is idempotent", async () => {
  const { ctx, handlers, calls } = fixture();
  await handlers.turn(ctx, first);
  await expect(handlers.turn(ctx, { ...first, cwd: "/other" })).rejects.toBeInstanceOf(SessionError);
  await handlers.close(ctx);
  const closed = await handlers.getState(ctx);
  await handlers.close(ctx);
  expect(await handlers.getState(ctx)).toEqual(closed);
  await expect(handlers.turn(ctx, first)).rejects.toBeInstanceOf(SessionError);
  expect(calls).toHaveLength(1);
});

test("non-retryable dispatch errors become terminal errors", async () => {
  const { ctx, exec, handlers } = fixture();
  exec.executeHarness = async () => { throw new DaemonExecutorError("unsupported_session", "unsupported"); };
  await expect(handlers.turn(ctx, first)).rejects.toBeInstanceOf(SessionError);
});

test("wait uses the pool deadline and resumes the same session for a successful retry", async () => {
  const { ctx, handlers, exec, calls, sleeps } = fixture({}, { ...quota, summary: "limited" }, { vendorSessionId: "updated" });
  const probe = exec.probeLimits;
  exec.probeLimits = async adapter => ({ ...await probe(adapter), cooldownUntilMs: 6000 });
  await handlers.turn(ctx, first);
  const result = await handlers.turn(ctx, { prompt: "continue", onQuota: "wait" });
  expect(sleeps).toEqual([5000]);
  expect(calls[2]?.resumeSessionId).toBe("claude-id");
  expect(result.turn.status).toBe("done");
  expect((await handlers.getState(ctx))?.vendorSessionId).toBe("updated");
});

test("reject a router that returns the excluded harness", async () => {
  const { ctx, handlers, exec, calls } = fixture(quota);
  const route = exec.route;
  exec.route = () => route({});
  await expect(handlers.turn(ctx, { ...first, onQuota: "fallback" })).rejects.toBeInstanceOf(SessionError);
  expect(calls).toHaveLength(1);
});

test("a missing vendor id cannot silently start a fresh conversation", async () => {
  const { ctx, handlers, calls } = fixture({ vendorSessionId: undefined });
  await handlers.turn(ctx, { adapter: "codex", prompt: "first" });
  await expect(handlers.turn(ctx, { prompt: "second" })).rejects.toBeInstanceOf(SessionError);
  expect(calls).toHaveLength(1);
});

test("session handoff refuses a second unknown charge and returns prior spend", async () => {
  const { handlers, ctx, calls } = fixture({ ...quota, usage: {
    calls: 1, model: null, items: null, failed: null, ok: null, inputTokens: null,
    outputTokens: null, costUsd: null, costIsEstimate: true,
  } });
  const result = await handlers.turn(ctx, { ...first, onQuota: "fallback", turnBudget: { remainingUsd: 0.4 } });
  expect(calls).toHaveLength(1);
  expect(result.costUsd).toBe(0.25);
  expect(result.turn.status).toBe("failed");
  expect(result.turn.summary).toContain("maxTotalCostUsd");
});

test("budgeted sessions skip prepaid charges and propagate non-budget handoff errors", async () => {
  const { ctx, handlers, exec } = fixture({}, { ...quota, usage: {
    calls: 1, model: null, items: null, failed: null, ok: null, inputTokens: null,
    outputTokens: null, costUsd: 0.1, costIsEstimate: true,
  } });
  const route = exec.route;
  exec.route = async () => ({ ...await route({}), tier: "prepaid" });
  const turnBudget = { remainingUsd: 1 };
  expect((await handlers.turn(ctx, { ...first, turnBudget })).costUsd).toBe(0);
  await expect(handlers.turn(ctx, { ...first, turnBudget, onQuota: "fallback" }))
    .rejects.toThrow("No healthy session target");
});

test("SQLite session turns serialize and resume after reopening the database", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { openStateDb } = await import("../src/lib/state-db.ts");
  const { createSessionStore } = await import("../src/daemon/local-state.ts");
  const dir = mkdtempSync(join(tmpdir(), "sdd-session-"));
  const path = join(dir, "sdd.db");
  const { exec, calls } = fixture();
  let db = openStateDb(path);
  try {
    const session = createSessionStore(db, exec);
    await Promise.all([session("s").turn(first), session("s").turn({ prompt: "second" })]);
    db.close();
    db = openStateDb(path);
    const resumed = createSessionStore(db, exec)("s");
    expect((await resumed.turn({ prompt: "third", callerDepth: 2 })).turn.index).toBe(3);
    expect(calls[2]).toMatchObject({ resumeSessionId: "claude-id", cwd: "/repo", callerDepth: 2 });
    await resumed.close();
    expect((await resumed.getState())?.status).toBe("closed");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a single quota poller publishes pool state to other SQLite readers and stops cleanly", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { openStateDb } = await import("../src/lib/state-db.ts");
  const { quotaReader, startQuotaPoller } = await import("../src/daemon/local-state.ts");
  const dir = mkdtempSync(join(tmpdir(), "sdd-poller-"));
  const db = openStateDb(join(dir, "sdd.db"));
  const { exec } = fixture();
  let probes = 0;
  const poller = startQuotaPoller(db, {
    ...exec,
    async listAdapters() {
      return [{ name: "agy", kinds: [], binaryPresent: true, supportsLimits: true }];
    },
    async probeLimits(adapter) {
      probes++;
      return { ...await exec.probeLimits(adapter), error: "auth_required" };
    },
  }, 60_000, join(dir, "accounts.json"));
  try {
    for (let i = 0; i < 50 && !probes; i++) await Bun.sleep(5);
    const reader = quotaReader(join(dir, "quota-samples.jsonl"));
    expect(await reader.getQuotaPoolState("agy")).toMatchObject({ limitsError: "auth_required", pollIntervalMs: 60_000 });
    expect(probes).toBe(1);
  } finally {
    await poller.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
