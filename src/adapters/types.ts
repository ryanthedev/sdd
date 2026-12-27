/**
 * The Adapter port — the single outbound-adapter boundary of the hexagon.
 *
 * A harness (codex, agy, agy-image) is an Adapter: pure data + pure functions,
 * no process spawning. The JobStore (Phase 2) owns spawning; it calls buildArgs
 * to get an argv array, spawns it without a shell, then calls parseResult on the
 * captured output. Keeping adapters free of I/O is what lets them be unit-tested
 * by feeding stdout/stderr/exitCode straight into parseResult.
 *
 * Dependency direction (Clean Architecture): this boundary imports the core
 * domain types inward. Nothing in the core imports this port.
 */
import type { AdapterModalities, AdapterResult, CostEstimate, ParamSchema, DispatchOpts, ModelInfo, UsageRecord, UsageSnapshot } from "../types.ts";

/**
 * Pure DATA describing how to read a harness's account limits. The adapter
 * declares the call; `src/lib/limits.ts` performs it. That split is what keeps
 * this port I/O-free: an adapter never spawns anything, so `readLimits` can be
 * asserted in a unit test by inspecting the literal.
 *
 * SECURITY: every field here is author-written code, never caller input, and
 * `limits.ts` spawns `[binary, ...args]` with `shell:false` and no prompt — so
 * unlike a dispatch argv there is no caller-controlled element at all.
 *
 * Supported transports:
 *   - `"app-server-jsonrpc"`: spawn the binary, exchange newline-delimited
 *     JSON-RPC over stdio (`initialize` -> `method` with null params).
 *   - `"cli-stdout"`: spawn the binary with fixed args and hand captured
 *     stdout text directly to `parseLimits` (e.g. `claude -p "/usage"`).
 */
export type LimitsProbe =
  | {
      transport: "app-server-jsonrpc";
      /** Binary to spawn, e.g. "codex". */
      binary: string;
      /** Fixed args placed after the binary, e.g. ["app-server"]. */
      args: string[];
      /** JSON-RPC method to call after initialize, e.g. "account/rateLimits/read". */
      method: string;
    }
  | {
      transport: "cli-stdout";
      /** Binary to spawn, e.g. "claude". */
      binary: string;
      /** Fixed args placed after the binary, e.g. ["-p", "/usage", "--no-session-persistence", "--output-format", "text"]. */
      args: string[];
    };

/**
 * Pure DATA describing how to list the models a harness supports. Executed by
 * `src/lib/models.ts` — never by the adapter itself — so adapters stay I/O-free
 * and `parseModels` stays fixture-testable.
 *
 * SECURITY: author-written literal only, never caller input; spawned with
 * `shell:false`.
 */
export type ModelsProbe =
  | {
      transport: "app-server-jsonrpc";
      binary: string;
      args: string[];
      method: string;
      params?: unknown;
    }
  | {
      transport: "cli-stdout";
      binary: string;
      args: string[];
    };

/**
 * ONE thing a harness can be asked to do — the triple that turns a prompt into
 * an argv, wraps it in an output contract, and validates what comes back.
 *
 * A capability is the unit the JobStore runs. Splitting it out from `Adapter`
 * is what lets one harness expose several contracts (agy reviews, generates
 * images, and fuses video frames; codex reviews and generates images) WITHOUT
 * the caller having to know which file implements which — previously that was
 * encoded as separate adapter names (`agy-image`, `agy-vision`), leaking an
 * internal taxonomy into the public dispatch surface.
 *
 * Marker validation stays exactly as strict as before: each capability owns its
 * own contract and parser, so "one output contract per unit" still holds. That
 * invariant lives here now instead of in the filename.
 */
/**
 * Execution context passed to `parseResult` by `JobStore`. Optional so pure
 * unit tests that call `parseResult(stdout, stderr, exitCode)` directly stay
 * simple, while production runs can verify exact requested paths and freshness
 * (rejecting stale pre-existing files from prior runs).
 */
