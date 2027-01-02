import { dlopen, FFIType, read as ffiRead } from "bun:ffi";
import { spawn as nodeSpawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { discoverAdapters } from "../adapters/discover.ts";
import { defaultDaemonConfig, probeDaemonHealth, trimBase, type DaemonClientConfig, type DaemonHealth } from "./client.ts";
import { DEFAULT_DAEMON_CONFIG } from "./types.ts";

// ── Constants ───────────────────────────────────────────────────────────────

export const WORKER_LAUNCH_AGENT_LABEL = "dev.ryanthedev.sdd.worker";
/** The planner service: a second worker that only o3b's planner talks to. */
export const PLANNER_LAUNCH_AGENT_LABEL = "dev.ryanthedev.sdd.planner";
export const PLANNER_PORT = 9081;
export const DAEMON_PID_FILE = "daemon-pids.json";
/** Per-state-dir lock serializing start/stop/install/uninstall across processes. */
export const DAEMON_LOCK_FILE = "daemon.lock";

type Env = Readonly<Record<string, string | undefined>>;

// ── Pure helpers ────────────────────────────────────────────────────────────

/** `${XDG_STATE_HOME:-~/.local/state}/sdd` — the same root as the rest of sdd's state. */
export function defaultDaemonStateDir(env: Env = process.env, home: string = homedir()): string {
  const stateHome = env.XDG_STATE_HOME || join(home, ".local", "state");
  return join(stateHome, "sdd");
}

/** A folder beside the ordinary worker's, so the two share no state. */
export function plannerStateDir(env: Env = process.env, home: string = homedir()): string {
  return `${defaultDaemonStateDir(env, home)}-planner`;
}

/** Strip `[...]` from an IPv6 literal and reject anything that cannot be a bare host. */
function bareHost(host: string): string {
  const h = host.trim().replace(/^\[(.*)\]$/, "$1");
  if (h === "" || /[\s"'\\[\]<>&/]/.test(h)) {
    throw new TypeError(`daemon host must be a bare hostname or IP literal, got ${JSON.stringify(host)}`);
  }
  return h;
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

interface PlistSpec {
  label: string;
  programArguments: readonly string[];
  env?: Readonly<Record<string, string>>;
  logPath: string;
  workingDirectory?: string;
}

function renderPlist(spec: PlistSpec): string {
  const s = (v: string) => `<string>${xmlEscape(v)}</string>`;
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  ${s(spec.label)}`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...spec.programArguments.map((a) => `    ${s(a)}`),
    `  </array>`,
  ];
  if (spec.env && Object.keys(spec.env).length > 0) {
    lines.push(`  <key>EnvironmentVariables</key>`, `  <dict>`);
    for (const [k, v] of Object.entries(spec.env)) lines.push(`    <key>${xmlEscape(k)}</key>`, `    ${s(v)}`);
    lines.push(`  </dict>`);
  }
  if (spec.workingDirectory !== undefined) lines.push(`  <key>WorkingDirectory</key>`, `  ${s(spec.workingDirectory)}`);
  lines.push(
    `  <key>RunAtLoad</key>`,
    `  <true/>`,
    `  <key>KeepAlive</key>`,
    `  <true/>`,
    `  <key>ThrottleInterval</key>`,
    `  <integer>10</integer>`,
    `  <key>StandardOutPath</key>`,
    `  ${s(spec.logPath)}`,
    `  <key>StandardErrorPath</key>`,
    `  ${s(spec.logPath)}`,
    `</dict>`,
    `</plist>`,
    ``,
  );
  return lines.join("\n");
}

/** argv for the worker; shared by the spawn path and the plist. */
export function workerArgv(bunBin: string, workerEntryPath: string): string[] {
  return [bunBin, "run", workerEntryPath];
}

/** The address variables the worker reads (`defaultDaemonConfig`). */
export function workerDaemonEnv(opts: { host: string; workerPort: number }): Record<string, string> {
  return {
    SDD_DAEMON_HOST: bareHost(opts.host),
    SDD_WORKER_PORT: String(opts.workerPort),
  };
}

export interface WorkerLaunchAgentPlistOptions {
  mcpToken?: string;
  pluginDirs?: string;
  adapterDirs?: string;
  configHome?: string;
  /** bun executable. launchd needs an absolute path. Default `bun`. */
  bunBin?: string;
  workerEntryPath: string;
  /** Worker bind address. Default `127.0.0.1`. */
  host?: string;
  /** Default 9080. */
  workerPort?: number;
  logPath: string;
  workingDirectory?: string;
  /** `PATH` for the worker, so it can find harness CLIs (launchd's default PATH is minimal). */
  path?: string;
}

/** LaunchAgent plist for the sdd worker (Label `dev.ryanthedev.sdd.worker`). Pure. */
export function buildWorkerLaunchAgentPlist(opts: WorkerLaunchAgentPlistOptions): string {
  const host = opts.host ?? DEFAULT_DAEMON_CONFIG.host;
  const env: Record<string, string> = {
    ...workerDaemonEnv({
      host,
      workerPort: opts.workerPort ?? DEFAULT_DAEMON_CONFIG.workerPort,
    }),
    ...(opts.mcpToken ? { SDD_MCP_TOKEN: opts.mcpToken } : {}),
    ...(opts.pluginDirs ? { SDD_PLUGIN_DIRS: opts.pluginDirs } : {}),
    ...(opts.adapterDirs ? { SDD_ADAPTER_DIRS: opts.adapterDirs } : {}),
    ...(opts.configHome ? { XDG_CONFIG_HOME: opts.configHome } : {}),
    ...(opts.path !== undefined ? { PATH: opts.path } : {}),
  };
  return renderPlist({
    label: WORKER_LAUNCH_AGENT_LABEL,
    programArguments: workerArgv(opts.bunBin ?? "bun", opts.workerEntryPath),
    env,
    logPath: opts.logPath,
    ...(opts.workingDirectory !== undefined ? { workingDirectory: opts.workingDirectory } : {}),
  });
}

// ── Injectable dependencies ─────────────────────────────────────────────────

export interface DaemonSpawnRequest {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  /** stdout and stderr are appended here. */
  logPath: string;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface DaemonManagerFs {
  mkdir(path: string, mode: number): Promise<void>;
  /** Write `data` so the file ends with exactly `mode` (not just on create). */
  writeFile(path: string, data: string, mode: number): Promise<void>;
  /** File contents, or `null` when it does not exist. */
  readFile(path: string): Promise<string | null>;
  /** Remove a file; `true` when it existed. */
  remove(path: string): Promise<boolean>;
}

export interface DaemonManagerDeps {
  /** Spawn a detached child (argv array, no shell); returns its pid or throws. */
  spawn(req: DaemonSpawnRequest): { pid: number };
  fetch: typeof globalThis.fetch;
  fs: DaemonManagerFs;
  /** Send a signal; `false` when the process no longer exists. */
  signal(pid: number, signal: "SIGTERM" | "SIGKILL"): boolean;
  isAlive(pid: number): boolean;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** Run a short command (launchctl, ps) from an argv array. */
  runCommand(argv: string[]): Promise<CommandResult>;
  uid(): number;
  /** Resolve an executable on PATH to an absolute path, or `null`. */
  which(bin: string): string | null;
  /**
   * Try to take an exclusive interprocess lock on `path` without blocking.
   * Returns a release handle, or `null` when another holder has it. The lock
   * must die with its holder (the default is `flock(2)`, released by the
   * kernel on close or process exit), so a crash never leaves a stale lock.
   */
  tryLock(path: string): DaemonLock | null;
}

export interface DaemonLock {
  release(): void;
}

function errCode(e: unknown): string | undefined {
  if (typeof e === "object" && e !== null && "code" in e) {
    const c = e.code;
    return typeof c === "string" ? c : undefined;
  }
  return undefined;
}

const nodeFs: DaemonManagerFs = {
  async mkdir(path, mode) {
    await mkdir(path, { recursive: true, mode });
  },
  async writeFile(path, data, mode) {
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    const fh = await open(tmp, "w", mode);
    try {
      await fh.writeFile(data);
    } finally {
      await fh.close();
    }
    await chmod(tmp, mode);
    await rename(tmp, path);
  },
  async readFile(path) {
    try {
      return await readFile(path, "utf8");
    } catch (e) {
      if (errCode(e) === "ENOENT") return null;
      throw e;
    }
  },
  async remove(path) {
    try {
      await rm(path);
      return true;
    } catch (e) {
      if (errCode(e) === "ENOENT") return false;
      throw e;
    }
  },
};

function defaultSpawn(req: DaemonSpawnRequest): { pid: number } {
  const [cmd, ...args] = req.argv;
  if (cmd === undefined) throw new TypeError("spawn: empty argv");
  const fd = openSync(req.logPath, "a", 0o600);
  try {
    const child = nodeSpawn(cmd, args, { cwd: req.cwd, env: req.env, detached: true, shell: false, stdio: ["ignore", fd, fd] });
    // A spawn failure (ENOENT) is reported asynchronously; pid is undefined synchronously, which we throw on.
    child.on("error", () => undefined);
    if (child.pid === undefined) throw new Error(`failed to spawn ${cmd} (is it installed and on PATH?)`);
    child.unref();
    return { pid: child.pid };
  } finally {
    closeSync(fd);
  }
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return errCode(e) === "EPERM";
  }
}

function defaultSignal(pid: number, signal: "SIGTERM" | "SIGKILL"): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (e) {
    if (errCode(e) === "ESRCH") return false;
    throw e;
  }
}

const LOCK_EX = 2;
const LOCK_NB = 4;
const EWOULDBLOCK = process.platform === "linux" ? 11 : 35;

interface LibC {
  flock(fd: number, op: number): number;
  errno(): number;
}

let libc: LibC | undefined;

const FLOCK_SIG = { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } as const;
const ERRNO_SIG = { args: [], returns: FFIType.ptr } as const;

function loadLibC(): LibC {
  if (libc) return libc;
  const [flock, errnoPtr] =
    process.platform === "darwin"
      ? ((l) => [l.symbols.flock, l.symbols.__error] as const)(dlopen("libc.dylib", { flock: FLOCK_SIG, __error: ERRNO_SIG }))
      : ((l) => [l.symbols.flock, l.symbols.__errno_location] as const)(dlopen("libc.so.6", { flock: FLOCK_SIG, __errno_location: ERRNO_SIG }));
  libc = {
    flock: (fd, op) => flock(fd, op),
    errno: () => {
      const ptr = errnoPtr();
      if (ptr === null) throw new Error("libc: null errno pointer");
      return ffiRead.i32(ptr, 0);
    },
  };
  return libc;
}

export function defaultTryLock(path: string): DaemonLock | null {
  const c = loadLibC();
  const fd = openSync(path, "a", 0o600);
  if (c.flock(fd, LOCK_EX | LOCK_NB) === 0) {
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        closeSync(fd);
      },
    };
  }
  const errno = c.errno();
  closeSync(fd);
  if (errno === EWOULDBLOCK) return null;
  throw new Error(`flock(${path}) failed with errno ${errno}`);
}

async function defaultRunCommand(argv: string[]): Promise<CommandResult> {
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stdout, stderr };
}

export function defaultDaemonManagerDeps(): DaemonManagerDeps {
  return {
    spawn: defaultSpawn,
    fetch: globalThis.fetch,
    fs: nodeFs,
    signal: defaultSignal,
    isAlive: defaultIsAlive,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    runCommand: defaultRunCommand,
    uid: () => process.getuid?.() ?? 0,
    which: (bin) => Bun.which(bin),
    tryLock: defaultTryLock,
  };
}

// ── Options & paths ─────────────────────────────────────────────────────────

export interface DaemonManagerOptions {
  /** Daemon location. Default `defaultDaemonConfig(env)` (loopback). */
  config?: DaemonClientConfig;
  /** State root. Default `defaultDaemonStateDir(env)`. */
  stateDir?: string;
  /** Environment used for config defaults and passed (plus the daemon vars) to the worker. Default `process.env`. */
  env?: Env;
  /** Default `bun`. */
  bunBin?: string;
  /** Default the sibling `worker.ts`. */
  workerEntryPath?: string;
  /** Ceiling on each health wait. Default 30 s. */
  healthTimeoutMs?: number;
  /** Health probe cadence. Default 250 ms. */
  healthPollMs?: number;
  /** SIGTERM → SIGKILL grace. Default 10 s. */
  stopGraceMs?: number;
  /** How long a lifecycle op waits for another one holding the state-dir lock. Default 120 s. */
  lockTimeoutMs?: number;
  deps?: Partial<DaemonManagerDeps>;
}

export interface DaemonPaths {
  stateDir: string;
  pidFile: string;
  lockFile: string;
  logDir: string;
  workerLog: string;
}

export function daemonPaths(stateDir: string): DaemonPaths {
  const logDir = join(stateDir, "logs");
  return {
    stateDir,
    pidFile: join(stateDir, DAEMON_PID_FILE),
    lockFile: join(stateDir, DAEMON_LOCK_FILE),
    logDir,
    workerLog: join(logDir, "worker.log"),
  };
}

interface Resolved {
  config: DaemonClientConfig;
  env: Env;
  paths: DaemonPaths;
  deps: DaemonManagerDeps;
  bunBin: string;
  workerEntryPath: string;
  healthTimeoutMs: number;
  healthPollMs: number;
  stopGraceMs: number;
  lockTimeoutMs: number;
}

function resolveOpts(opts: DaemonManagerOptions): Resolved {
  const env = opts.env ?? process.env;
  const base = defaultDaemonManagerDeps();
  const deps: DaemonManagerDeps = { ...base, ...opts.deps };
  return {
    config: opts.config ?? defaultDaemonConfig(env),
    env,
    paths: daemonPaths(opts.stateDir ?? defaultDaemonStateDir(env)),
    deps,
    bunBin: opts.bunBin ?? "bun",
    workerEntryPath: opts.workerEntryPath ?? resolve(import.meta.dir, "worker.ts"),
    healthTimeoutMs: opts.healthTimeoutMs ?? 30_000,
    healthPollMs: opts.healthPollMs ?? 250,
    stopGraceMs: opts.stopGraceMs ?? 10_000,
    lockTimeoutMs: opts.lockTimeoutMs ?? 120_000,
  };
}

// ── Lifecycle lock ──────────────────────────────────────────────────────────

/**
 * Run `fn` holding the per-state-dir lifecycle lock, so overlapping
 * start/stop/install/uninstall calls (in this or another process) never
 * interleave their pid-file and process mutations.
 */
async function withLifecycleLock<T>(r: Resolved, fn: () => Promise<T>): Promise<T> {
  await r.deps.fs.mkdir(r.paths.stateDir, 0o700);
  const deadline = r.deps.now() + r.lockTimeoutMs;
  let lock = r.deps.tryLock(r.paths.lockFile);
  while (lock === null) {
    if (r.deps.now() >= deadline) {
      throw new Error(`another sdd daemon lifecycle operation holds ${r.paths.lockFile}; gave up after ${r.lockTimeoutMs}ms`);
    }
    await r.deps.sleep(Math.min(100, r.healthPollMs));
    lock = r.deps.tryLock(r.paths.lockFile);
  }
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

// ── PID file ────────────────────────────────────────────────────────────────

export interface DaemonPidRecord {
  pid: number;
  argv: string[];
  startedAt: string;
}

export interface DaemonPidFile {
  version: 1;
  host: string;
  worker?: DaemonPidRecord;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parsePidRecord(v: unknown): DaemonPidRecord | undefined {
  if (!isRecord(v)) return undefined;
  const { pid, argv, startedAt } = v;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) return undefined;
  // An empty argv or empty argument would make the ownership check vacuous.
  if (!Array.isArray(argv) || argv.length < 2 || !argv.every((a): a is string => typeof a === "string" && a !== "")) return undefined;
  return { pid, argv, startedAt: typeof startedAt === "string" ? startedAt : "" };
}

/** Parse `daemon-pids.json`. Throws on a corrupt file rather than guessing pids. */
export function parseDaemonPidFile(text: string): DaemonPidFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${DAEMON_PID_FILE} is not valid JSON`);
  }
  if (!isRecord(raw) || raw.version !== 1) throw new Error(`${DAEMON_PID_FILE} has an unrecognized shape`);
  const worker = parsePidRecord(raw.worker);
  return {
    version: 1,
    host: typeof raw.host === "string" ? raw.host : "",
    ...(worker ? { worker } : {}),
  };
}

async function readPidFile(r: Resolved): Promise<DaemonPidFile | null> {
  const text = await r.deps.fs.readFile(r.paths.pidFile);
  return text === null ? null : parseDaemonPidFile(text);
}

async function writePidFile(r: Resolved, file: DaemonPidFile): Promise<void> {
  await r.deps.fs.writeFile(r.paths.pidFile, `${JSON.stringify(file, null, 2)}\n`, 0o600);
}

// ── Process inspection ──────────────────────────────────────────────────────

export interface DaemonProcessState {
  pid: number | null;
  /** The recorded process is running AND is still the process we spawned. */
  alive: boolean;
  /** A live pid whose command line no longer matches what we spawned (pid reuse). */
  stale: boolean;
}

/** `ps -o <field>=` for one pid; `null` when the pid is gone. Throws when ps fails on a live pid. */
async function psField(r: Resolved, pid: number, field: "comm" | "command"): Promise<string | null> {
  const ps = await r.deps.runCommand(["ps", "-ww", "-p", String(pid), "-o", `${field}=`]);
  if (ps.exitCode === 0) return ps.stdout.replace(/\r?\n$/, "");
  if (!r.deps.isAlive(pid)) return null;
  throw commandError(`ps -p ${pid} (process is alive; cannot verify ownership)`, ps);
}

/** ps `comm` is argv[0] on macOS and the kernel name (≤15 chars) on Linux. */
function executableMatches(comm: string, argv0: string): boolean {
  const c = comm.trim();
  if (c === "") return false;
  if (c === argv0 || basename(c) === basename(argv0)) return true;
  return c.length === 15 && basename(argv0).startsWith(c);
}

/**
 * A recorded pid is ours only while it is alive AND its executable matches the
 * argv[0] we spawned AND its full command line is exactly the argv we spawned.
 * This keeps a stale pid file (e.g. after reboot) from signalling an unrelated
 * process that reused the pid. A ps failure on a live pid throws: the pid is
 * never reported dead (or signalled) on an inspection we could not complete.
 */
async function inspect(r: Resolved, rec: DaemonPidRecord | undefined): Promise<DaemonProcessState> {
  if (!rec) return { pid: null, alive: false, stale: false };
  if (!r.deps.isAlive(rec.pid)) return { pid: rec.pid, alive: false, stale: false };
  const argv0 = rec.argv[0];
  const comm = await psField(r, rec.pid, "comm");
  const command = comm === null ? null : await psField(r, rec.pid, "command");
  if (comm === null || command === null || argv0 === undefined) return { pid: rec.pid, alive: false, stale: false };
  const ours = executableMatches(comm, argv0) && command.trim() === rec.argv.join(" ");
  return { pid: rec.pid, alive: ours, stale: !ours };
}

// ── Status ──────────────────────────────────────────────────────────────────

export interface DaemonManagerStatus {
  healthy: boolean;
  health: DaemonHealth;
  worker: DaemonProcessState;
  pidFile: string;
  workerUrl: string;
}

async function statusOf(r: Resolved): Promise<DaemonManagerStatus> {
  const pids = await readPidFile(r);
  const [health, worker] = await Promise.all([
    probeDaemonHealth(r.config.workerUrl, 1_000, r.deps.fetch),
    inspect(r, pids?.worker),
  ]);
  return {
    healthy: health.healthy,
    health,
    worker,
    pidFile: r.paths.pidFile,
    workerUrl: r.config.workerUrl,
  };
}

/** Health of the daemon endpoints plus the state of the recorded pids. Never spawns or signals. */
export async function daemonStatus(opts: DaemonManagerOptions = {}): Promise<DaemonManagerStatus> {
  return statusOf(resolveOpts(opts));
}

// ── Start ───────────────────────────────────────────────────────────────────

export interface StartDaemonResult {
  /** `false` when a healthy daemon was already running (nothing spawned). */
  started: boolean;
  workerPid: number | null;
  status: DaemonManagerStatus;
}

async function httpOk(r: Resolved, url: string): Promise<boolean> {
  try {
    const res = await r.deps.fetch(url, { signal: AbortSignal.timeout(1_000) });
    await res.body?.cancel().catch(() => undefined);
    return res.ok;
  } catch {
    return false;
  }
}

async function waitHealthy(r: Resolved, what: string, pid: number, logPath: string, urls: string[]): Promise<void> {
  const deadline = r.deps.now() + r.healthTimeoutMs;
  for (;;) {
    if (!r.deps.isAlive(pid)) throw new Error(`${what} (pid ${pid}) exited before becoming healthy; see ${logPath}`);
    const oks = await Promise.all(urls.map((u) => httpOk(r, u)));
    if (oks.every(Boolean)) {
      // A port already held by another process answers health while our child dies on bind.
      if (!r.deps.isAlive(pid)) throw new Error(`${what} (pid ${pid}) exited before becoming healthy; see ${logPath}`);
      return;
    }
    if (r.deps.now() >= deadline) {
      throw new Error(`${what} (pid ${pid}) not healthy within ${r.healthTimeoutMs}ms (${urls.join(", ")}); see ${logPath}`);
    }
    await r.deps.sleep(r.healthPollMs);
  }
}

// Resolve explicit directories before the worker changes to its state directory.
function workerDirs(value: string | undefined): string | undefined {
  return value?.split(delimiter).map(s => s.trim()).filter(Boolean)
    .map(path => resolve(path)).join(delimiter);
}

function childEnv(r: Resolved, extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(r.env)) if (v !== undefined) env[k] = v;
  return { ...env, ...extra };
}

