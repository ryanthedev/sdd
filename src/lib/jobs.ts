/**
 * JobStore — the core of the hexagon. It owns the one dangerous capability in
 * this system: spawning a caller-controlled work unit as a child process. Every
 * other component (the MCP tools in Phase 3, the adapters) stays pure or thin;
 * the spawn/lifecycle/reaping risk is contained here behind a small surface.
 *
 * Responsibilities (what this class hides from its callers):
 *   - spawning an adapter's argv as a child process in the caller's cwd,
 *   - streaming the child's stdout+stderr to a per-job log file,
 *   - tracking the pid / process group and reaping it on cancel/shutdown,
 *   - on exit, running the adapter's parseResult into an AdapterResult and
 *     deciding done vs failed (exit code AND contract-marker validation).
 *
 * The store deliberately has NO notion of a job reading vs writing the tree and
 * imposes no concurrency policy: every dispatch runs immediately, in parallel.
 * Deciding whether two jobs may safely touch the same tree at once is the
 * CALLER's job.
 *
 * SECURITY (barricade design): `dispatch` is the trust boundary. prompt/opts are
 * untrusted. The child is spawned from an argv ARRAY with an explicit cwd and
 * `shell:false` — never a shell string — so a prompt containing shell
 * metacharacters is passed as literal argument text and can never be evaluated.
 * A runtime guard rejects any non-array / non-string argv from buildArgs, so the
 * type-level `string[]` guarantee cannot be bypassed by a malformed adapter.
 *
 * Clean Architecture: this depends inward on the core types and the Adapter port
 * only. It does not know about MCP, tools, or discovery.
 */
import { createHash, randomUUID } from "node:crypto";
import { type ChildProcess, spawn } from "node:child_process";
import { type WriteStream, closeSync, createWriteStream, mkdirSync, mkdtempSync, openSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { RunContext, WorkUnit } from "../adapters/types.ts";
import { ERROR_CODES, type AdapterResult, type DispatchOpts, type ErrorCode, type Job, type JobState, type UsageRecord } from "../types.ts";
import { recordCooldown } from "./cooldown.ts";
import { classifyFailure } from "./error-classify.ts";
import { newJobId } from "./ids.ts";
import { appendJobHistory, loadJobHistory } from "./job-history.ts";
import type { LedgerInput } from "./ledger.ts";
import { log } from "./log.ts";
import { reapOrphanedPids, registerActivePid, unregisterActivePid } from "./pid-registry.ts";
import { captureAndRemoveWorktree, createManagedWorktree, removeWorktreeBestEffort, type ManagedWorktree } from "./worktree.ts";

/** Default `wait` timeout when the caller passes none — short, poll-friendly. */
const DEFAULT_WAIT_MS = 30_000;
/** Documented upper bound for a single `wait` block (10 minutes). */
const MAX_WAIT_MS = 600_000;
/** SIGTERM -> SIGKILL grace, so a script can flush its usage marker before dying. */
const KILL_GRACE_MS = 1500;
/** Max time to wait for pipes to close after a terminated child exits. */
const PIPE_DRAIN_GRACE_MS = 300;
/** Max time to wait for quiet pipes after a normal (non-terminated) child exit. */
const NORMAL_PIPE_DRAIN_GRACE_MS = 2000;
/** Absolute upper bound on post-exit pipe draining regardless of ongoing output. */
const MAX_POST_EXIT_DRAIN_MS = 10_000;
/** Max hard job timeoutMs (24h, well below setTimeout's 2^31-1 ms overflow). */
const MAX_JOB_TIMEOUT_MS = 24 * 60 * 60 * 1000;
/** Max retained characters per stream (stdout/stderr) in memory; full stream still hits disk. */
const DEFAULT_MAX_OUTPUT_CHARS = 2 * 1024 * 1024;
/** Max settled jobs kept in memory before oldest terminal jobs are evicted. */
const DEFAULT_MAX_RETAINED_JOBS = 200;
/** Max recursive SDD nesting depth (SDD_DEPTH env var). */
const DEFAULT_MAX_DEPTH = 3;

/** Safe base environment keys forwarded to every adapter when envAllowlist is active. */
const BASE_ENV_PATTERNS: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "COLORTERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_*",
  "TZ",
  "XDG_*",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "SSH_AUTH_SOCK",
  "DBUS_SESSION_BUS_ADDRESS",
  "GH_TOKEN",
  "SDD_LEDGER_PATH",
  "SDD_EXTRA_ENV",
  "BUN_INSTALL",
  "CI",
];

/**
 * Bounded tail string buffer: keeps at most `maxChars` of the most recent
 * output so `parseResult` always sees trailing markers (VERDICT:, AGY_RESULT:,
 * IMAGE_SAVED:, SDD_GEMINI_USAGE:) without unbounded RAM growth.
 */
class BoundedTailBuffer {
  readonly #maxChars: number;
  #chunks: string[] = [];
  #length = 0;

  constructor(maxChars: number) {
    this.#maxChars = Math.max(1, maxChars);
  }

  push(text: string): void {
    if (text.length === 0) return;
    if (text.length >= this.#maxChars) {
      this.#chunks = [text.slice(-this.#maxChars)];
      this.#length = this.#maxChars;
      return;
    }
    this.#chunks.push(text);
    this.#length += text.length;
    while (this.#length > this.#maxChars && this.#chunks.length > 0) {
      const overflow = this.#length - this.#maxChars;
      const head = this.#chunks[0]!;
      if (head.length <= overflow) {
        this.#chunks.shift();
        this.#length -= head.length;
      } else {
        this.#chunks[0] = head.slice(overflow);
        this.#length -= overflow;
      }
    }
  }

