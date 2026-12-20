/**
 * QuotaPool — a Restate virtual object (key = adapter name) that owns the
 * durable view of one harness's credit pool: the last limits probe, a
 * self-scheduling refresh loop, recorded cooldowns, and a rolling 24h window of
 * route commits.
 *
 * Determinism: handlers never read the wall clock directly. Time comes from the
 * journaled `ctx.date.now()`, and every side effect (probe, cooldown write,
 * route-history append) runs inside `ctx.run`, so a replay sees the same values.
 *
 * Shape: the handler logic is written against the small `QuotaPoolContext` port
 * declared here (key/get/set/run/date + a tick sender) rather than the full
 * Restate `ObjectContext`. `createQuotaPoolObject` adapts the real context onto
 * that port, which is what lets the tests drive every handler with a
 * lightweight mock and no restate-server.
 *
 * `clearCooldown` drops both this object's recorded cooldown and (through the
 * executor's optional `clearCooldown`) the persisted per-adapter entry, so the
 * next `refresh` no longer reports it.
 */
import { handlers, object, rpc, TerminalError, type ObjectContext, type ObjectSharedContext } from "@restatedev/restate-sdk/fetch";
import type { DaemonExecutor } from "./executor.ts";
import { DEFAULT_DAEMON_CONFIG, type CooldownRecord, type QuotaPoolObjectState, type QuotaPoolState } from "./types.ts";

export const QUOTA_POOL_OBJECT_NAME = "QuotaPool";
/** Floor on the poll interval: never probe a meter more often than every 30s. */
export const MIN_POLL_INTERVAL_MS = 30_000;
/** Ceiling on one backed-off poll delay (unless the interval itself is longer). */
export const MAX_POLL_BACKOFF_MS = 3_600_000;
/** Rolling window the route-commit timestamps are kept for. */
export const ROUTE_COMMIT_WINDOW_MS = 86_400_000;
/** Largest backoff exponent (2^6 = 64x) — keeps the multiplication bounded. */
const MAX_BACKOFF_EXPONENT = 6;
const STATE_KEY = "state";

// ── Requests ────────────────────────────────────────────────────────────────

export interface StartPollingRequest {
  intervalMs?: number;
}

export interface PollTickRequest {
  generation: number;
}

export interface RecordCooldownRequest {
  untilMs: number;
  reason: string;
}

export interface RecordRouteCommitRequest {
  atMs?: number;
  profile?: string;
}

// ── Context port ────────────────────────────────────────────────────────────

/** The read-only slice of a Restate object context the shared handler needs. */
export interface QuotaPoolSharedContext {
  readonly key: string;
  get<T>(name: string): Promise<T | null>;
}

/** The slice of a Restate exclusive object context the exclusive handlers need. */
export interface QuotaPoolContext extends QuotaPoolSharedContext {
  set<T>(name: string, value: T): void;
  run<T>(name: string, action: () => Promise<T>): PromiseLike<T>;
  readonly date: { now(): Promise<number> };
  /** Durably send `pollTick` to this same object after `delayMs`. */
  sendPollTick(req: PollTickRequest, delayMs: number): void;
}

// ── Pure helpers ────────────────────────────────────────────────────────────

export function emptyQuotaPoolObjectState(adapter: string): QuotaPoolObjectState {
  return {
    adapter,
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
  };
}

/** Clamp a poll interval to >= MIN_POLL_INTERVAL_MS. Throws on a non-finite value. */
export function clampPollIntervalMs(intervalMs: number): number {
  if (!Number.isFinite(intervalMs)) throw new RangeError(`poll interval must be a finite number of ms, got ${intervalMs}`);
  return Math.max(MIN_POLL_INTERVAL_MS, Math.floor(intervalMs));
}

/**
 * Delay before the next poll: the interval doubled per consecutive failure
 * (exponent bounded), capped at MAX_POLL_BACKOFF_MS — or at the interval itself
 * when that is already longer, so backoff never shortens the configured cadence.
 */
