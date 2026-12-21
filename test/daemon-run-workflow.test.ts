import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  createEndpointHandler,
  TerminalError,
  TimeoutError,
  type DurablePromise,
  type RestatePromise,
  type VirtualObjectDefinition,
} from "@restatedev/restate-sdk/fetch";
import { DaemonExecutorError, type DaemonExecutor } from "../src/daemon/executor.ts";
import {
  createRunWorkflow,
  createRunWorkflowHandlers,
  interpolateTemplate,
  RUN_WORKFLOW_NAME,
  RUN_WORKFLOW_STATUS_KEY,
  SESSION_OBJECT_NAME,
  type RunWorkflowCtx,
  type RunWorkflowInput,
  type RunWorkflowStatus,
  type SessionObjectHandlers,
} from "../src/daemon/run-workflow.ts";
import type {
  CooldownRecord,
  HarnessDispatchInput,
  HarnessDispatchOutput,
  RouteCommit,
  RouteDecision,
  RouteRequest,
  SessionTurnRequest,
  SessionTurnResult,
} from "../src/daemon/types.ts";

// ── Deterministic in-memory Restate WorkflowContext harness ──────────────────

interface DeferredPromiseEntry<T> {
  promise: Promise<T>;
  settled: boolean;
  value?: T;
  resolveFn: (value: T) => void;
  rejectFn: (err: Error) => void;
}

function makeRestatePromise<T>(inner: Promise<T>): RestatePromise<T> {
  const rp = inner as RestatePromise<T>;
  rp.orTimeout = (_millis) => rp;
  rp.map = <U>(mapper: (value?: T, failure?: TerminalError) => U) =>
    makeRestatePromise(
      inner.then(
        (v) => mapper(v, undefined),
        (err) => mapper(undefined, err instanceof TerminalError ? err : new TerminalError(String(err))),
      ),
    );
  return rp;
}

class FakeWorkflowHarness {
  readonly key: string;
  nowMs: number;
  state: RunWorkflowStatus | null = null;
  readonly statusHistory: RunWorkflowStatus[] = [];
  readonly journal = new Map<string, { ok: true; value: unknown } | { ok: false; error: unknown }>();
  readonly runLog: string[] = [];
  readonly sleeps: Array<{ ms: number; name?: string }> = [];
  readonly sessionCalls: Array<{ sessionId: string; request: SessionTurnRequest }> = [];
  private readonly promises = new Map<string, DeferredPromiseEntry<unknown>>();
  private readonly sessionHandler: (sessionId: string, req: SessionTurnRequest) => Promise<SessionTurnResult>;
  private readonly timeoutSignals = new Set<string>();

  constructor(
    opts: {
      key?: string;
      nowMs?: number;
      onSessionTurn?: (sessionId: string, req: SessionTurnRequest) => Promise<SessionTurnResult>;
      timeoutSignals?: string[];
    } = {},
  ) {
    this.key = opts.key ?? "run-1";
    this.nowMs = opts.nowMs ?? 1_000_000;
    this.sessionHandler =
      opts.onSessionTurn ??
      (async (sessionId, req) => ({
        sessionId,
        turn: {
          index: 1,
          adapter: req.adapter ?? "claude",
          prompt: req.prompt,
          status: "done",
          summary: `session:${sessionId}:${req.prompt}`,
          jobId: `job-${sessionId}`,
          startedAtMs: this.nowMs,
          finishedAtMs: this.nowMs + 10,
        },
        handoff: false,
        quotaShifts: [],
        quotaWaitedMs: 0,
      }));
    for (const name of opts.timeoutSignals ?? []) {
      this.timeoutSignals.add(name);
    }
  }

  private getOrCreatePromise<T>(name: string): DeferredPromiseEntry<T> {
    let entry = this.promises.get(name);
    if (!entry) {
      let resolveFn!: (v: unknown) => void;
      let rejectFn!: (err: Error) => void;
      const promise = new Promise<unknown>((resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;
      });
      entry = { promise, settled: false, resolveFn, rejectFn };
      this.promises.set(name, entry);
    }
    return entry as DeferredPromiseEntry<T>;
  }

  createContext(): RunWorkflowCtx {
    return {
      key: this.key,
      get: async (name) => {
        if (name !== RUN_WORKFLOW_STATUS_KEY) return null;
        return this.state ? structuredClone(this.state) : null;
      },
      set: (name, value) => {
        if (name === RUN_WORKFLOW_STATUS_KEY) {
          const clone = structuredClone(value);
          this.state = clone;
          this.statusHistory.push(structuredClone(clone));
        }
      },
      run: async <T>(name: string, action: () => Promise<T> | T): Promise<T> => {
        this.runLog.push(name);
        const cached = this.journal.get(name);
        if (cached) {
          if (cached.ok) return structuredClone(cached.value) as T;
          throw cached.error;
        }
        try {
          const value = await action();
          this.journal.set(name, { ok: true, value: structuredClone(value) });
          return value;
        } catch (error) {
          if (error instanceof TerminalError) {
            this.journal.set(name, { ok: false, error });
          }
          throw error;
        }
      },
      sleep: async (duration: number, name?: string): Promise<void> => {
        this.sleeps.push(name !== undefined ? { ms: duration, name } : { ms: duration });
        this.nowMs += duration;
      },
      date: {
        now: async () => this.nowMs,
      },
      promise: <T>(name: string): DurablePromise<T> => {
        const entry = this.getOrCreatePromise<T>(name);
        const base = entry.promise;
        const dp = base as DurablePromise<T>;
        dp.peek = async () => (entry.settled ? entry.value : undefined);
        dp.resolve = async (value?: T) => {
          if (!entry.settled) {
            entry.settled = true;
            entry.value = value as T;
            entry.resolveFn(value as T);
          }
        };
        dp.reject = async (errorMsg: string) => {
          if (!entry.settled) {
            entry.settled = true;
            entry.rejectFn(new TerminalError(errorMsg));
          }
        };
        dp.get = () => {
          const rp = makeRestatePromise(entry.promise);
          rp.orTimeout = (_ms) => {
            if (this.timeoutSignals.has(name) && !entry.settled) {
              return makeRestatePromise(Promise.reject(new TimeoutError()));
            }
            return rp;
          };
          return rp;
        };
        return dp;
      },
      objectClient: (
        opts: VirtualObjectDefinition<typeof SESSION_OBJECT_NAME, SessionObjectHandlers>,
        key: string,
      ) => {
        expect(opts.name).toBe(SESSION_OBJECT_NAME);
        return {
          turn: async (req: SessionTurnRequest) => {
            this.sessionCalls.push({ sessionId: key, request: structuredClone(req) });
            return this.sessionHandler(key, req);
          },
        };
      },
    };
  }
}

