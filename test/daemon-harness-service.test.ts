import { describe, expect, test } from "bun:test";
import { CancelledError, createEndpointHandler, TerminalError } from "@restatedev/restate-sdk/fetch";
import { DaemonExecutorError, type DaemonExecutor } from "../src/daemon/executor.ts";
import {
  createHarnessService,
  createHarnessServiceHandlers,
  ENSEMBLE_MEMBER_MAX_ATTEMPTS,
  HARNESS_SERVICE_NAME,
  judgeWarmPool,
  QUOTA_POOL_READ,
  type ConcurrentStep,
  type HarnessServiceContext,
  type StepRetryOptions,
} from "../src/daemon/harness-service.ts";
import { emptyQuotaPoolObjectState, QUOTA_POOL_OBJECT_NAME } from "../src/daemon/quota-pool.ts";
import type {
  AdapterSummary,
  CooldownRecord,
  HarnessDispatchInput,
  HarnessDispatchOutput,
  QuotaPoolObjectState,
  QuotaPoolState,
  RouteCommit,
  RouteDecision,
  RouteRequest,
} from "../src/daemon/types.ts";

const NOW = 1_000_000;

// ── Fake context ─────────────────────────────────────────────────────────────

class FakeCtx {
  nowMs = NOW;
  readonly runLog: string[] = [];
  readonly sleeps: Array<{ ms: number; name?: string }> = [];
  readonly poolReads: string[][] = [];
  readonly allSettledCalls: Array<{ names: string[]; maxAttempts?: number }> = [];
  /** Retry bound each `run` step was given, by journal name. */
  readonly runBounds: Record<string, number | undefined> = {};
  constructor(readonly pools: Record<string, QuotaPoolObjectState> = {}) {}

  private record(name: string): void {
    // A duplicate step name would collide in the Restate journal.
    if (this.runLog.includes(name)) throw new Error(`duplicate journal name: ${name}`);
    this.runLog.push(name);
  }

  ctx(): HarnessServiceContext {
    return {
      run: async <T>(name: string, action: () => Promise<T>, opts?: StepRetryOptions): Promise<T> => {
        this.record(name);
        this.runBounds[name] = opts?.maxAttempts;
        if (opts?.maxAttempts === undefined) return action();
        // Mirror Restate: retry a non-terminal error, then give up with a TerminalError.
        let last: unknown;
        for (let i = 0; i < opts.maxAttempts; i += 1) {
          try {
            return await action();
          } catch (err) {
            if (err instanceof TerminalError) throw err;
            last = err;
          }
        }
        throw new TerminalError(last instanceof Error ? last.message : String(last));
      },
      runAllSettled: async <T>(steps: readonly ConcurrentStep<T>[], opts?: { maxAttempts?: number }) => {
        this.allSettledCalls.push({ names: steps.map((s) => s.name), ...(opts?.maxAttempts !== undefined ? { maxAttempts: opts.maxAttempts } : {}) });
        for (const s of steps) this.record(s.name);
        return Promise.allSettled(steps.map((s) => s.action()));
      },
      sleep: async (ms: number, name?: string) => {
        this.sleeps.push({ ms, ...(name !== undefined ? { name } : {}) });
        this.nowMs += ms;
      },
      date: { now: async () => this.nowMs },
      readQuotaPools: async (adapters: readonly string[]) => {
        this.poolReads.push([...adapters]);
        return Promise.allSettled(
          adapters.map(async (a) => {
            const s = this.pools[a];
            if (s === undefined) throw new TerminalError(`service ${QUOTA_POOL_OBJECT_NAME} not found`);
            return s;
          }),
        );
      },
    };
  }
}

// ── Fake executor ────────────────────────────────────────────────────────────

function out(adapter: string, over: Partial<HarnessDispatchOutput> = {}): HarnessDispatchOutput {
  return {
    jobId: `job-${adapter}`,
    adapter,
    kind: "default",
    status: "done",
    summary: `${adapter} ok`,
    artifacts: [],
    logPath: `/tmp/${adapter}.log`,
    exitCode: 0,
    startedAtMs: NOW,
    finishedAtMs: NOW + 1,
    ...over,
  };
}

