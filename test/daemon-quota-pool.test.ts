import { describe, expect, test } from "bun:test";
import { TerminalError } from "@restatedev/restate-sdk/fetch";
import type { DaemonExecutor } from "../src/daemon/executor.ts";
import {
  clampPollIntervalMs,
  createQuotaPoolHandlers,
  createQuotaPoolObject,
  emptyQuotaPoolObjectState,
  longerCooldown,
  MAX_POLL_BACKOFF_MS,
  MIN_POLL_INTERVAL_MS,
  pollDelayMs,
  pruneRouteCommits,
  QUOTA_POOL_OBJECT_NAME,
  ROUTE_COMMIT_WINDOW_MS,
  type PollTickRequest,
  type QuotaPoolContext,
} from "../src/daemon/quota-pool.ts";
import { DEFAULT_DAEMON_CONFIG, type CooldownRecord, type QuotaPoolObjectState, type QuotaPoolState, type RouteCommit } from "../src/daemon/types.ts";

const T0 = 1_800_000_000_000;

// ── Lightweight mock ObjectContext ──────────────────────────────────────────

interface MockCtx extends QuotaPoolContext {
  clock: { ms: number };
  store: Map<string, string>;
  runs: string[];
  sent: { req: PollTickRequest; delayMs: number }[];
  dateCalls: number;
}

function mockCtx(key = "codex", startMs = T0): MockCtx {
  const store = new Map<string, string>();
  const ctx: MockCtx = {
    key,
    clock: { ms: startMs },
    store,
    runs: [],
    sent: [],
    dateCalls: 0,
    async get<T>(name: string): Promise<T | null> {
      const raw = store.get(name);
      // Values round-trip through JSON, as Restate state does.
      return raw === undefined ? null : (JSON.parse(raw) as T);
    },
    set<T>(name: string, value: T): void {
      store.set(name, JSON.stringify(value));
    },
    async run<T>(name: string, action: () => Promise<T>): Promise<T> {
      ctx.runs.push(name);
      return action();
    },
    date: {
      now: async () => {
        ctx.dateCalls += 1;
        return ctx.clock.ms;
      },
    },
    sendPollTick(req, delayMs) {
      ctx.sent.push({ req, delayMs });
    },
  };
  return ctx;
}

function stored(ctx: MockCtx): QuotaPoolObjectState | null {
  const raw = ctx.store.get("state");
  return raw === undefined ? null : (JSON.parse(raw) as QuotaPoolObjectState);
}

// ── Mock executor ───────────────────────────────────────────────────────────

function poolState(adapter: string, overrides: Partial<QuotaPoolState> = {}): QuotaPoolState {
  return {
    adapter,
    healthy: true,
    headroomPct: 60,
    windows: [{ name: "5h", usedPercent: 40, resetsAtMs: T0 + 3_600_000 }],
    limitReached: null,
    cooldownUntilMs: null,
    reason: "ok",
    probedAtMs: T0,
    ...overrides,
  };
}

interface MockExec extends DaemonExecutor {
  probes: string[];
  cooldowns: { adapter: string; reason: string; durationMs: number | undefined }[];
  commits: RouteCommit[];
  clears: string[];
  /** Persisted per-adapter cooldown deadlines, reported by probeLimits like the real store. */
  active: Map<string, number>;
  probeQueue: QuotaPoolState[];
  cooldownReply?: (adapter: string, reason: string, durationMs: number | undefined) => CooldownRecord;
}

