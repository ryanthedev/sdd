/**
 * JobBackend — the explicit seam between the six job tools (dispatch, status,
 * result, wait, cancel, list_jobs) and the place jobs actually live.
 *
 * Two planes, discriminated by `plane`:
 *
 * - `LocalJobBackend` wraps the in-process `JobStore`. It is the default every
 *   `createRuntime()` builds and the ONLY backend the daemon's `/v1/*` HTTP
 *   handlers use (`withLocalJobBackend`), so an HTTP request can never be
 *   forwarded back to HTTP — self-recursion is structurally impossible.
 * - `DaemonJobBackend` wraps an `SddHttpClient` and forwards every job call to
 *   the daemon's `/v1/*` API. It is wired only by `src/register.ts`, and only
 *   when `SDD_JOB_PLANE=daemon` is set explicitly; nothing probes for a daemon.
 *
 * A dispatch request, once sent to the daemon, is never retried in-process and
 * never falls back to the local plane: a job's id belongs to exactly one plane,
 * and a transport failure after sending is reported as
 * `dispatch_outcome_unknown` (the daemon may already be running the job).
 *
 * This module imports the HTTP client by TYPE only; the client is injected, so
 * loading it never evaluates `http-client.ts` (whose default URL is resolved
 * from the environment at module load).
 */
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { DispatchResponse, JobWaitResponse, JobsResponse, SddHttpClient } from "../daemon/http-client.ts";
import type { DispatchRequest, JobReport } from "../daemon/http-api.ts";
import type { WorkUnit } from "../adapters/types.ts";
import { parseDepth, type JobStore, type WaitResult } from "../lib/jobs.ts";
import { resolveContainedPath } from "../lib/path-barricade.ts";
import { ERROR_CODES, type AdapterResult, type DispatchOpts, type ErrorCode, type Job, type JobState } from "../types.ts";
import type { DispatchInput } from "./dispatch.ts";
import type { EnsembleInput } from "./ensemble.ts";
import type { Runtime } from "./runtime.ts";
import { err, ok, type ToolResult } from "./shared.ts";

export type JobPlane = "local" | "daemon";
export type WaitMode = "all" | "any";

/** One `list_jobs` row — the exact shape the tool (and `GET /v1/jobs`) reports. */
export interface JobListRow {
  jobId: string;
  adapter: string;
  account?: string;
  kind: string;
  state: JobState;
  cwd: string;
  logPath: string;
  createdAt: number;
  durationMs: number;
  exitCode?: number;
  errorCode?: ErrorCode;
  summary?: string;
}

/** One terminal job inside a `wait` reply (no raw output). */
export interface JobWaitEntry {
  jobId: string;
  adapter: string;
  account?: string;
  kind: string;
  status: JobState;
  summary: string;
  artifacts: string[];
  logPath: string;
  errorCode?: ErrorCode;
}

export interface JobWaitOutcome extends WaitResult {
  results: JobWaitEntry[];
}

/** Caller-identity fields a dispatch carries besides the tool args. */
export type DispatchIdentity = Pick<DispatchOpts, "callerDepth" | "idempotencyKey">;

/** The read/wait/cancel operations both planes answer identically. */
export interface JobQueries {
  readonly plane: JobPlane;
  get(jobId: string): Promise<Job | undefined>;
  list(state?: JobState): Promise<JobListRow[]>;
  wait(jobIds: string[], timeoutMs: number | undefined, mode: WaitMode, signal?: AbortSignal): Promise<JobWaitOutcome>;
  /** false for an unknown or already-terminal job — never throws for those. */
  cancel(jobId: string): Promise<boolean>;
}

/** In-process plane: the dispatch tool routes locally, then `spawn`s the resolved unit. */
export interface LocalJobPlane extends JobQueries {
  readonly plane: "local";
  spawn(unit: WorkUnit, prompt: string, opts: DispatchOpts, binding?: import("../lib/jobs.ts").DispatchBinding): string;
}