const quotaOut = (adapter: string, summary = "rate limited, resets in 30s") =>
  out(adapter, { status: "failed", errorCode: "quota", summary, exitCode: 1 });

interface Calls {
  execute: HarnessDispatchInput[];
  route: RouteRequest[];
  cooldowns: Array<{ adapter: string; reason: string; durationMs: number | undefined }>;
  commits: RouteCommit[];
  listed: number;
}

function makeExec(over: Partial<DaemonExecutor> = {}): { exec: DaemonExecutor; calls: Calls } {
  const calls: Calls = { execute: [], route: [], cooldowns: [], commits: [], listed: 0 };
  const base: DaemonExecutor = {
    async probeLimits(adapter): Promise<QuotaPoolState> {
      return { adapter, healthy: true, headroomPct: 50, windows: [], limitReached: null, cooldownUntilMs: null, reason: "ok", probedAtMs: NOW };
    },
    async executeHarness(input) {
      return out(input.adapter);
    },
    async route(req): Promise<RouteDecision> {
      return { allow: true, profile: req.profile ?? "default", adapter: "claude", target: { adapter: "claude" }, reason: "ok", headroomPct: 50 };
    },
    async recordCooldown(adapter, reason, durationMs): Promise<CooldownRecord> {
      return { adapter, untilMs: NOW + (durationMs ?? 60_000), reason };
    },
    async recordRouteCommit() {},
    async listAdapters(): Promise<AdapterSummary[]> {
      return [];
    },
  };
  const merged: DaemonExecutor = { ...base, ...over };
  const exec: DaemonExecutor = {
    probeLimits: (a, o) => merged.probeLimits(a, o),
    executeHarness: (input) => {
      calls.execute.push(structuredClone(input));
      return merged.executeHarness(input);
    },
    route: (req) => {
      calls.route.push(structuredClone(req));
      return merged.route(req);
    },
    recordCooldown: (a, r, d) => {
      calls.cooldowns.push({ adapter: a, reason: r, durationMs: d });
      return merged.recordCooldown(a, r, d);
    },
    recordRouteCommit: (c) => {
      calls.commits.push(structuredClone(c));
      return merged.recordRouteCommit(c);
    },
    listAdapters: () => {
      calls.listed += 1;
      return merged.listAdapters();
    },
  };
  return { exec, calls };
}

/** Executor whose executeHarness answers from a per-adapter queue. */
function scripted(script: Record<string, HarnessDispatchOutput[]>): Partial<DaemonExecutor> {
  return {
    async executeHarness(input) {
      const next = script[input.adapter]?.shift();
      if (!next) throw new Error(`unscripted call for ${input.adapter}`);
      return next;
    },
  };
}

function pool(adapter: string, over: Partial<QuotaPoolObjectState> = {}): QuotaPoolObjectState {
  return { ...emptyQuotaPoolObjectState(adapter), ...over };
}

function snapshot(adapter: string, over: Partial<QuotaPoolState> = {}): QuotaPoolState {
  return { adapter, healthy: true, headroomPct: 40, windows: [], limitReached: null, cooldownUntilMs: null, reason: "ok", probedAtMs: NOW, ...over };
}

// ── dispatch ─────────────────────────────────────────────────────────────────