function mockExec(clock: { ms: number }): MockExec {
  const exec: MockExec = {
    probes: [],
    cooldowns: [],
    commits: [],
    clears: [],
    active: new Map(),
    probeQueue: [],
    async probeLimits(adapter) {
      exec.probes.push(adapter);
      const queued = exec.probeQueue.shift();
      if (queued) return queued;
      const until = exec.active.get(adapter);
      if (until !== undefined && until > clock.ms) {
        return poolState(adapter, { probedAtMs: clock.ms, healthy: false, cooldownUntilMs: until, reason: "cooldown" });
      }
      return poolState(adapter, { probedAtMs: clock.ms });
    },
    async executeHarness() {
      throw new Error("executeHarness not used by QuotaPool");
    },
    async route() {
      throw new Error("route not used by QuotaPool");
    },
    async recordCooldown(adapter, reason, durationMs) {
      exec.cooldowns.push({ adapter, reason, durationMs });
      if (exec.cooldownReply) return exec.cooldownReply(adapter, reason, durationMs);
      // Returns the requested deadline as-is so the object's own longest-wins logic is exercised.
      const untilMs = clock.ms + (durationMs ?? 300_000);
      exec.active.set(adapter, Math.max(exec.active.get(adapter) ?? 0, untilMs));
      return { adapter, reason, untilMs };
    },
    async clearCooldown(adapter) {
      exec.clears.push(adapter);
      exec.active.delete(adapter);
    },
    async recordRouteCommit(commit) {
      exec.commits.push(commit);
    },
    async listAdapters() {
      return [];
    },
  };
  return exec;
}

function setup(key = "codex") {
  const ctx = mockCtx(key);
  const exec = mockExec(ctx.clock);
  const h = createQuotaPoolHandlers(exec);
  return { ctx, exec, h };
}

// ── Pure helpers ────────────────────────────────────────────────────────────