/** Daemon plane: the raw dispatch args are forwarded; routing happens in the daemon. */
export interface DaemonJobPlane extends JobQueries {
  readonly plane: "daemon";
  dispatch(args: DispatchInput, identity?: DispatchIdentity): Promise<ToolResult>;
  ensemble?(args: EnsembleInput): Promise<ToolResult>;
}

export type JobBackend = LocalJobPlane | DaemonJobPlane;

/**
 * A job-plane failure with a stable code (`daemon_unavailable`, `unknown_job`,
 * `invalid_daemon_response`, or the daemon's own error code). The tools turn it
 * into an `err()` result; the local plane never throws one.
 */
export class JobBackendError extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = "JobBackendError";
  }
}

/** Map a JobBackendError onto a tool error; anything else is rethrown (register.ts backstops it). */
export function backendErrorResult(e: unknown): ToolResult {
  if (e instanceof JobBackendError) return err(e.message, { ...e.details, code: e.code });
  throw e;
}

// ── Local plane ─────────────────────────────────────────────────────────────

const SUMMARY_ROW_MAX = 200;

export function listRow(j: Job, now: number): JobListRow {
  return {
    jobId: j.id,
    adapter: j.adapter,
    ...(j.account && { account: j.account }),
    kind: j.kind,
    state: j.state,
    cwd: j.cwd,
    logPath: j.logPath,
    createdAt: j.createdAt,
    durationMs: Math.max(0, (j.finishedAt ?? now) - j.createdAt),
    ...(j.exitCode !== undefined ? { exitCode: j.exitCode } : {}),
    ...(j.result?.errorCode ? { errorCode: j.result.errorCode } : {}),
    ...(j.result?.summary ? { summary: j.result.summary.replace(/\s+/g, " ").slice(0, SUMMARY_ROW_MAX) } : {}),
  };
}

export class LocalJobBackend implements LocalJobPlane {
  readonly plane = "local" as const;
  constructor(readonly jobStore: JobStore) {}

  spawn(unit: WorkUnit, prompt: string, opts: DispatchOpts, binding?: import("../lib/jobs.ts").DispatchBinding): string {
    return this.jobStore.dispatch(unit, prompt, opts, binding);
  }

  async get(jobId: string): Promise<Job | undefined> {
    return this.jobStore.get(jobId);
  }

  async list(state?: JobState): Promise<JobListRow[]> {
    const now = Date.now();
    return this.jobStore.list(state).map((j) => listRow(j, now));
  }

  async wait(jobIds: string[], timeoutMs: number | undefined, mode: WaitMode, signal?: AbortSignal): Promise<JobWaitOutcome> {
    const result = await this.jobStore.wait(jobIds, timeoutMs, mode, signal);
    const results = result.done.flatMap((jobId): JobWaitEntry[] => {
      const job = this.jobStore.get(jobId);
      if (!job) return [];
      return [
        {
          jobId,
          adapter: job.adapter,
          ...(job.account && { account: job.account }),
          kind: job.kind,
          status: job.result?.status ?? job.state,
          summary: job.result?.summary ?? "",
          artifacts: job.result?.artifacts ?? [],
          logPath: job.logPath,
          ...(job.result?.errorCode ? { errorCode: job.result.errorCode } : {}),
        },
      ];
    });
    return { ...result, results };
  }

  cancel(jobId: string): Promise<boolean> {
    return this.jobStore.cancel(jobId);
  }
}

/** The runtime's job plane; a Runtime without one (hand-built in tests) is local. */
export function jobBackendOf(rt: Runtime): JobBackend {
  return rt.jobBackend ?? new LocalJobBackend(rt.jobStore);
}

/**
 * A copy of `rt` pinned to the in-process plane, whatever `rt.jobBackend` is.
 * The daemon's HTTP handlers run every tool over this, so a request the daemon
 * received is always executed by the daemon's own JobStore.
 */
export function withLocalJobBackend(rt: Runtime): Runtime {
  return { ...rt, jobBackend: new LocalJobBackend(rt.jobStore) };
}

// ── Plane selection (register.ts) ───────────────────────────────────────────