  toString(): string {
    return this.#chunks.join("");
  }

  clear(): void {
    this.#chunks = [];
    this.#length = 0;
  }
}

/** Match an env var name against exact names or trailing-wildcard prefixes (`LC_*`). */
function envKeyMatches(key: string, patterns: readonly string[]): boolean {
  for (const pat of patterns) {
    if (pat.endsWith("*")) {
      if (key.startsWith(pat.slice(0, -1))) return true;
    } else if (key === pat) {
      return true;
    }
  }
  return false;
}

/** Build child environment: filtered when `allowlist` is declared, else inherited. */
export function buildChildEnv(
  allowlist: readonly string[] | undefined,
  nextDepth: number,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (!allowlist) {
    return { ...sourceEnv, SDD_DEPTH: String(nextDepth) };
  }
  const extraRaw = sourceEnv.SDD_EXTRA_ENV ?? "";
  const extraPatterns = extraRaw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (
      envKeyMatches(k, BASE_ENV_PATTERNS) ||
      envKeyMatches(k, allowlist) ||
      (extraPatterns.length > 0 && envKeyMatches(k, extraPatterns))
    ) {
      out[k] = v;
    }
  }
  out.SDD_DEPTH = String(nextDepth);
  return out;
}

/** Tunables for a JobStore instance. All optional; sane defaults for production. */
export interface JobStoreOptions {
  /** Number of recent events available for replay (default 500). */
  eventBufferSize?: number;
  /** Maximum retry keys, including active jobs (default 1000). */
  maxIdempotencyKeys?: number;
  /** Root dir for per-job log files. Defaults to a fresh mkdtemp under the OS tmp dir. */
  logDir?: string;
  /** Install SIGINT/SIGTERM handlers that reap children. Off by default so unit tests don't leak listeners; the server turns it on. */
  installSignalHandlers?: boolean;
  /** `wait` timeout used when the caller passes none. */
  defaultTimeoutMs?: number;
  /** Hard cap a caller's `wait` timeout is clamped to. */
  maxTimeoutMs?: number;
  /**
   * Sink for one ledger line per terminal job. Defaults to a no-op so unit tests
   * never touch the real ~/.local/state; the server passes `appendLedger`.
   * Must not throw (appendLedger never does); a throw is contained anyway.
   */
  ledger?: (entry: LedgerInput) => void;
  /** Grace between SIGTERM and SIGKILL on cancel/shutdown, ms. Default 1500. */
  killGraceMs?: number;
  /** Max time to wait for pipes to close after child exit, ms. Default 300. */
  pipeDrainGraceMs?: number;
  /** Max characters retained per stream (stdout/stderr) in memory. Default 2 MiB. */
  maxOutputChars?: number;
  /** Max settled jobs kept in memory before oldest terminal jobs are evicted. Default 200. */
  maxRetainedJobs?: number;
  /** Max recursive SDD nesting depth (SDD_DEPTH). Default 3. */
  maxDepth?: number;
  /** Optional path to the on-disk active-PID registry for orphan reaping across crashes. */
  pidRegistryPath?: string;
  /** Optional path to persistent job history JSONL loaded on startup & appended on settle. */
  historyPath?: string;
  /** Optional path to cross-process quota cooldown persistence file. */
  cooldownPath?: string;
}

/** Partial view returned by `wait`. `unknown` reports ids that name no tracked job. */
export interface WaitResult {
  done: string[];
  stillRunning: string[];
  unknown: string[];
}

/**
 * Internal runtime record. The public `Job` (plain data) is exposed via `get`;
 * everything else here — the child handle, output buffers, the completion
 * promise — is machinery the caller never sees.
 */
interface TrackedJob {
  job: Job;
  idempotencyKey?: string;
  adapter: WorkUnit;
  opts: DispatchOpts;
  worktree?: ManagedWorktree;
  child: ChildProcess;
  logStream: WriteStream;
  stdout: BoundedTailBuffer;
  stderr: BoundedTailBuffer;
  stdoutDecoder: TextDecoder;
  stderrDecoder: TextDecoder;
  /** Guards against finalizing twice (exit/close/error can all fire). */
  settled: boolean;
  /** Set once we sent the job a terminating signal (cancel/shutdown/timeout). */
  terminated: boolean;
  /** Set when terminated by the JobStore's own timeoutMs deadline. */
  timedOut: boolean;
  timeoutMs?: number;
  /** Exit facts captured at exit/close, for the ledger. */
  exitCode: number | null;
  signal: string | null;
  killTimer?: ReturnType<typeof setTimeout>;
  jobTimer?: ReturnType<typeof setTimeout>;
  drainTimer?: ReturnType<typeof setTimeout>;
  /** Resolves when the job reaches a terminal state (done | failed). */
  done: Promise<void>;
  resolveDone: () => void;
}

export class IdempotencyConflictError extends Error {}

export type JobEvent = Readonly<{
  seq: number;
  instanceId: string;
  event: "job.started" | "job.completed";
  jobId: string;
  adapter: string;
  kind: string;
  status: JobState;
  errorCode?: ErrorCode;
  durationMs?: number;
  timestamp: number;
}>;

