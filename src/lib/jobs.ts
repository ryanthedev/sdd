import { grokEnvironment } from "./grok5.ts";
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
import { type WriteStream, closeSync, constants, createWriteStream, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { RunContext, WorkUnit } from "../adapters/types.ts";
import { ERROR_CODES, type AdapterResult, type DispatchOpts, type ErrorCode, type Job, type JobState, type UsageRecord } from "../types.ts";
import { validateDispatchParams, validateJsonSchema } from "./json-schema.ts";
import { type AccountEnvironment, type ResolvedAccount, isolationKeys, loadAccounts, readAccountEnvFile, resolveAccount } from "./accounts.ts";
import { recordCooldown } from "./cooldown.ts";
import { classifyFailure } from "./error-classify.ts";
import { newJobId } from "./ids.ts";
import { appendJobHistory, historicalJob, loadJobHistory } from "./job-history.ts";
import { DurableDispatches } from "./durable-dispatch.ts";
import type { LedgerInput } from "./ledger.ts";
import { log } from "./log.ts";
import { ReadOnlyRemovedError } from "./read-only-removed.ts";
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
export const MAX_JOB_TIMEOUT_MS = 24 * 60 * 60 * 1000;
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

/** Probes inherit the same environment policy as adapter jobs. */
export function probeEnv(allowlist?: readonly string[], options?: AccountEnvironment): NodeJS.ProcessEnv | undefined {
  if (!allowlist && !options?.envFile && !options?.envOverrides && !process.env.SDD_MCP_TOKEN) return undefined;
  return buildChildEnv(allowlist, Number.parseInt(process.env.SDD_DEPTH ?? "0", 10) + 1, process.env, options);
}

/** Build child environment: filtered when `allowlist` is declared, else inherited. */
const DOTENV_LINE_RE = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^#\r\n]+?))[ \t]*(?:#.*)?$/;

function readUserDotenv(path: string): Record<string, string> {
  try {
    const lst = lstatSync(path);
    if (!lst.isFile() || lst.isSymbolicLink()) return {};
    if (process.getuid && lst.uid !== process.getuid()) return {};
    if (lst.mode & 0o022) return {};
    return parseDotenv(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

function parseDotenv(raw: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const m = DOTENV_LINE_RE.exec(line);
    if (!m) continue;
    const val = (m[2] ?? m[3] ?? m[4] ?? "").trim();
    if (val.length > 0) parsed[m[1]!] = val;
  }
  return parsed;
}

export function buildChildEnv(
  allowlist: readonly string[] | undefined,
  nextDepth: number,
  sourceEnv: NodeJS.ProcessEnv = process.env,
  options?: string | AccountEnvironment,
): NodeJS.ProcessEnv {
  // A string is the legacy shared dotenv path. Account files always use strict validation.
  const account = typeof options === "string" ? undefined : options;
  if (!allowlist && !account?.envOverrides && account?.envFile === undefined) {
    const { SDD_MCP_TOKEN: _token, OMNI_CONV_TOKEN: _conv, OMNI_TOKEN: _omni, OMNI_PANE: _pane, ...env } = sourceEnv;
    return { ...env, SDD_DEPTH: String(nextDepth) };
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
      !allowlist || envKeyMatches(k, BASE_ENV_PATTERNS) ||
      envKeyMatches(k, allowlist) ||
      (extraPatterns.length > 0 && envKeyMatches(k, extraPatterns))
    ) {
      out[k] = v;
    }
  }
  if (account?.envFile !== undefined) {
    const entries = parseDotenv(readAccountEnvFile(account.envFile));
    for (const [k, v] of Object.entries(entries)) {
      if (envKeyMatches(k, allowlist ?? []) && (account.envFileOverridesAmbient || out[k] === undefined)) out[k] = v;
    }
  } else if (allowlist && (allowlist.length > 0 || extraPatterns.length > 0)) {
    const xdg = sourceEnv.XDG_CONFIG_HOME;
    const defaultFile =
      sourceEnv === process.env
        ? join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config"), "sdd", ".env")
        : undefined;
    const file = typeof options === "string" ? options : defaultFile;
    if (file) {
      for (const [k, v] of Object.entries(readUserDotenv(file))) {
        if (out[k] !== undefined) continue;
        if (envKeyMatches(k, allowlist) || (extraPatterns.length > 0 && envKeyMatches(k, extraPatterns))) {
          out[k] = v;
        }
      }
    }
  }
  for (const [k, v] of Object.entries(account?.envOverrides ?? {})) {
    if (isolationKeys.has(k) || envKeyMatches(k, allowlist ?? [])) out[k] = v;
  }
  delete out.SDD_MCP_TOKEN;
  delete out.OMNI_CONV_TOKEN;
  delete out.OMNI_TOKEN;
  delete out.OMNI_PANE;
  out.SDD_DEPTH = String(nextDepth);
  return out;
}

/** Per-request hook, kept out of adapter options and child environments. */
export interface DispatchBinding {
  origin: string;
  bind(jobId: string): void;
  rollback(jobId: string): void;
}

/** Tunables for a JobStore instance. All optional; sane defaults for production. */
export interface JobStoreOptions {
  /** Enable durable structured requests on this worker only. */
  durablePath?: string;
  /** Synchronous, once per new dispatch. Throw to veto before spawn. */
  admit?: (request: { id: string; adapter: WorkUnit; prompt: string; opts: DispatchOpts }) => void;
  /** Safe to release a hold only after a confirmed write or a failed pre-spawn setup. */
  onSettle?: (job: Readonly<Job>, canRelease: boolean) => void;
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
   * Only literal true confirms a write. A throw is contained and leaves the hold in place.
   */
  ledger?: (entry: LedgerInput) => unknown;
  /** Apply accounting policy once, before publishing usage or writing the ledger. */
  settleUsage?: (jobId: string, usage: UsageRecord | null) => UsageRecord | null;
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
  accountsConfigPath?: string;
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
  poolKey: string;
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
function fingerprint(adapter: WorkUnit, prompt: string, opts: DispatchOpts, origin?: string): string {
  const request = [adapter.name, adapter.kind ?? "default", prompt, opts, origin];
  const json = JSON.stringify(request, (_, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  return createHash("sha256").update(json).digest("hex");
}

export class JobStore {
  readonly durable?: DurableDispatches;
  readonly instanceId = randomUUID();
  readonly #admit: JobStoreOptions["admit"];
  readonly #onSettle: JobStoreOptions["onSettle"];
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
  readonly #settleUsage: JobStoreOptions["settleUsage"];
  readonly #ledger: (entry: LedgerInput) => unknown;
  readonly #killGraceMs: number;
  readonly #pipeDrainGraceMs: number;
  readonly #maxOutputChars: number;
  readonly #maxRetainedJobs: number;
  readonly #maxDepth: number;
  readonly #pidRegistryPath?: string;
  readonly #historyPath?: string;
  readonly #accountsConfigPath?: string;
  readonly #cooldownPath?: string;
  readonly #historical = new Map<string, Job>();
  #signalHandlers?: { sigint: () => void; sigterm: () => void };
  #shuttingDown = false;
  #shutdownPromise?: Promise<void>;

  constructor(opts: JobStoreOptions = {}) {
    if (opts.durablePath !== undefined) this.durable = new DurableDispatches(opts.durablePath);
    this.#admit = opts.admit;
    this.#onSettle = opts.onSettle;
    this.#eventCapacity = opts.eventBufferSize ?? 500;
    this.#maxKeys = opts.maxIdempotencyKeys ?? 1000;
    for (const size of [this.#eventCapacity, this.#maxKeys]) {
      if (!Number.isSafeInteger(size) || size < 1) throw new RangeError("JobStore capacities must be positive integers");
    }
    this.#logDir = opts.logDir ?? mkdtempLogDir();
    this.#defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_WAIT_MS;
    this.#maxTimeoutMs = opts.maxTimeoutMs ?? MAX_WAIT_MS;
    this.#settleUsage = opts.settleUsage;
    this.#ledger = opts.ledger ?? (() => {});
    this.#killGraceMs = opts.killGraceMs ?? KILL_GRACE_MS;
    this.#pipeDrainGraceMs = opts.pipeDrainGraceMs ?? PIPE_DRAIN_GRACE_MS;
    this.#maxOutputChars = opts.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    this.#maxRetainedJobs = opts.maxRetainedJobs ?? DEFAULT_MAX_RETAINED_JOBS;
    this.#maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH;
    this.#pidRegistryPath = opts.pidRegistryPath;
    this.#historyPath = opts.historyPath;
    this.#accountsConfigPath = opts.accountsConfigPath;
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
  dispatch(adapter: WorkUnit, prompt: string, opts: DispatchOpts = {}, binding?: DispatchBinding): string {
    if (Object.hasOwn(opts, "readOnly")) {
      throw new ReadOnlyRemovedError();
    }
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

    const paramsError = validateDispatchParams(opts.params, adapter.paramSchema);
    if (paramsError) throw new TypeError(`dispatch: ${paramsError}`);

    let account: ResolvedAccount | undefined;
    if (opts.account !== undefined || this.#accountsConfigPath !== undefined) {
      const config = loadAccounts(this.#accountsConfigPath);
      if (opts.account !== undefined || Object.hasOwn(config.active, adapter.name)) {
        account = resolveAccount(config, adapter.name, opts.account);
        // The active account can change between the session check and this final config read.
        if (opts.resumeSessionId !== undefined && account.account !== opts.account) {
          throw new Error("Cannot resume a vendor session after an account change");
        }
        opts = { ...opts, account: account.account, ...(account.kind === "agy_home" && { noServer: true }) };
      }
    }
    const baseCwd = this.#resolveCwd(opts.cwd);
    const key = opts.idempotencyKey;
    let digest: string | undefined;
    let evict: string | undefined;
    if (key !== undefined) {
      if (typeof key !== "string") throw new TypeError("dispatch: idempotencyKey must be a string");
      digest = fingerprint(adapter, prompt, { ...opts, cwd: baseCwd }, binding?.origin);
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

    const job: Job = {
      id,
      adapter: adapter.name,
      ...(account && { account: account.account }),
      cwd: effectiveCwd,
      state: "running",
      logPath: join(this.#logDir, `${id}.log`),
      createdAt: Date.now(),
      kind: adapter.kind ?? "default",
    };
    let admitted = false;
    let bound = false;
    try {
      const argv = this.#buildArgv(adapter, prompt, effectiveOpts);
      this.#admit?.({ id, adapter, prompt, opts: effectiveOpts });
      admitted = this.#admit !== undefined;
      this.#openLogPath(job.logPath);
      binding?.bind(id);
      bound = binding !== undefined;
      // Last before the spawn: a key that has a job can no longer be refused.
      if (opts.durableKey !== undefined) {
        if (!this.durable) throw Error("Durable dispatch not configured");
        this.durable.attach(opts.durableKey, id, adapter.name);
      }
      this.#spawnAndTrack(job, adapter, argv, effectiveOpts, currentDepth + 1, account, worktree);
    } catch (e) {
      if (bound) binding?.rollback(id);
      if (admitted) {
        job.state = "failed";
        job.finishedAt = Date.now();
        job.result = {
          status: "failed",
          summary: `spawn error: ${errMessage(e)}`,
          artifacts: [],
          raw: "",
          errorCode: "spawn_error",
        };
        this.#notifySettle(job, true); // setup failed before spawn, no spend
      }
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

  historicalJob(jobId: string): Job | undefined {
    return this.#historyPath ? historicalJob(this.#historyPath, jobId) : undefined;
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
    if (!tracked.settled) tracked.job.termination ??= "cancelled";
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
    for (const tracked of running) {
      if (!tracked.terminated && !tracked.settled) tracked.job.termination = "interrupted";
      this.#killGroup(tracked);
    }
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
    const contracted = opts.contract === "none" ? promptWithSchema : adapter.injectContract(promptWithSchema);
    const argv = adapter.buildArgs(contracted, opts);
    if (!Array.isArray(argv) || argv.length === 0) {
      throw new TypeError(`dispatch: adapter "${adapter.name}" buildArgs must return a non-empty argv array`);
    }
    for (const arg of argv) {
      if (typeof arg === "string" && arg.includes("\0")) {
        throw new TypeError(`dispatch: adapter "${adapter.name}" returned a NUL byte in argv`);
      }
      if (typeof arg !== "string") {
        throw new TypeError(
          `dispatch: adapter "${adapter.name}" buildArgs must return only strings (argv array, never a shell string)`,
        );
      }
    }
    return argv;
  }

  #notifySettle(job: Job, canRelease: boolean): void {
    try {
      this.#onSettle?.({ ...job }, canRelease);
    } catch (e) {
      log(`job ${job.id}: onSettle failed: ${errMessage(e)}`);
    }
  }

  /** Ensure the log dir exists and the per-job log is writable — fail fast if not. */
  #openLogPath(logPath: string): void {
    try {
      mkdirSync(this.#logDir, { recursive: true });
    } catch (e) {
      throw new Error(`dispatch: cannot create log directory ${this.#logDir}: ${errMessage(e)}`);
    }
    try {
      closeSync(openSync(logPath, "a", 0o600)); // touch to prove writability before spawning
    } catch (e) {
      throw new Error(`dispatch: cannot open log file ${logPath}: ${errMessage(e)}`);
    }
  }

  /** Spawn the child (no shell, new process group), wire streaming + exit handling. */
  #spawnAndTrack(
    job: Job,
    adapter: WorkUnit,
    argv: string[],
    opts: DispatchOpts,
    nextDepth: number,
    account?: ResolvedAccount,
    worktree?: ManagedWorktree,
  ): void {
    const { id, cwd, logPath } = job;
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      detached: true, // new process group → cancel/shutdown can kill the whole group
      stdio: ["ignore", "pipe", "pipe"],
      env: adapter.name === "grok5"
        ? { ...grokEnvironment(account), SDD_DEPTH: String(nextDepth) }
        : buildChildEnv(adapter.envAllowlist, nextDepth, process.env, account), // filtered when allowlist declared; never written to log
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

    let resolveDone!: () => void;
    const done = new Promise<void>((res) => {
      resolveDone = res;
    });
    const tracked: TrackedJob = {
      poolKey: account?.poolKey ?? adapter.name,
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
        tracked.job.termination ??= "timeout";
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
          recordCooldown(tracked.poolKey, job.result.summary, undefined, this.#cooldownPath);
        }
        job.finishedAt = Date.now();
        if (tracked.opts.durableKey !== undefined) {
          try { this.durable!.finish(tracked.opts.durableKey, job); }
          catch (e) {
            // Durable callers read only the journal. Without a receipt they keep the key unresolved.
            log(`Job ${id} has no confirmed durable result: ${errMessage(e)}`);
          }
        }
        const confirmed = this.#record(tracked); // ledger line + usage, on EVERY terminal state; never throws
        this.#notifySettle(job, confirmed);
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
    /** What a job we ended leaves for recovery, as a suffix for its summary. */
    const note = (): string => {
      try {
        const text = adapter.terminatedNote?.(stdout);
        return text ? `; ${text}` : "";
      } catch {
        return "";
      }
    };

    if (tracked.timedOut) {
      job.state = "failed";
      job.result = {
        status: "failed",
        summary: `timed out after ${tracked.timeoutMs}ms${note()}`,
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
        summary: `terminated by signal ${signal}${note()}`,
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
        summary: `cancelled (exit code ${exitCode})${note()}`,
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
      if (result.cacheHit === true) {
        try {
          result = verifyReplay(result, job.cwd);
        } catch (error) {
          result = {
            status: "failed", errorCode: "contract_missing", artifacts: [], raw: stdout,
            summary: `cacheHit verification failed: ${errMessage(error)}`,
          };
        }
      }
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
      const checked = extractAndValidateJson(result.text ?? stdout, tracked.opts.outputSchema);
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
   * signal-killed, cancelled and parseResult-threw alike. Records settled usage
   * without changing the classification.
   */
  #record(tracked: TrackedJob): boolean {
    const { job, adapter } = tracked;
    let usage: UsageRecord | null = null;
    try {
      const ctx: RunContext = { cwd: job.cwd, opts: tracked.opts, startedAtMs: job.createdAt };
      usage = adapter.parseUsage?.(tracked.stdout.toString(), tracked.stderr.toString(), ctx) ?? null;
    } catch {
      usage = null;
    }
    try {
      if (this.#settleUsage) usage = this.#settleUsage(job.id, usage);
      if (usage) job.usage = usage;
      const ts = job.finishedAt ?? Date.now();
      return this.#ledger({
        ts,
        jobId: job.id,
        adapter: job.adapter,
        ...(job.account && { account: job.account }),
        kind: job.kind,
        cwd: job.cwd,
        state: job.state === "done" ? "done" : "failed",
        exitCode: tracked.exitCode,
        signal: tracked.signal,
        durationMs: Math.max(0, ts - job.createdAt),
        summary: job.result?.summary ?? "",
        usage,
      }) === true;
    } catch (e) {
      log(`job ${job.id}: ledger write failed: ${errMessage(e)}`);
      return false;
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

/** Hash in bounded chunks, checking the opened file rather than following a swapped symlink. */
export function artifactDigest(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw new Error("cached artifact must be a regular file");
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (offset < before.size) {
      const n = readSync(fd, buffer, 0, Math.min(buffer.length, before.size - offset), offset);
      if (!n) throw new Error("cached artifact truncated during verification");
      hash.update(buffer.subarray(0, n));
      offset += n;
    }
    const after = lstatSync(path);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.ctimeMs !== after.ctimeMs) {
      throw new Error("cached artifact changed during verification");
    }
    return `sha256:${hash.digest("hex")}`;
  } finally {
    closeSync(fd);
  }
}

function verifyReplay(result: AdapterResult, cwd: string): AdapterResult {
  const { artifacts, artifactDigests } = result;
  if (!Array.isArray(artifacts) || !artifacts.length || !artifactDigests || typeof artifactDigests !== "object" ||
      Array.isArray(artifactDigests) || Object.keys(artifactDigests).length !== artifacts.length) {
    throw new Error("expected one artifact digest per cached file");
  }
  const verified: Record<string, string> = {};
  for (const artifact of artifacts) {
    const path = resolve(cwd, artifact);
    if (realpathSync(path) !== path || Object.hasOwn(verified, path)) {
      throw new Error("expected distinct canonical regular files");
    }
    const expected = artifactDigests[path];
    if (!Object.hasOwn(artifactDigests, path) || typeof expected !== "string" ||
        !/^sha256:[a-f0-9]{64}$/.test(expected) ||
        expected !== artifactDigest(path)) {
      throw new Error("missing or mismatched artifact digest");
    }
    verified[path] = expected;
  }
  return { ...result, artifacts: [...artifacts], artifactDigests: verified };
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
