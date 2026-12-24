/**
 * DaemonExecutor — the one outbound port the durable daemon services depend on.
 *
 * Every Restate service (sessions, quota pools, workflows, ensembles) talks to
 * the outside world ONLY through this interface: probing quota, running a
 * harness to completion, routing, recording cooldowns and route commits, and
 * listing adapters. Each method is async and takes/returns plain JSON data
 * (see `./types.ts`), so a test can hand a service a hand-rolled object literal
 * and drive it deterministically — no CLI spawn, no restate-server.
 *
 * `createRuntimeExecutor` is the production bridge onto sdd's existing
 * machinery (Runtime, JobStore, runGate, readAdapterLimits, recordCooldown,
 * appendRouteSelection). It adds no policy of its own: quota waiting, fallback
 * and handoff decisions belong to the services, which is what keeps them
 * testable against a mock.
 *
 * This module also hosts two pure helpers the services share:
 * `buildHandoffPrompt` (cross-harness session handoff transcript) and
 * `parseQuotaWaitMs` (how long a quota wall says to wait).
 */
import { parsePoolKey, resolveAccount, loadOptionalAccounts, routingAccounts, type ResolvedAccount } from "../lib/accounts.ts";
import { validateDispatchParams } from "../lib/json-schema.ts";
import { BudgetRefused } from "../lib/spend-guard.ts";
import { dispatchMedia, missingModalities, requestedModalities } from "../lib/modalities.ts";
import { DEFAULT_KIND, resolveWorkUnit, type Adapter } from "../adapters/types.ts";
import { runDecisionBatch, type DecisionBatchOpts, type DecisionBatchOutcome } from "../decisions/engine.ts";
import type { DecisionRequest } from "../decisions/types.ts";
import { activeCooldown, clearCooldown, parseResetDurationMs, recordCooldown } from "../lib/cooldown.ts";
import { appendQuotaSample, appendRouteSelection, billingTierOf, loadRouterConfig } from "../lib/credit-policy.ts";
import { readAdapterLimits } from "../lib/limits.ts";
import { agyModelPinsEffort, type ProfileTarget, type ResolvedTargetOptions } from "../lib/task-profiles.ts";
import { runGate } from "../tools/gate.ts";
import { findAdapter, listAdapters, type Runtime } from "../tools/runtime.ts";
import { InvalidParamsError, type DispatchOpts, type UsageSnapshot } from "../types.ts";
import type {
  AdapterSummary,
  CooldownRecord,
  HarnessDispatchInput,
  HarnessDispatchOutput,
  QuotaPoolState,
  QuotaWindowState,
  RouteCommit,
  RouteDecision,
  RouteRequest,
  RouteTarget,
  SessionTurn,
} from "./types.ts";

// ── Port ────────────────────────────────────────────────────────────────────

export type EvaluateDecisionOptions = Partial<DecisionBatchOpts>;

export interface DaemonExecutor {
  /** Resolve an unpinned destination before deciding whether to resume. */
  activeAccount?(adapter: string): string | undefined;
  /** Configured pool identities for warm reads and ordered fallback. */
  accountPools?(adapter: string): string[];
  /**
   * Current health of one harness's credit pool (meter + cooldown only). Never
   * throws for probe failures. Narrower than `route`, which also weighs pacing,
   * disabled targets, binary presence and spend caps — `route` is the authority
   * on whether to dispatch; this answers "is the wall still up?" while waiting.
   */
  probeLimits(poolKey: string, opts?: { refresh?: boolean }): Promise<QuotaPoolState>;
  /** Resolve billing for pinned sessions that bypass routing. */
  sessionBillingTier?(adapter: string): RouteDecision["tier"];
  /** Estimate a single attempt before submission. */
  estimateHarnessCost?(input: HarnessDispatchInput): number | undefined;
  /** Run one harness invocation to a terminal state and return its outcome. */
  executeHarness(input: HarnessDispatchInput): Promise<HarnessDispatchOutput>;
  /** Pick a healthy target (read-only: never commits route history). */
  route(req: RouteRequest): Promise<RouteDecision>;
  /** Persist a quota cooldown and return the effective (longest active) deadline. */
  recordCooldown(poolKey: string, reason: string, durationMs?: number): Promise<CooldownRecord>;
  /** Drop one pool's persisted cooldown so later probes no longer report it. */
  clearCooldown?(poolKey: string): Promise<void>;
  /** Append a committed route selection (call only after a successful spawn). */
  recordRouteCommit(commit: RouteCommit): Promise<void>;
  /** Discovered harnesses as JSON summaries. */
  listAdapters(): Promise<AdapterSummary[]>;
  /** Evaluate a typed decision batch via the decision engine. */
  evaluateDecision?(req: DecisionRequest, opts?: EvaluateDecisionOptions): Promise<DecisionBatchOutcome>;
}

