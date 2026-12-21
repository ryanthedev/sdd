import { expect, test } from "bun:test";
import { TerminalError } from "@restatedev/restate-sdk/fetch";
import { buildHandoffPrompt, DaemonExecutorError, type DaemonExecutor } from "../src/daemon/executor.ts";
import { createSessionHandlers, createSessionObject } from "../src/daemon/session.ts";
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
  expect(createSessionObject(exec).name).toBe("Session");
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
  await expect(handlers.turn(ctx, { ...first, quotaPolicy: "wait" })).rejects.toBeInstanceOf(TerminalError);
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
  await expect(handlers.turn(ctx, { ...first, cwd: "/other" })).rejects.toBeInstanceOf(TerminalError);
  await handlers.close(ctx);
  const closed = await handlers.getState(ctx);
  await handlers.close(ctx);
  expect(await handlers.getState(ctx)).toEqual(closed);
  await expect(handlers.turn(ctx, first)).rejects.toBeInstanceOf(TerminalError);
  expect(calls).toHaveLength(1);
});

test("non-retryable dispatch errors become terminal errors", async () => {
  const { ctx, exec, handlers } = fixture();
  exec.executeHarness = async () => { throw new DaemonExecutorError("unsupported_session", "unsupported"); };
  await expect(handlers.turn(ctx, first)).rejects.toBeInstanceOf(TerminalError);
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
  await expect(handlers.turn(ctx, { ...first, onQuota: "fallback" })).rejects.toBeInstanceOf(TerminalError);
  expect(calls).toHaveLength(1);
});

test("a missing vendor id cannot silently start a fresh conversation", async () => {
  const { ctx, handlers, calls } = fixture({ vendorSessionId: undefined });
  await handlers.turn(ctx, { adapter: "codex", prompt: "first" });
  await expect(handlers.turn(ctx, { prompt: "second" })).rejects.toBeInstanceOf(TerminalError);
  expect(calls).toHaveLength(1);
});

test("session handoff refuses a second unknown charge and returns prior spend", async () => {
  const { handlers, ctx, calls } = fixture({ ...quota, usage: {
    calls: 1, model: null, items: null, failed: null, ok: null, inputTokens: null,
    outputTokens: null, costUsd: null, costIsEstimate: true,
  } });
  const result = await handlers.turn(ctx, { ...first, onQuota: "fallback", workflowBudget: { remainingUsd: 0.4 } });
  expect(calls).toHaveLength(1);
  expect(result.costUsd).toBe(0.25);
  expect(result.turn.status).toBe("failed");
  expect(result.turn.summary).toContain("maxTotalCostUsd");
});

test("workflow sessions skip prepaid charges and propagate non-budget handoff errors", async () => {
  const { ctx, handlers, exec } = fixture({}, { ...quota, usage: {
    calls: 1, model: null, items: null, failed: null, ok: null, inputTokens: null,
    outputTokens: null, costUsd: 0.1, costIsEstimate: true,
  } });
  const route = exec.route;
  exec.route = async () => ({ ...await route({}), tier: "prepaid" });
  const workflowBudget = { remainingUsd: 1 };
  expect((await handlers.turn(ctx, { ...first, workflowBudget })).costUsd).toBe(0);
  await expect(handlers.turn(ctx, { ...first, workflowBudget, onQuota: "fallback" }))
    .rejects.toThrow("No healthy session target");
});