/** `SDD_JOB_PLANE`: unset/empty or `local` → local, `daemon` → daemon. Anything else is refused, never guessed. */
export function resolveJobPlane(raw: string | undefined): JobPlane {
  if (raw === undefined || raw === "" || raw === "local") return "local";
  if (raw === "daemon") return "daemon";
  throw new Error(`invalid SDD_JOB_PLANE "${raw.slice(0, 64)}" — expected "local" or "daemon"`);
}

// ── Daemon plane ────────────────────────────────────────────────────────────

/** POST /v1/jobs/wait refuses timeoutMs above this; JobStore clamps to the same value, so clamping here keeps parity. */
const MAX_DAEMON_WAIT_MS = 600_000;

const JOB_STATES: readonly JobState[] = ["running", "done", "failed"];
const RESULT_STATUSES: readonly AdapterResult["status"][] = ["done", "failed"];

function isJobState(v: unknown): v is JobState {
  return JOB_STATES.some((s) => s === v);
}
function isResultStatus(v: unknown): v is AdapterResult["status"] {
  return RESULT_STATUSES.some((s) => s === v);
}
function isErrorCode(v: unknown): v is ErrorCode {
  return ERROR_CODES.some((c) => c === v);
}

function invalidResponse(what: string): JobBackendError {
  return new JobBackendError("invalid_daemon_response", `daemon returned an invalid ${what}`);
}

function narrowState(v: unknown, what: string): JobState {
  if (!isJobState(v)) throw invalidResponse(`${what} state`);
  return v;
}

function narrowErrorCode(v: unknown, what: string): ErrorCode | undefined {
  if (v === undefined) return undefined;
  if (!isErrorCode(v)) throw invalidResponse(`${what} errorCode`);
  return v;
}

/** JobReport (HTTP) → Job (domain), validating every string-typed enum. */
export function jobFromReport(r: JobReport): Job {
  const state = narrowState(r.state, "job");
  let result: AdapterResult | undefined;
  if (r.result !== undefined) {
    if (!isResultStatus(r.result.status)) throw invalidResponse("job result status");
    const errorCode = narrowErrorCode(r.result.errorCode, "job result");
    result = {
      status: r.result.status,
      summary: r.result.summary,
      artifacts: [...r.result.artifacts],
      ...(r.result.cacheHit !== undefined ? { cacheHit: r.result.cacheHit } : {}),
      ...(r.result.artifactDigests !== undefined ? { artifactDigests: r.result.artifactDigests } : {}),
      raw: r.result.raw,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(r.result.structuredOutput !== undefined ? { structuredOutput: r.result.structuredOutput } : {}),
    };
  }
  return {
    id: r.jobId,
    adapter: r.adapter,
    ...(r.account && { account: r.account }),
    kind: r.kind,
    cwd: r.cwd,
    state,
    logPath: r.logPath,
    createdAt: r.createdAt,
    ...(r.finishedAt !== undefined ? { finishedAt: r.finishedAt } : {}),
    ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
    ...(r.usage !== undefined ? { usage: r.usage } : {}),
    ...(result !== undefined ? { result } : {}),
  };
}

function rowFromResponse(r: JobsResponse["jobs"][number]): JobListRow {
  const errorCode = narrowErrorCode(r.errorCode, "job row");
  return {
    jobId: r.jobId,
    adapter: r.adapter,
    ...(r.account && { account: r.account }),
    kind: r.kind,
    state: narrowState(r.state, "job row"),
    cwd: r.cwd,
    logPath: r.logPath,
    createdAt: r.createdAt,
    durationMs: r.durationMs,
    ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(r.summary !== undefined ? { summary: r.summary } : {}),
  };
}

function entryFromResponse(r: JobWaitResponse["results"][number]): JobWaitEntry {
  const errorCode = narrowErrorCode(r.errorCode, "wait result");
  return {
    jobId: r.jobId,
    adapter: r.adapter,
    ...(r.account && { account: r.account }),
    kind: r.kind,
    status: narrowState(r.status, "wait result"),
    summary: r.summary,
    artifacts: [...r.artifacts],
    logPath: r.logPath,
    ...(errorCode !== undefined ? { errorCode } : {}),
  };
}