/** A shift may recommend another adapter whose ambient account has no name. */
export function targetFromDecision(decision: RouteDecision): RouteTarget | null {
  if (!decision.allow) return null;
  const adapter = decision.target?.adapter ?? decision.recommendedAdapter ?? decision.adapter;
  if (!adapter || adapter === "auto") return null;
  const account = decision.target?.account ?? decision.recommendedAccount ??
    (adapter === decision.adapter ? decision.account : undefined);
  return { ...decision.target, adapter, ...(account !== undefined && { account }) };
}

/** A named fallback adapter is not permission to use its private active account. */
export async function orderedFallback(
  exec: DaemonExecutor, names: readonly string[], kind?: string,
): Promise<RouteTarget | null> {
  for (const adapter of names) {
    if (!exec.accountPools?.(adapter).length) return { adapter };
    const decision = await exec.route({ candidates: [adapter], kind, allowMetered: true });
    if (decision.allow && decision.target?.adapter === adapter) return { adapter, account: decision.target.account };
  }
  return null;
}

export type DaemonExecutorErrorCode =
  | "unknown_adapter"
  | "unknown_kind"
  | "unsupported_session"
  | "unsupported_read_only"
  | "invalid_params"
  | "unsupported_modality"
  | "unsupported_effort"
  | "budget_refused"
  | "dispatch_failed";

/**
 * A NON-retryable executor failure (bad input, not a transient fault). Services
 * map it to a terminal error instead of letting the durable runtime retry a
 * request that can never succeed.
 */
export class DaemonExecutorError extends Error {
  readonly code: DaemonExecutorErrorCode;
  constructor(code: DaemonExecutorErrorCode, message: string) {
    super(message);
    this.name = "DaemonExecutorError";
    this.code = code;
  }
}

// ── Runtime bridge ──────────────────────────────────────────────────────────

export interface RuntimeExecutorOptions {
  /** Clock override (tests). Defaults to `Date.now`. */
  now?: () => number;
  /** PATH probe override (tests). Defaults to `Bun.which(bin) !== null`. */
  binaryPresent?: (bin: string) => boolean;
}

