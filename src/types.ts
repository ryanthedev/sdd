/**
 * Core domain types for SDD — the inner layer of the ports-and-adapters design.
 *
 * Clean Architecture dependency rule: these types import nothing from the
 * adapters boundary or from any infrastructure (spawn, MCP SDK, filesystem).
 * The Adapter port (src/adapters/types.ts) and the JobStore (Phase 2) depend
 * inward on these; nothing here depends outward.
 */

/**
 * Lifecycle state of a dispatched job. A job is `running` until its child
 * process exits AND the adapter's parseResult has classified the output;
 * `done` and `failed` are terminal. `failed` reflects the exit code OR a
 * failed contract-marker validation (the exit-0 silent-misparse backstop) —
 * it is never inferred from pid-liveness alone.
 */
export type JobState = "running" | "done" | "failed";

/**
 * Structured result an adapter produces from a finished child process. This is
 * what a caller ultimately collects instead of a raw stdout blob: a normalized
 * status, a human summary, any produced artifact paths, and the raw text kept
 * for debugging.
 */
/** Stable machine-readable failure category attached to failed AdapterResults. */
export const ERROR_CODES = [
  "auth", "quota", "rate_limit", "timeout", "cancelled", "invalid_model",
  "contract_missing", "spawn_error", "transient", "unknown",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * The caller asked for something the adapter cannot do. An `estimateCost` that
 * throws this still refuses the job, but as `invalid_params`, not as a budget problem.
 */
export class InvalidParamsError extends TypeError {
  readonly code = "invalid_params";
}

export interface AdapterResult {
  status: "done" | "failed";
  summary: string;
  artifacts: string[];
  /** True only for a replay with verified artifacts. */
  cacheHit?: boolean;
  /** Canonical absolute artifact path to sha256:<64 hex digits>. */
  artifactDigests?: Record<string, string>;
  raw: string;
  /**
   * Unwrapped model response text when `raw` is a structured CLI envelope or
   * JSONL stream. Used by `outputSchema` validation; absent when `raw` is
   * already plain model text.
   */
  text?: string;
  errorCode?: ErrorCode;
  /** Parsed & validated JSON payload when `opts.outputSchema` was requested. */
  structuredOutput?: unknown;
  /**
   * The harness's own conversation/session id, when the harness reports one
   * and the adapter can parse it. Absent for stateless harnesses.
   */
  vendorSessionId?: string;
}

/**
 * Input media kinds a harness can accept alongside its text prompt. Every flag
 * is optional.
 */
export interface AdapterModalities {
  image?: boolean;
  pdf?: boolean;
  audio?: boolean;
  video?: boolean;
}

/** JSON Schema subset supported by validateJsonSchema. */
export type ParamSchema = Record<string, unknown>;

export interface CostEstimate {
  costUsd: number;
}

/**
 * Options threaded from a dispatch call down into an adapter's buildArgs. The
 * base fields are common to every adapter; the open index signature lets each
 * adapter read its own adapter-specific keys (model, effort, …) without this
 * core type having to know about them.
 */
export interface DispatchOpts {
  account?: string;
  noServer?: boolean;
  maxCostUsd?: number;
  /** Adapter inputs stay nested and cannot override dispatch controls. */
  params?: Record<string, unknown>;
  /** Nesting depth forwarded by a caller across a process boundary. */
  callerDepth?: number;
  /** Store-local retry key for a single dispatch request. */
  idempotencyKey?: string;
  /** Only the durable HTTP route can reserve this key before submission. */
  durableKey?: string;
  cwd?: string;
  timeoutMs?: number;
  serviceTier?: string;
  isolation?: "worktree";
  outputSchema?: Record<string, unknown>;
  /** Input image file paths; validated by `resolveMediaPaths` before spawn. */
  images?: string[];
  /** Input audio file paths; validated by `resolveMediaPaths` before spawn. */
  audio?: string[];
  /** Input video file paths; validated by `resolveMediaPaths` before spawn. */
  video?: string[];
  /** Request a stateful session. Absent = stateless (today's behavior). */
  stateful?: boolean;
  /** Session id for this dispatch. */
  sessionId?: string;
  /** Session id to resume. */
  resumeSessionId?: string;
  /** Fork the resumed session instead of continuing it. */
  forkSession?: boolean;
  [k: string]: unknown;
}

/**
 * One model advertised by a harness — either discovered live (`codex app-server`
 * `model/list`, `agy models`, `grok models`) or declared statically (`claude`
 * CLI aliases). Only `id` is required; richer metadata is optional so every
 * harness maps cleanly into one shape.
 */
export interface ModelInfo {
  id: string;
  displayName?: string;
  description?: string;
  isDefault?: boolean;
  effortLevels?: string[];
  defaultEffort?: string;
  serviceTiers?: string[];
}

/**
 * Point-in-time list of models reported by one adapter.
 */
export interface ModelsSnapshot {
  adapter: string;
  models: ModelInfo[];
  source: "live" | "static";
  fetchedAt: number;
}

/**
 * One metered quota window reported by a harness's account (e.g. codex's
 * rolling 7-day `codex` bucket). `usedPercent` is the only field a harness is
 * required to know; window length and reset time are nullable because not every
 * backend reports them, and a missing value must read as "unknown" rather than
 * as zero.
 */
export interface UsageWindow {
  /** Bucket label — the harness's own limit id/name, e.g. "codex". */
  name: string;
  /** Percent of the window's allowance consumed, 0-100. */
  usedPercent: number;
  /** Window length in minutes, or null when the harness doesn't report one. */
  windowMinutes: number | null;
  /** Unix epoch SECONDS at which the window resets, or null when unreported. */
  resetsAt: number | null;
  /**
   * Stable vendor bucket identity (e.g. codex's `limitId` / map key), distinct
   * from the display `name`. Absent when the harness has no bucket concept.
   */
  bucketId?: string;
  /** Which slot of its bucket this window came from, when the harness reports slots. */
  slot?: "primary" | "secondary";
}

/**
 * Where a window's capacity figure came from. `vendor` = reported by the
 * harness; `documented` = the published plan catalog; `configured` = the
 * account's own accounts.json entry; `estimated` = derived; `unknown` = no
 * credible figure (never a fabricated number).
 */
export type CapacitySource = "vendor" | "documented" | "configured" | "estimated" | "unknown";

/** A window's total allowance in some vendor-relative unit (e.g. Claude Pro-equivalents). */
export interface WindowCapacity {
  units: number;
  unit: string;
  source: CapacitySource;
}

/**
 * One quota window of one account, normalized for capacity-aware routing.
 * Unit fields are null whenever `capacity` is null — an unknown capacity is
 * never reported as 0 units.
 */
export interface QuotaConstraint {
  /** Unique per account, e.g. `weekly`, `codex:primary`. */
  id: string;
  /** Vendor bucket the window belongs to. */
  bucket: string;
  period: "5h" | "weekly" | "rolling" | "other";
  /** Percent consumed, 0-100. */
  usedPct: number;
  /** Percent at which this window is treated as exhausted (hard stop H). */
  stopPct: number;
  /** Epoch ms of the next reset, or null when unreported. */
  resetsAt: number | null;
  capacity: WindowCapacity | null;
  /** C * (100 - U) / 100. */
  remainingUnits: number | null;
  /** C * max(0, (min(H, 100 - reserve) - U) / 100). */
  usableUnits: number | null;
  /** Bounded weekly pacing surplus that will expire unused at reset; null when not credible. */
  expiringUnits: number | null;
}

/** Capacity-aware view of one account's quota. */
export interface AccountQuota {
  planTier: string | null;
  planSource: "vendor" | "configured" | "unknown";
  constraints: QuotaConstraint[];
  /** Id of the account's primary (headline) constraint. */
  primaryConstraint: string | null;
  /** Id of the constraint with the least slack. */
  limitingConstraint: string | null;
  /** min over constraints of (H - U) / H, or null with no constraints. */
  minimumSlack: number | null;
  observedAtMs: number | null;
}

/**
 * A normalized point-in-time read of one harness's account limits — the shape
 * `usage` and `check_adapter` return, identical across harnesses so a caller
 * never has to learn a per-vendor payload. Each harness's own payload is mapped
 * into this by its adapter's pure `parseLimits`.
 *
 * This is a SNAPSHOT, not a subscription: `fetchedAt` is when it was read, and
 * a cached snapshot may be up to the cache TTL stale.
 */
export interface UsageSnapshot {
  account?: string;
  /** Adapter the snapshot was read for. */
  adapter: string;
  /** Plan tier as the harness names it (e.g. "plus"), or null if unreported. */
  plan: string | null;
  /** Every metered window the harness reports. May be empty. */
  windows: UsageWindow[];
  /** Pay-as-you-go credit state, when the harness has such a concept. */
  credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null;
  /** Non-null when the harness reports a limit is CURRENTLY exceeded. */
  limitReached: string | null;
  /**
   * A per-user SPEND-CONTROL ceiling, distinct from the metered windows above —
   * null when the harness reports none (the common case on personal plans;
   * codex populates it on team/business accounts). `remainingPercent` is
   * percent REMAINING, not consumed — the inverse of `UsageWindow.usedPercent`,
   * deliberately kept in the vendor's own orientation so a reader can check it
   * against the raw payload without a mental flip.
   *
   * Like `limitReached`, this is COLLAPSED across buckets: the harness reports
   * it per bucket, and the first bucket reporting one wins. A caller needing
   * per-bucket spend controls will not get them from this shape.
   */
  individualLimit: {
    limit: string | null;
    remainingPercent: number | null;
    resetsAt: number | null;
    used: string | null;
  } | null;
  /**
   * True when a spend-control ceiling (not a rate-limit window) is currently
   * hit; null when the harness doesn't report the distinction. Collapsed across
   * buckets exactly like `limitReached`.
   */
  spendControlReached: boolean | null;
  /**
   * Window names the parser CONFIRMED absent from a report it fully understood
   * (claude: `["weekly-fable"]` when the plan lists no Fable meter). Absent
   * means "not asserted", never "everything is there": an unread, partly
   * parsed or renamed report asserts nothing, and a reader must treat a window
   * that is neither present nor listed here as unknown.
   */
  confirmedAbsent?: string[];
  /**
   * Redeemable quota-reset grants — the thing behind codex's "You have 3 usage
   * limit resets available. Run /usage to use one." Null when the harness has
   * no such concept. This was silently dropped from the payload until
   * 2026-07-21 even though the fixture that tested `parseLimits` already
   * contained it.
   *
   * `availableCount` is the harness's own count of redeemable resets;
   * `entries` carries the per-grant detail when reported. An empty `entries`
   * with a non-zero `availableCount` is normal and must NOT be read as zero —
   * report the count.
   */
  resetCredits: {
    availableCount: number | null;
    entries: Array<{
      id: string | null;
      status: string | null;
      title: string | null;
      expiresAt: string | null;
    }>;
  } | null;
  /** Unix epoch MILLISECONDS when this snapshot was read. */
  fetchedAt: number;
}

/**
 * A dispatched work unit tracked by the JobStore (Phase 2). Identifies the
 * adapter that ran it, where it ran (cwd), its lifecycle state, and the path to
 * its per-job log. `exitCode` and `result` are populated once the child exits.
 */
export interface Job {
  /** Set only by JobStore, independently of adapter-reported error codes. */
  termination?: "cancelled" | "timeout" | "interrupted";
  account?: string;
  id: string;
  adapter: string;
  cwd: string;
  state: JobState;
  logPath: string;
  createdAt: number;
  /** Capability kind that ran ("default", "image", ...), resolved at dispatch. */
  kind: string;
  /** Unix epoch ms at which the job turned terminal. */
  finishedAt?: number;
  exitCode?: number;
  usage?: UsageRecord;
  result?: AdapterResult;
}

/**
 * What one job spent, as reported by an adapter's pure `parseUsage` (contract:
 * docs/usage-contract.md §1). `null` numbers mean UNKNOWN — never 0 — and a null
 * `costUsd` must never be rendered or summed as $0.
 */
export interface UsageRecord {
  model: string | null;
  calls: number;
  items: number | null;
  ok: number | null;
  failed: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  /** Calls priced at the flat fail-closed charge (already inside `costUsd`); absent/0 = none. */
  unknownCalls?: number;
  /** False only when `costUsd` is the amount the provider itself reported; otherwise an estimate or unknown. */
  costIsEstimate: boolean;
}