// ── Mock DaemonExecutor builder ──────────────────────────────────────────────

function makeOutput(over: Partial<HarnessDispatchOutput> = {}): HarnessDispatchOutput {
  return {
    jobId: "job-1",
    adapter: "claude",
    kind: "default",
    status: "done",
    summary: "ok",
    artifacts: [],
    logPath: "/tmp/job-1.log",
    exitCode: 0,
    startedAtMs: 1_000,
    finishedAtMs: 2_000,
    ...over,
  };
}

interface MockExecutorHooks {
  executeHarness?: (input: HarnessDispatchInput) => Promise<HarnessDispatchOutput>;
  route?: (req: RouteRequest) => Promise<RouteDecision>;
  recordCooldown?: (adapter: string, reason: string, durationMs?: number) => Promise<CooldownRecord>;
  recordRouteCommit?: (commit: RouteCommit) => Promise<void>;
}

function createMockExecutor(hooks: MockExecutorHooks = {}): {
  exec: DaemonExecutor;
  dispatches: HarnessDispatchInput[];
  routes: RouteRequest[];
  cooldowns: Array<{ adapter: string; reason: string; durationMs?: number }>;
  commits: RouteCommit[];
} {
  const dispatches: HarnessDispatchInput[] = [];
  const routes: RouteRequest[] = [];
  const cooldowns: Array<{ adapter: string; reason: string; durationMs?: number }> = [];
  const commits: RouteCommit[] = [];

  const exec: DaemonExecutor = {
    async probeLimits(adapter) {
      return {
        adapter,
        healthy: true,
        headroomPct: 100,
        windows: [],
        limitReached: null,
        cooldownUntilMs: null,
        reason: "ok",
        probedAtMs: 1_000_000,
      };
    },
    async executeHarness(input) {
      dispatches.push(structuredClone(input));
      if (hooks.executeHarness) return hooks.executeHarness(input);
      return makeOutput({ adapter: input.adapter, summary: `ran:${input.adapter}:${input.prompt}` });
    },
    async route(req) {
      routes.push(structuredClone(req));
      if (hooks.route) return hooks.route(req);
      return {
        allow: true,
        tier: "prepaid",
        profile: req.profile ?? "default",
        adapter: req.adapter ?? "claude",
        target: { adapter: req.adapter ?? "claude" },
        reason: "healthy",
        headroomPct: 90,
      };
    },
    async recordCooldown(adapter, reason, durationMs) {
      cooldowns.push(durationMs !== undefined ? { adapter, reason, durationMs } : { adapter, reason });
      if (hooks.recordCooldown) return hooks.recordCooldown(adapter, reason, durationMs);
      return { adapter, untilMs: 1_000_000 + (durationMs ?? 60_000), reason };
    },
    async recordRouteCommit(commit) {
      commits.push(structuredClone(commit));
      if (hooks.recordRouteCommit) return hooks.recordRouteCommit(commit);
    },
    async listAdapters() {
      return [];
    },
  };

  return { exec, dispatches, routes, cooldowns, commits };
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe("RunWorkflow Restate registration", () => {
  test("createRunWorkflow registers 'RunWorkflow' with run (WORKFLOW), signal (SHARED), and status (SHARED)", async () => {
    const { exec } = createMockExecutor();
    const wf = createRunWorkflow(exec);
    expect(wf.name).toBe(RUN_WORKFLOW_NAME);

    const endpoint = createEndpointHandler({ services: [wf] });
    const res = await endpoint(
      new Request("http://localhost/discover", {
        headers: { accept: "application/vnd.restate.endpointmanifest.v4+json" },
      }),
    );
    expect(res.status).toBe(200);
    const manifest = (await res.json()) as {
      services: Array<{ name: string; ty: string; handlers: Array<{ name: string; ty: string }> }>;
    };
    const svc = manifest.services.find((s) => s.name === "RunWorkflow");
    expect(svc).toBeDefined();
    expect(svc?.ty).toBe("WORKFLOW");
    expect(svc?.handlers.map((h) => ({ name: h.name, ty: h.ty }))).toEqual([
      { name: "run", ty: "WORKFLOW" },
      { name: "signal", ty: "SHARED" },
      { name: "status", ty: "SHARED" },
    ]);
  });
});

describe("interpolateTemplate", () => {
  test("interpolates step summaries and signal payloads cleanly", () => {
    const out = interpolateTemplate(
      "Plan: {{steps.plan.summary}}\nApproval: {{ signals.approve }}\nMeta: {{signals.meta}}\nKeep: {{steps.missing.summary}} {{signals.missing}}",
      {
        steps: { plan: { summary: "Add $1 & $$ tests" } },
        signals: { approve: "LGTM", meta: { by: "alice", score: 5 } },
      },
    );
    expect(out).toBe(
      'Plan: Add $1 & $$ tests\nApproval: LGTM\nMeta: {"by":"alice","score":5}\nKeep: {{steps.missing.summary}} {{signals.missing}}',
    );
  });

  test("does not resolve inherited Object.prototype keys", () => {
    const out = interpolateTemplate("{{steps.toString.summary}} {{signals.constructor}}", {
      steps: {},
      signals: {},
    });
    expect(out).toBe("{{steps.toString.summary}} {{signals.constructor}}");
  });
});

describe("RunWorkflow validation & initial status", () => {
  test("status() before run() returns initial pending status", async () => {
    const { exec } = createMockExecutor();
    const wf = createRunWorkflowHandlers(exec);
    const harness = new FakeWorkflowHarness();

    const st = await wf.status(harness.createContext());
    expect(st).toEqual({
      status: "pending",
      currentStep: null,
      totalCostUsd: 0,
      completedSteps: [],
      waitingFor: null,
      outputs: {},
      error: null,
    });
  });

  test("rejects empty steps, blank keys, duplicate keys, and invalid step fields with TerminalError", async () => {
    const { exec } = createMockExecutor();
    const wf = createRunWorkflowHandlers(exec);
    const ctx = new FakeWorkflowHarness().createContext();

    const badInputs: RunWorkflowInput[] = [
      { steps: [] },
      ...[0, -1, NaN, Infinity].map((maxTotalCostUsd): RunWorkflowInput => ({
        maxTotalCostUsd, steps: [{ key: "x", kind: "sleep", ms: 1 }],
      })),
      { steps: [{ kind: "sleep", key: "   ", ms: 10 }] },
      {
        steps: [
          { kind: "sleep", key: "dup", ms: 10 },
          { kind: "sleep", key: "dup", ms: 20 },
        ],
      },
      { steps: [{ kind: "sleep", key: "bad-sleep", ms: -5 }] },
      { steps: [{ kind: "wait_signal", key: "bad-sig", signalName: "" }] },
      { steps: [{ kind: "session_turn", key: "bad-sess", sessionId: " ", prompt: "hi" }] },
    ];

    for (const bad of badInputs) {
      await expect(wf.run(ctx, bad)).rejects.toThrow(TerminalError);
    }

    await expect(wf.signal(ctx, { name: "  ", payload: "x" })).rejects.toThrow(TerminalError);
  });
});

describe("RunWorkflow multi-step checkpointing and template interpolation", () => {
  test("executes multi-step pipeline with live status persistence, sleep, signal, session_turn, and interpolation", async () => {
    const { exec, dispatches } = createMockExecutor({
      async executeHarness(input) {
        return makeOutput({
          adapter: input.adapter,
          summary: `summary(${input.prompt})`,
        });
      },
    });
    const wf = createRunWorkflowHandlers(exec);
    const harness = new FakeWorkflowHarness();
    const ctx = harness.createContext();

    const input: RunWorkflowInput = {
      cwd: "/repo",
      steps: [
        { kind: "dispatch", key: "plan", adapter: "claude", prompt: "draft plan" },
        { kind: "sleep", key: "cooldown", ms: 250 },
        { kind: "wait_signal", key: "gate", signalName: "approve" },
        {
          kind: "dispatch",
          key: "implement",
          adapter: "codex",
          prompt: "Build from: {{steps.plan.summary}} with note: {{signals.approve}}",
        },
        {
          kind: "session_turn",
          key: "review",
          sessionId: "sess-42",
          prompt: "Review {{steps.implement.summary}} (approved={{signals.approve}})",
        },
      ],
    };

    const runPromise = wf.run(ctx, input);

    // Wait for workflow to reach wait_signal
    await Bun.sleep(0);
    const midStatus = await wf.status(ctx);
    expect(midStatus.status).toBe("waiting_signal");
    expect(midStatus.currentStep).toBe("gate");
    expect(midStatus.waitingFor).toBe("approve");
    expect(midStatus.completedSteps).toEqual(["plan", "cooldown"]);

    // Resolve the human signal via shared handler
    const sigRes = await wf.signal(ctx, { name: "approve", payload: "ship-it" });
    expect(sigRes).toEqual({ ok: true, name: "approve" });

    const finalStatus = await runPromise;
    expect(finalStatus.status).toBe("done");
    expect(finalStatus.currentStep).toBeNull();
    expect(finalStatus.waitingFor).toBeNull();
    expect(finalStatus.error).toBeNull();
    expect(finalStatus.completedSteps).toEqual(["plan", "cooldown", "gate", "implement", "review"]);

    // Verify sleep recorded
    expect(harness.sleeps).toEqual([{ ms: 250, name: "cooldown" }]);

    // Verify template interpolation in dispatch and session_turn
    expect(dispatches[0]?.prompt).toBe("draft plan");
    expect(dispatches[0]?.cwd).toBe("/repo");
    expect(dispatches[1]?.prompt).toBe("Build from: summary(draft plan) with note: ship-it");
    expect(harness.sessionCalls).toHaveLength(1);
    expect(harness.sessionCalls[0]?.sessionId).toBe("sess-42");
    expect(harness.sessionCalls[0]?.request.prompt).toBe(
      "Review summary(Build from: summary(draft plan) with note: ship-it) (approved=ship-it)",
    );
    expect(harness.sessionCalls[0]?.request.cwd).toBe("/repo");

    // Verify live status history captured sleeping and waiting_signal phases
    expect(harness.statusHistory.some((s) => s.status === "sleeping" && s.currentStep === "cooldown")).toBe(true);
    expect(harness.statusHistory.some((s) => s.status === "waiting_signal" && s.waitingFor === "approve")).toBe(true);

    // Final shared status() matches returned result
    expect(await wf.status(ctx)).toEqual(finalStatus);
  });

  test("memoizes completed dispatch steps across replay via ctx.run(step.key, ...)", async () => {
    let step2Calls = 0;
    let gateChecks = 0;
    const { exec, dispatches } = createMockExecutor({
      async route() {
        return { adapter: "claude", tier: "metered", allow: ++gateChecks <= 2, reason: "quota", profile: "default", headroomPct: null };
      },
      async executeHarness(input) {
        if (input.prompt === "step-2") {
          step2Calls += 1;
          if (step2Calls === 1) {
            // Simulate a transient crash / Restate suspension on first attempt
            throw new Error("worker crashed mid-step-2");
          }
        }
        return makeOutput({ adapter: input.adapter, summary: `ok:${input.prompt}` });
      },
    });
    const wf = createRunWorkflowHandlers(exec);
    const harness = new FakeWorkflowHarness();
    const ctx = harness.createContext();

    const input: RunWorkflowInput = {
      steps: [
        { kind: "dispatch", key: "step-1", adapter: "claude", allowMetered: true, prompt: "step-1" },
        { kind: "dispatch", key: "step-2", adapter: "claude", allowMetered: true, onQuota: "fallback", fallback: ["other"], prompt: "step-2" },
      ],
    };

    // First attempt crashes on step-2 with a non-terminal error (propagated to Restate)
    await expect(wf.run(ctx, input)).rejects.toThrow("worker crashed mid-step-2");
    expect(dispatches.map((d) => d.prompt)).toEqual(["step-1", "step-2"]);

    // Replay with the same durable journal: step-1 is served from journal, NOT re-executed!
    const result = await wf.run(ctx, input);
    expect(result.status).toBe("done");
    expect(result.completedSteps).toEqual(["step-1", "step-2"]);
    // step-1 ran only ONCE across both attempts; step-2 ran twice
    expect(dispatches.map((d) => d.prompt)).toEqual(["step-1", "step-2", "step-2"]);
    expect(dispatches[1]?.idempotencyKey).toBeString();
    expect(dispatches[1]?.idempotencyKey).toBe(dispatches[2]?.idempotencyKey);
    expect(dispatches[0]?.idempotencyKey).not.toBe(dispatches[1]?.idempotencyKey);
    expect(gateChecks).toBe(2);
    const runs = ["step-1:gate", "step-1", "step-2:gate", "step-2"];
    expect(harness.runLog).toEqual([...runs, ...runs]);
  });
});

describe("RunWorkflow quota policies (wait, fallback, fail) and routing", () => {
  test("onQuota: 'wait' records cooldown, sleeps durably, and retries to completion", async () => {
    let attempts = 0;
    const { exec, cooldowns, dispatches } = createMockExecutor({
      async executeHarness(input) {
        attempts += 1;
        if (attempts === 1) {
          return makeOutput({
            adapter: input.adapter,
            status: "failed",
            errorCode: "quota",
            summary: "QUOTA_EXHAUSTED resets_in=30s",
          });
        }
        return makeOutput({ adapter: input.adapter, status: "done", summary: "recovered after wait" });
      },
    });
    const wf = createRunWorkflowHandlers(exec, { pollIntervalMs: 60_000, maxQuotaWaitMs: 300_000 });
    const harness = new FakeWorkflowHarness({ nowMs: 1_000_000 });
    const ctx = harness.createContext();

    const res = await wf.run(ctx, {
      steps: [{ kind: "dispatch", key: "build", adapter: "claude", prompt: "build", onQuota: "wait" }],
    });

    expect(res.status).toBe("done");
    expect(dispatches[0]?.idempotencyKey).not.toBe(dispatches[1]?.idempotencyKey);
    expect(res.outputs.build?.summary).toBe("recovered after wait");
    expect(cooldowns).toHaveLength(1);
    expect(cooldowns[0]?.adapter).toBe("claude");
    expect(harness.sleeps).toEqual([{ ms: 30_000, name: "build:quota-wait:0" }]);
    expect(harness.statusHistory.some((s) => s.status === "waiting_quota" && s.waitingFor === "claude")).toBe(true);
  });

  test("onQuota: 'fallback' shifts to explicit fallback adapter on quota exhaustion", async () => {
    const media = { images: ["i.png"], audio: ["a.wav"], video: ["v.mp4"], outputPath: "out.png", outputDir: "frames" };
    const { exec, dispatches, cooldowns } = createMockExecutor({
      async executeHarness(input) {
        if (input.adapter === "claude") {
          return makeOutput({
            adapter: "claude",
            status: "failed",
            errorCode: "rate_limit",
            summary: "429 rate limited",
          });
        }
        return makeOutput({ adapter: input.adapter, status: "done", summary: `handled by ${input.adapter}` });
      },
    });
    const wf = createRunWorkflowHandlers(exec);
    const harness = new FakeWorkflowHarness();

    const res = await wf.run(harness.createContext(), {
      steps: [
        {
          kind: "dispatch",
          key: "code",
          adapter: "claude",
          prompt: "write feature",
          maxCostUsd: 0.75, params: { model: "nested" },
          ...media,
          model: "primary",
          serviceTier: "priority",
          onQuota: "fallback",
          fallback: ["codex"],
        },
      ],
    });

    expect(res.status).toBe("done");
    expect(res.outputs.code?.summary).toBe("handled by codex");
    expect(dispatches[0]).toMatchObject({ ...media, maxCostUsd: 0.75, model: "primary", serviceTier: "priority" });
    expect(dispatches[1]).toEqual({ adapter: "codex", prompt: "write feature", ...media,
      maxCostUsd: 0.75, params: { model: "nested" }, idempotencyKey: JSON.stringify(["RunWorkflow", harness.key, "code", 1]) });
    expect(dispatches[0]?.params).toEqual({ model: "nested" });
    expect(dispatches[0]?.idempotencyKey).toBe(JSON.stringify(["RunWorkflow", harness.key, "code", 0]));
    expect(dispatches.map((d) => d.adapter)).toEqual(["claude", "codex"]);
    expect(cooldowns).toHaveLength(1);
    expect(harness.sleeps).toEqual([]);
  });

  test("onQuota: 'fallback' without explicit list routes excluding exhausted adapters and commits", async () => {
    const { exec, dispatches, routes, commits } = createMockExecutor({
      async route(req) {
        const excluded = new Set(req.exclude ?? []);
        const next = !excluded.has("claude") ? "claude" : !excluded.has("codex") ? "codex" : null;
        if (!next) {
          return { allow: false, profile: "code", adapter: "claude", reason: "none healthy", headroomPct: 0 };
        }
        return {
          allow: true,
          tier: "prepaid",
          profile: req.profile ?? "code",
          adapter: next,
          target: { adapter: next, model: `${next}-model` },
          reason: "ok",
          headroomPct: 80,
        };
      },
      async executeHarness(input) {
        if (input.adapter === "claude") {
          return makeOutput({ adapter: "claude", status: "failed", errorCode: "quota", summary: "out of quota" });
        }
        return makeOutput({ adapter: input.adapter, status: "done", summary: "routed fallback ok" });
      },
    });
    const wf = createRunWorkflowHandlers(exec);
    const harness = new FakeWorkflowHarness();

    const res = await wf.run(harness.createContext(), {
      onQuota: "fallback",
      steps: [{ kind: "dispatch", key: "task", profile: "code", prompt: "do work" }],
    });

    expect(res.status).toBe("done");
    expect(dispatches.map((d) => d.adapter)).toEqual(["claude", "codex"]);
    expect(routes[1]?.exclude).toEqual(["claude"]);
    expect(commits).toEqual([{ profile: "code", target: { adapter: "codex", model: "codex-model" } }]);
  });
});

describe("RunWorkflow failure propagation and continueOnError", () => {
  test("stops immediately on step failure and skips remaining steps by default", async () => {
    const { exec, dispatches } = createMockExecutor({
      async executeHarness(input) {
        if (input.prompt === "fail-me") {
          return makeOutput({
            adapter: input.adapter,
            status: "failed",
            errorCode: "timeout",
            summary: "timed out after 30s",
          });
        }
        return makeOutput({ adapter: input.adapter, summary: "should not run" });
      },
    });
    const wf = createRunWorkflowHandlers(exec);
    const harness = new FakeWorkflowHarness();
    const ctx = harness.createContext();

    const res = await wf.run(ctx, {
      steps: [
        { kind: "dispatch", key: "first", adapter: "claude", prompt: "fail-me" },
        { kind: "dispatch", key: "second", adapter: "claude", prompt: "never-run" },
      ],
    });

    expect(res.status).toBe("failed");
    expect(res.currentStep).toBe("first");
    expect(res.completedSteps).toEqual([]);
    expect(res.error).toBe("timeout: timed out after 30s");
    expect(res.outputs.first?.status).toBe("failed");
    expect(res.outputs.second).toBeUndefined();
    expect(dispatches).toHaveLength(1);
    expect(await wf.status(ctx)).toEqual(res);
  });

  test("budget_refused is journaled as a non-retryable TerminalError", async () => {
    const { exec, dispatches } = createMockExecutor({
      async executeHarness() {
        throw new DaemonExecutorError("budget_refused", "daily budget exhausted");
      },
    });
    const wf = createRunWorkflowHandlers(exec);
    const harness = new FakeWorkflowHarness();
    const input: RunWorkflowInput = {
      steps: [{ kind: "dispatch", key: "paid", adapter: "claude", prompt: "review" }],
    };
    const result = await wf.run(harness.createContext(), input);
    expect(result).toMatchObject({ status: "failed", error: "daily budget exhausted" });
    const entry = harness.journal.get("paid");
    if (!entry || entry.ok) throw new Error("expected a journaled failure");
    expect(entry.error).toBeInstanceOf(TerminalError);
    expect(entry.error).toMatchObject({ code: 422 });
    await wf.run(harness.createContext(), input);
    expect(dispatches).toHaveLength(1);
  });

  test("continues to subsequent steps when step.continueOnError is true", async () => {
    const { exec, dispatches } = createMockExecutor({
      async executeHarness(input) {
        if (input.prompt === "bad-input") {
          throw new DaemonExecutorError("unknown_adapter", 'unknown adapter "ghost"');
        }
        return makeOutput({ adapter: input.adapter, summary: `recovered: ${input.prompt}` });
      },
    });
    const wf = createRunWorkflowHandlers(exec);
    const harness = new FakeWorkflowHarness();

    const res = await wf.run(harness.createContext(), {
      steps: [
        { kind: "dispatch", key: "soft-fail", adapter: "ghost", prompt: "bad-input", continueOnError: true },
        { kind: "dispatch", key: "after", adapter: "claude", prompt: "prev={{steps.soft-fail.summary}}" },
      ],
    });

    expect(res.status).toBe("done");
    expect(res.error).toBeNull();
    expect(res.completedSteps).toEqual(["soft-fail", "after"]);
    expect(res.outputs["soft-fail"]?.status).toBe("failed");
    expect(res.outputs["soft-fail"]?.error).toContain('unknown adapter "ghost"');
    expect(res.outputs.after?.status).toBe("done");
    expect(dispatches[1]?.prompt).toBe('prev=unknown adapter "ghost"');
  });

  test("handles wait_signal timeout and session_turn failure cleanly", async () => {
    const { exec } = createMockExecutor();
    const wf = createRunWorkflowHandlers(exec);
    const harness = new FakeWorkflowHarness({
      timeoutSignals: ["signal:approval"],
      onSessionTurn: async (sessionId, req) => ({
        sessionId,
        turn: {
          index: 1,
          adapter: "claude",
          prompt: req.prompt,
          status: "failed",
          summary: "session crashed",
          jobId: "j-fail",
          errorCode: "spawn_error",
          startedAtMs: 1,
          finishedAtMs: 2,
        },
        handoff: false,
        quotaShifts: [],
        quotaWaitedMs: 0,
      }),
    });

    const res = await wf.run(harness.createContext(), {
      steps: [
        { kind: "wait_signal", key: "wait", signalName: "approval", timeoutMs: 1_000, continueOnError: true },
        { kind: "session_turn", key: "turn", sessionId: "s-1", prompt: "hello" },
      ],
    });

    expect(res.status).toBe("failed");
    expect(res.completedSteps).toEqual(["wait"]);
    expect(res.outputs.wait?.status).toBe("failed");
    expect(res.outputs.turn?.status).toBe("failed");
    expect(res.error).toBe("spawn_error: session crashed");
  });
});

test("workflow gates named and auto adapters and scopes caller keys to the run and attempt", async () => {
  for (const adapter of ["auto", "paid"]) {
    for (const allowMetered of [false, true]) {
      const { exec, dispatches, routes } = createMockExecutor({
        async route(req) {
          return { adapter: "paid", profile: "image", allow: true, tier: "metered", reason: "metered", headroomPct: null };
        },
      });
      const harness = new FakeWorkflowHarness();
      const result = await createRunWorkflowHandlers(exec).run(harness.createContext(), {
        steps: [{ kind: "dispatch", key: "draw", adapter, prompt: "draw", allowMetered, maxCostUsd: 2, idempotencyKey: "a:b" }],
      });
      expect(routes[0]?.allowMetered).toBe(allowMetered);
      expect(result.status).toBe(allowMetered ? "done" : "failed");
      expect(dispatches).toHaveLength(allowMetered ? 1 : 0);
      if (allowMetered) expect(dispatches[0]).toMatchObject({
        maxCostUsd: 2, idempotencyKey: JSON.stringify(["RunWorkflow", harness.key, "draw", 0, "a:b"]),
      });
    }
  }
});

for (const errorCode of ["timeout", "rate_limit"] as const) {
  test(`paid ${errorCode} without accounting never submits fallback with a fresh key`, async () => {
    const { exec, dispatches } = createMockExecutor({
      async route() {
        return { adapter: "paid", tier: "metered", allow: true, reason: "healthy", profile: "default", headroomPct: null };
      },
      async executeHarness() { return makeOutput({ status: "failed", errorCode, summary: "submission uncertain" }); },
    });
    const result = await createRunWorkflowHandlers(exec).run(new FakeWorkflowHarness().createContext(), {
      steps: [{ kind: "dispatch", key: "draw", prompt: "draw", allowMetered: true, onQuota: "fallback", fallback: ["other"] }],
    });
    expect(result.status).toBe("failed");
    expect(dispatches).toHaveLength(1);
  });
}

test("live dispatch rejects unresolved text and nested renderer templates", async () => {
  for (const fields of [{ prompt: "{{steps.missing.summary}}" }, { params: { renderer: ["{{steps.first.summary}}"] } }, { images: ["{{steps.first.summary}}"] }]) {
    const { exec, dispatches } = createMockExecutor();
    const result = await createRunWorkflowHandlers(exec).run(new FakeWorkflowHarness().createContext(), {
      steps: [{ kind: "dispatch", key: "first", prompt: "make" }, { kind: "dispatch", key: "second", prompt: "use", ...fields }],
    });
    expect(result.status).toBe("failed");
    expect(dispatches).toHaveLength(1);
  }
});

test("live dispatch and decide consume the verified image instead of prose", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "workflow-image-")));
  try {
    const path = join(cwd, "image.png");
    writeFileSync(path, "image");
    const { exec, dispatches } = createMockExecutor({
      async executeHarness() { return makeOutput({ artifacts: [path], summary: "/etc/hosts" }); },
    });
    const ref = "{{steps.make.artifacts[0]}}";
    let seen: unknown;
    exec.evaluateDecision = async (request) => {
      seen = request.items;
      return { ok: false, code: "no_provider", error: "offline", skipped: [] };
    };
    await createRunWorkflowHandlers(exec).run(new FakeWorkflowHarness().createContext(), {
      cwd, steps: [
        { kind: "dispatch", key: "make", prompt: "make" },
        { kind: "dispatch", key: "use", prompt: "use", images: [ref] },
        { kind: "decide", key: "judge", questions: [{ id: "q", type: "boolean", instructions: "good?" }],
          items: [{ id: "one", parts: [{ type: "image", source: { kind: "path", path: ref } }] }] },
      ],
    });
    expect(dispatches[1]?.images).toEqual([path]);
    expect(seen).toMatchObject([{ id: "one", parts: [{ type: "image", source: { kind: "path", path } }] }]);
  } finally {
    rmSync(cwd, { recursive: true });
  }
});