export function createRuntimeExecutor(rt: Runtime, opts: RuntimeExecutorOptions = {}): DaemonExecutor {
  const now = opts.now ?? Date.now;
  const binaryPresent = opts.binaryPresent ?? ((bin: string) => Bun.which(bin) !== null);

  const requireAdapter = (name: string): Adapter => {
    const adapter = findAdapter(rt, name);
    if (!adapter) {
      const known = listAdapters(rt).map((a) => a.name).join(", ") || "(none)";
      throw new DaemonExecutorError("unknown_adapter", `unknown adapter "${name}" — available: ${known}`);
    }
    return adapter;
  };

  return {
    activeAccount(adapter) {
      const config = loadOptionalAccounts(rt.accountsConfigPath);
      return Object.hasOwn(config.active, adapter) ? config.active[adapter] : undefined;
    },
    accountPools(adapter) {
      const config = loadOptionalAccounts(rt.accountsConfigPath);
      return Object.hasOwn(config.accounts, adapter) ? routingAccounts(config, adapter).map(p => p.poolKey) : [];
    },
    async probeLimits(adapterName, probeOpts = {}) {
      const probedAtMs = now();
      const pool = adapterName.includes("@") ? parsePoolKey(adapterName) : { adapter: adapterName };
      const adapter = findAdapter(rt, pool.adapter);
      if (!adapter) {
        return {
          adapter: adapterName,
          healthy: false,
          headroomPct: null,
          windows: [],
          limitReached: null,
          cooldownUntilMs: null,
          reason: "adapter not discovered",
          probedAtMs,
          error: `unknown adapter "${adapterName}"`,
        };
      }
      const cooldown = activeCooldown(adapterName, rt.cooldownPath, probedAtMs);
      const cooldownUntilMs = cooldown ? cooldown.untilMs : null;

      if (!adapter.readLimits || !adapter.parseLimits) {
        // No meter to read: only a known cooldown makes the pool unavailable.
        return {
          adapter: adapterName,
          healthy: cooldown === undefined,
          headroomPct: null,
          windows: [],
          limitReached: null,
          cooldownUntilMs,
          reason: cooldown ? cooldown.reason : "no account-limits probe",
          probedAtMs,
        };
      }

      const account = pool.account ? resolveAccount(loadOptionalAccounts(rt.accountsConfigPath), pool.adapter, pool.account) : undefined;
      const lim = await readAdapterLimits(adapter, { ...account, refresh: probeOpts.refresh === true });
      if (!lim.ok) {
        // An unreadable meter is UNKNOWN, not exhausted: health rests on cooldowns only,
        // and the error is surfaced so a service never mistakes it for headroom.
        return {
          adapter: adapterName,
          healthy: cooldown === undefined,
          headroomPct: null,
          windows: [],
          limitReached: null,
          cooldownUntilMs,
          reason: cooldown ? cooldown.reason : `limits probe failed: ${lim.error}`,
          probedAtMs,
          error: lim.error,
        };
      }

      appendQuotaSample(lim.snapshot, rt.quotaSamplesPath, adapterName);
      return snapshotToPoolState({ ...lim.snapshot, adapter: adapterName }, cooldown ? { untilMs: cooldown.untilMs, reason: cooldown.reason } : undefined, probedAtMs);
    },

    sessionBillingTier(adapter) {
      const config = loadRouterConfig(rt.routerConfigPath);
      return billingTierOf(adapter, config, {
        adapter, binaryPresent: true, apiKeyBilling: adapter === "claude" && Boolean(process.env.ANTHROPIC_API_KEY),
      });
    },

    estimateHarnessCost(input) {
      const unit = resolveWorkUnit(requireAdapter(input.adapter), input.kind);
      if ("error" in unit) throw new DaemonExecutorError("unknown_kind", unit.error);
      try {
        const { prompt, adapter, kind, ...opts } = input;
        return unit.estimateCost?.(prompt, opts).costUsd;
      } catch (error) {
        throw new DaemonExecutorError("budget_refused", `Cost estimate unavailable: ${String(error)}`);
      }
    },

    async executeHarness(input) {
      const adapter = requireAdapter(input.adapter);
      const unit = resolveWorkUnit(adapter, input.kind);
      if ("error" in unit) throw new DaemonExecutorError("unknown_kind", unit.error);
      const paramsError = validateDispatchParams(input.params, unit.paramSchema);
      if (paramsError) throw new DaemonExecutorError("invalid_params", paramsError);
      const missing = missingModalities(unit, requestedModalities(input));
      if (missing.length > 0) {
        throw new DaemonExecutorError(
          "unsupported_modality",
          `adapter "${adapter.name}#${unit.kind}" does not accept ${missing.join(", ")} input`,
        );
      }
      const wantsSession = input.stateful === true || input.resumeSessionId !== undefined;
      if (wantsSession && adapter.supportsSessions !== true) {
        throw new DaemonExecutorError("unsupported_session", `adapter "${adapter.name}" does not support resumable sessions`);
      }
      // Same refusals the dispatch tool's compatibility check applies: a caller
      // requirement is never silently dropped on a harness that can't honor it.
      if (input.readOnly === true && adapter.supportsReadOnly !== true) {
        throw new DaemonExecutorError("unsupported_read_only", `adapter "${adapter.name}" does not enforce readOnly`);
      }
      if (input.effort !== undefined) {
        if (adapter.effortLevels && !adapter.effortLevels.includes(input.effort)) {
          throw new DaemonExecutorError(
            "unsupported_effort",
            `adapter "${adapter.name}" does not accept effort "${input.effort}" — accepts: ${adapter.effortLevels.join(", ")}`,
          );
        }
        if (agyModelPinsEffort(adapter.name, input.model)) {
          throw new DaemonExecutorError(
            "unsupported_effort",
            `agy model ${JSON.stringify(input.model)} already pins its effort tier; pass a model with the wanted tier instead of effort "${input.effort}"`,
          );
        }
      }

      const dispatchOpts: DispatchOpts = {
        ...dispatchMedia(input),
        ...(input.account && { account: input.account }),
        ...(input.params !== undefined ? { params: input.params } : {}),
        ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.maxCostUsd !== undefined ? { maxCostUsd: input.maxCostUsd } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
        ...(input.serviceTier !== undefined ? { serviceTier: input.serviceTier } : {}),
        ...(input.stateful !== undefined ? { stateful: input.stateful } : {}),
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        ...(input.resumeSessionId !== undefined ? { resumeSessionId: input.resumeSessionId } : {}),
      };

      const startedAtMs = now();
      let jobId: string;
      let account: ResolvedAccount | undefined;
      try {
        const config = loadOptionalAccounts(rt.accountsConfigPath);
        if (input.account !== undefined || Object.hasOwn(config.active, adapter.name)) {
          account = resolveAccount(config, adapter.name, input.account);
          if (input.resumeSessionId !== undefined && account.account !== input.account) {
            throw new Error("Cannot resume a vendor session after an account change");
          }
          dispatchOpts.account = account.account;
        }
        jobId = rt.jobStore.dispatch(unit, input.prompt, dispatchOpts);
      } catch (e) {
        throw new DaemonExecutorError(e instanceof BudgetRefused || e instanceof InvalidParamsError ? e.code : "dispatch_failed", e instanceof Error ? e.message : String(e));
      }

      // `wait` clamps each call to the store's max timeout; loop until terminal.
      // The job's own `timeoutMs` (JobStore deadline) bounds the total.
      let job = rt.jobStore.get(jobId);
      while (job && job.state === "running") {
        await rt.jobStore.wait([jobId]);
        job = rt.jobStore.get(jobId);
      }
      if (!job) throw new Error(`executeHarness: job ${jobId} vanished before settling`);

      const result = job.result;
      const out: HarnessDispatchOutput = {
        jobId,
        adapter: adapter.name,
        ...(account && { account: job.account, poolKey: account.poolKey, explicitOnly: account.explicitOnly }),
        kind: job.kind || unit.kind || DEFAULT_KIND,
        status: job.state === "done" && result?.status === "done" ? "done" : "failed",
        summary: result?.summary ?? `job ${jobId} settled without a result`,
        artifacts: result ? [...result.artifacts] : [],
        logPath: job.logPath,
        exitCode: job.exitCode ?? null,
        startedAtMs,
        finishedAtMs: job.finishedAt ?? now(),
      };
      if (result?.cacheHit !== undefined) out.cacheHit = result.cacheHit;
      if (result?.artifactDigests !== undefined) out.artifactDigests = { ...result.artifactDigests };
      if (job.usage !== undefined) out.usage = { ...job.usage };
      if (result?.errorCode !== undefined) out.errorCode = result.errorCode;
      else if (out.status === "failed") out.errorCode = "unknown";
      if (result?.vendorSessionId !== undefined) out.vendorSessionId = result.vendorSessionId;
      return out;
    },

    async route(req) {
      const decision = await runGate(rt, {
        ...(req.account !== undefined && { account: req.account }),
        ...(req.adapter !== undefined ? { adapter: req.adapter } : {}),
        ...(req.profile !== undefined ? { profile: req.profile } : {}),
        ...(req.excludePoolsOnly ? { excludePools: req.exclude } : { exclude: req.exclude }),
        ...(req.candidates !== undefined ? { candidates: req.candidates } : {}),
        ...(req.model !== undefined ? { model: req.model } : {}),
        ...(req.kind !== undefined ? { kind: req.kind } : {}),
        ...(req.allowMetered !== undefined ? { allowMetered: req.allowMetered } : {}),
        ...(req.panel !== undefined ? { panel: req.panel } : {}),
        ...(req.refresh !== undefined ? { refresh: req.refresh } : {}),
      });
      const out: RouteDecision = {
        tier: decision.tier,
        ...(decision.policyRefusal ? { policyRefusal: true } : {}),
        allow: decision.allow,
        profile: decision.profile ?? req.profile ?? "default",
        adapter: decision.adapter,
        ...(decision.account && { account: decision.account }),
        ...(decision.recommendedAccount && { recommendedAccount: decision.recommendedAccount }),
        reason: decision.reason,
        headroomPct: decision.headroomPct,
      };
      if (decision.recommendedAdapter !== undefined) out.recommendedAdapter = decision.recommendedAdapter;
      if (decision.target !== undefined) out.target = toRouteTarget(decision.target);
      if (decision.panel !== undefined) out.panel = decision.panel.map(toRouteTarget);
      return out;
    },

    async recordCooldown(adapterName, reason, durationMs) {
      const at = now();
      recordCooldown(adapterName, reason, durationMs, rt.cooldownPath, at);
      const active = activeCooldown(adapterName, rt.cooldownPath, at);
      if (!active) throw new Error(`recordCooldown: cooldown for "${adapterName}" was not retained`);
      return { adapter: adapterName, untilMs: active.untilMs, reason: active.reason };
    },

    async clearCooldown(adapterName) {
      clearCooldown(adapterName, rt.cooldownPath, now());
    },

    async recordRouteCommit(commit) {
      const target: ProfileTarget = { adapter: commit.target.adapter };
      if (commit.target.model !== undefined) target.model = commit.target.model;
      if (commit.target.effort !== undefined) target.effort = commit.target.effort;
      if (commit.target.kind !== undefined) target.kind = commit.target.kind;
      appendRouteSelection({ profile: commit.profile, target }, rt.routeHistoryPath, commit.atMs ?? now());
    },

    async listAdapters() {
      return listAdapters(rt).map((a): AdapterSummary => {
        const s: AdapterSummary = {
          name: a.name,
          kinds: Object.keys(a.capabilities),
          binaryPresent: binaryPresent(a.binary ?? a.name),
          supportsLimits: a.readLimits !== undefined && a.parseLimits !== undefined,
        };
        if (a.defaultKind !== undefined) s.defaultKind = a.defaultKind;
        if (a.supportsReadOnly !== undefined) s.supportsReadOnly = a.supportsReadOnly;
        if (a.supportsSessions !== undefined) s.supportsSessions = a.supportsSessions;
        if (a.effortLevels !== undefined) s.effortLevels = [...a.effortLevels];
        return s;
      });
    },

    async evaluateDecision(req, evalOpts = {}) {
      const batchOpts: DecisionBatchOpts = {
        accountsConfigPath: rt.accountsConfigPath,
        ...evalOpts,
        cwd: evalOpts.cwd ?? process.cwd(),
        ...(evalOpts.ledgerPath === undefined && rt.ledgerPath !== undefined ? { ledgerPath: rt.ledgerPath } : {}),
        ...(evalOpts.budgetPath === undefined && rt.budgetPath !== undefined ? { budgetPath: rt.budgetPath } : {}),
        ...(evalOpts.cooldownPath === undefined && rt.cooldownPath !== undefined ? { cooldownPath: rt.cooldownPath } : {}),
        ...(evalOpts.now === undefined ? { now } : {}),
      };
      return runDecisionBatch(req, batchOpts);
    },
  };
}

