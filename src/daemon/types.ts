/** JSON-serializable daemon data and configuration. */

import type { UsageRecord } from "../types.ts";
import { type DispatchMedia } from "../lib/modalities.ts";
import type { DecisionItem, DecisionQuestion, DecisionResponse } from "../decisions/types.ts";

/** What a durable step does when its harness reports a quota/rate-limit wall. */
export type QuotaPolicy = "fail" | "wait" | "fallback";

export const QUOTA_POLICIES: readonly QuotaPolicy[] = ["fail", "wait", "fallback"];

/** Effort levels accepted across sdd harnesses (mirrors `EFFORT_LEVELS` in task-profiles). */
export type DaemonEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";

/** Stable failure category, mirrored from the core `ErrorCode` as plain strings. */
export type DaemonErrorCode =
  | "auth"
  | "quota"
  | "rate_limit"
  | "timeout"
  | "cancelled"
  | "invalid_model"
  | "contract_missing"
  | "spawn_error"
  | "transient"
  | "unknown";

// ── Quota pools ──────────────────────────────────────────────────────────────

/** One metered window of a pool, normalized from `UsageWindow`. */
export interface QuotaWindowState {
  name: string;
  /** Percent of the allowance consumed, 0-100. */
  usedPercent: number;
  /** Unix epoch MILLISECONDS the window resets, or null when unreported. */
  resetsAtMs: number | null;
}

/**
 * Point-in-time health of one harness's credit pool, as seen by the daemon.
 * `healthy: false` with `cooldownUntilMs` set means "wait until then";
 * `healthy: false` without it means "unavailable, reason says why".
 */
export interface QuotaPoolState {
  /** Routing metadata absent from older journal entries. Durations follow windows in order. */
  gate?: {
    plan: string | null;
    spendControlReached: boolean | null;
    windowMinutes: (number | null)[];
    /** Vendor bucket identity per window, in window order (null = none reported). */
    bucketIds?: (string | null)[];
    /** Bucket slot per window, in window order (null = none reported). */
    slots?: ("primary" | "secondary" | null)[];
    /** Window names the parser confirmed absent (`UsageSnapshot.confirmedAbsent`); absent = not asserted. */
    confirmedAbsent?: string[];
  };
  adapter: string;
  healthy: boolean;
  /** Remaining headroom 0..100 across the tightest window, or null when unquantifiable. */
  headroomPct: number | null;
  windows: QuotaWindowState[];
  /** Non-null when the harness reports a limit is currently exceeded. */
  limitReached: string | null;
  /** Epoch ms an active cooldown ends, or null when none is active. */
  cooldownUntilMs: number | null;
  /** Human reason (cooldown reason, probe error, or "ok"). */
  reason: string;
  /** Epoch ms the probe ran. */
  probedAtMs: number;
  /** Set when the limits probe itself failed or the adapter reports no limits. */
  error?: string;
}

/** A recorded cooldown, as returned after the executor persists it. */
export interface CooldownRecord {
  adapter: string;
  untilMs: number;
  reason: string;
}

export interface QuotaProbeRecord {
  adapter: string;
  /** Last limits probe result, or null before the first refresh. */
  snapshot: QuotaPoolState | null;
  /** Error the last probe reported (`snapshot.error`), or null when it read cleanly. */
  limitsError: string | null;
  /** Epoch ms of the last refresh, or null. */
  lastRefreshedAt: number | null;
  /** Configured poll interval, ms. */
  pollIntervalMs: number;
  /** Longest cooldown reported by the reader, or null. Kept apart from `snapshot`. */
  cooldown: CooldownRecord | null;
}

// ── Harness dispatch ────────────────────────────────────────────────────────

/** One fully-resolved harness invocation (adapter already chosen). */
export interface HarnessDispatchInput extends DispatchMedia {
  callerDepth?: number;
  account?: string;
  params?: Record<string, unknown>;
  idempotencyKey?: string;
  adapter: string;
  prompt: string;
  kind?: string;
  model?: string;
  effort?: DaemonEffort;
  cwd?: string;
  readOnly?: boolean;
  serviceTier?: string;
  timeoutMs?: number;
  maxCostUsd?: number;
  /** Ask the harness for a resumable session. */
  stateful?: boolean;
  sessionId?: string;
  /** Vendor session id to resume (same harness only). */
  resumeSessionId?: string;
}

