/**
 * HarnessService — a stateless Restate service exposing the daemon's one-shot
 * harness operations:
 *
 * - `dispatch`: run ONE resolved harness invocation durably (`ctx.run("dispatch")`),
 *   with an optional quota policy: `wait` (durable `ctx.sleep`, clamped to a
 *   cap, then retry), `fallback` (move to an explicit or routed alternate that
 *   excludes every adapter already tried) or `fail` (return the quota failure).
 * - `ensemble`: fan one prompt out across a routed profile panel or explicit
 *   adapters CONCURRENTLY. One member's refusal or crash is recorded as a
 *   `dispatchErrors` entry; the rest of the ensemble still completes.
 * - `route`: read the warm `QuotaPool` state of every candidate through its
 *   SHARED `getState` handler (never an exclusive handler, so a read never
 *   queues behind a probe), drop candidates the warm state shows cooling down,
 *   then let the executor's router make the read-only decision.
 *
 * Determinism: every side effect runs inside `ctx.run`, time comes from the
 * journaled `ctx.date.now()`, and concurrency goes only through Restate's
 * `RestatePromise.allSettled` combinator (never native `Promise.all`). Quota
 * recovery after an ensemble fan-out is sequential in member order, so a replay
 * issues journal entries in the same order.
 *
 * Shape: the handler logic is written against the narrow `HarnessServiceContext`
 * port declared here; `createHarnessService` adapts the real Restate `Context`
 * onto it, which is what lets the tests drive every handler with a fake.
 */
import { dispatchMedia } from "../lib/modalities.ts";
import {
  CancelledError,
  RestatePromise,
  service,
  TerminalError,
  type Context,
  type ObjectSharedContext,
  type RunOptions,
  type VirtualObjectDefinition,
} from "@restatedev/restate-sdk/fetch";
import { agyModelPinsEffort, applyExcludeFilter } from "../lib/task-profiles.ts";
import { extractVerdict } from "../tools/ensemble.ts";
import { DaemonExecutorError, orderedFallback, parseQuotaWaitMs, type DaemonExecutor } from "./executor.ts";
import { QUOTA_POOL_OBJECT_NAME } from "./quota-pool.ts";
import {
  QUOTA_POLICIES,
  resolveDaemonConfig,
  type DaemonConfig,
  type DaemonErrorCode,
  type EnsembleDispatchError,
  type EnsembleInput,
  type EnsembleMemberResult,
  type EnsembleOutput,
  type HarnessDispatchInput,
  type HarnessDispatchOutput,
  type QuotaPolicy,
  type QuotaPoolObjectState,
  type RouteDecision,
  type RouteRequest,
  type RouteTarget,
} from "./types.ts";

export const HARNESS_SERVICE_NAME = "HarnessService";
/** Attempts an ensemble member's `ctx.run` gets before its error is recorded (bounds a crash loop). */
export const ENSEMBLE_MEMBER_MAX_ATTEMPTS = 3;

/** Shared-handler surface of `QuotaPool` this service reads; typed reference for `ctx.objectClient`. */
export interface QuotaPoolReadApi {
  getState: (ctx: ObjectSharedContext) => Promise<QuotaPoolObjectState>;
}

export const QUOTA_POOL_READ: VirtualObjectDefinition<typeof QUOTA_POOL_OBJECT_NAME, QuotaPoolReadApi> = {
  name: QUOTA_POOL_OBJECT_NAME,
};

// ── Requests & results ──────────────────────────────────────────────────────

/** A one-shot dispatch plus what to do when the harness hits a quota wall. */
export interface HarnessServiceDispatchInput extends HarnessDispatchInput {
  /** Quota policy; defaults to `"fail"`. */
  onQuota?: QuotaPolicy;
  /** Ceiling on total durable quota waiting, ms. Defaults to the daemon `maxQuotaWaitMs`. */
  maxQuotaWaitMs?: number;
  /** Explicit fallback adapters, tried in order before routing under `onQuota: "fallback"`. */
  fallback?: string[];
  /** Profile a routed fallback is picked from. */
  profile?: string;
  /** Adapters a routed fallback must never pick. */
  exclude?: string[];
}