export async function startDaemon(opts: DaemonManagerOptions = {}): Promise<StartDaemonResult> {
  const r = resolveOpts(opts);
  return withLifecycleLock(r, () => startLocked(r));
}

async function startLocked(r: Resolved): Promise<StartDaemonResult> {
  const before = await statusOf(r);
  if (before.healthy && before.worker.alive) {
    return { started: false, workerPid: before.worker.pid, status: before };
  }
  if (before.worker.alive) {
    throw new Error(
      `sdd daemon processes are running but unhealthy (worker pid ${before.worker.pid ?? "-"}); run stop first`,
    );
  }

  if (before.health.worker) {
    // Something we did not spawn already serves these endpoints (e.g. the sdd
    // LaunchAgents). A fresh child would die on bind while the foreign daemon
    // answers health, so refuse instead of reporting a false start.
    const served = r.config.workerUrl;
    throw new Error(`sdd daemon endpoints are already served by another process (${served}); are the sdd LaunchAgents loaded?`);
  }

  const { paths, config, deps } = r;
  await deps.fs.mkdir(paths.stateDir, 0o700);
  await deps.fs.mkdir(paths.logDir, 0o700);

  const pidFile: DaemonPidFile = { version: 1, host: config.host };
  const spawned: DaemonPidRecord[] = [];
  try {
    const wArgv = workerArgv(r.bunBin, r.workerEntryPath);
    const wEnv = childEnv(
      r,
      workerDaemonEnv({ host: config.host, workerPort: config.workerPort }),
    );
    for (const key of ["SDD_PLUGIN_DIRS", "SDD_ADAPTER_DIRS"]) {
      const dirs = workerDirs(r.env[key]);
      if (dirs !== undefined) wEnv[key] = dirs;
    }
    const worker = deps.spawn({ argv: wArgv, env: wEnv, cwd: paths.stateDir, logPath: paths.workerLog });
    pidFile.worker = { pid: worker.pid, argv: wArgv, startedAt: new Date(deps.now()).toISOString() };
    spawned.push(pidFile.worker);
    await writePidFile(r, pidFile);
    await waitHealthy(r, "sdd worker", worker.pid, paths.workerLog, [`${trimBase(config.workerUrl)}/healthz`]);

    return {
      started: true,
      workerPid: worker.pid,
      status: await statusOf(r),
    };
  } catch (e) {
    const cleanupErrors: string[] = [];
    for (const rec of spawned.reverse()) {
      try {
        await terminate(r, rec.pid);
      } catch (ce) {
        cleanupErrors.push(ce instanceof Error ? ce.message : String(ce));
      }
    }
    if (cleanupErrors.length === 0) await deps.fs.remove(paths.pidFile);
    const msg = e instanceof Error ? e.message : String(e);
    const suffix = cleanupErrors.length > 0 ? ` (cleanup failed, pid file kept: ${cleanupErrors.join("; ")})` : "";
    throw new Error(`sdd daemon start failed: ${msg}${suffix}`, { cause: e });
  }
}