/** Terminal outcome of one harness invocation. */
export interface HarnessDispatchOutput {
  poolKey?: string;
  explicitOnly?: boolean;
  account?: string;
  jobId: string;
  adapter: string;
  kind: string;
  status: "done" | "failed";
  summary: string;
  artifacts: string[];
  cacheHit?: boolean;
  artifactDigests?: Record<string, string>;
  usage?: UsageRecord;
  logPath: string;
  exitCode: number | null;
  errorCode?: DaemonErrorCode;
  vendorSessionId?: string;
  startedAtMs: number;
  finishedAtMs: number;
}

// ── Routing ─────────────────────────────────────────────────────────────────

/** Input to the router (a JSON-safe subset of the `gate` tool input). */
export interface RouteRequest {
  account?: string;
  /** Preferred adapter, or omitted / "auto" to route by profile. */
  adapter?: string;
  profile?: string;
  exclude?: string[];
  /** Interpret bare exclusions as ambient pools, keeping named siblings eligible. */
  excludePoolsOnly?: boolean;
  candidates?: string[];
  model?: string;
  kind?: string;
  allowMetered?: boolean;
  /** Also return up to N distinct healthy targets (`true` = every distinct healthy target). */
  panel?: number | true;
  refresh?: boolean;
}

/** A dispatch-ready target picked by the router. */
export interface RouteTarget {
  account?: string;
  adapter: string;
  model?: string;
  effort?: DaemonEffort;
  kind?: string;
  readOnly?: boolean;
  serviceTier?: string;
}

/** Router verdict. `allow: false` means no healthy target; `reason` says why. */
export interface RouteDecision {
  /** Terminal refusal independent of adapter quota or cooldown. */
  policyRefusal?: boolean;
  tier?: import("../lib/credit-policy.ts").BillingTier;
  account?: string;
  allow: boolean;
  profile: string;
  /** The adapter that was gated (preferred or first candidate). */
  adapter: string;
  /** Adapter to actually run (may differ from `adapter` on a shift). */
  recommendedAdapter?: string;
  recommendedAccount?: string;
  target?: RouteTarget;
  panel?: RouteTarget[];
  reason: string;
  headroomPct: number | null;
}

/** A route selection to commit to route history after a successful spawn. */
export interface RouteCommit {
  profile: string;
  target: RouteTarget;
  /** When the selection was committed (epoch ms). Defaults to the executor's clock. */
  atMs?: number;
}

/** JSON summary of one discovered harness. */
export interface AdapterSummary {
  name: string;
  kinds: string[];
  defaultKind?: string;
  binaryPresent: boolean;
  supportsLimits: boolean;
  supportsReadOnly?: boolean;
  supportsSessions?: boolean;
  effortLevels?: string[];
}

// ── Sessions ────────────────────────────────────────────────────────────────

/** One completed turn of a durable cross-harness session. */
export interface SessionTurn {
  account?: string;
  handedOffFrom?: string;
  /** 1-based turn index. */
  index: number;
  adapter: string;
  model?: string;
  prompt: string;
  status: "done" | "failed";
  summary: string;
  jobId: string;
  errorCode?: DaemonErrorCode;
  vendorSessionId?: string;
  startedAtMs: number;
  finishedAtMs: number;
}