export interface RunContext {
  cwd: string;
  opts: DispatchOpts;
  startedAtMs: number;
}

export interface Capability {
  paramSchema?: ParamSchema;
  /** Pure preflight estimate. No I/O or billable calls. Disables live probes. */
  estimateCost?(prompt: string, opts: DispatchOpts): CostEstimate;

  /**
   * Build the child-process argv for this work unit.
   *
   * MUST return a `string[]` (argv array), never a shell string. This is the
   * type-level guardrail against command injection: because the JobStore spawns
   * this array directly with no shell, a prompt containing shell metacharacters
   * is passed as literal argument text and can never be evaluated.
   */
  buildArgs(prompt: string, opts: DispatchOpts): string[];

  /**
   * Wrap the caller's prompt with this capability's output-contract markers so
   * the harness is instructed to emit a parseable, validatable response.
   */
  injectContract(prompt: string): string;

  /**
   * Turn a finished child's output into a structured AdapterResult. Extracts and
   * VALIDATES the contract markers: a missing marker yields `status: "failed"`
   * regardless of exitCode (the backstop for a harness that exits 0 but never
   * actually did the work).
   */
  parseResult(stdout: string, stderr: string, exitCode: number, ctx?: RunContext): AdapterResult;

  /**
   * OPTIONAL pure extraction of what the job spent. Separate from `parseResult`
   * so it runs on EVERY settle (done, failed, signal-killed, cancelled) and can
   * never change the terminal status. Return null when nothing was reported;
   * the JobStore treats a throw as null.
   */
  parseUsage?(stdout: string, stderr: string, ctx?: RunContext): UsageRecord | null;

  /**
   * OPTIONAL pure note for a job that was timed out, cancelled or killed, where
   * `parseResult` never runs: what the caller needs to recover work already paid
   * for, such as a provider's request id. JobStore appends it to the summary; it
   * never changes the status. Undefined = nothing to recover; a throw counts as that.
   */
  terminatedNote?(stdout: string): string | undefined;

  /**
   * OPTIONAL input media this capability actually consumes (`opts.images` /
   * `audio` / `video`). Absent flag = unsupported. Declared per capability, not
   * just per harness, because kinds of one harness differ: agy's default kind
   * reads attached media, its `image` kind generates a picture and ignores
   * attachments. `dispatch` validates requested media against the RESOLVED
   * capability, so a kind that would drop an attachment is refused instead of
   * succeeding without processing it. A flat adapter's module-level
   * `modalities` is threaded onto its single default capability by discovery.
   */
  modalities?: AdapterModalities;
}

/**
 * A capability bound to the harness that runs it — the only shape the JobStore
 * ever sees. Keeping this narrower than `Adapter` means the spawning layer has
 * no notion of capability selection at all: resolution happens once, at the
 * tool boundary, and the dangerous component keeps receiving exactly what it
 * always received.
 */
export interface WorkUnit extends Capability {
  /** Harness name, for job records and error messages. */
  name: string;
  /** Capability kind this unit was resolved from; recorded on the job and ledger. */
  kind?: string;
  /**
   * Optional list of additional env var names/prefixes (trailing `*`) this
   * harness needs beyond the safe base environment. When declared, JobStore
   * filters child env to base + allowlist instead of forwarding all of process.env.
   */
  envAllowlist?: readonly string[];
}

/** Capability key used when an adapter exposes a single, unnamed capability. */
export const DEFAULT_KIND = "default";

export interface Adapter {
  /** Unique adapter name — also the on-disk filename stem and the dispatch key. */
  name: string;

  /**
   * CLI binary name to probe on PATH for `list_adapters`' binaryPresent check,
   * when it differs from `name` (e.g. the "mistral" adapter's binary is `vibe`).
   * Optional — defaults to `name` when omitted. This is ONLY the presence probe;
   * it does not affect dispatch, where `buildArgs` still controls argv[0].
   */
  binary?: string;