test("a quota failure with recorded calls never starts another paid attempt", async () => {
  const { exec, dispatches } = createMockExecutor({
    async executeHarness() {
      return makeOutput({
        status: "failed", errorCode: "rate_limit",
        usage: { model: null, calls: 1, items: null, ok: null, failed: null, inputTokens: null,
          outputTokens: null, costUsd: null, costIsEstimate: true, unknownCalls: 1 },
      });
    },
  });
  const result = await createRunWorkflowHandlers(exec).run(new FakeWorkflowHarness().createContext(), {
    steps: [{ kind: "dispatch", key: "draw", prompt: "draw", allowMetered: true, onQuota: "fallback", fallback: ["other"] }],
  });
  expect(result.status).toBe("failed");
  expect(dispatches).toHaveLength(1);
});

test("an explicit fallback cannot bypass metered authorization even if the preferred adapter is healthy", async () => {
  for (const allowMetered of [false, true]) {
    const { exec, dispatches, routes } = createMockExecutor({
      async route(req) {
        return { adapter: req.adapter ?? "free", allow: true, tier: req.adapter === "paid" ? "metered" : "prepaid",
          reason: "healthy", profile: "default", headroomPct: 90 };
      },
      async executeHarness(input) {
        return input.adapter === "free" ? makeOutput({ status: "failed", errorCode: "quota" }) : makeOutput();
      },
    });
    const result = await createRunWorkflowHandlers(exec).run(new FakeWorkflowHarness().createContext(), {
      steps: [{ kind: "dispatch", key: "draw", prompt: "draw", allowMetered, onQuota: "fallback", fallback: ["paid"] }],
    });
    expect(routes[1]).toMatchObject({ adapter: "paid", allowMetered });
    expect(dispatches).toHaveLength(allowMetered ? 2 : 1);
    expect(result.status).toBe(allowMetered ? "done" : "failed");
  }
});