export interface HarnessServiceDispatchResult {
  output: HarnessDispatchOutput;
  /** Adapters left behind on quota, in order. */
  quotaShifts: string[];
  /** Total ms spent durably waiting on quota. */
  quotaWaitedMs: number;
  /** Harness invocations made (1 = no retry). */
  attempts: number;
}

/** What the warm QuotaPool state said about one candidate. */
export interface WarmPoolView {
  adapter: string;
  /** False when the QuotaPool read failed (object unregistered / unreachable). */
  available: boolean;
  /** True when a limits snapshot exists and is younger than `warmMaxAgeMs`. */
  warm: boolean;
  /** Epoch ms an active cooldown ends, or null when none is active. */
  cooldownUntilMs: number | null;
  /** True when the warm state rules this candidate out right now. */
  blocked: boolean;
  reason: string;
}

export interface HarnessRouteResult {
  decision: RouteDecision;
  pools: WarmPoolView[];
  /** Candidates added to the router's `exclude` because warm state showed them cooling. */
  warmExcluded: string[];
}

export interface HarnessServiceOptions extends Partial<DaemonConfig> {
  /** Snapshot age past which an unhealthy (non-cooldown) reading is ignored. Default 2x pollIntervalMs. */
  warmMaxAgeMs?: number;
}

// ── Context port ────────────────────────────────────────────────────────────

export interface ConcurrentStep<T> {
  name: string;
  action: () => Promise<T>;
}

/** The slice of a Restate service context the handlers need. */
/** Retry bound for one `ctx.run`; exhaustion surfaces as a `TerminalError`. */
export interface StepRetryOptions {
  maxAttempts?: number;
}

export interface HarnessServiceContext {
  run<T>(name: string, action: () => Promise<T>, opts?: StepRetryOptions): PromiseLike<T>;
  /** Run every step as its own `ctx.run`, concurrently, through a Restate combinator. */
  runAllSettled<T>(steps: readonly ConcurrentStep<T>[], opts?: StepRetryOptions): PromiseLike<PromiseSettledResult<T>[]>;
  sleep(ms: number, name?: string): PromiseLike<void>;
  readonly date: { now(): PromiseLike<number> };
  /** Concurrent `QuotaPool.getState` (shared handler) per adapter; a failed read settles rejected. */
  readQuotaPools(adapters: readonly string[]): PromiseLike<PromiseSettledResult<QuotaPoolObjectState>[]>;
}

// ── Pure helpers ────────────────────────────────────────────────────────────

function isQuotaError(code: DaemonErrorCode | undefined): boolean {
  return code === "quota" || code === "rate_limit";
}

function quotaLimited(output: HarnessDispatchOutput): boolean {
  return output.status === "failed" && isQuotaError(output.errorCode);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Cancellation must end the invocation, never be recorded as one member's failure. */
function rethrowIfCancelled(err: unknown): void {
  if (err instanceof CancelledError) throw err;
}

function targetFromDecision(decision: RouteDecision): RouteTarget | null {
  if (!decision.allow) return null;
  if (decision.target) return decision.target;
  const adapter = decision.recommendedAdapter ?? decision.adapter;
  return adapter && adapter !== "auto" ? { adapter } : null;
}

/** The executor-facing input: the service-only fields stripped. */
function harnessInput(input: HarnessServiceDispatchInput): HarnessDispatchInput {
  const { onQuota: _onQuota, maxQuotaWaitMs: _max, fallback: _fallback, profile: _profile, exclude: _exclude, ...rest } = input;
  return rest;
}

/**
 * Input for a fallback target. A fallback never inherits the primary's
 * model / serviceTier / effort (those belong to the target), nor its vendor
 * session ids (resumable on the same harness only). The caller's prompt, cwd,
 * timeout, readOnly, kind and stateful requirements carry over.
 */
function fallbackInput(base: HarnessDispatchInput, target: RouteTarget): HarnessDispatchInput {
  const kind = base.kind ?? target.kind;
  const readOnly = base.readOnly ?? target.readOnly;
  return {
    adapter: target.adapter,
    ...(target.account && { account: target.account }),
    prompt: base.prompt,
    ...dispatchMedia(base),
    ...(base.params !== undefined ? { params: base.params } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(target.model !== undefined ? { model: target.model } : {}),
    ...(target.effort !== undefined ? { effort: target.effort } : {}),
    ...(target.serviceTier !== undefined ? { serviceTier: target.serviceTier } : {}),
    ...(base.cwd !== undefined ? { cwd: base.cwd } : {}),
    ...(readOnly !== undefined ? { readOnly } : {}),
    ...(base.maxCostUsd !== undefined ? { maxCostUsd: base.maxCostUsd } : {}),
    ...(base.timeoutMs !== undefined ? { timeoutMs: base.timeoutMs } : {}),
    ...(base.stateful !== undefined ? { stateful: base.stateful } : {}),
  };
}

/** Executor call with non-retryable refusals mapped to a terminal error. */
async function executeOnce(exec: DaemonExecutor, input: HarnessDispatchInput): Promise<HarnessDispatchOutput> {
  try {
    return await exec.executeHarness(input);
  } catch (err) {
    if (err instanceof DaemonExecutorError) throw new TerminalError(err.message, { errorCode: 400 });
    throw err;
  }
}

async function routeOnce(exec: DaemonExecutor, req: RouteRequest): Promise<RouteDecision> {
  try {
    return await exec.route(req);
  } catch (err) {
    if (err instanceof DaemonExecutorError) throw new TerminalError(err.message, { errorCode: 400 });
    throw err;
  }
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new TerminalError(`${field} must be a non-empty string`, { errorCode: 400 });
  return value;
}

function optionalStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.trim() === "")) {
    throw new TerminalError(`${field} must be an array of non-empty strings`, { errorCode: 400 });
  }
  return value.map(String);
}