  /**
   * Live-probe policy for the `check_adapter` health tool. Omit (the default) to
   * let `check_adapter` run a generic liveness probe — a trivial work unit through
   * the normal dispatch path whose contract marker, when it comes back, proves the
   * harness actually ran and is authenticated. Set `false` to opt OUT of automatic
   * probing for adapters where a probe would incur real cost or side effects
   * (agy-image bills a real image generation and needs an output path a health
   * check can't supply) — `check_adapter` then reports binary presence only.
   */
  probeable?: boolean;

  /**
   * Everything this harness can be asked to do, keyed by `kind` — the value a
   * caller passes to `dispatch`. A harness that does one thing exposes a single
   * `DEFAULT_KIND` entry (discovery builds that automatically from a module
   * that exports `buildArgs`/`injectContract`/`parseResult` flat, so simple
   * adapters stay one-file-drop-in with no extra ceremony).
   */
  capabilities: Record<string, Capability>;

  /**
   * Which `kind` to run when the caller doesn't name one. Optional: with a
   * single capability that one is the default, so this only matters for a
   * multi-capability harness.
   */
  defaultKind?: string;

  /**
   * OPTIONAL account-limits capability, declared as pure data (see LimitsProbe).
   * Present only on harnesses whose CLI can report quota without running a work
   * unit. Omit it and the adapter simply reports no usage — `usage` skips it and
   * `check_adapter` returns exactly what it always did.
   *
   * `readLimits` and `parseLimits` are a PAIR: declaring one without the other is
   * a malformed adapter and discovery rejects the file (a probe with no parser
   * could only ever produce an unusable raw blob).
   */
  readLimits?: LimitsProbe;

  /**
   * Map this harness's own limits payload into the normalized UsageSnapshot.
   * PURE — it receives the already-fetched JSON-RPC `result` and returns a
   * snapshot, so a vendor payload shape can be regression-tested from a fixture
   * with no process and no network.
   *
   * MUST tolerate a payload that does not match expectations (fields absent,
   * null, or the wrong type) by omitting them, never by throwing: a harness that
   * changes its schema should degrade to a thinner snapshot, not break `usage`.
   * `adapter` and `fetchedAt` are stamped by limits.ts, not by this function.
   */
  parseLimits?(raw: unknown): Omit<UsageSnapshot, "adapter" | "fetchedAt">;

  /** Exact `opts.effort` values this adapter accepts, surfaced by `list_adapters`. */
  effortLevels?: readonly string[];

  /** Whether this adapter enforces `opts.readOnly: true` natively (plan / read-only sandbox). */
  supportsReadOnly?: boolean;

  /** What readOnly still allows, surfaced by `list_adapters` as `readOnly (<note>)`. */
  readOnlyNote?: string;

  /** Optional static model list for harnesses whose CLI has no `models` probe (e.g. claude aliases). */
  models?: readonly ModelInfo[];

  /**
   * Optional env var names/prefixes (trailing `*`) this harness requires beyond
   * the safe base environment. Forwarded onto the resolved WorkUnit so JobStore
   * never leaks unrelated credentials to permissive harnesses.
   */
  envAllowlist?: readonly string[];

  /**
   * Optional live model-discovery probe, paired with `parseModels` (all-or-nothing,
   * mirroring `readLimits`/`parseLimits`). Executed by `src/lib/models.ts`.
   */
  readModels?: ModelsProbe;

  /** Pure normalizer for the raw output of `readModels` into `ModelInfo[]`. */
  parseModels?(raw: unknown): ModelInfo[];

  /**
   * Input media kinds this harness accepts across its capabilities, surfaced by
   * `list_adapters`. Advisory only: `dispatch` checks the resolved capability's
   * own `modalities`. Absent flag = unsupported.
   */
  modalities?: AdapterModalities;

  /**
   * True when this harness can honor the session opts (`stateful`,
   * `sessionId`, `resumeSessionId`, `forkSession`). Absent = stateless.
   */
  supportsSessions?: boolean;
}