export function pollDelayMs(intervalMs: number, consecutiveFailures: number): number {
  const base = clampPollIntervalMs(intervalMs);
  const failures = Number.isFinite(consecutiveFailures) ? Math.max(0, Math.floor(consecutiveFailures)) : 0;
  const exponent = Math.min(failures, MAX_BACKOFF_EXPONENT);
  return Math.min(base * 2 ** exponent, Math.max(MAX_POLL_BACKOFF_MS, base));
}

/** Keep timestamps inside (nowMs - window, nowMs], ascending. Pure. */
export function pruneRouteCommits(commits: readonly number[], nowMs: number, windowMs: number = ROUTE_COMMIT_WINDOW_MS): number[] {
  const floor = nowMs - windowMs;
  return commits.filter((t) => Number.isFinite(t) && t > floor && t <= nowMs).sort((a, b) => a - b);
}

/** The cooldown with the later deadline; an expired one never wins. Pure. */
export function longerCooldown(
  existing: CooldownRecord | null,
  incoming: CooldownRecord,
  nowMs: number,
): CooldownRecord {
  if (existing && existing.untilMs > nowMs && existing.untilMs > incoming.untilMs) return existing;
  return incoming;
}

// ── Handler logic ───────────────────────────────────────────────────────────

async function loadState(ctx: QuotaPoolSharedContext): Promise<QuotaPoolObjectState> {
  return (await ctx.get<QuotaPoolObjectState>(STATE_KEY)) ?? emptyQuotaPoolObjectState(ctx.key);
}

function dropExpiredCooldown(state: QuotaPoolObjectState, nowMs: number): QuotaPoolObjectState {
  if (state.cooldown !== null && state.cooldown.untilMs <= nowMs) return { ...state, cooldown: null };
  return state;
}

/** One probe, folded into state. Shared by `refresh` and `pollTick`. Does not `set`. */
async function probeInto(ctx: QuotaPoolContext, exec: DaemonExecutor, state: QuotaPoolObjectState): Promise<QuotaPoolObjectState> {
  const snapshot: QuotaPoolState = await ctx.run("probe-limits", () => exec.probeLimits(ctx.key));
  const now = await ctx.date.now();
  const limitsError = snapshot.error ?? null;
  return dropExpiredCooldown(
    {
      ...state,
      snapshot,
      limitsError,
      lastRefreshedAt: now,
      consecutiveFailures: limitsError === null ? 0 : state.consecutiveFailures + 1,
    },
    now,
  );
}

function requireFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TerminalError(`${field} must be a finite number, got ${JSON.stringify(value)}`);
  }
  return value;
}

export interface QuotaPoolHandlers {
  getState(ctx: QuotaPoolSharedContext): Promise<QuotaPoolObjectState>;
  refresh(ctx: QuotaPoolContext): Promise<QuotaPoolObjectState>;
  startPolling(ctx: QuotaPoolContext, req?: StartPollingRequest): Promise<QuotaPoolObjectState>;
  stopPolling(ctx: QuotaPoolContext): Promise<QuotaPoolObjectState>;
  pollTick(ctx: QuotaPoolContext, req: PollTickRequest | undefined): Promise<QuotaPoolObjectState>;
  recordCooldown(ctx: QuotaPoolContext, req: RecordCooldownRequest | undefined): Promise<QuotaPoolObjectState>;
  clearCooldown(ctx: QuotaPoolContext): Promise<QuotaPoolObjectState>;
  recordRouteCommit(ctx: QuotaPoolContext, req?: RecordRouteCommitRequest): Promise<QuotaPoolObjectState>;
}