/** The daemon answered with an HTTP error body (SddHttpError, matched structurally: the class is never imported). */
interface HttpFailure {
  status: number;
  code: string;
  message: string;
  details: Record<string, unknown>;
}

function httpFailure(e: unknown): HttpFailure | undefined {
  if (!(e instanceof Error) || e.name !== "SddHttpError") return undefined;
  if (!("status" in e) || typeof e.status !== "number") return undefined;
  if (!("code" in e) || typeof e.code !== "string") return undefined;
  let details: Record<string, unknown> = {};
  if ("body" in e && typeof e.body === "object" && e.body !== null && "details" in e.body) {
    const d = e.body.details;
    if (typeof d === "object" && d !== null && !Array.isArray(d)) details = { ...d };
  }
  return { status: e.status, code: e.code, message: e.message, details };
}

/** Bun/Node report a refused TCP connect as ConnectionRefused / ECONNREFUSED: no byte reached the daemon. */
function connectionRefused(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = "code" in e ? e.code : undefined;
  if (code === "ConnectionRefused" || code === "ECONNREFUSED") return true;
  const cause = "cause" in e ? e.cause : undefined;
  return cause !== e && connectionRefused(cause);
}

function messageOf(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 512);
}

/** A read/wait/cancel call failed: an HTTP error keeps the daemon's code, anything else means unreachable. */
function queryFailure(label: string, e: unknown): JobBackendError {
  if (e instanceof JobBackendError) return e;
  const http = httpFailure(e);
  if (http) return new JobBackendError(http.code, `${label}: ${http.message}`, http.details);
  return new JobBackendError("daemon_unavailable", `${label}: sdd daemon unreachable (${messageOf(e)})`);
}

const PATH_FIELDS = ["outputPath", "outputDir", "cookies", "addDir"] as const;
const MEDIA_FIELDS = ["images", "audio", "video"] as const;

/**
 * Resolve one relative path option to absolute against the job cwd — but only
 * when the local path barricade would accept it. A path the barricade refuses
 * (`..`/symlink escape, `-` prefix, control chars, credential dirs) is sent
 * unchanged, so the daemon — which resolves it against the same absolute cwd —
 * refuses it exactly as the local plane would. Resolving an escaping path here
 * would launder it into an absolute path the barricade accepts.
 */
function resolvePathField(raw: string, cwd: string, label: string): string {
  try {
    return resolveContainedPath("dispatch", raw, cwd, label);
  } catch {
    return raw;
  }
}

/**
 * The `POST /v1/dispatch` body for a tool call: absolute cwd (resolved against
 * THIS process's cwd, as the local plane would), cwd-relative path fields made
 * absolute, the caller's nesting depth, and an idempotency key.
 *
 * With `isolation: "worktree"` the local plane resolves relative paths against
 * the disposable worktree, not `cwd`, so they are left relative for the daemon
 * to resolve the same way.
 */
export function buildDaemonDispatchRequest(
  args: DispatchInput,
  identity: DispatchIdentity,
  env: { cwd: string; sddDepth: string | undefined; newKey: () => string },
): DispatchRequest {
  const cwd = resolve(env.cwd, args.cwd ?? ".");
  // Only normalize top-level paths. Adapter params may use the same field names.
  const { params, ...fields } = args;
  const out: DispatchRequest = { ...fields, cwd, ...(params !== undefined ? { params } : {}) };
  if (args.isolation !== "worktree") {
    for (const field of PATH_FIELDS) {
      const v = args[field];
      if (v !== undefined) out[field] = resolvePathField(v, cwd, `opts.${field}`);
    }
    for (const field of MEDIA_FIELDS) {
      const list = args[field];
      if (list !== undefined) out[field] = list.map((p, i) => resolvePathField(p, cwd, `opts.${field}[${i}]`));
    }
  }
  out.callerDepth = Math.max(parseDepth(env.sddDepth), identity.callerDepth ?? 0);
  out.idempotencyKey = identity.idempotencyKey ?? env.newKey();
  return out;
}