function requireQuotaPolicy(value: unknown, field: string): QuotaPolicy {
  if (value === undefined) return "fail";
  const policy = QUOTA_POLICIES.find((p) => p === value);
  if (policy === undefined) throw new TerminalError(`${field} must be one of ${QUOTA_POLICIES.join(", ")}`, { errorCode: 400 });
  return policy;
}

/**
 * Judge one candidate's warm QuotaPool state at `nowMs`. Pure. An active
 * cooldown (time-bounded) always blocks; an unhealthy snapshot blocks only
 * while fresh, and only when it read cleanly — an unreadable meter is unknown,
 * not exhausted.
 */
export function judgeWarmPool(
  adapter: string,
  read: PromiseSettledResult<QuotaPoolObjectState> | undefined,
  nowMs: number,
  warmMaxAgeMs: number,
): WarmPoolView {
  if (read === undefined || read.status === "rejected") {
    const why = read?.status === "rejected" ? errorMessage(read.reason) : "no read";
    return { adapter, available: false, warm: false, cooldownUntilMs: null, blocked: false, reason: `quota pool unavailable: ${why}` };
  }
  const state = read.value;
  const snapshot = state.snapshot;
  const warm = snapshot !== null && state.lastRefreshedAt !== null && nowMs - state.lastRefreshedAt <= warmMaxAgeMs;
  const deadlines = [state.cooldown?.untilMs ?? null, snapshot?.cooldownUntilMs ?? null].filter(
    (t): t is number => t !== null && t > nowMs,
  );
  const cooldownUntilMs = deadlines.length > 0 ? Math.max(...deadlines) : null;
  if (cooldownUntilMs !== null) {
    const reason = state.cooldown !== null && state.cooldown.untilMs === cooldownUntilMs ? state.cooldown.reason : (snapshot?.reason ?? "cooldown");
    return { adapter, available: true, warm, cooldownUntilMs, blocked: true, reason: `cooling down: ${reason}` };
  }
  if (warm && snapshot !== null && !snapshot.healthy && snapshot.error === undefined) {
    return { adapter, available: true, warm, cooldownUntilMs: null, blocked: true, reason: `unhealthy: ${snapshot.reason}` };
  }
  return { adapter, available: true, warm, cooldownUntilMs: null, blocked: false, reason: warm ? "ok" : "no warm snapshot" };
}

function memberLine(m: EnsembleMemberResult): string {
  return `${m.adapter} — ${m.output.status} — ${m.verdict ?? m.output.errorCode ?? "no verdict"}`;
}

// ── Quota recovery ──────────────────────────────────────────────────────────