describe("HarnessService.dispatch", () => {
  test("runs once under ctx.run('dispatch') and strips service-only fields", async () => {
    const { exec, calls } = makeExec();
    const f = new FakeCtx();
    const res = await createHarnessServiceHandlers(exec).dispatch(f.ctx(), {
      adapter: "codex",
      prompt: "hi",
      model: "gpt-x",
      onQuota: "wait",
      fallback: ["grok"],
      profile: "code",
      maxQuotaWaitMs: 10,
      exclude: ["agy"],
    });
    expect(f.runLog).toEqual(["dispatch"]);
    expect(res).toMatchObject({ attempts: 1, quotaShifts: [], quotaWaitedMs: 0 });
    expect(res.output.status).toBe("done");
    expect(calls.execute).toEqual([{ adapter: "codex", prompt: "hi", model: "gpt-x" }]);
  });

  test("onQuota defaults to fail: returns the quota failure without waiting or routing", async () => {
    const { exec, calls } = makeExec(scripted({ codex: [quotaOut("codex")] }));
    const f = new FakeCtx();
    const res = await createHarnessServiceHandlers(exec).dispatch(f.ctx(), { adapter: "codex", prompt: "p" });
    expect(res.output.errorCode).toBe("quota");
    expect(res.attempts).toBe(1);
    expect(f.sleeps).toEqual([]);
    expect(calls.route).toEqual([]);
    expect(calls.cooldowns).toEqual([]);
  });

  test("wait: records a cooldown, durably sleeps the parsed reset, then retries", async () => {
    const { exec, calls } = makeExec(scripted({ codex: [quotaOut("codex"), out("codex")] }));
    const f = new FakeCtx();
    const res = await createHarnessServiceHandlers(exec).dispatch(f.ctx(), { adapter: "codex", prompt: "p", onQuota: "wait" });
    expect(res.output.status).toBe("done");
    expect(res.attempts).toBe(2);
    expect(res.quotaWaitedMs).toBe(30_000);
    expect(f.sleeps).toEqual([{ ms: 30_000, name: "dispatch:quota-wait:0" }]);
    expect(calls.cooldowns).toEqual([{ adapter: "codex", reason: "rate limited, resets in 30s", durationMs: 30_000 }]);
    expect(f.runLog).toEqual(["dispatch", "dispatch:cooldown:0", "dispatch:attempt:1"]);
  });

  test("wait: clamps total sleep to the cap and returns the last failure", async () => {
    const { exec } = makeExec(scripted({ codex: [quotaOut("codex"), quotaOut("codex"), quotaOut("codex"), quotaOut("codex")] }));
    const f = new FakeCtx();
    const res = await createHarnessServiceHandlers(exec).dispatch(f.ctx(), {
      adapter: "codex",
      prompt: "p",
      onQuota: "wait",
      maxQuotaWaitMs: 50_000,
    });
    expect(f.sleeps.map((s) => s.ms)).toEqual([30_000, 20_000]);
    expect(res.quotaWaitedMs).toBe(50_000);
    expect(res.attempts).toBe(3);
    expect(res.output.status).toBe("failed");
  });

  test("wait: without a reset hint falls back to the poll interval", async () => {
    const { exec } = makeExec({
      ...scripted({ codex: [quotaOut("codex", "quota exceeded"), out("codex")] }),
      async recordCooldown(adapter, reason) {
        return { adapter, untilMs: NOW - 1, reason };
      },
    });
    const f = new FakeCtx();
    const res = await createHarnessServiceHandlers(exec, { pollIntervalMs: 45_000 }).dispatch(f.ctx(), {
      adapter: "codex",
      prompt: "p",
      onQuota: "wait",
    });
    expect(f.sleeps.map((s) => s.ms)).toEqual([45_000]);
    expect(res.output.status).toBe("done");
  });

  test("fallback: routes excluding the failed adapter, never inherits the primary's model, commits the routed win", async () => {
    const media = { maxCostUsd: 0.75, params: { model: "nested" }, images: ["i.png"], audio: ["a.wav"], video: ["v.mp4"], outputPath: "out.png", outputDir: "frames" };
    const { exec, calls } = makeExec({
      ...scripted({ codex: [quotaOut("codex")], claude: [out("claude")] }),
      async route(req) {
        return { allow: true, profile: req.profile ?? "default", adapter: "claude", target: { adapter: "claude", model: "opus" }, reason: "ok", headroomPct: 70 };
      },
    });
    const f = new FakeCtx();
    const res = await createHarnessServiceHandlers(exec).dispatch(f.ctx(), {
      adapter: "codex",
      prompt: "p",
      ...media,
      model: "gpt-x",
      serviceTier: "priority",
      effort: "high",
      readOnly: true,
      resumeSessionId: "vendor-1",
      onQuota: "fallback",
      profile: "code",
      exclude: ["agy"],
    });
    expect(calls.route).toEqual([{ exclude: ["codex", "agy"], profile: "code" }]);
    expect(calls.execute[1]).toEqual({ adapter: "claude", prompt: "p", model: "opus", readOnly: true, ...media });
    expect(res).toMatchObject({ quotaShifts: ["codex"], attempts: 2 });
    expect(res.output.adapter).toBe("claude");
    expect(calls.commits).toEqual([{ profile: "code", target: { adapter: "claude", model: "opus" } }]);
    expect(calls.cooldowns.map((c) => c.adapter)).toEqual(["codex"]);
  });

  test("fallback: explicit list is tried in order, skips excluded, does not commit route history", async () => {
    const { exec, calls } = makeExec(scripted({ codex: [quotaOut("codex")], grok: [quotaOut("grok")], kimi: [out("kimi")] }));
    const f = new FakeCtx();
    const res = await createHarnessServiceHandlers(exec).dispatch(f.ctx(), {
      adapter: "codex",
      prompt: "p",
      onQuota: "fallback",
      fallback: ["codex", "agy", "grok", "kimi"],
      exclude: ["agy"],
    });
    expect(calls.execute.map((c) => c.adapter)).toEqual(["codex", "grok", "kimi"]);
    expect(res.quotaShifts).toEqual(["codex", "grok"]);
    expect(res.output.adapter).toBe("kimi");
    expect(calls.route).toEqual([]);
    expect(calls.commits).toEqual([]);
  });

  test("fallback: no healthy alternate returns the original quota failure", async () => {
    const { exec } = makeExec({
      ...scripted({ codex: [quotaOut("codex")] }),
      async route(req) {
        return { allow: false, profile: req.profile ?? "default", adapter: "codex", reason: "all exhausted", headroomPct: null };
      },
    });
    const res = await createHarnessServiceHandlers(exec).dispatch(new FakeCtx().ctx(), { adapter: "codex", prompt: "p", onQuota: "fallback" });
    expect(res.output.adapter).toBe("codex");
    expect(res.output.errorCode).toBe("quota");
    expect(res.quotaShifts).toEqual(["codex"]);
  });

  test("fallback: a router that hands back an already-tried adapter stops the loop", async () => {
    const { exec, calls } = makeExec({
      ...scripted({ codex: [quotaOut("codex")] }),
      async route() {
        return { allow: true, profile: "default", adapter: "codex", target: { adapter: "codex" }, reason: "ok", headroomPct: 1 };
      },
    });
    const res = await createHarnessServiceHandlers(exec).dispatch(new FakeCtx().ctx(), { adapter: "codex", prompt: "p", onQuota: "fallback" });
    expect(calls.execute).toHaveLength(1);
    expect(res.output.status).toBe("failed");
  });

  test("fallback: every hop derives from the caller's input, never an earlier hop's kind/readOnly", async () => {
    const { exec, calls } = makeExec({
      ...scripted({ codex: [quotaOut("codex")], agy: [quotaOut("agy")], claude: [out("claude")] }),
      async route(req) {
        const target = req.exclude?.includes("agy") ? { adapter: "claude" } : { adapter: "agy", kind: "image", readOnly: false };
        return { allow: true, profile: "default", adapter: target.adapter, target, reason: "ok", headroomPct: 9 };
      },
    });
    const res = await createHarnessServiceHandlers(exec).dispatch(new FakeCtx().ctx(), { adapter: "codex", prompt: "p", onQuota: "fallback" });
    expect(calls.route).toEqual([{ exclude: ["codex"] }, { exclude: ["codex", "agy"] }]);
    expect(calls.execute.slice(1)).toEqual([
      { adapter: "agy", prompt: "p", kind: "image", readOnly: false },
      { adapter: "claude", prompt: "p" },
    ]);
    expect(res).toMatchObject({ quotaShifts: ["codex", "agy"], attempts: 3 });
    expect(res.output.adapter).toBe("claude");
  });

  test("rejects bad input and maps executor refusals to TerminalError", async () => {
    const { exec } = makeExec({
      async executeHarness() {
        throw new DaemonExecutorError("unknown_adapter", 'unknown adapter "nope"');
      },
    });
    const h = createHarnessServiceHandlers(exec);
    const ctx = new FakeCtx().ctx();
    await expect(h.dispatch(ctx, { adapter: "auto", prompt: "p" })).rejects.toBeInstanceOf(TerminalError);
    await expect(h.dispatch(new FakeCtx().ctx(), { adapter: "", prompt: "p" })).rejects.toBeInstanceOf(TerminalError);
    await expect(h.dispatch(new FakeCtx().ctx(), { adapter: "codex", prompt: "p", maxQuotaWaitMs: -1 })).rejects.toBeInstanceOf(TerminalError);
    const err = await h.dispatch(new FakeCtx().ctx(), { adapter: "nope", prompt: "p" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TerminalError);
    expect(err instanceof Error ? err.message : "").toContain('unknown adapter "nope"');
  });
});

// ── ensemble ─────────────────────────────────────────────────────────────────

describe("HarnessService.ensemble", () => {
  test("explicit adapters run concurrently; one member's error does not sink the ensemble", async () => {
    let inFlight = 0;
    let peak = 0;
    const { exec, calls } = makeExec({
      async executeHarness(input) {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        if (input.adapter === "grok") throw new DaemonExecutorError("unsupported_read_only", 'adapter "grok" does not enforce readOnly');
        if (input.adapter === "kimi") throw new Error("spawn exploded");
        return out(input.adapter, { summary: `review\nVERDICT: ${input.adapter === "codex" ? "approve" : "request changes"}` });
      },
    });
    const f = new FakeCtx();
    const res = await createHarnessServiceHandlers(exec).ensemble(f.ctx(), {
      prompt: "review",
      adapters: ["codex", "grok", "claude", "kimi"],
      cwd: "/repo",
    });
    expect(peak).toBe(4);
    expect(f.allSettledCalls).toEqual([
      { names: ["ensemble:0:codex", "ensemble:1:grok", "ensemble:2:claude", "ensemble:3:kimi"], maxAttempts: ENSEMBLE_MEMBER_MAX_ATTEMPTS },
    ]);
    expect(calls.execute.every((c) => c.readOnly === true && c.cwd === "/repo")).toBe(true);
    expect(res.members.map((m) => [m.adapter, m.verdict])).toEqual([
      ["codex", "approve"],
      ["claude", "request changes"],
    ]);
    expect(res.dispatchErrors).toEqual([
      { adapter: "grok", error: 'adapter "grok" does not enforce readOnly' },
      { adapter: "kimi", error: "spawn exploded" },
    ]);
    expect(res.summary.split("\n")).toEqual([
      "ensemble: 2 done, 0 failed, 2 dispatch errors",
      "codex — done — approve",
      "claude — done — request changes",
      'grok — dispatch_error — adapter "grok" does not enforce readOnly',
      "kimi — dispatch_error — spawn exploded",
    ]);
  });

  test("profile routes a panel (panel: true) and applies target options; agy tier models drop effort", async () => {
    const { exec, calls } = makeExec({
      async route(req) {
        return {
          allow: true,
          profile: req.profile ?? "default",
          adapter: "agy",
          panel: [{ adapter: "agy", model: "gemini-helium-low" }, { adapter: "codex", model: "gpt-x", readOnly: false }],
          reason: "ok",
          headroomPct: 50,
        };
      },
    });
    const f = new FakeCtx();
    const res = await createHarnessServiceHandlers(exec).ensemble(f.ctx(), {
      prompt: "review",
      profile: "review",
      adapters: ["agy", "codex"],
      exclude: ["grok"],
      effort: "high",
    });
    expect(calls.route).toEqual([{ profile: "review", panel: true, candidates: ["agy", "codex"], exclude: ["grok"] }]);
    expect(calls.execute).toEqual([
      { adapter: "agy", prompt: "review", readOnly: true, model: "gemini-helium-low" },
      { adapter: "codex", prompt: "review", readOnly: false, model: "gpt-x", effort: "high" },
    ]);
    expect(res.members.map((m) => m.model)).toEqual(["gemini-helium-low", "gpt-x"]);
    expect(f.runLog[0]).toBe("ensemble:route");
  });

  test("refuses fewer than two adapters, exclusions that empty the panel, and a refused profile route", async () => {
    const { exec } = makeExec({
      async route() {
        return { allow: false, profile: "review", adapter: "codex", reason: "no healthy reviewers", headroomPct: null };
      },
    });
    const h = createHarnessServiceHandlers(exec);
    await expect(h.ensemble(new FakeCtx().ctx(), { prompt: "p", adapters: ["codex"] })).rejects.toBeInstanceOf(TerminalError);
    await expect(h.ensemble(new FakeCtx().ctx(), { prompt: "p", adapters: ["codex", "grok"], exclude: ["codex", "grok"] })).rejects.toBeInstanceOf(
      TerminalError,
    );
    await expect(h.ensemble(new FakeCtx().ctx(), { prompt: "p", profile: "review" })).rejects.toThrow("no healthy reviewers");
  });

  test("quota fallback for a member excludes the other panel members", async () => {
    const { exec, calls } = makeExec({
      ...scripted({ codex: [quotaOut("codex")], claude: [out("claude")], kimi: [out("kimi", { summary: "VERDICT: ok" })] }),
      async route() {
        return { allow: true, profile: "default", adapter: "kimi", target: { adapter: "kimi" }, reason: "ok", headroomPct: 9 };
      },
    });
    const f = new FakeCtx();
    const res = await createHarnessServiceHandlers(exec).ensemble(f.ctx(), {
      prompt: "p",
      adapters: ["codex", "claude"],
      quotaPolicy: "fallback",
    });
    expect(calls.route).toEqual([{ exclude: ["codex", "claude"] }]);
    expect(res.members.map((m) => m.adapter)).toEqual(["kimi", "claude"]);
    expect(res.members[0]?.quotaShifts).toEqual(["codex"]);
    expect(res.members[0]?.verdict).toBe("ok");
    expect(f.runLog).toContain("ensemble:0:fallback:0:kimi");
  });

  test("a crashing quota recovery is bounded like the fan-out and recorded, never blocking other members", async () => {
    let codexCalls = 0;
    let kimiCalls = 0;
    const { exec } = makeExec({
      async executeHarness(input) {
        if (input.adapter === "codex") {
          codexCalls += 1;
          if (codexCalls === 1) return quotaOut("codex");
          throw new Error("retry crashed");
        }
        if (input.adapter === "grok") return quotaOut("grok");
        if (input.adapter === "kimi") {
          kimiCalls += 1;
          throw new Error("fallback crashed");
        }
        return out(input.adapter, { summary: "VERDICT: approve" });
      },
      async route() {
        return { allow: true, profile: "default", adapter: "kimi", target: { adapter: "kimi" }, reason: "ok", headroomPct: 9 };
      },
    });

    // wait retry
    const fw = new FakeCtx();
    const waited = await createHarnessServiceHandlers(exec, { maxQuotaWaitMs: 60_000 }).ensemble(fw.ctx(), {
      prompt: "p",
      adapters: ["codex", "claude"],
      quotaPolicy: "wait",
    });
    expect(codexCalls).toBe(1 + ENSEMBLE_MEMBER_MAX_ATTEMPTS);
    expect(fw.runBounds["ensemble:0:attempt:1"]).toBe(ENSEMBLE_MEMBER_MAX_ATTEMPTS);
    expect(fw.runBounds["ensemble:0:cooldown:0"]).toBe(ENSEMBLE_MEMBER_MAX_ATTEMPTS);
    expect(waited.dispatchErrors).toEqual([{ adapter: "codex", error: "retry crashed" }]);
    expect(waited.members.map((m) => [m.adapter, m.output.status])).toEqual([["claude", "done"]]);

    // fallback hop
    const ff = new FakeCtx();
    const fell = await createHarnessServiceHandlers(exec).ensemble(ff.ctx(), {
      prompt: "p",
      adapters: ["grok", "claude"],
      quotaPolicy: "fallback",
    });
    expect(kimiCalls).toBe(ENSEMBLE_MEMBER_MAX_ATTEMPTS);
    expect(ff.runBounds["ensemble:0:fallback:0:kimi"]).toBe(ENSEMBLE_MEMBER_MAX_ATTEMPTS);
    expect(ff.runBounds["ensemble:0:fallback-route:0"]).toBe(ENSEMBLE_MEMBER_MAX_ATTEMPTS);
    expect(fell.dispatchErrors).toEqual([{ adapter: "grok", error: "fallback crashed" }]);
    expect(fell.members.map((m) => [m.adapter, m.output.status])).toEqual([["claude", "done"]]);
  });

  test("simultaneous member quota failures never get the same replacement; the replacement's model is kept", async () => {
    const { exec, calls } = makeExec({
      ...scripted({
        codex: [quotaOut("codex")],
        claude: [quotaOut("claude")],
        kimi: [out("kimi", { summary: "VERDICT: approve" })],
        qwen: [out("qwen", { summary: "VERDICT: reject" })],
      }),
      async route(req) {
        const pick = req.exclude?.includes("kimi") ? { adapter: "qwen", model: "qwen-max" } : { adapter: "kimi", model: "k2" };
        return { allow: true, profile: "default", adapter: pick.adapter, target: pick, reason: "ok", headroomPct: 9 };
      },
    });
    const res = await createHarnessServiceHandlers(exec).ensemble(new FakeCtx().ctx(), {
      prompt: "p",
      adapters: ["codex", "claude"],
      quotaPolicy: "fallback",
    });
    expect(calls.route).toEqual([{ exclude: ["codex", "claude"] }, { exclude: ["claude", "codex", "kimi"] }]);
    expect(res.members.map((m) => [m.adapter, m.model, m.verdict])).toEqual([
      ["kimi", "k2", "approve"],
      ["qwen", "qwen-max", "reject"],
    ]);
    expect(res.dispatchErrors).toEqual([]);
  });

  test("cancellation is rethrown, never recorded as a member error", async () => {
    const { exec } = makeExec({
      async executeHarness(input) {
        if (input.adapter === "grok") throw new CancelledError();
        return out(input.adapter);
      },
    });
    await expect(
      createHarnessServiceHandlers(exec).ensemble(new FakeCtx().ctx(), { prompt: "p", adapters: ["codex", "grok"] }),
    ).rejects.toBeInstanceOf(CancelledError);
  });
});

// ── route ────────────────────────────────────────────────────────────────────

describe("HarnessService.route", () => {
  test("reads warm QuotaPool state concurrently and excludes cooling candidates before gating", async () => {
    const { exec, calls } = makeExec();
    const f = new FakeCtx({
      codex: pool("codex", { snapshot: snapshot("codex"), lastRefreshedAt: NOW - 1_000, cooldown: { adapter: "codex", untilMs: NOW + 60_000, reason: "429" } }),
      grok: pool("grok", { snapshot: snapshot("grok", { healthy: false, reason: "quota window exhausted", headroomPct: 0 }), lastRefreshedAt: NOW - 1_000 }),
      claude: pool("claude", { snapshot: snapshot("claude"), lastRefreshedAt: NOW - 1_000 }),
      // stale unhealthy reading must not block
      kimi: pool("kimi", { snapshot: snapshot("kimi", { healthy: false, reason: "old" }), lastRefreshedAt: NOW - 10_000_000 }),
      // unreadable meter is unknown, not exhausted
      qwen: pool("qwen", { snapshot: snapshot("qwen", { healthy: false, error: "probe failed", reason: "x" }), lastRefreshedAt: NOW }),
    });
    const res = await createHarnessServiceHandlers(exec).route(f.ctx(), {
      profile: "code",
      candidates: ["codex", "grok", "claude", "kimi", "qwen", "mistral"],
      exclude: ["agy"],
    });
    expect(f.poolReads).toEqual([["codex", "grok", "claude", "kimi", "qwen", "mistral"]]);
    expect(res.warmExcluded).toEqual(["codex", "grok"]);
    expect(calls.route).toEqual([
      { profile: "code", candidates: ["codex", "grok", "claude", "kimi", "qwen", "mistral"], exclude: ["agy", "codex", "grok"] },
    ]);
    const byName = Object.fromEntries(res.pools.map((p) => [p.adapter, p]));
    expect(byName.codex).toMatchObject({ blocked: true, cooldownUntilMs: NOW + 60_000, reason: "cooling down: 429" });
    expect(byName.grok).toMatchObject({ blocked: true, warm: true });
    expect(byName.kimi).toMatchObject({ blocked: false, warm: false });
    expect(byName.qwen).toMatchObject({ blocked: false, warm: true });
    expect(byName.mistral).toMatchObject({ available: false, blocked: false });
    expect(res.decision.target).toEqual({ adapter: "claude" });
    expect(f.runLog).toEqual(["route"]);
  });

  test("a pinned adapter is never warm-excluded (the gate shifts or refuses it)", async () => {
    const { exec, calls } = makeExec();
    const f = new FakeCtx({ codex: pool("codex", { cooldown: { adapter: "codex", untilMs: NOW + 5_000, reason: "429" } }) });
    const res = await createHarnessServiceHandlers(exec).route(f.ctx(), { adapter: "codex" });
    expect(f.poolReads).toEqual([["codex"]]);
    expect(res.warmExcluded).toEqual([]);
    expect(res.pools[0]?.blocked).toBe(true);
    expect(calls.route).toEqual([{ adapter: "codex" }]);
  });

  test("without candidates, reads every discovered adapter's pool", async () => {
    const { exec, calls } = makeExec({
      async listAdapters() {
        return [
          { name: "codex", kinds: ["default"], binaryPresent: true, supportsLimits: true },
          { name: "claude", kinds: ["default"], binaryPresent: true, supportsLimits: false },
        ];
      },
    });
    const f = new FakeCtx();
    const res = await createHarnessServiceHandlers(exec).route(f.ctx());
    expect(calls.listed).toBe(1);
    expect(f.poolReads).toEqual([["codex", "claude"]]);
    expect(res.pools.every((p) => !p.available && !p.blocked)).toBe(true);
    expect(calls.route).toEqual([{}]);
    expect(f.runLog).toEqual(["route:list-adapters", "route"]);
  });

  test("route never commits history and maps executor refusals to TerminalError", async () => {
    const { exec, calls } = makeExec({
      async route() {
        throw new DaemonExecutorError("unknown_adapter", "unknown profile");
      },
    });
    await expect(createHarnessServiceHandlers(exec).route(new FakeCtx().ctx(), { adapter: "codex" })).rejects.toBeInstanceOf(TerminalError);
    expect(calls.commits).toEqual([]);
  });
});

// ── judgeWarmPool ────────────────────────────────────────────────────────────

describe("judgeWarmPool", () => {
  test("expired cooldowns do not block; a snapshot cooldown deadline does", () => {
    const expired = pool("a", { cooldown: { adapter: "a", untilMs: NOW - 1, reason: "old" } });
    expect(judgeWarmPool("a", { status: "fulfilled", value: expired }, NOW, 1_000).blocked).toBe(false);
    const snap = pool("a", { snapshot: snapshot("a", { healthy: false, cooldownUntilMs: NOW + 10, reason: "limit" }), lastRefreshedAt: 0 });
    expect(judgeWarmPool("a", { status: "fulfilled", value: snap }, NOW, 1_000)).toMatchObject({ blocked: true, cooldownUntilMs: NOW + 10, warm: false });
  });

  test("a missing or failed read is unavailable, never blocking", () => {
    expect(judgeWarmPool("a", undefined, NOW, 1_000)).toMatchObject({ available: false, blocked: false });
    expect(judgeWarmPool("a", { status: "rejected", reason: new Error("boom") }, NOW, 1_000).reason).toContain("boom");
  });
});

// ── Restate binding ──────────────────────────────────────────────────────────

describe("createHarnessService", () => {
  test("registers HarnessService with dispatch / ensemble / route", async () => {
    const { exec } = makeExec();
    const svc = createHarnessService(exec);
    expect(svc.name).toBe(HARNESS_SERVICE_NAME);
    const endpoint = createEndpointHandler({ services: [svc] });
    const res = await endpoint(
      new Request("http://localhost/discover", { headers: { accept: "application/vnd.restate.endpointmanifest.v4+json" } }),
    );
    expect(res.status).toBe(200);
    const manifest: unknown = await res.json();
    const services = typeof manifest === "object" && manifest !== null && "services" in manifest ? manifest.services : [];
    expect(services).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "HarnessService",
          ty: "SERVICE",
          handlers: expect.arrayContaining([
            expect.objectContaining({ name: "dispatch" }),
            expect.objectContaining({ name: "ensemble" }),
            expect.objectContaining({ name: "route" }),
          ]),
        }),
      ]),
    );
  });

  test("reads QuotaPool through its shared getState handler", () => {
    expect(QUOTA_POOL_READ.name).toBe("QuotaPool");
  });
});