// ── Stop ────────────────────────────────────────────────────────────────────

export type StopOutcome = "terminated" | "killed" | "not-running" | "stale";

export interface StopDaemonResult {
  pidFileFound: boolean;
  worker: { pid: number | null; outcome: StopOutcome };
}

const KILL_WAIT_MS = 2_000;

async function waitDead(r: Resolved, pid: number, ms: number): Promise<boolean> {
  const deadline = r.deps.now() + ms;
  for (;;) {
    if (!r.deps.isAlive(pid)) return true;
    if (r.deps.now() >= deadline) return false;
    await r.deps.sleep(Math.min(100, r.healthPollMs));
  }
}

/** SIGTERM, wait up to `stopGraceMs`, then SIGKILL. Throws if it survives SIGKILL. */
async function terminate(r: Resolved, pid: number): Promise<"terminated" | "killed" | "not-running"> {
  if (!Number.isInteger(pid) || pid <= 1) throw new RangeError(`refusing to signal pid ${pid}`);
  if (!r.deps.isAlive(pid)) return "not-running";
  if (!r.deps.signal(pid, "SIGTERM")) return "not-running";
  if (await waitDead(r, pid, r.stopGraceMs)) return "terminated";
  if (!r.deps.signal(pid, "SIGKILL")) return "terminated";
  if (await waitDead(r, pid, KILL_WAIT_MS)) return "killed";
  throw new Error(`pid ${pid} survived SIGKILL`);
}