interface RecoveryOptions {
  policy: QuotaPolicy;
  maxQuotaWaitMs: number;
  pollIntervalMs: number;
  fallback?: string[];
  profile?: string;
  /**
   * Adapters a routed or explicit fallback must never pick. Every replacement
   * this recovery selects is ADDED to the set, so a caller sharing one set
   * across several recoveries (ensemble members) never hands the same
   * replacement out twice.
   */
  exclude: Set<string>;
  /** Retry bound applied to every recovery `ctx.run` (unbounded when absent). */
  retry?: StepRetryOptions;
}

interface Recovered {
  output: HarnessDispatchOutput;
  /** Model of the input that produced `output` (the dispatched fallback target's, after a shift). */
  model?: string;
  quotaShifts: string[];
  quotaWaitedMs: number;
  attempts: number;
}

/** Record the quota wall as a cooldown; returns its deadline. */
async function recordWall(
  ctx: HarnessServiceContext,
  exec: DaemonExecutor,
  name: string,
  output: HarnessDispatchOutput,
  retry: StepRetryOptions | undefined,
): Promise<number> {
  const nowMs = await ctx.date.now();
  const hintMs = parseQuotaWaitMs(output.summary, null, nowMs);
  const cooldown = await ctx.run(name, () => exec.recordCooldown(output.poolKey ?? output.adapter, output.summary, hintMs ?? undefined), retry);
  return cooldown.untilMs;
}

/**
 * Apply the quota policy to a first outcome. Every journal entry is named
 * under `prefix`, so concurrent callers (ensemble members) stay distinct.
 */
async function recoverFromQuota(
  ctx: HarnessServiceContext,
  exec: DaemonExecutor,
  prefix: string,
  firstInput: HarnessDispatchInput,
  first: HarnessDispatchOutput,
  opts: RecoveryOptions,
): Promise<Recovered> {
  let output = first;
  let model = firstInput.model;
  let attempts = 1;
  let quotaWaitedMs = 0;
  const quotaShifts: string[] = [];
  const done = (): Recovered => ({ output, ...(model !== undefined ? { model } : {}), quotaShifts, quotaWaitedMs, attempts });
  if (!quotaLimited(output) || opts.policy === "fail") return done();

  if (opts.policy === "wait") {
    let n = 0;
    while (quotaLimited(output) && quotaWaitedMs < opts.maxQuotaWaitMs) {
      const untilMs = await recordWall(ctx, exec, `${prefix}:cooldown:${n}`, output, opts.retry);
      const nowMs = await ctx.date.now();
      const waitMs = parseQuotaWaitMs(output.summary, untilMs, nowMs) ?? opts.pollIntervalMs;
      const sleepMs = Math.min(waitMs, opts.maxQuotaWaitMs - quotaWaitedMs);
      if (sleepMs <= 0) break;
      await ctx.sleep(sleepMs, `${prefix}:quota-wait:${n}`);
      quotaWaitedMs += sleepMs;
      n += 1;
      output = await ctx.run(`${prefix}:attempt:${n}`, () => executeOnce(exec, firstInput), opts.retry);
      attempts += 1;
    }
    return done();
  }

  // fallback
  const tried = new Set<string>([firstInput.adapter]);
  const never = opts.exclude;
  let n = 0;
  while (quotaLimited(output)) {
    await recordWall(ctx, exec, `${prefix}:cooldown:${n}`, output, opts.retry);
    if (output.explicitOnly) break;
    quotaShifts.push(output.adapter);

    let next: RouteTarget | null = null;
    let routedProfile: string | undefined;
    const explicit = opts.fallback?.filter(a => !tried.has(a) && !never.has(a));
    if (explicit?.length) {
      next = exec.accountPools
        ? await ctx.run(`${prefix}:fallback-account:${n}`, () => orderedFallback(exec, explicit, firstInput.kind), opts.retry)
        : { adapter: explicit[0]! };
    }
    if (!next) {
      const req: RouteRequest = {
        exclude: [...new Set([...tried, ...never])],
        ...(opts.profile !== undefined ? { profile: opts.profile } : {}),
        // Derived from the caller's input, never a previous hop's target-specific kind.
        ...(firstInput.kind !== undefined ? { kind: firstInput.kind } : {}),
      };
      const decision = await ctx.run(`${prefix}:fallback-route:${n}`, () => routeOnce(exec, req), opts.retry);
      const candidate = targetFromDecision(decision);
      if (candidate !== null && !tried.has(candidate.adapter) && !never.has(candidate.adapter)) {
        next = candidate;
        routedProfile = decision.profile;
      }
    }
    if (next === null) break;

    tried.add(next.adapter);
    never.add(next.adapter);
    // Every hop starts from the caller's input, so an earlier target's kind/readOnly never leaks forward.
    const nextInput = fallbackInput(firstInput, next);
    output = await ctx.run(`${prefix}:fallback:${n}:${next.adapter}`, () => executeOnce(exec, nextInput), opts.retry);
    model = nextInput.model;
    attempts += 1;
    if (output.status === "done" && routedProfile !== undefined) {
      // Only a real, routed, successful dispatch commits route history.
      const commit = { profile: routedProfile, target: next };
      await ctx.run(`${prefix}:commit:${n}`, () => exec.recordRouteCommit(commit), opts.retry);
    }
    n += 1;
  }
  return done();
}