test("metered quota without usage evidence stops before fallback routing", async () => {
  const { exec, dispatches, routes } = createMockExecutor({
    async route(req) {
      return { allow: true, adapter: req.exclude ? "other" : "paid", tier: "metered",
        reason: "healthy", profile: "default", headroomPct: null };
    },
    async executeHarness() { return makeOutput({ status: "failed", errorCode: "quota" }); },
  });
  const result = await createRunWorkflowHandlers(exec).run(new FakeWorkflowHarness().createContext(), {
    steps: [{ kind: "dispatch", key: "draw", prompt: "draw", allowMetered: true, onQuota: "fallback" }],
  });
  expect(result.status).toBe("failed");
  expect(dispatches).toHaveLength(1);
  expect(routes).toHaveLength(1);
});

test("unhealthy named adapters wait or skip to the next healthy fallback without extending cooldown", async () => {
  for (const onQuota of ["wait", "fallback"] as const) {
    let checks = 0;
    const { exec, dispatches, cooldowns } = createMockExecutor({
      async route(req) {
        return { adapter: req.adapter ?? "unexpected", tier: "prepaid", allow: ++checks === 3,
          reason: "cooldown", profile: "code", headroomPct: 0 };
      },
    });
    const harness = new FakeWorkflowHarness();
    const result = await createRunWorkflowHandlers(exec, { pollIntervalMs: 10 }).run(harness.createContext(), {
      steps: [{ kind: "dispatch", key: "job", adapter: "a", prompt: "go", onQuota, maxQuotaWaitMs: 30, fallback: ["b", "c"] }],
    });
    expect(result.status).toBe("done");
    expect(dispatches.map(d => d.adapter)).toEqual([onQuota === "wait" ? "a" : "c"]);
    expect(harness.sleeps).toHaveLength(onQuota === "wait" ? 2 : 0);
    expect(cooldowns).toHaveLength(0);
  }
});