function toRouteTarget(t: ResolvedTargetOptions): RouteTarget {
  const out: RouteTarget = { adapter: t.adapter };
  if (t.account !== undefined) out.account = t.account;
  if (t.model !== undefined) out.model = t.model;
  if (t.effort !== undefined) out.effort = t.effort;
  if (t.kind !== undefined) out.kind = t.kind;
  if (t.readOnly !== undefined) out.readOnly = t.readOnly;
  if (t.serviceTier !== undefined) out.serviceTier = t.serviceTier;
  return out;
}

/**
 * Normalize a limits snapshot (+ any active cooldown) into a pool state. Pure.
 * Headroom is taken from the TIGHTEST window; with no windows it is null
 * (unquantifiable), never 100.
 */
export function snapshotToPoolState(
  snapshot: UsageSnapshot,
  cooldown: { untilMs: number; reason: string } | undefined,
  probedAtMs: number,
): QuotaPoolState {
  // Keep gate metadata aligned with windows through JSON serialization.
  // Omit all-null columns to preserve the legacy identity-less shape.
  const bucketIds = snapshot.windows.map((w) => w.bucketId ?? null);
  const slots = snapshot.windows.map((w) => w.slot ?? null);
  const windows: QuotaWindowState[] = snapshot.windows.map((w) => ({
    name: w.name,
    usedPercent: w.usedPercent,
    resetsAtMs: w.resetsAt === null ? null : w.resetsAt * 1000,
  }));
  const headroomPct =
    windows.length > 0 ? Math.max(0, Math.min(100, 100 - Math.max(...windows.map((w) => w.usedPercent)))) : null;
  const exhausted = snapshot.limitReached !== null || headroomPct === 0;
  const healthy = cooldown === undefined && !exhausted;
  let reason = "ok";
  if (cooldown) reason = cooldown.reason;
  else if (snapshot.limitReached !== null) reason = `limit reached: ${snapshot.limitReached}`;
  else if (headroomPct === 0) reason = "quota window exhausted";

  // When exhausted with no cooldown, the soonest reset of a full window is the resume point.
  let cooldownUntilMs: number | null = cooldown ? cooldown.untilMs : null;
  if (cooldownUntilMs === null && exhausted) {
    const resets = windows.flatMap((w) =>
      w.usedPercent >= 100 && w.resetsAtMs !== null && w.resetsAtMs > probedAtMs ? [w.resetsAtMs] : [],
    );
    if (resets.length > 0) cooldownUntilMs = Math.min(...resets);
  }

  return {
    adapter: snapshot.adapter,
    gate: {
      plan: snapshot.plan,
      spendControlReached: snapshot.spendControlReached,
      windowMinutes: snapshot.windows.map((w) => w.windowMinutes),
      ...(bucketIds.some((id) => id !== null) && { bucketIds }),
      ...(slots.some((slot) => slot !== null) && { slots }),
      ...(snapshot.confirmedAbsent !== undefined && { confirmedAbsent: [...snapshot.confirmedAbsent] }),
    },
    healthy,
    headroomPct,
    windows,
    limitReached: snapshot.limitReached,
    cooldownUntilMs,
    reason,
    probedAtMs,
  };
}