async function stopOne(r: Resolved, rec: DaemonPidRecord | undefined): Promise<{ pid: number | null; outcome: StopOutcome }> {
  if (!rec) return { pid: null, outcome: "not-running" };
  const state = await inspect(r, rec);
  if (state.stale) return { pid: rec.pid, outcome: "stale" };
  if (!state.alive) return { pid: rec.pid, outcome: "not-running" };
  return { pid: rec.pid, outcome: await terminate(r, rec.pid) };
}

export async function stopDaemon(opts: DaemonManagerOptions = {}): Promise<StopDaemonResult> {
  const r = resolveOpts(opts);
  return withLifecycleLock(r, () => stopLocked(r));
}

async function stopLocked(r: Resolved): Promise<StopDaemonResult> {
  const pids = await readPidFile(r);
  if (!pids) return { pidFileFound: false, worker: { pid: null, outcome: "not-running" } };
  const worker = await stopOne(r, pids.worker);
  await r.deps.fs.remove(r.paths.pidFile);
  return { pidFileFound: true, worker };
}

// ── launchd ─────────────────────────────────────────────────────────────────

export interface LaunchAgentOptions extends DaemonManagerOptions {
  /** Default `~/Library/LaunchAgents`. */
  launchAgentsDir?: string;
  /** Home used for the default `launchAgentsDir`. Default `os.homedir()`. */
  homeDir?: string;
  /** `PATH` baked into the worker plist. Default `env.PATH`. */
  path?: string;
}