/** Durable state of one session. */
export interface SessionState {
  status?: "active" | "waiting_quota" | "closed";
  profile?: string;
  target?: RouteTarget;
  sessionId: string;
  cwd?: string;
  /** Adapter that served the most recent successful turn. */
  currentAdapter?: string;
  currentAccount?: string;
  /** Resumable only on the same adapter and account. */
  vendorSessionId?: string;
  turns: SessionTurn[];
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ForkSeed {
  account?: string;
  targetSessionId?: string;
  turns: SessionTurn[];
  cwd?: string;
  profile?: string;
  adapter?: string;
  vendorSessionId?: string;
}

/** Request for the next turn of a session. */
export interface SessionTurnRequest {
  callerDepth?: number;
  /** Optional internal cap across all attempts in this turn. */
  turnBudget?: { remainingUsd?: number };
  account?: string;
  /** Takes precedence over quotaPolicy when both are supplied. */
  onQuota?: QuotaPolicy;
  allowHandoff?: boolean;
  prompt: string;
  /** Pin a harness; omitted = keep `currentAdapter`, else route by `profile`. */
  adapter?: string;
  profile?: string;
  model?: string;
  effort?: DaemonEffort;
  kind?: string;
  cwd?: string;
  readOnly?: boolean;
  timeoutMs?: number;
  quotaPolicy?: QuotaPolicy;
  /** Adapters to try, in order, under `quotaPolicy: "fallback"`. */
  fallback?: string[];
}

/** Outcome of one session turn. */
export interface SessionTurnResult {
  /** Settled across all attempts, including handoffs. */
  costUsd?: number;
  sessionId: string;
  turn: SessionTurn;
  /** True when this turn moved to a different harness and got a handoff transcript. */
  handoff: boolean;
  /** Adapters the turn left behind on quota, in order. */
  quotaShifts: string[];
  /** Total ms spent waiting on quota for this turn. */
  quotaWaitedMs: number;
}

// ── Ensemble ────────────────────────────────────────────────────────────────

export interface EnsembleInput {
  account?: string;
  prompt: string;
  /** Explicit reviewers (2+); omitted = route a healthy `profile` panel. */
  adapters?: string[];
  profile?: string;
  exclude?: string[];
  cwd?: string;
  /** Defaults to true, like the `ensemble` MCP tool. */
  readOnly?: boolean;
  effort?: DaemonEffort;
  timeoutMs?: number;
  quotaPolicy?: QuotaPolicy;
}

export interface EnsembleMemberResult {
  adapter: string;
  model?: string;
  output: HarnessDispatchOutput;
  /** Last `VERDICT:` line, when the reviewer emitted one. */
  verdict?: string;
  /** Adapters this member left behind on quota (fallback), in order. */
  quotaShifts?: string[];
  /** Total ms this member durably waited on quota. */
  quotaWaitedMs?: number;
}

/** A member that never produced a harness outcome (refused or failed to spawn). */
export interface EnsembleDispatchError {
  adapter: string;
  model?: string;
  error: string;
}

export interface EnsembleOutput {
  members: EnsembleMemberResult[];
  /** Members that could not run at all; the rest of the ensemble still completes. */
  dispatchErrors: EnsembleDispatchError[];
  /** One line per member: `adapter — status — verdict`. */
  summary: string;
}

// ── Config ──────────────────────────────────────────────────────────────────

export interface DaemonConfig {
  /** Bind address for the worker endpoint. Loopback by default — never 0.0.0.0. */
  host: string;
  /** Port the worker listens on. */
  workerPort: number;
  /** Quota re-probe interval while waiting, ms (3 min). */
  pollIntervalMs: number;
  /** Ceiling on one durable quota wait, ms (6 h). */
  maxQuotaWaitMs: number;
}

export const DEFAULT_DAEMON_CONFIG: Readonly<DaemonConfig> = Object.freeze({
  host: "127.0.0.1",
  workerPort: 9080,
  pollIntervalMs: 180_000,
  maxQuotaWaitMs: 21_600_000,
});

/**
 * Merge a partial config over the defaults. Pure. An `undefined` field keeps
 * its default; a non-positive / non-integer port or interval throws rather than
 * being coerced, and the host is never widened implicitly.
 */
export function resolveDaemonConfig(partial: Partial<DaemonConfig> = {}): DaemonConfig {
  const cfg: DaemonConfig = {
    host: partial.host ?? DEFAULT_DAEMON_CONFIG.host,
    workerPort: partial.workerPort ?? DEFAULT_DAEMON_CONFIG.workerPort,
    pollIntervalMs: partial.pollIntervalMs ?? DEFAULT_DAEMON_CONFIG.pollIntervalMs,
    maxQuotaWaitMs: partial.maxQuotaWaitMs ?? DEFAULT_DAEMON_CONFIG.maxQuotaWaitMs,
  };
  if (cfg.host.trim() === "") throw new TypeError("daemon config: host must be a non-empty string");
  if (!Number.isInteger(cfg.workerPort) || cfg.workerPort < 1 || cfg.workerPort > 65_535) {
    throw new RangeError(`daemon config: workerPort must be an integer port 1-65535, got ${cfg.workerPort}`);
  }
  for (const key of ["pollIntervalMs", "maxQuotaWaitMs"] as const) {
    const v = cfg[key];
    if (!Number.isInteger(v) || v < 1) throw new RangeError(`daemon config: ${key} must be a positive integer, got ${v}`);
  }
  return cfg;
}