/**
 * A job id that cannot name a daemon job as a URL path segment. Such ids are
 * unknown by construction, exactly as `JobStore` reports them, so they never
 * reach the client (which throws a TypeError for them).
 */
export function isInvalidPathId(id: string): boolean {
  return id.trim().length === 0 || id === "." || id === ".." || id.includes("/");
}

/** A successful response must match the requested dispatch mode. */
function invalidDispatchReply(res: DispatchResponse, preview: boolean): string | undefined {
  const fields: unknown = res;
  if (typeof fields !== "object" || fields === null) return "reply is not an object";
  if (res.dryRun !== undefined && typeof res.dryRun !== "boolean") return "invalid dryRun flag";
  if (preview !== (res.dryRun === true)) return "unexpected dryRun response";
  if (res.dryRun) {
    if ("jobId" in fields || typeof res.message !== "string" || typeof res.adapter !== "string" || !res.adapter ||
        !(res.estimateUsd === null || (Number.isFinite(res.estimateUsd) && res.estimateUsd >= 0)) ||
        !(res.budget === null || typeof res.budget?.allowed === "boolean")) return "invalid budget preview";
    return undefined;
  }
  if (!("jobId" in fields) || typeof fields.jobId !== "string" || fields.jobId.trim().length === 0) {
    return "reply has no jobId";
  }
  if (!("adapter" in fields) || typeof fields.adapter !== "string" || fields.adapter.length === 0) {
    return "reply has no adapter";
  }
  if (!("message" in fields) || typeof fields.message !== "string") return "reply has no message";
  return undefined;
}

function dispatchSuccess(res: DispatchResponse): ToolResult {
  if (res.dryRun) {
    const { adapter, kind, estimateUsd, budget } = res;
    return ok(res.message, { dryRun: true, adapter, ...(res.account && { account: res.account }), kind, estimateUsd, budget });
  }
  return ok(res.message, {
    jobId: res.jobId,
    ...(res.notificationId && { origin: res.origin, notificationId: res.notificationId }),
    adapter: res.adapter,
    ...(res.account && { account: res.account }),
    ...(res.profile !== undefined ? { profile: res.profile } : {}),
    ...(res.model !== undefined ? { model: res.model } : {}),
    ...(res.effort !== undefined ? { effort: res.effort } : {}),
    ...(res.kind !== undefined ? { kind: res.kind } : {}),
    ...(res.routedFrom !== undefined ? { routedFrom: res.routedFrom } : {}),
    ...(res.routeReason !== undefined ? { routeReason: res.routeReason } : {}),
  });
}

export interface DaemonJobBackendOptions {
  /** Base for a relative/omitted dispatch cwd. Defaults to `process.cwd()` at call time. */
  cwd?: () => string;
  /** `SDD_DEPTH` source. Defaults to `process.env.SDD_DEPTH` at call time. */
  sddDepth?: () => string | undefined;
  /** Per-call idempotency key. Defaults to a random UUID. */
  newIdempotencyKey?: () => string;
}

export class DaemonJobBackend implements DaemonJobPlane {
  readonly plane = "daemon" as const;
  readonly #client: SddHttpClient;
  readonly #cwd: () => string;
  readonly #sddDepth: () => string | undefined;
  readonly #newKey: () => string;

  constructor(client: SddHttpClient, opts: DaemonJobBackendOptions = {}) {
    this.#client = client;
    this.#cwd = opts.cwd ?? (() => process.cwd());
    this.#sddDepth = opts.sddDepth ?? (() => process.env.SDD_DEPTH);
    this.#newKey = opts.newIdempotencyKey ?? (() => randomUUID());
  }