/** The QuotaPool handler logic against the `QuotaPoolContext` port. */
export function createQuotaPoolHandlers(exec: DaemonExecutor): QuotaPoolHandlers {
  return {
    async getState(ctx) {
      return loadState(ctx);
    },

    async refresh(ctx) {
      const next = await probeInto(ctx, exec, await loadState(ctx));
      ctx.set(STATE_KEY, next);
      return next;
    },

    async startPolling(ctx, req) {
      const state = await loadState(ctx);
      const requested = req?.intervalMs !== undefined ? requireFiniteNumber(req.intervalMs, "intervalMs") : state.pollIntervalMs;
      const pollIntervalMs = clampPollIntervalMs(requested);
      // Re-asserting an already-running loop at the same cadence is a no-op: re-arming
      // would orphan the pending tick and push the next probe out by a full interval.
      if (state.pollingActive && state.pollIntervalMs === pollIntervalMs) return state;
      const now = await ctx.date.now();
      const generation = state.pollGeneration + 1;
      const next: QuotaPoolObjectState = {
        ...state,
        pollingActive: true,
        pollIntervalMs,
        pollGeneration: generation,
        consecutiveFailures: 0,
        nextPollAtMs: now + pollIntervalMs,
      };
      ctx.set(STATE_KEY, next);
      ctx.sendPollTick({ generation }, pollIntervalMs);
      return next;
    },

    async stopPolling(ctx) {
      const state = await loadState(ctx);
      // Bumping the generation orphans any tick already in flight.
      const next: QuotaPoolObjectState = {
        ...state,
        pollingActive: false,
        pollGeneration: state.pollGeneration + 1,
        nextPollAtMs: null,
      };
      ctx.set(STATE_KEY, next);
      return next;
    },

    async pollTick(ctx, req) {
      const generation = requireFiniteNumber(req?.generation, "generation");
      const state = await loadState(ctx);
      // A stopped loop, or a tick from a superseded start, ends here: no probe, no reschedule.
      if (!state.pollingActive || generation !== state.pollGeneration) return state;
      const probed = await probeInto(ctx, exec, state);
      const delay = pollDelayMs(probed.pollIntervalMs, probed.consecutiveFailures);
      // probeInto already journaled the clock as lastRefreshedAt; reuse it.
      const now = probed.lastRefreshedAt ?? (await ctx.date.now());
      const next: QuotaPoolObjectState = { ...probed, nextPollAtMs: now + delay };
      ctx.set(STATE_KEY, next);
      ctx.sendPollTick({ generation: state.pollGeneration }, delay);
      return next;
    },

    async recordCooldown(ctx, req) {
      // A missing body must be terminal: a retryable TypeError would hold this key's exclusive lock.
      if (req === undefined || req === null) throw new TerminalError("recordCooldown requires { untilMs, reason }");
      const untilMs = requireFiniteNumber(req.untilMs, "untilMs");
      if (typeof req.reason !== "string" || req.reason.trim() === "") {
        throw new TerminalError("reason must be a non-empty string");
      }
      const reason = req.reason;
      const state = await loadState(ctx);
      const now = await ctx.date.now();
      // A past deadline would be floored to a 1s cooldown by the store — refuse it instead.
      if (untilMs <= now) throw new TerminalError(`untilMs ${untilMs} is not in the future (now ${now})`);
      const durationMs = untilMs - now;
      const record = await ctx.run("record-cooldown", () => exec.recordCooldown(ctx.key, reason, durationMs));
      const next: QuotaPoolObjectState = { ...state, cooldown: longerCooldown(state.cooldown, record, now) };
      ctx.set(STATE_KEY, next);
      return next;
    },

    async clearCooldown(ctx) {
      const state = await loadState(ctx);
      await ctx.run("clear-cooldown", async () => {
        await exec.clearCooldown?.(ctx.key);
      });
      const next: QuotaPoolObjectState = { ...state, cooldown: null };
      ctx.set(STATE_KEY, next);
      return next;
    },

    async recordRouteCommit(ctx, req) {
      const atMs = req?.atMs !== undefined ? requireFiniteNumber(req.atMs, "atMs") : undefined;
      if (req?.profile !== undefined && (typeof req.profile !== "string" || req.profile.trim() === "")) {
        throw new TerminalError("profile must be a non-empty string");
      }
      const profile = req?.profile ?? "default";
      const state = await loadState(ctx);
      const now = await ctx.date.now();
      // A future commit would sit outside the (now - 24h, now] window and skew pacing.
      if (atMs !== undefined && atMs > now) throw new TerminalError(`atMs ${atMs} is in the future (now ${now})`);
      const effectiveAtMs = atMs ?? now;
      // State and durable route history record the SAME timestamp.
      await ctx.run("record-route-commit", () =>
        exec.recordRouteCommit({ profile, target: { adapter: ctx.key }, atMs: effectiveAtMs }),
      );
      const next: QuotaPoolObjectState = {
        ...state,
        routeCommits: pruneRouteCommits([...state.routeCommits, effectiveAtMs], now),
      };
      ctx.set(STATE_KEY, next);
      return next;
    },
  };
}