describe("pure helpers", () => {
  test("emptyQuotaPoolObjectState uses nulls and the daemon default interval", () => {
    expect(emptyQuotaPoolObjectState("agy")).toEqual({
      adapter: "agy",
      snapshot: null,
      limitsError: null,
      lastRefreshedAt: null,
      pollingActive: false,
      pollIntervalMs: DEFAULT_DAEMON_CONFIG.pollIntervalMs,
      pollGeneration: 0,
      consecutiveFailures: 0,
      nextPollAtMs: null,
      cooldown: null,
      routeCommits: [],
    });
  });

  test("clampPollIntervalMs floors at 30s and refuses non-finite input", () => {
    expect(MIN_POLL_INTERVAL_MS).toBe(30_000);
    expect(clampPollIntervalMs(1)).toBe(30_000);
    expect(clampPollIntervalMs(-5)).toBe(30_000);
    expect(clampPollIntervalMs(45_000.7)).toBe(45_000);
    expect(() => clampPollIntervalMs(Number.NaN)).toThrow(RangeError);
    expect(() => clampPollIntervalMs(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });

  test("pollDelayMs doubles per failure and caps", () => {
    expect(pollDelayMs(60_000, 0)).toBe(60_000);
    expect(pollDelayMs(60_000, 1)).toBe(120_000);
    expect(pollDelayMs(60_000, 3)).toBe(480_000);
    expect(pollDelayMs(60_000, 100)).toBe(MAX_POLL_BACKOFF_MS);
    // Interval below the floor is clamped before backing off.
    expect(pollDelayMs(1_000, 1)).toBe(60_000);
    // An interval longer than the cap is never shortened by the cap.
    expect(pollDelayMs(7_200_000, 5)).toBe(7_200_000);
    expect(pollDelayMs(60_000, Number.NaN)).toBe(60_000);
  });

  test("pruneRouteCommits keeps the rolling window, ascending", () => {
    const now = T0;
    const out = pruneRouteCommits([now - 10, now - ROUTE_COMMIT_WINDOW_MS, now - ROUTE_COMMIT_WINDOW_MS + 1, now - 5], now);
    expect(out).toEqual([now - ROUTE_COMMIT_WINDOW_MS + 1, now - 10, now - 5]);
  });

  test("pruneRouteCommits drops timestamps after nowMs (upper bound inclusive)", () => {
    const now = T0;
    expect(pruneRouteCommits([now + 1, now, now - 1, now + ROUTE_COMMIT_WINDOW_MS], now)).toEqual([now - 1, now]);
  });

  test("longerCooldown keeps the later active deadline; an expired one never wins", () => {
    const a: CooldownRecord = { adapter: "x", untilMs: T0 + 100, reason: "a" };
    const b: CooldownRecord = { adapter: "x", untilMs: T0 + 50, reason: "b" };
    expect(longerCooldown(a, b, T0)).toBe(a);
    expect(longerCooldown(b, a, T0)).toBe(a);
    expect(longerCooldown(null, b, T0)).toBe(b);
    expect(longerCooldown(a, b, T0 + 200)).toBe(b);
  });
});

// ── getState ────────────────────────────────────────────────────────────────

describe("getState", () => {
  test("returns the empty initial state without writing or running anything", async () => {
    const { ctx, exec, h } = setup("agy");
    expect(await h.getState(ctx)).toEqual(emptyQuotaPoolObjectState("agy"));
    expect(ctx.store.size).toBe(0);
    expect(ctx.runs).toEqual([]);
    expect(exec.probes).toEqual([]);
  });

  test("returns the stored state", async () => {
    const { ctx, h } = setup();
    const after = await h.refresh(ctx);
    expect(await h.getState(ctx)).toEqual(after);
  });
});

// ── refresh ─────────────────────────────────────────────────────────────────

describe("refresh", () => {
  test("probes inside ctx.run and stores snapshot / lastRefreshedAt", async () => {
    const { ctx, exec, h } = setup();
    ctx.clock.ms = T0 + 1234;
    const st = await h.refresh(ctx);
    expect(ctx.runs).toEqual(["probe-limits"]);
    expect(exec.probes).toEqual(["codex"]);
    expect(st.snapshot).toEqual(poolState("codex", { probedAtMs: T0 + 1234 }));
    expect(st.limitsError).toBeNull();
    expect(st.lastRefreshedAt).toBe(T0 + 1234);
    expect(stored(ctx)).toEqual(st);
  });

  test("a probe error lands in limitsError and counts as a failure; a clean probe resets it", async () => {
    const { ctx, exec, h } = setup();
    exec.probeQueue.push(poolState("codex", { error: "boom", healthy: false }), poolState("codex", { error: "boom2" }));
    let st = await h.refresh(ctx);
    expect(st.limitsError).toBe("boom");
    expect(st.consecutiveFailures).toBe(1);
    st = await h.refresh(ctx);
    expect(st.limitsError).toBe("boom2");
    expect(st.consecutiveFailures).toBe(2);
    st = await h.refresh(ctx);
    expect(st.limitsError).toBeNull();
    expect(st.consecutiveFailures).toBe(0);
  });

  test("drops an expired recorded cooldown", async () => {
    const { ctx, h } = setup();
    await h.recordCooldown(ctx, { untilMs: T0 + 60_000, reason: "quota" });
    ctx.clock.ms = T0 + 60_001;
    const st = await h.refresh(ctx);
    expect(st.cooldown).toBeNull();
  });

  test("a probe that throws propagates (Restate retries) and state is untouched", async () => {
    const { ctx, exec, h } = setup();
    exec.probeLimits = async () => {
      throw new Error("transient");
    };
    await expect(h.refresh(ctx)).rejects.toThrow("transient");
    expect(stored(ctx)).toBeNull();
  });
});

// ── polling ─────────────────────────────────────────────────────────────────

describe("startPolling / pollTick / stopPolling", () => {
  test("startPolling clamps the interval, arms the loop and sends one delayed tick", async () => {
    const { ctx, exec, h } = setup();
    const st = await h.startPolling(ctx, { intervalMs: 5 });
    expect(st.pollingActive).toBe(true);
    expect(st.pollIntervalMs).toBe(MIN_POLL_INTERVAL_MS);
    expect(st.pollGeneration).toBe(1);
    expect(st.nextPollAtMs).toBe(T0 + MIN_POLL_INTERVAL_MS);
    expect(ctx.sent).toEqual([{ req: { generation: 1 }, delayMs: MIN_POLL_INTERVAL_MS }]);
    expect(exec.probes).toEqual([]);
    expect(stored(ctx)).toEqual(st);
  });

  test("startPolling with no request uses the stored / default interval", async () => {
    const { ctx, h } = setup();
    const st = await h.startPolling(ctx);
    expect(st.pollIntervalMs).toBe(DEFAULT_DAEMON_CONFIG.pollIntervalMs);
    expect(ctx.sent[0]?.delayMs).toBe(DEFAULT_DAEMON_CONFIG.pollIntervalMs);
  });

  test("startPolling refuses a non-finite interval with a TerminalError", async () => {
    const { ctx, h } = setup();
    await expect(h.startPolling(ctx, { intervalMs: Number.NaN })).rejects.toBeInstanceOf(TerminalError);
    expect(ctx.sent).toEqual([]);
    expect(stored(ctx)).toBeNull();
  });

  test("pollTick probes and reschedules itself at the interval", async () => {
    const { ctx, exec, h } = setup();
    await h.startPolling(ctx, { intervalMs: 60_000 });
    ctx.clock.ms = T0 + 60_000;
    const st = await h.pollTick(ctx, { generation: 1 });
    expect(exec.probes).toEqual(["codex"]);
    expect(st.lastRefreshedAt).toBe(T0 + 60_000);
    expect(st.nextPollAtMs).toBe(T0 + 120_000);
    expect(ctx.sent.at(-1)).toEqual({ req: { generation: 1 }, delayMs: 60_000 });
  });

  test("pollTick reads the journaled clock once and reuses it for nextPollAtMs", async () => {
    const { ctx, h } = setup();
    await h.startPolling(ctx, { intervalMs: 60_000 });
    ctx.clock.ms = T0 + 60_000;
    const before = ctx.dateCalls;
    const st = await h.pollTick(ctx, { generation: 1 });
    expect(ctx.dateCalls - before).toBe(1);
    expect(st.nextPollAtMs).toBe((st.lastRefreshedAt ?? 0) + 60_000);
  });

  test("consecutive probe failures back off exponentially, success resets the cadence", async () => {
    const { ctx, exec, h } = setup();
    await h.startPolling(ctx, { intervalMs: 60_000 });
    exec.probeQueue.push(poolState("codex", { error: "e1" }), poolState("codex", { error: "e2" }), poolState("codex", { error: "e3" }));
    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
      const st = await h.pollTick(ctx, { generation: 1 });
      delays.push(ctx.sent.at(-1)?.delayMs ?? -1);
      if (i < 3) expect(st.consecutiveFailures).toBe(i + 1);
      else expect(st.consecutiveFailures).toBe(0);
    }
    expect(delays).toEqual([120_000, 240_000, 480_000, 60_000]);
  });

  test("stopPolling makes the pending tick a no-op: no probe, no reschedule", async () => {
    const { ctx, exec, h } = setup();
    await h.startPolling(ctx, { intervalMs: 60_000 });
    const stopped = await h.stopPolling(ctx);
    expect(stopped.pollingActive).toBe(false);
    expect(stopped.nextPollAtMs).toBeNull();
    const sentBefore = ctx.sent.length;
    const st = await h.pollTick(ctx, { generation: 1 });
    expect(st).toEqual(stopped);
    expect(exec.probes).toEqual([]);
    expect(ctx.sent.length).toBe(sentBefore);
  });

  test("restarting supersedes the old chain: a stale-generation tick is ignored", async () => {
    const { ctx, exec, h } = setup();
    await h.startPolling(ctx, { intervalMs: 60_000 });
    await h.startPolling(ctx, { intervalMs: 90_000 });
    // stop + start before the first tick fires also leaves exactly one live chain
    await h.stopPolling(ctx);
    const live = await h.startPolling(ctx, { intervalMs: 90_000 });
    expect(live.pollGeneration).toBe(4);
    const sentBefore = ctx.sent.length;
    await h.pollTick(ctx, { generation: 1 });
    await h.pollTick(ctx, { generation: 2 });
    expect(exec.probes).toEqual([]);
    expect(ctx.sent.length).toBe(sentBefore);
    await h.pollTick(ctx, { generation: 4 });
    expect(exec.probes).toEqual(["codex"]);
    expect(ctx.sent.at(-1)).toEqual({ req: { generation: 4 }, delayMs: 90_000 });
  });

  test("re-starting an active loop at the same interval is a no-op: no re-arm, no extra tick", async () => {
    const { ctx, h } = setup();
    const first = await h.startPolling(ctx, { intervalMs: 60_000 });
    ctx.clock.ms = T0 + 10_000;
    const again = await h.startPolling(ctx, { intervalMs: 60_000 });
    expect(again).toEqual(first);
    expect(ctx.sent.length).toBe(1);
    expect(stored(ctx)?.nextPollAtMs).toBe(T0 + 60_000);
  });

  test("pollTick without a numeric generation is refused terminally, probing nothing", async () => {
    const { ctx, exec, h } = setup();
    await h.startPolling(ctx, { intervalMs: 60_000 });
    await expect(h.pollTick(ctx, undefined)).rejects.toBeInstanceOf(TerminalError);
    expect(exec.probes).toEqual([]);
    expect(ctx.sent.length).toBe(1);
  });

  test("pollTick on a never-started pool does nothing", async () => {
    const { ctx, exec, h } = setup();
    expect(await h.pollTick(ctx, { generation: 0 })).toEqual(emptyQuotaPoolObjectState("codex"));
    expect(exec.probes).toEqual([]);
    expect(ctx.sent).toEqual([]);
  });
});

// ── cooldowns ───────────────────────────────────────────────────────────────

describe("recordCooldown / clearCooldown", () => {
  test("persists through ctx.run with a duration derived from ctx.date.now()", async () => {
    const { ctx, exec, h } = setup();
    ctx.clock.ms = T0 + 1_000;
    const st = await h.recordCooldown(ctx, { untilMs: T0 + 601_000, reason: "QUOTA_EXHAUSTED" });
    expect(ctx.runs).toEqual(["record-cooldown"]);
    expect(exec.cooldowns).toEqual([{ adapter: "codex", reason: "QUOTA_EXHAUSTED", durationMs: 600_000 }]);
    expect(st.cooldown).toEqual({ adapter: "codex", reason: "QUOTA_EXHAUSTED", untilMs: T0 + 601_000 });
    expect(stored(ctx)?.cooldown).toEqual(st.cooldown);
  });

  test("a shorter later cooldown never shortens the stored deadline", async () => {
    const { ctx, h } = setup();
    await h.recordCooldown(ctx, { untilMs: T0 + 3_600_000, reason: "long" });
    const st = await h.recordCooldown(ctx, { untilMs: T0 + 60_000, reason: "short" });
    expect(st.cooldown).toEqual({ adapter: "codex", reason: "long", untilMs: T0 + 3_600_000 });
  });

  test("stores the executor's effective record (e.g. a longer deadline already on disk)", async () => {
    const { ctx, exec, h } = setup();
    exec.cooldownReply = (adapter) => ({ adapter, reason: "disk", untilMs: T0 + 9_000_000 });
    const st = await h.recordCooldown(ctx, { untilMs: T0 + 60_000, reason: "new" });
    expect(st.cooldown).toEqual({ adapter: "codex", reason: "disk", untilMs: T0 + 9_000_000 });
  });

  test("an expired stored cooldown is replaced by a shorter new one", async () => {
    const { ctx, h } = setup();
    await h.recordCooldown(ctx, { untilMs: T0 + 3_600_000, reason: "old" });
    ctx.clock.ms = T0 + 3_700_000;
    const st = await h.recordCooldown(ctx, { untilMs: T0 + 3_760_000, reason: "fresh" });
    expect(st.cooldown?.reason).toBe("fresh");
  });

  test("refuses a past / non-finite deadline or empty reason with TerminalError, persisting nothing", async () => {
    const { ctx, exec, h } = setup();
    await expect(h.recordCooldown(ctx, { untilMs: T0, reason: "x" })).rejects.toBeInstanceOf(TerminalError);
    await expect(h.recordCooldown(ctx, { untilMs: T0 - 1, reason: "x" })).rejects.toBeInstanceOf(TerminalError);
    await expect(h.recordCooldown(ctx, { untilMs: Number.NaN, reason: "x" })).rejects.toBeInstanceOf(TerminalError);
    await expect(h.recordCooldown(ctx, { untilMs: T0 + 1000, reason: "  " })).rejects.toBeInstanceOf(TerminalError);
    expect(exec.cooldowns).toEqual([]);
    expect(stored(ctx)).toBeNull();
  });

  test("a missing recordCooldown body is a TerminalError, not a retryable TypeError", async () => {
    const { ctx, exec, h } = setup();
    await expect(h.recordCooldown(ctx, undefined)).rejects.toBeInstanceOf(TerminalError);
    expect(exec.cooldowns).toEqual([]);
    expect(stored(ctx)).toBeNull();
  });

  test("clearCooldown drops the recorded cooldown and keeps the rest of the state", async () => {
    const { ctx, h } = setup();
    await h.refresh(ctx);
    await h.recordCooldown(ctx, { untilMs: T0 + 60_000, reason: "q" });
    const before = stored(ctx);
    const st = await h.clearCooldown(ctx);
    expect(st.cooldown).toBeNull();
    expect(st.snapshot).toEqual(before?.snapshot ?? null);
    expect(stored(ctx)?.cooldown).toBeNull();
  });

  test("clearCooldown clears the persisted cooldown via ctx.run so a later refresh observes it", async () => {
    const { ctx, exec, h } = setup();
    await h.recordCooldown(ctx, { untilMs: T0 + 600_000, reason: "q" });
    const blocked = await h.refresh(ctx);
    expect(blocked.snapshot?.healthy).toBe(false);
    expect(blocked.snapshot?.cooldownUntilMs).toBe(T0 + 600_000);

    ctx.runs.length = 0;
    await h.clearCooldown(ctx);
    expect(ctx.runs).toEqual(["clear-cooldown"]);
    expect(exec.clears).toEqual(["codex"]);

    const after = await h.refresh(ctx);
    expect(after.snapshot?.healthy).toBe(true);
    expect(after.snapshot?.cooldownUntilMs).toBeNull();
    expect(after.cooldown).toBeNull();
  });

  test("clearCooldown still clears state when the executor has no clearCooldown", async () => {
    const { ctx, exec } = setup();
    const { clearCooldown: _omit, ...bare } = exec;
    const h = createQuotaPoolHandlers(bare);
    await h.recordCooldown(ctx, { untilMs: T0 + 60_000, reason: "q" });
    const st = await h.clearCooldown(ctx);
    expect(ctx.runs).toContain("clear-cooldown");
    expect(st.cooldown).toBeNull();
  });
});

// ── route commits ───────────────────────────────────────────────────────────

describe("recordRouteCommit", () => {
  test("persists through ctx.run and appends ctx.date.now() by default", async () => {
    const { ctx, exec, h } = setup("agy");
    const st = await h.recordRouteCommit(ctx);
    expect(ctx.runs).toEqual(["record-route-commit"]);
    expect(exec.commits).toEqual([{ profile: "default", target: { adapter: "agy" }, atMs: T0 }]);
    expect(st.routeCommits).toEqual([T0]);
  });

  test("honors atMs and profile", async () => {
    const { ctx, exec, h } = setup();
    const st = await h.recordRouteCommit(ctx, { atMs: T0 - 500, profile: "review" });
    expect(exec.commits).toEqual([{ profile: "review", target: { adapter: "codex" }, atMs: T0 - 500 }]);
    expect(st.routeCommits).toEqual([T0 - 500]);
  });

  test("state and durable history record the same effective timestamp", async () => {
    const { ctx, exec, h } = setup();
    await h.recordRouteCommit(ctx);
    ctx.clock.ms = T0 + 1_000;
    const st = await h.recordRouteCommit(ctx, { atMs: T0 + 400 });
    expect(exec.commits.map((c) => c.atMs)).toEqual(st.routeCommits);
  });

  test("atMs equal to now is accepted; a future atMs is refused terminally, persisting nothing", async () => {
    const { ctx, exec, h } = setup();
    await expect(h.recordRouteCommit(ctx, { atMs: T0 + 1 })).rejects.toBeInstanceOf(TerminalError);
    expect(exec.commits).toEqual([]);
    expect(stored(ctx)).toBeNull();
    const st = await h.recordRouteCommit(ctx, { atMs: T0 });
    expect(st.routeCommits).toEqual([T0]);
  });

  test("prunes the array to the rolling 24h window", async () => {
    const { ctx, h } = setup();
    await h.recordRouteCommit(ctx);
    ctx.clock.ms = T0 + 3_600_000;
    await h.recordRouteCommit(ctx);
    ctx.clock.ms = T0 + ROUTE_COMMIT_WINDOW_MS + 1;
    const st = await h.recordRouteCommit(ctx);
    expect(st.routeCommits).toEqual([T0 + 3_600_000, T0 + ROUTE_COMMIT_WINDOW_MS + 1]);
    expect(stored(ctx)?.routeCommits).toEqual(st.routeCommits);
  });

  test("refuses a non-finite atMs or empty profile", async () => {
    const { ctx, exec, h } = setup();
    await expect(h.recordRouteCommit(ctx, { atMs: Number.NaN })).rejects.toBeInstanceOf(TerminalError);
    await expect(h.recordRouteCommit(ctx, { profile: "" })).rejects.toBeInstanceOf(TerminalError);
    expect(exec.commits).toEqual([]);
  });
});

// ── Restate definition ──────────────────────────────────────────────────────

describe("createQuotaPoolObject", () => {
  test("is a virtual object named QuotaPool exposing every handler", () => {
    const def = createQuotaPoolObject(mockExec({ ms: T0 }));
    expect(def.name).toBe(QUOTA_POOL_OBJECT_NAME);
    expect(QUOTA_POOL_OBJECT_NAME).toBe("QuotaPool");
    const routes: unknown = Reflect.get(def, "object");
    expect(typeof routes).toBe("object");
    expect(Object.keys(routes ?? {}).sort()).toEqual(
      ["clearCooldown", "getState", "pollTick", "recordCooldown", "recordRouteCommit", "refresh", "startPolling", "stopPolling"].sort(),
    );
    expect(Reflect.get(def, "_kind")).toBe("object");
  });

  test("only getState is a shared handler; the rest are exclusive", () => {
    const def = createQuotaPoolObject(mockExec({ ms: T0 }));
    const descriptors: unknown = Reflect.get(def, "_handlers");
    if (typeof descriptors !== "object" || descriptors === null) throw new Error("missing handler descriptors");
    const shared = Object.entries(descriptors)
      .filter(([, d]: [string, unknown]) => typeof d === "object" && d !== null && Reflect.get(d, "_shared") === true)
      .map(([k]) => k);
    expect(shared).toEqual(["getState"]);
  });
});

// ── Determinism guard ───────────────────────────────────────────────────────

test("quota-pool.ts never reads the wall clock or randomness directly", async () => {
  const src = await Bun.file(new URL("../src/daemon/quota-pool.ts", import.meta.url)).text();
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  expect(code).not.toMatch(/Date\.now|new Date|Math\.random|console\.log/);
});