// Canonicalize JSON object keys recursively, preserving array order. Retain only
// the digest so long prompts and adapter-specific options do not fill the cache.
function fingerprint(adapter: WorkUnit, prompt: string, opts: DispatchOpts): string {
  const request = [adapter.name, adapter.kind ?? "default", prompt, opts];
  const json = JSON.stringify(request, (_, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  return createHash("sha256").update(json).digest("hex");
}

export class JobStore {
  readonly instanceId = randomUUID();
  readonly #keys = new Map<string, { jobId: string; fingerprint: string }>();
  readonly #maxKeys: number;
  readonly #events: JobEvent[] = [];
  readonly #eventCapacity: number;
  readonly #listeners = new Set<(event: JobEvent) => void>();
  #seq = 0;
  readonly #jobs = new Map<string, TrackedJob>();
  readonly #logDir: string;
  readonly #defaultTimeoutMs: number;
  readonly #maxTimeoutMs: number;
  readonly #ledger: (entry: LedgerInput) => void;
  readonly #killGraceMs: number;
  readonly #pipeDrainGraceMs: number;
  readonly #maxOutputChars: number;
  readonly #maxRetainedJobs: number;
  readonly #maxDepth: number;
  readonly #pidRegistryPath?: string;
  readonly #historyPath?: string;
  readonly #cooldownPath?: string;
  readonly #historical = new Map<string, Job>();
  #signalHandlers?: { sigint: () => void; sigterm: () => void };
  #shuttingDown = false;
  #shutdownPromise?: Promise<void>;

  constructor(opts: JobStoreOptions = {}) {
    this.#eventCapacity = opts.eventBufferSize ?? 500;
    this.#maxKeys = opts.maxIdempotencyKeys ?? 1000;
    for (const size of [this.#eventCapacity, this.#maxKeys]) {
      if (!Number.isSafeInteger(size) || size < 1) throw new RangeError("JobStore capacities must be positive integers");
    }
    this.#logDir = opts.logDir ?? mkdtempLogDir();
    this.#defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_WAIT_MS;
    this.#maxTimeoutMs = opts.maxTimeoutMs ?? MAX_WAIT_MS;
    this.#ledger = opts.ledger ?? (() => {});
    this.#killGraceMs = opts.killGraceMs ?? KILL_GRACE_MS;
    this.#pipeDrainGraceMs = opts.pipeDrainGraceMs ?? PIPE_DRAIN_GRACE_MS;
    this.#maxOutputChars = opts.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    this.#maxRetainedJobs = opts.maxRetainedJobs ?? DEFAULT_MAX_RETAINED_JOBS;
    this.#maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH;
    this.#pidRegistryPath = opts.pidRegistryPath;
    this.#historyPath = opts.historyPath;
    this.#cooldownPath = opts.cooldownPath;
    if (this.#pidRegistryPath) reapOrphanedPids(this.#pidRegistryPath);
    if (this.#historyPath) {
      for (const job of loadJobHistory(this.#historyPath, this.#maxRetainedJobs)) {
        this.#historical.set(job.id, job);
      }
    }
    if (opts.installSignalHandlers) this.#installSignalHandlers();
  }

  // ── Public surface (consumed verbatim by the Phase 3 tools) ──────────────

  subscribe(fn: (event: JobEvent) => void): () => void {
    this.#listeners.add(fn);
    return () => {
      this.#listeners.delete(fn);
    };
  }

  eventsSince(afterSeq: number): { instanceId: string; overflow: boolean; events: JobEvent[] } {
    const dropped = this.#seq - this.#events.length;
    const events: JobEvent[] = [];
    for (let seq = Math.max(dropped, Math.floor(afterSeq)) + 1; seq <= this.#seq; seq++) {
      events.push(this.#events[(seq - 1) % this.#eventCapacity]!);
    }
    return { instanceId: this.instanceId, overflow: afterSeq < dropped, events };
  }

  #publish(job: Job): void {
    const finished = job.finishedAt;
    // External adapters can supply arbitrary text despite the ErrorCode type.
    // Only stable categories may enter either replay or live event metadata.
    const code = job.result?.errorCode;
    const event: JobEvent = Object.freeze({
      seq: ++this.#seq,
      instanceId: this.instanceId,
      event: finished === undefined ? "job.started" : "job.completed",
      jobId: job.id,
      adapter: job.adapter,
      kind: job.kind,
      status: job.state,
      ...(code !== undefined && { errorCode: ERROR_CODES.includes(code) ? code : "unknown" }),
      ...(finished !== undefined && { durationMs: Math.max(0, finished - job.createdAt) }),
      timestamp: finished ?? job.createdAt,
    });
    this.#events[(event.seq - 1) % this.#eventCapacity] = event;
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        log("JobStore: event listener threw");
      }
    }
  }

  /**
   * Spawn `adapter`'s work unit as a child process and start tracking it.
   * Returns the job id SYNCHRONOUSLY — the child runs asynchronously; the caller
   * polls with `get`/`wait`. Throws (fails fast, no job created) on invalid
   * input, a bad cwd, or an unwritable log file. Never refuses a dispatch for
   * concurrency reasons: serializing jobs that would collide is the caller's
   * call, not the store's.
   */
  dispatch(adapter: WorkUnit, prompt: string, opts: DispatchOpts = {}): string {
    if (this.#shuttingDown) {
      throw new Error("dispatch: JobStore is shutting down");
    }
    if (opts.callerDepth !== undefined && !Number.isSafeInteger(opts.callerDepth)) {
      throw new TypeError("dispatch: callerDepth must be an integer");
    }
    const currentDepth = Math.max(parseDepth(process.env.SDD_DEPTH), opts.callerDepth ?? 0);
    if (currentDepth >= this.#maxDepth) {
      throw new Error(
        `dispatch: recursive SDD nesting depth limit reached (SDD_DEPTH=${currentDepth}, max=${this.#maxDepth})`,
      );
    }
    // Barricade: validate all untrusted/boundary input before doing anything.
    this.#assertValidAdapter(adapter);
    if (typeof prompt !== "string") throw new TypeError("dispatch: prompt must be a string");

    const baseCwd = this.#resolveCwd(opts.cwd);
    const key = opts.idempotencyKey;
    let digest: string | undefined;
    let evict: string | undefined;
    if (key !== undefined) {
      if (typeof key !== "string") throw new TypeError("dispatch: idempotencyKey must be a string");
      digest = fingerprint(adapter, prompt, { ...opts, cwd: baseCwd });
      const prior = this.#keys.get(key);
      if (prior) {
        if (prior.fingerprint !== digest) throw new IdempotencyConflictError("dispatch: idempotencyKey conflict");
        return prior.jobId;
      }
      if (this.#keys.size >= this.#maxKeys) {
        for (const [candidate, entry] of this.#keys) {
          if (this.#jobs.get(entry.jobId)?.job.state !== "running") {
            evict = candidate;
            break;
          }
        }
        if (evict === undefined) throw new Error("dispatch: active idempotency keys at capacity");
      }
    }
    const id = newJobId();

    let worktree: ManagedWorktree | undefined;
    let effectiveCwd = baseCwd;
    let effectiveOpts = opts;
    if (opts.isolation === "worktree") {
      worktree = createManagedWorktree(baseCwd, id);
      effectiveCwd = worktree.effectiveCwd;
      effectiveOpts = { ...opts, cwd: worktree.effectiveCwd };
    }

    try {
      const argv = this.#buildArgv(adapter, prompt, effectiveOpts);
      const logPath = this.#openLogPath(id);
      this.#spawnAndTrack(id, adapter, effectiveCwd, logPath, argv, effectiveOpts, currentDepth + 1, worktree);
    } catch (e) {
      if (worktree) removeWorktreeBestEffort(worktree);
      throw e;
    }
    if (evict !== undefined) this.#keys.delete(evict);
    const tracked = this.#jobs.get(id)!;
    if (key !== undefined && digest !== undefined) {
      tracked.idempotencyKey = key;
      this.#keys.set(key, { jobId: id, fingerprint: digest });
    }
    this.#publish(tracked.job);
    return id;
  }

  /** Snapshot of a job's public state, or undefined for an unknown id. */
  get(jobId: string): Job | undefined {
    const tracked = this.#jobs.get(jobId);
    if (tracked) return { ...tracked.job };
    const hist = this.#historical.get(jobId);
    return hist ? { ...hist } : undefined;
  }

  /** List tracked (and historical) jobs newest first, optionally filtered by lifecycle state. */
  list(state?: JobState): Job[] {
    const out: Job[] = [];
    for (const hist of this.#historical.values()) {
      if (this.#jobs.has(hist.id)) continue;
      if (state && hist.state !== state) continue;
      out.push({ ...hist });
    }
    for (const tracked of this.#jobs.values()) {
      if (state && tracked.job.state !== state) continue;
      out.push({ ...tracked.job });
    }
    return out.reverse();
  }

  /**
   * Block until every known job in `jobIds` is terminal (mode: "all", default)
   * or until any one known job is terminal (mode: "any"), or until `timeoutMs`
   * elapses — whichever comes first. Never blocks past the (clamped) timeout.
   * Returns a partial classification; unknown ids are reported, not thrown.
   */
  async wait(jobIds: string[], timeoutMs?: number, mode: "all" | "any" = "all", signal?: AbortSignal): Promise<WaitResult> {
    const timeout = this.#clampTimeout(timeoutMs);

    const known: TrackedJob[] = [];
    const unknown: string[] = [];
    for (const id of jobIds) {
      const tracked = this.#jobs.get(id);
      if (tracked) known.push(tracked);
      else unknown.push(id);
    }
    if (unknown.length > 0) log(`wait: unknown job id(s): ${unknown.join(", ")}`);

    // Unsubscribe on timeout or disconnect instead of retaining promise
    // continuations on long-running jobs until they eventually finish.
    const pending = new Set(known.filter(t => t.job.finishedAt === undefined).map(t => t.job.id));
    const ready = mode === "any" && known.some(t => t.job.finishedAt !== undefined);
    if (pending.size && !ready && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          unsubscribe();
          signal?.removeEventListener("abort", finish);
          resolve();
        };
        const unsubscribe = this.subscribe(event => {
          if (event.event === "job.completed" && pending.delete(event.jobId) && (mode === "any" || !pending.size)) {
            finish();
          }
        });
        const timer = setTimeout(finish, timeout);
        timer.unref?.();
        signal?.addEventListener("abort", finish, { once: true });
      });
    }

    const done: string[] = [];
    const stillRunning: string[] = [];
    for (const tracked of known) {
      if (tracked.job.state === "running") stillRunning.push(tracked.job.id);
      else done.push(tracked.job.id);
    }
    return { done, stillRunning, unknown };
  }

  /**
   * Terminate a running job's entire process group (child + any grandchildren)
   * and wait for it to be reaped. No-op (returns false) for an unknown or
   * already-terminal job. The job settles to `failed` via the signal path.
   */
  async cancel(jobId: string): Promise<boolean> {
    const tracked = this.#jobs.get(jobId);
    if (!tracked) {
      log(`cancel: unknown job id ${jobId}`);
      return false;
    }
    if (tracked.job.state !== "running") return false;
    this.#killGroup(tracked);
    await tracked.done;
    return true;
  }

  /**
   * Kill every tracked running child (whole process group each) and wait for
   * them all to be reaped. Idempotent. Removes any installed signal handlers.
   * After this resolves, no tracked child pid is alive.
   */
  async shutdown(): Promise<void> {
    if (this.#shutdownPromise) return this.#shutdownPromise;
    this.#shuttingDown = true;
    this.#removeSignalHandlers();

    const running = [...this.#jobs.values()].filter((t) => t.job.state === "running");
    for (const tracked of running) this.#killGroup(tracked);
    this.#shutdownPromise = Promise.all(running.map((t) => t.done)).then(() => undefined);
    return this.#shutdownPromise;
  }

  // ── Dispatch helpers (each one operation; callers pass validated data) ────

  #assertValidAdapter(adapter: WorkUnit): void {
    if (!adapter || typeof adapter !== "object") throw new TypeError("dispatch: adapter must be an object");
    if (typeof adapter.name !== "string" || adapter.name.length === 0) {
      throw new TypeError("dispatch: adapter.name must be a non-empty string");
    }
    for (const label of [adapter.name, adapter.kind ?? "default"]) {
      if (typeof label !== "string" || /[\\/]/.test(label)) {
        throw new TypeError("dispatch: adapter name and kind must be identifiers without path separators");
      }
    }
    for (const fn of ["buildArgs", "injectContract", "parseResult"] as const) {
      if (typeof adapter[fn] !== "function") throw new TypeError(`dispatch: adapter.${fn} must be a function`);
    }
  }

  /** Resolve + validate the working directory the child will run in. */
  #resolveCwd(cwd: string | undefined): string {
    const target = cwd ? (isAbsolute(cwd) ? cwd : resolve(cwd)) : process.cwd();
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(target);
    } catch {
      throw new Error(`dispatch: cwd does not exist: ${target}`);
    }
    if (!stat.isDirectory()) throw new Error(`dispatch: cwd is not a directory: ${target}`);
    return target;
  }

  /**
   * Inject the output contract, build the argv, and enforce the security
   * invariant: buildArgs MUST yield a non-empty array of strings. This runtime
   * guard backs the type-level `string[]` guarantee — no shell string, no
   * non-string element can reach `spawn`.
   */
  #buildArgv(adapter: WorkUnit, prompt: string, opts: DispatchOpts): string[] {
    let promptWithSchema = prompt;
    if (opts.outputSchema && typeof opts.outputSchema === "object") {
      promptWithSchema =
        `${prompt}\n\nYou MUST include a valid JSON value matching this JSON Schema between exact fence lines ` +
        `SDD_JSON_BEGIN and SDD_JSON_END:\n` +
        `${JSON.stringify(opts.outputSchema)}\n` +
        `Format:\nSDD_JSON_BEGIN\n<valid JSON>\nSDD_JSON_END`;
    }
    const contracted = adapter.injectContract(promptWithSchema);
    const argv = adapter.buildArgs(contracted, opts);
    if (!Array.isArray(argv) || argv.length === 0) {
      throw new TypeError(`dispatch: adapter "${adapter.name}" buildArgs must return a non-empty argv array`);
    }
    for (const arg of argv) {
      if (typeof arg !== "string") {
        throw new TypeError(
          `dispatch: adapter "${adapter.name}" buildArgs must return only strings (argv array, never a shell string)`,
        );
      }
    }
    return argv;
  }

  /** Ensure the log dir exists and the per-job log is writable — fail fast if not. */
  #openLogPath(id: string): string {
    try {
      mkdirSync(this.#logDir, { recursive: true });
    } catch (e) {
      throw new Error(`dispatch: cannot create log directory ${this.#logDir}: ${errMessage(e)}`);
    }
    const logPath = join(this.#logDir, `${id}.log`);
    try {
      closeSync(openSync(logPath, "a", 0o600)); // touch to prove writability before spawning
    } catch (e) {
      throw new Error(`dispatch: cannot open log file ${logPath}: ${errMessage(e)}`);
    }
    return logPath;
  }

  /** Spawn the child (no shell, new process group), wire streaming + exit handling. */
  #spawnAndTrack(
    id: string,
    adapter: WorkUnit,
    cwd: string,
    logPath: string,
    argv: string[],
    opts: DispatchOpts,
    nextDepth: number,
    worktree?: ManagedWorktree,
  ): void {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      detached: true, // new process group → cancel/shutdown can kill the whole group
      stdio: ["ignore", "pipe", "pipe"],
      env: buildChildEnv(adapter.envAllowlist, nextDepth), // filtered when allowlist declared; never written to log
      shell: false, // explicit: the prompt is data, never interpreted by a shell
    });

    if (this.#pidRegistryPath && child.pid !== undefined) {
      registerActivePid(this.#pidRegistryPath, {
        jobId: id,
        pid: child.pid,
        pgid: child.pid,
        serverPid: process.pid,
        startedAt: Date.now(),
      });
    }

    const logStream = createWriteStream(logPath, { flags: "a", mode: 0o600 });
    // The log is a debugging aid, never the result (that comes from the captured
    // buffers below). A log that can't be opened or written (its folder removed,
    // disk full) must not throw: an EventEmitter "error" with no listener throws
    // and would take the whole server down. Report it once and carry on.
    let logFailed = false;
    logStream.on("error", (err) => {
      if (logFailed) return;
      logFailed = true;
      log(`job ${id}: could not write log ${logPath}: ${err.message} (the job's result is unaffected)`);
    });
    const stdout = new BoundedTailBuffer(this.#maxOutputChars);
    const stderr = new BoundedTailBuffer(this.#maxOutputChars);
    const stdoutDecoder = new TextDecoder("utf-8");
    const stderrDecoder = new TextDecoder("utf-8");
    let exited = false;
    let forcedDrain = false;
    let exitAtMs = 0;
    const armDrainTimer = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (tracked.settled) return;
      if (tracked.drainTimer) clearTimeout(tracked.drainTimer);
      const maxTotal = tracked.terminated ? this.#pipeDrainGraceMs : Math.max(this.#pipeDrainGraceMs, MAX_POST_EXIT_DRAIN_MS);
      const remainingCap = Math.max(0, maxTotal - (Date.now() - exitAtMs));
      const idleGrace = tracked.terminated
        ? this.#pipeDrainGraceMs
        : Math.max(this.#pipeDrainGraceMs, NORMAL_PIPE_DRAIN_GRACE_MS);
      const waitMs = Math.min(idleGrace, remainingCap);
      tracked.drainTimer = setTimeout(() => {
        if (tracked.settled) return;
        forcedDrain = true;
        child.stdout?.destroy();
        child.stderr?.destroy();
        finalize(() => this.#classify(tracked, code, signal));
      }, waitMs);
      tracked.drainTimer.unref?.();
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout.push(stdoutDecoder.decode(chunk, { stream: true }));
      logStream.write(chunk);
      if (exited && !tracked.terminated && !tracked.settled) {
        armDrainTimer(tracked.exitCode, tracked.signal as NodeJS.Signals | null);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr.push(stderrDecoder.decode(chunk, { stream: true }));
      logStream.write(chunk);
      if (exited && !tracked.terminated && !tracked.settled) {
        armDrainTimer(tracked.exitCode, tracked.signal as NodeJS.Signals | null);
      }
    });

    const job: Job = {
      id,
      adapter: adapter.name,
      cwd,
      state: "running",
      logPath,
      createdAt: Date.now(),
      kind: adapter.kind ?? "default",
    };

    let resolveDone!: () => void;
    const done = new Promise<void>((res) => {
      resolveDone = res;
    });
    const tracked: TrackedJob = {
      job,
      adapter,
      opts,
      worktree,
      child,
      logStream,
      stdout,
      stderr,
      stdoutDecoder,
      stderrDecoder,
      settled: false,
      terminated: false,
      timedOut: false,
      exitCode: null,
      signal: null,
      done,
      resolveDone,
    };
    this.#jobs.set(id, tracked);

    // Enforce opts.timeoutMs as a hard wall-clock deadline (clamped below
    // setTimeout's 2^31-1 ms overflow) so hung jobs cannot leak processes.
    if (typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
      const clampedTimeout = Math.min(Math.floor(opts.timeoutMs), MAX_JOB_TIMEOUT_MS);
      tracked.timeoutMs = clampedTimeout;
      tracked.jobTimer = setTimeout(() => {
        if (tracked.settled || exited) return;
        tracked.timedOut = true;
        this.#killGroup(tracked);
      }, clampedTimeout);
      tracked.jobTimer.unref?.();
    }

    // A job turns terminal only once its log stream has CLOSED: flushed to disk,
    // or failed and reported. Settling on the child's close alone let `wait`
    // return while the log was still opening or flushing, so a caller reading
    // logPath right after `done` could get a truncated file.
    const finalize = (finish: () => void): void => {
      if (tracked.settled) return;
      tracked.settled = true;
      if (tracked.drainTimer) clearTimeout(tracked.drainTimer);
      if (tracked.jobTimer) clearTimeout(tracked.jobTimer);
      // Flush any trailing multi-byte UTF-8 sequence from streaming decoders.
      tracked.stdout.push(tracked.stdoutDecoder.decode());
      tracked.stderr.push(tracked.stderrDecoder.decode());
      const settle = (): void => {
        if (tracked.killTimer) clearTimeout(tracked.killTimer);
        // The leader settling does not mean its group is empty: a grandchild that
        // ignored SIGTERM (or kept stdout/stderr open past pipe drain) would
        // otherwise outlive cancel/shutdown/completion. One last SIGKILL to the
        // GROUP only (never the bare pid, which may be reused).
        if ((tracked.terminated || forcedDrain) && child.pid !== undefined) {
          this.#signalGroup(child.pid, "SIGKILL", false);
        }
        if (this.#pidRegistryPath) unregisterActivePid(this.#pidRegistryPath, id);
        finish();
        if (tracked.worktree) {
          const patchPath = join(this.#logDir, `${id}.patch`);
          const cap = captureAndRemoveWorktree(tracked.worktree, patchPath);
          if (cap.ok) {
            if (cap.patchPath && job.result && !job.result.artifacts.includes(cap.patchPath)) {
              job.result = { ...job.result, artifacts: [...job.result.artifacts, cap.patchPath] };
            }
          } else {
            job.state = "failed";
            job.result = {
              status: "failed",
              summary: `worktree patch capture failed (${cap.error}); worktree preserved at ${cap.preservedDir}`,
              artifacts: [...(job.result?.artifacts ?? []), cap.preservedDir],
              raw: job.result?.raw ?? "",
              errorCode: "unknown",
            };
          }
        }
        if (job.state === "failed" && (job.result?.errorCode === "quota" || job.result?.errorCode === "rate_limit")) {
          recordCooldown(job.adapter, job.result.summary, undefined, this.#cooldownPath);
        }
        job.finishedAt = Date.now();
        this.#record(tracked); // ledger line + usage, on EVERY terminal state; never throws
        if (this.#historyPath) appendJobHistory(this.#historyPath, job);
        tracked.stdout.clear();
        tracked.stderr.clear();
        this.#evictOldJobs(id);
        tracked.resolveDone();
        this.#publish(job);
      };
      if (logStream.closed) {
        settle(); // it already failed and closed; nothing left to flush
        return;
      }
      logStream.once("close", settle);
      logStream.end();
    };

    // Settle on `exit` + a pipe-drain grace so a rogue descendant holding
    // stdout/stderr open can never wedge `cancel()` or `shutdown()` forever.
    // Clear the execution deadline immediately on exit so a clean exit is never
    // misclassified as timed out during post-exit draining.
    child.on("exit", (code, signal) => {
      exited = true;
      exitAtMs = Date.now();
      tracked.exitCode = code;
      tracked.signal = signal;
      if (tracked.jobTimer) {
        clearTimeout(tracked.jobTimer);
        tracked.jobTimer = undefined;
      }
      if (tracked.settled) return;
      armDrainTimer(code, signal);
    });
    child.on("close", (code, signal) => {
      tracked.exitCode = code;
      tracked.signal = signal;
      finalize(() => this.#classify(tracked, code, signal));
    });
    child.on("error", (err) =>
      finalize(() => {
        job.state = "failed";
        job.result = {
          status: "failed",
          summary: `spawn error: ${err.message}`,
          artifacts: [],
          raw: stdout.toString(),
          errorCode: "spawn_error",
        };
      }),
    );
  }

  /**
   * Decide a finished job's terminal state. A signal kill → `failed` (never
   * trust a parser on a job we terminated). Otherwise the adapter's parseResult
   * drives it — a missing contract marker yields `failed` even on exit 0 (the
   * silent-misparse backstop). A throwing parser is contained → `failed`.
   */
  #classify(tracked: TrackedJob, code: number | null, signal: NodeJS.Signals | null): void {
    const { job, adapter } = tracked;
    const stdout = tracked.stdout.toString();
    const stderr = tracked.stderr.toString();

    if (tracked.timedOut) {
      job.state = "failed";
      job.result = {
        status: "failed",
        summary: `timed out after ${tracked.timeoutMs}ms`,
        artifacts: [],
        raw: stdout,
        errorCode: "timeout",
      };
      return;
    }

    if (signal) {
      job.state = "failed";
      job.result = {
        status: "failed",
        summary: `terminated by signal ${signal}`,
        artifacts: [],
        raw: stdout,
        errorCode: "cancelled",
      };
      return;
    }

    const exitCode = code ?? -1;
    job.exitCode = exitCode;

    // A job we terminated (cancel/shutdown) that caught SIGTERM to flush and
    // exit by itself is still a terminated job: never trust a parser on it.
    if (tracked.terminated) {
      job.state = "failed";
      job.result = {
        status: "failed",
        summary: `cancelled (exit code ${exitCode})`,
        artifacts: [],
        raw: stdout,
        errorCode: "cancelled",
      };
      return;
    }

    const ctx: RunContext = { cwd: job.cwd, opts: tracked.opts, startedAtMs: job.createdAt };
    let result: AdapterResult;
    try {
      result = adapter.parseResult(stdout, stderr, exitCode, ctx);
    } catch (e) {
      job.state = "failed";
      job.result = {
        status: "failed",
        summary: `parseResult threw: ${errMessage(e)}`,
        artifacts: [],
        raw: stdout,
        errorCode: "unknown",
      };
      return;
    }

    if (result.status === "done" && tracked.opts.outputSchema) {
      const checked = extractAndValidateJson(stdout, tracked.opts.outputSchema);
      if (!checked.ok) {
        result = {
          status: "failed",
          summary: `${adapter.name}: outputSchema validation failed: ${checked.error}`,
          artifacts: result.artifacts,
          raw: stdout,
          errorCode: "contract_missing",
        };
      } else {
        result = { ...result, structuredOutput: checked.value };
      }
    }

    if (result.status !== "done" && !result.errorCode) {
      // Classify from `result.summary` (which adapters populate from exit/stderr
      // diagnostics) rather than raw full stderr so echoed prompts can't spoof
      // a quota/rate-limit cooldown.
      result = { ...result, errorCode: classifyFailure(result.summary) };
    }

    job.result = result;
    job.state = result.status === "done" ? "done" : "failed";
  }

  /**
   * Terminate a job's whole process group: SIGTERM first so a script can flush
   * its usage marker, then SIGKILL after the grace period if the job has not
   * settled. Falls back to the bare pid if the group is gone.
   */
  #killGroup(tracked: TrackedJob): void {
    const pid = tracked.child.pid;
    if (pid === undefined) return;
    tracked.terminated = true;
    this.#signalGroup(pid, "SIGTERM");
    if (tracked.killTimer || tracked.settled) return;
    tracked.killTimer = setTimeout(() => {
      if (!tracked.settled) this.#signalGroup(pid, "SIGKILL");
    }, this.#killGraceMs);
  }

  #signalGroup(pid: number, signal: NodeJS.Signals, fallbackToPid = true): void {
    try {
      process.kill(-pid, signal); // negative pid = the process group led by the detached child
    } catch {
      if (!fallbackToPid) return; // ESRCH: group already empty
      try {
        process.kill(pid, signal);
      } catch {
        /* process already exited — nothing to kill */
      }
    }
  }

  /**
   * Usage + ledger for a job that just turned terminal. Runs for done, failed,
   * signal-killed, cancelled and parseResult-threw alike; touches no job state,
   * so it can never change a classification.
   */
  #record(tracked: TrackedJob): void {
    const { job, adapter } = tracked;
    let usage: UsageRecord | null = null;
    try {
      usage = adapter.parseUsage?.(tracked.stdout.toString(), tracked.stderr.toString()) ?? null;
    } catch {
      usage = null;
    }
    try {
      const ts = job.finishedAt ?? Date.now();
      this.#ledger({
        ts,
        jobId: job.id,
        adapter: job.adapter,
        kind: job.kind,
        cwd: job.cwd,
        state: job.state === "done" ? "done" : "failed",
        exitCode: tracked.exitCode,
        signal: tracked.signal,
        durationMs: Math.max(0, ts - job.createdAt),
        summary: job.result?.summary ?? "",
        usage,
      });
    } catch (e) {
      log(`job ${job.id}: ledger write failed: ${errMessage(e)}`);
    }
  }

  #evictOldJobs(protectId?: string): void {
    const terminal: Array<[string, number]> = [];
    for (const [id, tracked] of this.#jobs) {
      if (tracked.job.state !== "running") {
        terminal.push([id, tracked.job.finishedAt ?? tracked.job.createdAt]);
      }
    }
    if (terminal.length <= this.#maxRetainedJobs) return;
    terminal.sort((a, b) => a[1] - b[1]);
    let toEvict = terminal.length - this.#maxRetainedJobs;
    for (const [id] of terminal) {
      if (toEvict <= 0) break;
      if (id === protectId) continue;
      const key = this.#jobs.get(id)?.idempotencyKey;
      if (key !== undefined && this.#keys.get(key)?.jobId === id) this.#keys.delete(key);
      this.#jobs.delete(id);
      toEvict--;
    }
  }

  #clampTimeout(ms: number | undefined): number {
    if (typeof ms !== "number" || Number.isNaN(ms)) return this.#defaultTimeoutMs;
    return Math.min(Math.max(ms, 0), this.#maxTimeoutMs);
  }

  // ── Signal handling (opt-in; the server owns process.exit, this only reaps) ─

  #installSignalHandlers(): void {
    const reap = (signal: NodeJS.Signals): void => {
      log(`JobStore: received ${signal}, reaping tracked children`);
      void this.shutdown();
    };
    const sigint = (): void => reap("SIGINT");
    const sigterm = (): void => reap("SIGTERM");
    process.on("SIGINT", sigint);
    process.on("SIGTERM", sigterm);
    this.#signalHandlers = { sigint, sigterm };
  }

  #removeSignalHandlers(): void {
    if (!this.#signalHandlers) return;
    process.off("SIGINT", this.#signalHandlers.sigint);
    process.off("SIGTERM", this.#signalHandlers.sigterm);
    this.#signalHandlers = undefined;
  }
}

/** Create a fresh private temp dir for this store's job logs. */
function mkdtempLogDir(): string {
  return mkdtempSync(join(tmpdir(), "sdd-jobs-"));
}

/** Parse an `SDD_DEPTH` value: a positive integer, anything else is depth 0. */
export function parseDepth(raw: string | undefined): number {
  if (!raw) return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const JSON_FENCE_RE = /SDD_JSON_BEGIN\s*([\s\S]*?)\s*SDD_JSON_END/g;

function extractAndValidateJson(
  stdout: string,
  schema: Record<string, unknown>,
): { ok: true; value: unknown } | { ok: false; error: string } {
  let candidate: string | undefined;
  for (const m of stdout.matchAll(JSON_FENCE_RE)) candidate = m[1];
  const rawJson = (candidate ?? stdout).trim();
  if (!rawJson) return { ok: false, error: "missing SDD_JSON_BEGIN...SDD_JSON_END block" };

  let value: unknown;
  try {
    value = JSON.parse(rawJson);
  } catch (e) {
    return { ok: false, error: `invalid JSON (${errMessage(e)})` };
  }

  const err = validateJsonSchema(value, schema, "$");
  if (err) return { ok: false, error: err };
  return { ok: true, value };
}

function matchesJsonType(value: unknown, typeName: string): boolean {
  switch (typeName) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    default:
      return true;
  }
}

function validateJsonSchema(value: unknown, schema: Record<string, unknown>, path: string): string | null {
  if ("const" in schema && !Object.is(value, schema.const)) {
    return `${path}: expected constant ${JSON.stringify(schema.const)}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => Object.is(e, value) || JSON.stringify(e) === JSON.stringify(value))) {
    return `${path}: value must be one of ${JSON.stringify(schema.enum)}`;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type.filter((t): t is string => typeof t === "string") : typeof schema.type === "string" ? [schema.type] : [];
    if (types.length > 0 && !types.some((t) => matchesJsonType(value, t))) {
      return `${path}: expected type ${types.join(" | ")}`;
    }
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      return `${path}: string shorter than minLength ${schema.minLength}`;
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      return `${path}: string longer than maxLength ${schema.maxLength}`;
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return `${path}: number ${value} < minimum ${schema.minimum}`;
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return `${path}: number ${value} > maximum ${schema.maximum}`;
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return `${path}: array shorter than minItems ${schema.minItems}`;
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return `${path}: array longer than maxItems ${schema.maxItems}`;
    }
    if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
      const itemSchema = schema.items as Record<string, unknown>;
      for (let i = 0; i < value.length; i++) {
        const err = validateJsonSchema(value[i], itemSchema, `${path}[${i}]`);
        if (err) return err;
      }
    }
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      const missing = schema.required.filter((k): k is string => typeof k === "string" && !Object.hasOwn(rec, k));
      if (missing.length > 0) {
        return `${path}: missing required field(s): ${missing.join(", ")}`;
      }
    }
    const props =
      schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : undefined;
    if (props) {
      for (const [k, propSchema] of Object.entries(props)) {
        if (!Object.hasOwn(rec, k)) continue;
        if (propSchema && typeof propSchema === "object" && !Array.isArray(propSchema)) {
          const err = validateJsonSchema(rec[k], propSchema as Record<string, unknown>, `${path}.${k}`);
          if (err) return err;
        }
      }
    }
    if (schema.additionalProperties === false && props) {
      const extras = Object.keys(rec).filter((k) => !Object.hasOwn(props, k));
      if (extras.length > 0) return `${path}: unexpected property(ies): ${extras.join(", ")}`;
    }
  }
  return null;
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