export interface LaunchAgentInstallResult {
  domain: string;
  workerPlist: string;
  /** Labels that were already loaded and were booted out before re-bootstrapping. */
  replaced: string[];
}

export interface LaunchAgentUninstallEntry {
  label: string;
  plist: string;
  /** The label was loaded and has been booted out. */
  bootedOut: boolean;
  /** The plist file existed and was removed. */
  removedPlist: boolean;
}

function launchAgentsDirOf(opts: LaunchAgentOptions): string {
  return opts.launchAgentsDir ?? join(opts.homeDir ?? homedir(), "Library", "LaunchAgents");
}

function plistPath(dir: string, label: string): string {
  return join(dir, `${label}.plist`);
}

async function launchctl(r: Resolved, args: string[]): Promise<CommandResult> {
  return r.deps.runCommand(["launchctl", ...args]);
}

/** `launchctl print` exit status for "Could not find service … in domain". */
const LAUNCHCTL_NO_SUCH_SERVICE = 113;

/** Loaded / not loaded; any other launchctl failure (bad domain, permission, launchd) throws. */
async function isLoaded(r: Resolved, domain: string, label: string): Promise<boolean> {
  const res = await launchctl(r, ["print", `${domain}/${label}`]);
  if (res.exitCode === 0) return true;
  if (res.exitCode === LAUNCHCTL_NO_SUCH_SERVICE) return false;
  throw commandError(`launchctl print ${domain}/${label}`, res);
}