test("unknown tier requires consent and cannot retry ambiguous quota", async () => {
  for (const adapter of ["auto", "named"]) {
    for (const allowMetered of [true, false]) {
      const { exec, dispatches, routes } = createMockExecutor({
        async route(req) {
          return { adapter: req.adapter ?? "named", allow: true, reason: "healthy", profile: "code", headroomPct: null };
        },
        async executeHarness() { return makeOutput({ status: "failed", errorCode: "quota" }); },
      });
      const result = await createRunWorkflowHandlers(exec).run(new FakeWorkflowHarness().createContext(), {
        steps: [{ kind: "dispatch", key: "job", adapter, prompt: "go", allowMetered, onQuota: "fallback", fallback: ["other"] }],
      });
      expect(result.status).toBe("failed");
      expect(dispatches).toHaveLength(allowMetered ? 1 : 0);
      expect(routes).toHaveLength(1);
    }
  }
});

test("auto primary commits the successful named fallback under its profile", async () => {
  const { exec, commits } = createMockExecutor({
    async executeHarness(input) {
      return input.adapter === "claude" ? makeOutput({ status: "failed", errorCode: "quota" }) : makeOutput();
    },
  });
  await createRunWorkflowHandlers(exec).run(new FakeWorkflowHarness().createContext(), {
    steps: [{ kind: "dispatch", key: "job", profile: "code", prompt: "go", onQuota: "fallback", fallback: ["other"] }],
  });
  expect(commits).toEqual([{ profile: "code", target: { adapter: "other" } }]);
});