// ── Pure helpers ────────────────────────────────────────────────────────────

/**
 * How long a quota wall says to wait, in ms, or null when nothing says so.
 * Takes the LONGER of the reset duration parsed from the harness summary
 * (`resets in 1h 46m`, `resets_in=30s`, …) and the remaining time on a recorded
 * cooldown, so a short message never undercuts a longer known deadline.
 */
export function parseQuotaWaitMs(
  summary: string,
  cooldownUntilMs: number | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  const parsed = parseResetDurationMs(summary) ?? 0;
  const remaining = cooldownUntilMs !== null && cooldownUntilMs !== undefined ? cooldownUntilMs - nowMs : 0;
  const ms = Math.max(parsed, remaining);
  return ms > 0 ? Math.ceil(ms) : null;
}

export interface HandoffOptions {
  /** Per-field character cap for a prior turn's prompt/summary. Default 4000. */
  maxFieldChars?: number;
}

const DEFAULT_HANDOFF_FIELD_CHARS = 4000;

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[… truncated ${text.length - max} chars]`;
}

/**
 * Build the prompt for a session turn that moves to a DIFFERENT harness (whose
 * vendor session cannot be resumed): a transcript of the prior turns, then the
 * new request. Pure and deterministic. With no prior turns the prompt is
 * returned unchanged. Truncation is always marked, never silent.
 */
export function buildHandoffPrompt(turns: readonly SessionTurn[], nextPrompt: string, opts: HandoffOptions = {}): string {
  if (turns.length === 0) return nextPrompt;
  const max = opts.maxFieldChars ?? DEFAULT_HANDOFF_FIELD_CHARS;
  const parts: string[] = [
    "You are continuing a session that earlier turns ran on other coding harnesses.",
    "Prior turns are summarized below for context; the working tree already reflects any changes they made.",
    "",
    "<session_history>",
  ];
  for (const t of turns) {
    const who = t.model !== undefined ? `${t.adapter}/${t.model}` : t.adapter;
    parts.push(
      `<turn index="${t.index}" harness="${who}" status="${t.status}">`,
      "<request>",
      clip(t.prompt, max),
      "</request>",
      "<result>",
      clip(t.summary, max),
      "</result>",
      "</turn>",
    );
  }
  parts.push("</session_history>", "", "<current_request>", nextPrompt, "</current_request>");
  return parts.join("\n");
}