/**
 * What an adapter FILE exports, for the compile-time `_check` proof each one
 * carries. Two accepted shapes, both normalized into `Adapter` by discovery:
 *
 *   - FLAT — export `buildArgs`/`injectContract`/`parseResult` at module level.
 *     The one-thing-one-harness case (grok, kimi, qwen, yt-dlp, …). Discovery
 *     wraps them as a single `DEFAULT_KIND` capability, so a simple adapter is
 *     still a single file with no extra ceremony.
 *   - MULTI — export a `capabilities` record. For a harness that genuinely does
 *     more than one thing under one binary (agy, codex).
 *
 * Both are valid; neither is preferred. Adding a second capability to a flat
 * adapter is a local edit to that file, not a migration.
 */
export interface FlatAdapterModule extends Capability {
  name: string;
  binary?: string;
  probeable?: boolean;
  readLimits?: LimitsProbe;
  parseLimits?(raw: unknown): Omit<UsageSnapshot, "adapter" | "fetchedAt">;
  effortLevels?: readonly string[];
  supportsReadOnly?: boolean;
  readOnlyNote?: string;
  models?: readonly ModelInfo[];
  envAllowlist?: readonly string[];
  readModels?: ModelsProbe;
  parseModels?(raw: unknown): ModelInfo[];
  modalities?: AdapterModalities;
  supportsSessions?: boolean;
}

export interface MultiAdapterModule {
  name: string;
  capabilities: Record<string, Capability>;
  defaultKind?: string;
  binary?: string;
  probeable?: boolean;
  readLimits?: LimitsProbe;
  parseLimits?(raw: unknown): Omit<UsageSnapshot, "adapter" | "fetchedAt">;
  effortLevels?: readonly string[];
  supportsReadOnly?: boolean;
  readOnlyNote?: string;
  models?: readonly ModelInfo[];
  envAllowlist?: readonly string[];
  readModels?: ModelsProbe;
  parseModels?(raw: unknown): ModelInfo[];
  modalities?: AdapterModalities;
  supportsSessions?: boolean;
}

export type AdapterModule = FlatAdapterModule | MultiAdapterModule;

/**
 * Resolve `adapter` + an optional caller-supplied `kind` into the single
 * WorkUnit the JobStore will run. Returns a plain error string rather than
 * throwing, because "you asked for a kind this harness doesn't have" is a
 * routine caller mistake that deserves a listing of the real options, not a
 * stack trace.
 *
 * Resolution order:
 *   1. an explicit `kind` — must exist, no silent fallback to the default. A
 *      typo'd kind quietly running the review contract instead of generating
 *      an image is exactly the class of failure this port exists to prevent.
 *   2. no kind, exactly one capability — that one.
 *   3. no kind, `defaultKind` declared — that one.
 *   4. otherwise — ambiguous; make the caller choose.
 */
export function resolveWorkUnit(adapter: Adapter, kind?: string): WorkUnit | { error: string } {
  const kinds = Object.keys(adapter.capabilities);
  const listing = kinds.length > 0 ? kinds.join(", ") : "(none)";

  if (kind !== undefined) {
    const chosen = adapter.capabilities[kind];
    if (!chosen) {
      return { error: `adapter "${adapter.name}" has no kind "${kind}" — available: ${listing}` };
    }
    return { name: adapter.name, ...chosen, kind, envAllowlist: adapter.envAllowlist };
  }

  if (kinds.length === 1) {
    const only = adapter.capabilities[kinds[0]!]!;
    return { name: adapter.name, ...only, kind: kinds[0]!, envAllowlist: adapter.envAllowlist };
  }

  const fallback = adapter.defaultKind !== undefined ? adapter.capabilities[adapter.defaultKind] : undefined;
  if (fallback) return { name: adapter.name, ...fallback, kind: adapter.defaultKind!, envAllowlist: adapter.envAllowlist };

  return { error: `adapter "${adapter.name}" needs an explicit kind — available: ${listing}` };
}