  async ensemble(args: EnsembleInput): Promise<ToolResult> {
    try {
      const { message, done, stillRunning, dispatchErrors, results } = await this.#client.ensemble({
        ...args, cwd: resolve(this.#cwd(), args.cwd ?? "."), callerDepth: parseDepth(this.#sddDepth()),
      });
      return ok(message, { done, stillRunning, dispatchErrors, results });
    } catch (e) {
      const http = httpFailure(e);
      if (http && http.status < 500) return err(http.message, { ...http.details, code: http.code });
      return err("ensemble outcome unknown, jobs may be running: " + messageOf(e), { code: "dispatch_outcome_unknown" });
    }
  }

  async dispatch(args: DispatchInput, identity: DispatchIdentity = {}): Promise<ToolResult> {
    const request = buildDaemonDispatchRequest(args, identity, {
      cwd: this.#cwd(),
      sddDepth: this.#sddDepth(),
      newKey: this.#newKey,
    });
    // From here on the request may have reached the daemon: no retry, no local fallback.
    let res: DispatchResponse;
    try {
      const token = args.wakeOrigin && !args.dryRun ? process.env.OMNI_CONV_TOKEN : undefined;
      if (args.wakeOrigin && !args.dryRun && !token) {
        return err("wake unavailable (missing_token)", { code: "wake_unavailable", reason: "missing_token" });
      }
      res = token ? await this.#client.dispatch(request, token) : await this.#client.dispatch(request);
      if (token && (res.dryRun || !res.origin?.startsWith("conv:") || !res.notificationId)) {
        throw new TypeError("missing wake receipt");
      }
      const invalid = invalidDispatchReply(res, args.dryRun === true);
      // The daemon accepted the request but did not say which job it started:
      // the job may be running, so this is not a success and not a refusal.
      if (invalid !== undefined) throw new TypeError(`invalid dispatch reply: ${invalid}`);
    } catch (e) {
      const http = httpFailure(e);
      if (http && http.status < 500) {
        // The daemon answered and refused: a definite outcome with its own code.
        return err(http.message, { ...http.details, code: http.code });
      }
      if (!http && connectionRefused(e)) {
        return err(`dispatch failed: sdd daemon unreachable (${messageOf(e)}); no job was started`, {
          code: "daemon_unavailable",
        });
      }
      return err(
        `dispatch outcome unknown: the request was sent to the sdd daemon but no definite reply arrived ` +
          `(${http ? `HTTP ${http.status} ${http.code}` : messageOf(e)}). The job may be running; ` +
          `check list_jobs before dispatching again.`,
        { code: "dispatch_outcome_unknown", idempotencyKey: request.idempotencyKey },
      );
    }
    return dispatchSuccess(res);
  }

  async get(jobId: string): Promise<Job | undefined> {
    if (isInvalidPathId(jobId)) return undefined;
    try {
      return jobFromReport((await this.#client.getJob(jobId)).job);
    } catch (e) {
      if (httpFailure(e)?.code === "unknown_job") return undefined;
      throw queryFailure("status", e);
    }
  }

  async list(state?: JobState): Promise<JobListRow[]> {
    try {
      const res = await this.#client.listJobs(state === undefined ? {} : { state });
      return res.jobs.map(rowFromResponse);
    } catch (e) {
      throw queryFailure("list_jobs", e);
    }
  }

  async wait(jobIds: string[], timeoutMs: number | undefined, mode: WaitMode, signal?: AbortSignal): Promise<JobWaitOutcome> {
    try {
      const res = await this.#client.waitJobs(
        {
          jobIds,
          mode,
          ...(timeoutMs !== undefined ? { timeoutMs: Math.min(Math.max(timeoutMs, 1), MAX_DAEMON_WAIT_MS) } : {}),
        },
        signal === undefined ? {} : { signal },
      );
      return {
        done: [...res.done],
        stillRunning: [...res.stillRunning],
        unknown: [...res.unknown],
        results: res.results.map(entryFromResponse),
      };
    } catch (e) {
      throw queryFailure("wait", e);
    }
  }

  async cancel(jobId: string): Promise<boolean> {
    if (isInvalidPathId(jobId)) return false;
    try {
      return (await this.#client.cancelJob(jobId)).cancelled;
    } catch (e) {
      if (httpFailure(e)?.code === "unknown_job") return false;
      throw queryFailure("cancel", e);
    }
  }
}