test("live prose preserves literal braces and never expands inserted references", async () => {
  const summary = "style={{color}} {{signals.secret}} {{steps.missing.summary}}";
  const { exec, dispatches } = createMockExecutor({ async executeHarness() { return makeOutput({ summary }); } });
  let seen: unknown;
  exec.evaluateDecision = async request => {
    seen = request.items;
    return { ok: false, code: "no_provider", error: "offline", skipped: [] };
  };
  await createRunWorkflowHandlers(exec).run(new FakeWorkflowHarness().createContext(), {
    steps: [
      { kind: "dispatch", key: "a", prompt: "{{.Name}}" },
      { kind: "dispatch", key: "b", prompt: "{{steps.a.summary}}" },
      { kind: "decide", key: "judge", questions: [{ id: "q", type: "boolean", instructions: "good?" }],
        items: [{ id: "i", parts: [{ type: "text", text: "{{steps.a.summary}}" }, { type: "json", data: { tpl: "{{name}}" } }] }] },
    ],
  });
  expect(dispatches[1]?.prompt).toBe(summary);
  expect(seen).toMatchObject([{ parts: [{ type: "text", text: summary }, { type: "json", data: { tpl: "{{name}}" } }] }]);
});

test("digest-backed media stays verified if the producer file changes during consumption", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "workflow-digest-")));
  try {
    const path = join(cwd, "image.png");
    const digest = "sha256:" + new Bun.CryptoHasher("sha256").update("original").digest("hex");
    const seen: string[] = [];
    function consume(file: string) {
      writeFileSync(path, "replacement");
      seen.push(readFileSync(file, "utf8"));
      writeFileSync(path, "original");
    }
    const { exec } = createMockExecutor({
      async executeHarness(input) {
        if (input.images?.[0]) consume(input.images[0]);
        else writeFileSync(path, "original");
        return makeOutput({ artifacts: [path], artifactDigests: { [path]: digest } });
      },
    });
    exec.evaluateDecision = async request => {
      const part = request.items[0]?.parts[0];
      if (part?.type === "image" && part.source.kind === "path") consume(part.source.path);
      return { ok: false, code: "no_provider", error: "offline", skipped: [] };
    };
    const ref = "{{steps.make.artifacts[0]}}";
    await createRunWorkflowHandlers(exec).run(new FakeWorkflowHarness().createContext(), {
      cwd, steps: [
        { kind: "dispatch", key: "make", prompt: "make" },
        { kind: "dispatch", key: "use", prompt: "use", images: [ref] },
        { kind: "decide", key: "judge", questions: [{ id: "q", type: "boolean", instructions: "good?" }],
          items: [{ id: "one", parts: [{ type: "image", source: { kind: "path", path: ref } }] }] },
      ],
    });
    expect(seen).toEqual(["original", "original"]);
    expect(readdirSync(cwd)).toEqual(["image.png"]);
  } finally {
    rmSync(cwd, { recursive: true });
  }
});

