import { expect } from "bun:test";
import { TerminalError, TimeoutError, type DurablePromise, type RestatePromise, type VirtualObjectDefinition } from "@restatedev/restate-sdk/fetch";
import type { DaemonExecutor } from "../src/daemon/executor.ts";
import {
  RUN_WORKFLOW_STATUS_KEY, SESSION_OBJECT_NAME, type RunWorkflowCtx, type RunWorkflowStatus, type SessionObjectHandlers,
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

export class FakeWorkflowHarness {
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

export function makeOutput(over: Partial<HarnessDispatchOutput> = {}): HarnessDispatchOutput {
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

export function createMockExecutor(hooks: MockExecutorHooks = {}): {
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