function commandError(what: string, res: CommandResult): Error {
  const detail = (res.stderr.trim() || res.stdout.trim() || "(no output)").slice(0, 500);
  return new Error(`${what} failed (exit ${res.exitCode}): ${detail}`);
}

const BOOTOUT_WAIT_MS = 10_000;

/** Boot out a label and wait until launchd no longer lists it (bootout returns before teardown finishes). */
async function bootout(r: Resolved, domain: string, label: string): Promise<void> {
  const res = await launchctl(r, ["bootout", `${domain}/${label}`]);
  if (res.exitCode !== 0) throw commandError(`launchctl bootout ${domain}/${label}`, res);
  const deadline = r.deps.now() + BOOTOUT_WAIT_MS;
  while (await isLoaded(r, domain, label)) {
    if (r.deps.now() >= deadline) throw new Error(`launchctl bootout ${domain}/${label}: still loaded after ${BOOTOUT_WAIT_MS}ms`);
    await r.deps.sleep(Math.min(100, r.healthPollMs));
  }
}

function absoluteBin(r: Resolved, bin: string): string {
  if (bin.startsWith("/")) return bin;
  const found = r.deps.which(bin);
  if (found === null) throw new Error(`cannot find ${bin} on PATH; launchd needs an absolute path (pass it explicitly)`);
  return found;
}