test("a policy refusal cannot be bypassed with a named fallback", async () => {
  const { exec, routes, dispatches } = createMockExecutor({
    async route(req) {
      return { adapter: req.adapter ?? "auto", tier: "prepaid", allow: false, policyRefusal: true,
        profile: "code", reason: "budget refused", headroomPct: null };
    },
  });
  const result = await createRunWorkflowHandlers(exec).run(new FakeWorkflowHarness().createContext(), {
    steps: [{ kind: "dispatch", key: "job", adapter: "a", prompt: "go", onQuota: "fallback", fallback: ["b"] }],
  });
  expect(result.status).toBe("failed");
  expect(routes).toHaveLength(1);
  expect(dispatches).toHaveLength(0);
});

test("workflow replays settled spend once and refuses unaffordable steps before submission", async () => {
  const { exec, dispatches } = createMockExecutor({
    async executeHarness() {
      return makeOutput({ usage: { model: null, calls: 1, items: null, ok: null, failed: null,
        inputTokens: null, outputTokens: null, costUsd: null, costIsEstimate: true } });
    },
  });
  const harness = new FakeWorkflowHarness();
  const wf = createRunWorkflowHandlers(exec);
  const input: RunWorkflowInput = { maxTotalCostUsd: 0.4, steps: [
    { kind: "dispatch", key: "first", prompt: "x", maxCostUsd: 0.4 },
    { kind: "dispatch", key: "next", prompt: "y", maxCostUsd: 0.2, continueOnError: true },
    { kind: "session_turn", key: "last", sessionId: "s", prompt: "z" },
  ] };
  for (let i = 0; i < 2; i++) {
    const result = await wf.run(harness.createContext(), input);
    expect(result.totalCostUsd).toBe(0.25);
    expect(result.outputs.next?.error).toContain("maxTotalCostUsd");
    expect(result.outputs.last?.error).toContain("maxTotalCostUsd");
    expect((await wf.status(harness.createContext())).totalCostUsd).toBe(0.25);
  }
  expect(dispatches).toHaveLength(1);
  expect(harness.sessionCalls).toHaveLength(0);
});

test("legacy workflow snapshots hydrate a zero total and preserve step history", async () => {
  const ctx = new FakeWorkflowHarness().createContext();
  const status = await createRunWorkflowHandlers(createMockExecutor().exec).status({
    ...ctx, get: async () => ({
      status: "done", currentStep: null, completedSteps: ["old"], waitingFor: null, outputs: {}, error: null,
    }),
  });
  expect(status.totalCostUsd).toBe(0);
  expect(status.completedSteps).toEqual(["old"]);
});

test("fallback uses the new adapter's estimate before dispatch", async () => {
  const { exec, dispatches } = createMockExecutor({
    async executeHarness() { return makeOutput({ status: "failed", errorCode: "quota" }); },
  });
  exec.estimateHarnessCost = input => input.adapter === "expensive" ? 0.6 : 0;
  const result = await createRunWorkflowHandlers(exec).run(new FakeWorkflowHarness().createContext(), {
    maxTotalCostUsd: 0.5,
    steps: [{ kind: "dispatch", key: "draw", prompt: "draw", onQuota: "fallback", fallback: ["expensive"] }],
  });
  expect(result.error).toContain("maxTotalCostUsd");
  expect(result.totalCostUsd).toBe(0);
  expect(dispatches).toHaveLength(1);
});