// ── Handler logic ───────────────────────────────────────────────────────────

export interface HarnessServiceHandlers {
  dispatch(ctx: HarnessServiceContext, input: HarnessServiceDispatchInput): Promise<HarnessServiceDispatchResult>;
  ensemble(ctx: HarnessServiceContext, input: EnsembleInput): Promise<EnsembleOutput>;
  route(ctx: HarnessServiceContext, input?: RouteRequest): Promise<HarnessRouteResult>;
}

export function createHarnessServiceHandlers(exec: DaemonExecutor, options: HarnessServiceOptions = {}): HarnessServiceHandlers {
  const { warmMaxAgeMs: warmOpt, ...configOpts } = options;
  const config = resolveDaemonConfig(configOpts);
  const warmMaxAgeMs = warmOpt ?? config.pollIntervalMs * 2;
  if (!Number.isFinite(warmMaxAgeMs) || warmMaxAgeMs < 0) throw new RangeError(`warmMaxAgeMs must be a non-negative number, got ${warmMaxAgeMs}`);

  function resolveCap(value: unknown): number {
    if (value === undefined) return config.maxQuotaWaitMs;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new TerminalError("maxQuotaWaitMs must be a non-negative finite number", { errorCode: 400 });
    }
    return value;
  }

  return {
    async dispatch(ctx, input) {
      if (input === undefined || input === null || typeof input !== "object") {
        throw new TerminalError("dispatch requires { adapter, prompt }", { errorCode: 400 });
      }
      const adapter = requireNonEmptyString(input.adapter, "adapter");
      if (adapter === "auto") throw new TerminalError("dispatch needs a resolved adapter; call route first", { errorCode: 400 });
      if (typeof input.prompt !== "string") throw new TerminalError("prompt must be a string", { errorCode: 400 });
      const policy = requireQuotaPolicy(input.onQuota, "onQuota");
      const maxQuotaWaitMs = resolveCap(input.maxQuotaWaitMs);
      const fallback = optionalStringArray(input.fallback, "fallback");
      const exclude = optionalStringArray(input.exclude, "exclude") ?? [];

      const first = harnessInput(input);
      const output = await ctx.run("dispatch", () => executeOnce(exec, first));
      const { model: _model, ...recovered } = await recoverFromQuota(ctx, exec, "dispatch", first, output, {
        policy,
        maxQuotaWaitMs,
        pollIntervalMs: config.pollIntervalMs,
        exclude: new Set(exclude),
        ...(fallback !== undefined ? { fallback } : {}),
        ...(input.profile !== undefined ? { profile: input.profile } : {}),
      });
      return recovered;
    },

    async ensemble(ctx, input) {
      if (input === undefined || input === null || typeof input !== "object") {
        throw new TerminalError("ensemble requires { prompt, adapters | profile }", { errorCode: 400 });
      }
      const prompt = requireNonEmptyString(input.prompt, "prompt");
      const adapters = optionalStringArray(input.adapters, "adapters");
      const exclude = optionalStringArray(input.exclude, "exclude");
      const policy = requireQuotaPolicy(input.quotaPolicy, "quotaPolicy");

      let targets: RouteTarget[];
      if (input.profile !== undefined) {
        const profile = requireNonEmptyString(input.profile, "profile");
        const req: RouteRequest = {
          profile,
          panel: true,
          ...(input.account && { account: input.account }),
          ...(adapters !== undefined ? { candidates: adapters } : {}),
          ...(exclude !== undefined ? { exclude } : {}),
        };
        const decision = await ctx.run("ensemble:route", () => routeOnce(exec, req));
        if (!decision.allow || !decision.panel || decision.panel.length === 0) {
          throw new TerminalError(`ensemble: ${decision.reason}`, { errorCode: 409 });
        }
        targets = decision.panel;
      } else {
        if (adapters === undefined || adapters.length < 2) {
          throw new TerminalError("ensemble requires a profile or at least two adapters", { errorCode: 400 });
        }
        targets = applyExcludeFilter(adapters.map((adapter) => ({ adapter })), exclude).map((t) => ({ adapter: t.adapter }));
        if (targets.length === 0) throw new TerminalError("ensemble: no adapters remain after exclusions", { errorCode: 409 });
      }

      const inputs: HarnessDispatchInput[] = targets.map((t) => {
        const effort = agyModelPinsEffort(t.adapter, t.model) ? undefined : (t.effort ?? input.effort);
        return {
          adapter: t.adapter,
          ...((t.account ?? input.account) && { account: t.account ?? input.account }),
          prompt,
          readOnly: input.readOnly ?? t.readOnly ?? true,
          ...(t.kind !== undefined ? { kind: t.kind } : {}),
          ...(t.model !== undefined ? { model: t.model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(t.serviceTier !== undefined ? { serviceTier: t.serviceTier } : {}),
          ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        };
      });

      // Phase 1: one ctx.run per member, all concurrent through a Restate combinator.
      const settled = await ctx.runAllSettled(
        inputs.map((m, i) => ({ name: `ensemble:${i}:${m.adapter}`, action: () => executeOnce(exec, m) })),
        { maxAttempts: ENSEMBLE_MEMBER_MAX_ATTEMPTS },
      );

      // Phase 2: sequential, in member order — deterministic on replay.
      // One exclusion set shared by every member's recovery: panel members, caller
      // exclusions, and each replacement as it is chosen (no replacement handed out twice).
      const claimed = new Set<string>([...inputs.map((m) => m.adapter), ...(exclude ?? [])]);
      const retry: StepRetryOptions = { maxAttempts: ENSEMBLE_MEMBER_MAX_ATTEMPTS };
      const members: EnsembleMemberResult[] = [];
      const dispatchErrors: EnsembleDispatchError[] = [];
      for (const [i, m] of inputs.entries()) {
        const r = settled[i];
        if (r === undefined || r.status === "rejected") {
          const reason: unknown = r === undefined ? "no result" : r.reason;
          rethrowIfCancelled(reason);
          dispatchErrors.push({ adapter: m.adapter, ...(m.model !== undefined ? { model: m.model } : {}), error: errorMessage(reason) });
          continue;
        }
        let recovered: Recovered;
        try {
          recovered = await recoverFromQuota(ctx, exec, `ensemble:${i}`, m, r.value, {
            policy,
            maxQuotaWaitMs: config.maxQuotaWaitMs,
            pollIntervalMs: config.pollIntervalMs,
            exclude: claimed,
            // Same bound as the fan-out: an exhausted recovery step becomes this member's dispatch error.
            retry,
            ...(input.profile !== undefined ? { profile: input.profile } : {}),
          });
        } catch (err) {
          rethrowIfCancelled(err);
          if (!(err instanceof TerminalError)) throw err;
          dispatchErrors.push({ adapter: m.adapter, ...(m.model !== undefined ? { model: m.model } : {}), error: err.message });
          continue;
        }
        const { output } = recovered;
        const verdict = output.status === "done" ? extractVerdict(output.summary) : undefined;
        const { model } = recovered;
        members.push({
          adapter: output.adapter,
          ...(model !== undefined ? { model } : {}),
          output,
          ...(verdict !== undefined ? { verdict } : {}),
          ...(recovered.quotaShifts.length > 0 ? { quotaShifts: recovered.quotaShifts } : {}),
          ...(recovered.quotaWaitedMs > 0 ? { quotaWaitedMs: recovered.quotaWaitedMs } : {}),
        });
      }

      const done = members.filter((m) => m.output.status === "done").length;
      const lines = [
        `ensemble: ${done} done, ${members.length - done} failed, ${dispatchErrors.length} dispatch errors`,
        ...members.map(memberLine),
        ...dispatchErrors.map((e) => `${e.adapter} — dispatch_error — ${e.error}`),
      ];
      return { members, dispatchErrors, summary: lines.join("\n") };
    },

    async route(ctx, input = {}) {
      if (input === null || typeof input !== "object") throw new TerminalError("route request must be an object", { errorCode: 400 });
      const exclude = optionalStringArray(input.exclude, "exclude") ?? [];
      const candidatesIn = optionalStringArray(input.candidates, "candidates");
      const pinned = input.adapter !== undefined && input.adapter !== "" && input.adapter !== "auto" ? input.adapter : undefined;

      let names: string[];
      if (candidatesIn !== undefined && candidatesIn.length > 0) {
        names = [...candidatesIn];
        if (pinned !== undefined) names.unshift(pinned);
      } else if (pinned !== undefined) {
        names = [pinned];
      } else {
        const listed = await ctx.run("route:list-adapters", () => exec.listAdapters());
        names = listed.map((a) => a.name);
      }
      const excluded = new Set(exclude);
      names = [...new Set(names)].filter((n) => !excluded.has(n));

      const groups = exec.accountPools
        ? await ctx.run("route:account-pools", async () => names.map(name => {
          const keys = exec.accountPools?.(name);
          return keys?.length ? keys : [name];
        }))
        : names.map(name => [name]);
      const keys = groups.flat();
      const reads = keys.length > 0 ? await ctx.readQuotaPools(keys) : [];
      for (const r of reads) if (r.status === "rejected") rethrowIfCancelled(r.reason);
      const nowMs = await ctx.date.now();
      const pools = keys.map((name, i) => judgeWarmPool(name, reads[i], nowMs, warmMaxAgeMs));

      // Warm state only narrows the field; a pinned adapter is left to the gate, which shifts or refuses it.
      const blocked = new Set(pools.filter(p => p.blocked).map(p => p.adapter));
      const warmExcluded = names.filter((name, i) => name !== pinned && groups[i]?.every(key => blocked.has(key)));
      const req: RouteRequest = {
        ...input,
        ...(exclude.length > 0 || warmExcluded.length > 0 ? { exclude: [...new Set([...exclude, ...warmExcluded])] } : {}),
      };
      const decision = await ctx.run("route", () => routeOnce(exec, req));
      return { decision, pools, warmExcluded };
    },
  };
}

// ── Restate binding ─────────────────────────────────────────────────────────

function runOptions<T>(opts: StepRetryOptions | undefined): RunOptions<T> {
  return opts?.maxAttempts !== undefined ? { maxRetryAttempts: opts.maxAttempts } : {};
}

function servicePort(ctx: Context): HarnessServiceContext {
  return {
    run: <T>(name: string, action: () => Promise<T>, opts?: StepRetryOptions) => ctx.run(name, action, runOptions<T>(opts)),
    runAllSettled: <T>(steps: readonly ConcurrentStep<T>[], opts?: StepRetryOptions) =>
      RestatePromise.allSettled(steps.map((s) => ctx.run(s.name, s.action, runOptions<T>(opts)))),
    sleep: (ms: number, name?: string) => ctx.sleep(ms, name),
    date: { now: () => ctx.date.now() },
    readQuotaPools: (adapters: readonly string[]) =>
      RestatePromise.allSettled(adapters.map((a) => ctx.objectClient(QUOTA_POOL_READ, a).getState())),
  };
}

/** The `HarnessService` Restate service. */
export function createHarnessService(exec: DaemonExecutor, options: HarnessServiceOptions = {}) {
  const h = createHarnessServiceHandlers(exec, options);
  return service({
    name: HARNESS_SERVICE_NAME,
    handlers: {
      dispatch: async (ctx: Context, input: HarnessServiceDispatchInput): Promise<HarnessServiceDispatchResult> =>
        h.dispatch(servicePort(ctx), input),
      ensemble: async (ctx: Context, input: EnsembleInput): Promise<EnsembleOutput> => h.ensemble(servicePort(ctx), input),
      route: async (ctx: Context, input?: RouteRequest): Promise<HarnessRouteResult> => h.route(servicePort(ctx), input),
    },
  });
}

export type HarnessService = ReturnType<typeof createHarnessService>;