export async function installLaunchAgents(opts: LaunchAgentOptions = {}): Promise<LaunchAgentInstallResult> {
  const r = resolveOpts(opts);
  return withLifecycleLock(r, () => installLocked(r, opts));
}

async function installLocked(r: Resolved, opts: LaunchAgentOptions): Promise<LaunchAgentInstallResult> {
  const { paths, config, deps } = r;
  const dir = launchAgentsDirOf(opts);
  const bunBin = absoluteBin(r, r.bunBin);

  await deps.fs.mkdir(paths.stateDir, 0o700);
  await deps.fs.mkdir(paths.logDir, 0o700);
  await deps.fs.mkdir(dir, 0o755);

  const workerPlist = plistPath(dir, WORKER_LAUNCH_AGENT_LABEL);
  const pathEnv = opts.path ?? r.env.PATH;
  await deps.fs.writeFile(
    workerPlist,
    buildWorkerLaunchAgentPlist({
      bunBin,
      workerEntryPath: r.workerEntryPath,
      host: config.host,
      workerPort: config.workerPort,
      logPath: paths.workerLog,
      workingDirectory: paths.stateDir,
      mcpToken: r.env.SDD_MCP_TOKEN,
      pluginDirs: workerDirs(r.env.SDD_PLUGIN_DIRS),
      adapterDirs: workerDirs(r.env.SDD_ADAPTER_DIRS),
      configHome: r.env.XDG_CONFIG_HOME,
      ...(pathEnv !== undefined ? { path: pathEnv } : {}),
    }),
    0o600, // EnvironmentVariables may contain the MCP bearer token.
  );

  return { ...await loadAgent(r, WORKER_LAUNCH_AGENT_LABEL, workerPlist), workerPlist };
}

/** Start the job in `plist`, in place of a loaded one with the same label. */
async function loadAgent(r: Resolved, label: string, plist: string): Promise<{ domain: string; replaced: string[] }> {
  const domain = `gui/${r.deps.uid()}`;
  const replaced: string[] = [];
  if (await isLoaded(r, domain, label)) {
    await bootout(r, domain, label);
    replaced.push(label);
  }
  const res = await launchctl(r, ["bootstrap", domain, plist]);
  if (res.exitCode !== 0) throw commandError(`launchctl bootstrap ${domain} ${basename(plist)}`, res);
  return { domain, replaced };
}

export async function uninstallLaunchAgents(opts: LaunchAgentOptions = {}): Promise<LaunchAgentUninstallEntry[]> {
  const r = resolveOpts(opts);
  return withLifecycleLock(r, async () => [await removeAgent(r, WORKER_LAUNCH_AGENT_LABEL, launchAgentsDirOf(opts))]);
}