// ── Restate binding ─────────────────────────────────────────────────────────

/** Declared handler surface for the typed self-send (avoids a circular definition type). */
interface QuotaPoolSendApi {
  pollTick: (ctx: ObjectContext, req: PollTickRequest) => Promise<QuotaPoolObjectState>;
}

function sharedPort(ctx: ObjectSharedContext): QuotaPoolSharedContext {
  return {
    key: ctx.key,
    get: <T>(name: string) => ctx.get<T>(name),
  };
}

function exclusivePort(ctx: ObjectContext): QuotaPoolContext {
  return {
    key: ctx.key,
    get: <T>(name: string) => ctx.get<T>(name),
    set: <T>(name: string, value: T) => ctx.set<T>(name, value),
    run: <T>(name: string, action: () => Promise<T>) => ctx.run(name, action),
    date: { now: () => ctx.date.now() },
    sendPollTick: (req, delayMs) => {
      ctx.objectSendClient<QuotaPoolSendApi>({ name: QUOTA_POOL_OBJECT_NAME }, ctx.key).pollTick(req, rpc.sendOpts({ delay: delayMs }));
    },
  };
}

/** The `QuotaPool` Restate virtual object, keyed by adapter name. */
export function createQuotaPoolObject(exec: DaemonExecutor) {
  const h = createQuotaPoolHandlers(exec);
  return object({
    name: QUOTA_POOL_OBJECT_NAME,
    handlers: {
      getState: handlers.object.shared(async (ctx: ObjectSharedContext): Promise<QuotaPoolObjectState> => h.getState(sharedPort(ctx))),
      refresh: handlers.object.exclusive(async (ctx: ObjectContext): Promise<QuotaPoolObjectState> => h.refresh(exclusivePort(ctx))),
      startPolling: handlers.object.exclusive(
        async (ctx: ObjectContext, req?: StartPollingRequest): Promise<QuotaPoolObjectState> => h.startPolling(exclusivePort(ctx), req),
      ),
      stopPolling: handlers.object.exclusive(async (ctx: ObjectContext): Promise<QuotaPoolObjectState> => h.stopPolling(exclusivePort(ctx))),
      pollTick: handlers.object.exclusive(
        { ingressPrivate: true },
        async (ctx: ObjectContext, req?: PollTickRequest): Promise<QuotaPoolObjectState> => h.pollTick(exclusivePort(ctx), req),
      ),
      recordCooldown: handlers.object.exclusive(
        async (ctx: ObjectContext, req?: RecordCooldownRequest): Promise<QuotaPoolObjectState> => h.recordCooldown(exclusivePort(ctx), req),
      ),
      clearCooldown: handlers.object.exclusive(async (ctx: ObjectContext): Promise<QuotaPoolObjectState> => h.clearCooldown(exclusivePort(ctx))),
      recordRouteCommit: handlers.object.exclusive(
        async (ctx: ObjectContext, req?: RecordRouteCommitRequest): Promise<QuotaPoolObjectState> =>
          h.recordRouteCommit(exclusivePort(ctx), req),
      ),
    },
  });
}

export type QuotaPoolObject = ReturnType<typeof createQuotaPoolObject>;