async function removeAgent(r: Resolved, label: string, dir: string): Promise<LaunchAgentUninstallEntry> {
  const domain = `gui/${r.deps.uid()}`;
  const plist = plistPath(dir, label);
  const loaded = await isLoaded(r, domain, label);
  if (loaded) await bootout(r, domain, label);
  const removedPlist = await r.deps.fs.remove(plist);
  return { label, plist, bootedOut: loaded, removedPlist };
}

// ── Planner service ─────────────────────────────────────────────────────────

export interface PlannerStatus {
  healthy: boolean;
  url: string;
  serviceId?: string;
  protocol?: number;
  /** The commit it runs. Null when its source is no Git checkout. */
  commit?: string | null;
}

export interface PlannerInstallResult extends PlannerStatus {
  plist: string;
  /** The planner agents in the given folder that can run. */
  agents: string[];
  stateDir: string;
  /** An installed planner service was stopped and replaced. */
  replaced: boolean;
}

// The address variables of the ordinary worker don't count here, or both would want the same port.
function resolvePlanner(opts: DaemonManagerOptions): Resolved {
  return resolveOpts({
    ...opts,
    config: opts.config ?? defaultDaemonConfig({ SDD_WORKER_PORT: String(PLANNER_PORT) }),
    stateDir: opts.stateDir ?? plannerStateDir(opts.env),
  });
}

async function plannerHealth(r: Resolved): Promise<PlannerStatus> {
  const url = r.config.workerUrl;
  let body: unknown;
  try {
    body = await (await r.deps.fetch(`${trimBase(url)}/healthz`, { signal: AbortSignal.timeout(1_000) })).json();
  } catch {
    return { healthy: false, url };
  }
  // An ordinary worker on this port has no service id.
  if (!isRecord(body) || body.ok !== true || typeof body.serviceId !== "string") return { healthy: false, url };
  return {
    healthy: true, url, serviceId: body.serviceId,
    ...(typeof body.protocol === "number" ? { protocol: body.protocol } : {}),
    commit: typeof body.commit === "string" ? body.commit : null,
  };
}

export async function plannerStatus(opts: DaemonManagerOptions = {}): Promise<PlannerStatus> {
  return plannerHealth(resolvePlanner(opts));
}

/** Install, update or restart the planner service, and wait until it answers. Its data stays. */
export async function installPlanner(agentsDir: string, opts: LaunchAgentOptions = {}): Promise<PlannerInstallResult> {
  const r = resolvePlanner(opts);
  const { paths, config, deps } = r;
  const source = resolve(agentsDir);
  // The service gets this PATH and leaves out an agent whose program is not on it.
  const agents = discoverAdapters(source).filter(a => deps.which(a.binary ?? a.name) !== null).map(a => a.name);
  if (agents.length === 0) throw new Error(`no planner agents in ${source} with their program on PATH`);
  const bunBin = absoluteBin(r, r.bunBin);
  return withLifecycleLock(r, async () => {
    const dir = launchAgentsDirOf(opts);
    await deps.fs.mkdir(paths.logDir, 0o700);
    await deps.fs.mkdir(dir, 0o755);
    const plist = plistPath(dir, PLANNER_LAUNCH_AGENT_LABEL);
    const path = opts.path ?? r.env.PATH;
    await deps.fs.writeFile(plist, renderPlist({
      label: PLANNER_LAUNCH_AGENT_LABEL,
      programArguments: [...workerArgv(bunBin, r.workerEntryPath), "--planner", paths.stateDir],
      // Only these. A codex command can read its environment, so no token or API key goes in here.
      env: {
        ...workerDaemonEnv({ host: config.host, workerPort: config.workerPort }),
        SDD_ADAPTER_DIRS: source,
        ...(path !== undefined ? { PATH: path } : {}),
      },
      logPath: paths.workerLog,
      workingDirectory: paths.stateDir,
    }), 0o600);
    const { replaced } = await loadAgent(r, PLANNER_LAUNCH_AGENT_LABEL, plist);
    const deadline = deps.now() + r.healthTimeoutMs;
    let status = await plannerHealth(r);
    while (!status.healthy) {
      if (deps.now() >= deadline) {
        throw new Error(`installed, but no planner service answers at ${config.workerUrl} after ${r.healthTimeoutMs}ms; see ${paths.workerLog}`);
      }
      await deps.sleep(r.healthPollMs);
      status = await plannerHealth(r);
    }
    return { ...status, plist, agents, stateDir: paths.stateDir, replaced: replaced.length > 0 };
  });
}

/** Stop the planner service and remove its job. Its data stays for the next install. */
export async function uninstallPlanner(opts: LaunchAgentOptions = {}): Promise<LaunchAgentUninstallEntry> {
  const r = resolvePlanner(opts);
  return withLifecycleLock(r, () => removeAgent(r, PLANNER_LAUNCH_AGENT_LABEL, launchAgentsDirOf(opts)));
}
