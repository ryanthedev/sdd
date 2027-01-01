import { checkGrokConfig, grokEnvironment, oauthLine, readCatalog } from "../lib/grok5.ts";
import { tmpdir } from "node:os";
import { mkdtempSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs, parseEnv, type ParseArgsOptionsConfig } from "node:util";
import { createSddHttpClient, type SddHttpClientOptions } from "../daemon/http-client.ts";
import {
  accountNameSchema,
  accountShellExports,
  defaultAccountsConfigPath,
  loadAccounts,
  readAccountEnvFile,
  resolveAccount,
  updateAccounts,
  type AccountCapacity,
  type AccountEntry,
  type ResolvedAccount,
} from "../lib/accounts.ts";
import {
  evaluateCandidate,
  judgedWindows,
  readQuotaSamples,
  usedInWindow,
  windowSeries,
  type AdapterObservation,
  type CandidateEvaluation,
  type QuotaSample,
  type RouterConfig,
} from "../lib/credit-policy.ts";
import { getTaskProfile } from "../lib/task-profiles.ts";
import { clearLimitsCache, readAdapterLimits } from "../lib/limits.ts";
import { capacityRollups, summaryConstraint, type OverviewPoolTotal } from "../lib/overview.ts";
import type { QuotaConstraint } from "../types.ts";
import { useAccount } from "../tools/accounts.ts";
import { formatGateDecision, gateContext, localDaemon, observePools, runGate, type QuotaReader } from "../tools/gate.ts";
import type { Runtime } from "../tools/runtime.ts";
import { createCliRuntime } from "./runtime.ts";
import type { CliIo } from "./sdd.ts";
import { formatEta } from "./status.ts";

export interface AccountDeps extends Partial<CliIo> {
  accountsConfigPath?: string;
  fetch?: SddHttpClientOptions["fetch"];
  run?: typeof runAuth;
  limits?: typeof readAdapterLimits;
  /** Binary lookup (tests); defaults to `Bun.which`, exactly as the gate does. */
  which?: (bin: string) => string | null;
  /** Runtime factory (tests inject hermetic state paths). Receives the accounts path in use. */
  runtime?: (accountsConfigPath: string) => Runtime;
  /** Warm QuotaPool reader (tests); defaults to the gate's own implicit localhost daemon selection. */
  daemonClient?: QuotaReader;
}

const PLAN_TIER = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const WINDOW_KEY = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VIEWS = ["concise", "capacity", "windows", "pace", "routing"] as const;
type View = (typeof VIEWS)[number];

function directoryKind(adapter: string) {
  switch (adapter) {
    case "claude":
      return "claude_config_dir";
    case "codex":
      return "codex_home";
    case "grok5": return "grok_home";
    case "agy":
      return "agy_home";
  }
}

function keyName(adapter: string) {
  if (adapter.startsWith("openai") || adapter.startsWith("gpt-")) return "OPENAI_API_KEY";
  if (adapter === "claude") return "ANTHROPIC_API_KEY";
  if (adapter === "codex") return "OPENAI_API_KEY";
  if (adapter.startsWith("gemini")) return "GEMINI_API_KEY";
  // The grok CLI ignores GROK_API_KEY ("You are not authenticated"), and the media API takes this one too.
  if (adapter === "grok") return "XAI_API_KEY";
  return adapter.toUpperCase().replace(/[^A-Z0-9]/g, "_") + "_API_KEY";
}

// Reject redirected parents as well as a redirected leaf. A sibling account is
// never an acceptable purge target, even if it lives below the managed root.
function managedHome(path: string, adapter: string, name: string, create: boolean) {
  const base = dirname(path);
  if (create) mkdirSync(base, { recursive: true, mode: 0o700 });
  let dir = realpathSync(base);
  for (const part of ["accounts", adapter, name]) {
    dir = join(dir, part);
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) {
      throw new Error("Refusing redirected managed account directory");
    }
  }
  return dir;
}

/**
 * Exclusive per-account add/login reservation under the managed parent: a 0600
 * lock file created with O_EXCL holding `{ token, pid, createdAt }`. The name
 * starts with "." so it can never collide with an account directory (account
 * names start with [a-z0-9]). A lock whose owner is dead (or that is unreadable
 * and older than 5s) is stale and is reclaimed. A live owner, including this
 * process, fails cleanly before any login spawns.
 *
 * The stale check, reclaim and acquire run inside a short meta-lock
 * (`<lock>.meta`, an exclusive mkdir released right after), so two racing
 * reclaimers can never both take the lock. Release re-checks our own token
 * under the same meta-lock, so a loser can never unlink a winner's lock.
 */
function reserveLogin(path: string, adapter: string, name: string): LoginLock {
  return reserve(path, [adapter], `.${name}.login.lock`, `Another add or login for ${adapter}@${name} is already in progress`);
}

/**
 * Reservation on one canonical credential dir/file, across adapters and names
 * (`accounts/.dir-<sha256>.lock`), so two adds under different names can never
 * authenticate into the same `--dir` at once.
 */
function reservePath(path: string, canonical: string): LoginLock {
  const digest = createHash("sha256").update(canonical).digest("hex");
  return reserve(path, [], `.dir-${digest}.lock`, "Another add for that account directory is already in progress");
}

function reserve(path: string, under: readonly string[], file: string, message: string): LoginLock {
  const base = dirname(path);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  let dir = realpathSync(base);
  for (const part of ["accounts", ...under]) {
    dir = join(dir, part);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) {
      throw new Error("Refusing redirected managed account directory");
    }
  }
  const lock = { path: join(dir, file), token: randomUUID() };
  const busy = () => new Error(message);
  const create = () => {
    const fd = openSync(lock.path, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ token: lock.token, pid: process.pid, createdAt: Date.now() }));
    } finally {
      closeSync(fd);
    }
  };
  withMetaLock(lock.path, () => {
    try {
      create();
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      if (!staleLock(lock.path)) throw busy();
      unlinkSync(lock.path);
      create();
    }
  });
  return lock;
}

interface LoginLock {
  path: string;
  token: string;
}

/**
 * Run `fn` holding `<lock>.meta` (exclusive mkdir). The critical section is a
 * few syscalls, so a contender spins briefly; a meta-lock older than 5s can
 * only be left by a killed process and is removed.
 */
function withMetaLock<T>(lock: string, fn: () => T): T {
  const meta = lock + ".meta";
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      mkdirSync(meta, { mode: 0o700 });
      break;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      const age = statSync(meta, { throwIfNoEntry: false });
      if (age && Date.now() - age.mtimeMs > 5000) {
        rmSync(meta, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error("Timed out waiting for the account reservation lock");
      Bun.sleepSync(5);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(meta, { recursive: true, force: true });
  }
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

/** Remove the reservation only while it still holds our own token. */
function releaseLogin(lock: LoginLock) {
  withMetaLock(lock.path, () => {
    let token: unknown;
    try {
      const parsed: unknown = JSON.parse(readFileSync(lock.path, "utf8"));
      if (parsed && typeof parsed === "object" && "token" in parsed) token = parsed.token;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      token = undefined;
    }
    if (token === lock.token) unlinkSync(lock.path);
  });
}

/** True when the lock's owner is provably gone, or the lock is unreadable and older than 5s. */
function staleLock(lock: string): boolean {
  let pid: unknown;
  try {
    const parsed: unknown = JSON.parse(readFileSync(lock, "utf8"));
    if (parsed && typeof parsed === "object" && "pid" in parsed) pid = parsed.pid;
  } catch {
    pid = undefined;
  }
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    try {
      return statSync(lock).isFile() && Date.now() - statSync(lock).mtimeMs > 5000;
    } catch {
      return false;
    }
  }
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
}

function purge(path: string, adapter: string, name: string, entry: AccountEntry) {
  if (entry.kind === "ambient") return;
  const target = entry.kind === "env_file" ? entry.envFile : entry.dir;
  const root = join(realpathSync(dirname(path)), "accounts");
  if (!realpathSync(target).startsWith(root + "/")) {
    throw new Error("Refusing to purge an external account path");
  }
  const dir = managedHome(path, adapter, name, false);
  const file = entry.kind === "env_file";
  const expected = file ? join(dir, ".env") : dir;
  if (
    lstatSync(target).isSymbolicLink() ||
    realpathSync(target) !== expected ||
    (file && !lstatSync(expected).isFile())
  ) {
    throw new Error("Refusing to purge a path outside this managed account");
  }
  rmSync(expected, { recursive: !file });
}

function createEntry(path: string, adapter: string, name: string, ambient: boolean, dir?: string, file?: string) {
  const kind = directoryKind(adapter);
  let entry: AccountEntry;
  if (ambient) entry = { kind: "ambient" };
  else if (file) entry = { kind: "env_file", envFile: resolve(file) };
  else if (kind) entry = { kind, dir: dir ? resolve(dir) : managedHome(path, adapter, name, true) };
  else {
    const envFile = join(managedHome(path, adapter, name, true), ".env");
    if (!lstatSync(envFile, { throwIfNoEntry: false })) {
      writeFileSync(envFile, `# Set the credential below\n${keyName(adapter)}=\n`, { flag: "wx", mode: 0o600 });
    }
    readAccountEnvFile(envFile);
    entry = { kind: "env_file", envFile };
  }
  return entry;
}

/**
 * Run a vendor auth command. `stdoutToStderr` sends an interactive login's
 * stdout to fd 2, so vendor prompts and URLs never corrupt `--json` output.
 */
export async function runAuth(cmd: string[], env: NodeJS.ProcessEnv, interactive: boolean, stdoutToStderr = false) {
  if (interactive) {
    const proc = Bun.spawn(cmd, { env, stdin: "inherit", stdout: stdoutToStderr ? 2 : "inherit", stderr: "inherit" });
    return { code: await proc.exited, text: "" };
  }
  const result = Bun.spawnSync(cmd, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15000 });
  return { code: result.exitCode, text: result.stdout.toString() + "\n" + result.stderr.toString() };
}

async function auth(pool: ResolvedAccount, login: boolean, run = runAuth, stdoutToStderr = false) {
  const { adapter, envOverrides, envFile } = pool;
  if (adapter === "grok5") {
    const env = grokEnvironment(pool);
    if (!login && run === runAuth) {
      const { code, raw } = await readCatalog(env);
      return { authenticated: code === 0 && oauthLine.test(raw) };
    }
    checkGrokConfig(env.GROK_HOME);
    const dir = mkdtempSync(join(tmpdir(), "g5-"));
    try {
      const cmd = ["grok", "--leader-socket", join(dir, "s"), "--no-auto-update", login ? "login" : "models"];
      const result = await run(cmd, env, login, stdoutToStderr);
      if (login && result.code !== 0) throw new Error("Interactive login failed");
      return { authenticated: result.code === 0 && (login || oauthLine.test(result.text)) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (envFile) {
    const vars = parseEnv(readAccountEnvFile(envFile));
    return { authenticated: !!vars[keyName(adapter)]?.trim() };
  }
  const cmd =
    adapter === "claude"
      ? ["claude", "auth", login ? "login" : "status"]
      : adapter === "codex"
        ? ["codex", "login", ...(login ? [] : ["status"])]
        : adapter === "agy"
          ? ["agy", "--no-server", "login", ...(login ? [] : ["--status"])]
          : undefined;
  if (!cmd) {
    if (login) throw new Error("No interactive login for this adapter");
    return { authenticated: !!process.env[keyName(adapter)]?.trim() };
  }
  const env = { ...process.env, ...envOverrides };
  if (envOverrides) {
    for (const key of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
    ])
      delete env[key];
  }
  const { code, text } = await run(cmd, env, login, stdoutToStderr).catch(() => {
    throw new Error("Unable to run " + adapter + " authentication command");
  });
  if (login && code !== 0) throw new Error("Interactive login failed");
  // Vendor output can include credentials. Extract only an email identity and a plan tier.
  // An interactive login's exit code is its verdict (its output goes to the terminal);
  // a status check needs affirmative vendor evidence, never just exit 0.
  const authenticated = code === 0 && (login || affirmativeStatus(adapter, text));
  const identity = authenticated
    ? text.match(/(?:^|["']?email["']?\s*[:=]|(?:logged|signed) in as)\s*["']?([\w.+-]+@[\w.-]+\.[a-z]{2,})/im)?.[1]
    : undefined;
  return { authenticated, identity, planTier: authenticated ? detectPlanTier(adapter, text) : undefined };
}

/** Affirmative, vendor-specific "authenticated" evidence. Empty or unrecognized output is not. */
function affirmativeStatus(adapter: string, text: string): boolean {
  switch (adapter) {
    case "claude": {
      const open = text.indexOf("{");
      const close = text.lastIndexOf("}");
      if (open < 0 || close < open) return false;
      try {
        const parsed: unknown = JSON.parse(text.slice(open, close + 1));
        return !!parsed && typeof parsed === "object" && "loggedIn" in parsed && parsed.loggedIn === true;
      } catch {
        return false;
      }
    }
    case "codex":
      // Anchored to a line start: "Not (currently) logged in" never matches.
      return /^\s*logged in\b/im.test(text);
    case "agy":
      return /^\s*signed in\b/im.test(text);
    default:
      return false;
  }
}

/**
 * `claude auth status` (JSON by default) reports `planTier` (e.g. `max_20x`).
 * Take only that field, validated against the accounts.json tier schema. The
 * coarser `subscriptionType` (`max`) is never mapped: it cannot tell 5x from 20x.
 */
function canDetectTier(adapter: string): boolean {
  return adapter === "claude";
}

function detectPlanTier(adapter: string, text: string): string | undefined {
  if (!canDetectTier(adapter)) return undefined;
  const tier = text.match(/"planTier"\s*:\s*"([^"]*)"/)?.[1];
  return tier !== undefined && PLAN_TIER.test(tier) ? tier : undefined;
}

// ---------- metadata flags (add / set) ----------

/** One parsed metadata change. `null` clears the field back to automatic. */
interface MetadataChange {
  planTier?: string | null;
  capacity?: AccountCapacity | null;
  reservePct?: number | null;
  priority?: number | null;
  explicitOnly?: boolean | null;
  label?: string | null;
}

function parsePlan(value: string): string | null {
  if (value === "auto") return null;
  if (!PLAN_TIER.test(value)) throw new Error("Invalid --plan (expected a tier like max_20x, or auto)");
  return value;
}

function parseUnits(value: string, flag: string): number {
  const n = Number(value);
  if (!value.trim() || !Number.isFinite(n) || n <= 0) throw new Error(`Invalid ${flag} (expected a positive number)`);
  return n;
}

/** `--capacity 20`, `--capacity 5h=20 --capacity weekly=10` (or `5h=20,weekly=10`), or `--capacity auto`. */
function parseCapacity(values: readonly string[]): AccountCapacity | null {
  const parts = values.flatMap((v) => v.split(",")).map((v) => v.trim());
  if (parts.length === 1 && parts[0] === "auto") return null;
  if (parts.length === 1 && !parts[0]!.includes("=")) return parseUnits(parts[0]!, "--capacity");
  const out: Record<string, number> = {};
  for (const part of parts) {
    const eq = part.indexOf("=");
    const key = part.slice(0, eq);
    if (eq <= 0 || !WINDOW_KEY.test(key) || Object.hasOwn(out, key)) {
      throw new Error("Invalid --capacity (expected <n>, <window>=<n>[,...], or auto)");
    }
    out[key] = parseUnits(part.slice(eq + 1), "--capacity");
  }
  return out;
}

function parseReserve(value: string): number | null {
  if (value === "auto") return null;
  const digits = value.replace(/%$/, "").trim();
  const n = Number(digits);
  if (!digits || !Number.isFinite(n) || n < 0 || n > 100) throw new Error("Invalid --reserve (expected 0-100, or auto)");
  return n;
}

function parsePriority(value: string, allowAuto: boolean): number | null {
  if (allowAuto && value === "auto") return null;
  const n = Number(value);
  if (!value.trim() || !Number.isFinite(n)) throw new Error("Invalid account location or priority");
  return n;
}

function parseMetadata(v: Record<string, string | boolean | (string | boolean)[] | undefined>, set: boolean): MetadataChange {
  const str = (key: string) => (typeof v[key] === "string" ? (v[key] as string) : undefined);
  const change: MetadataChange = {};
  const plan = str("plan");
  if (plan !== undefined) change.planTier = parsePlan(plan);
  const capacity = v.capacity;
  if (Array.isArray(capacity)) change.capacity = parseCapacity(capacity.filter((c) => typeof c === "string"));
  const reserve = str("reserve");
  if (reserve !== undefined) change.reservePct = parseReserve(reserve);
  const priority = str("priority");
  if (priority !== undefined) change.priority = parsePriority(priority, set);
  const label = str("label");
  if (label !== undefined) change.label = set && label === "" ? null : label;
  const explicit = v["explicit-only"];
  if (typeof explicit === "boolean") change.explicitOnly = explicit ? true : null;
  else if (typeof explicit === "string") {
    if (explicit !== "true" && explicit !== "false") throw new Error("Invalid --explicit-only (expected true or false)");
    change.explicitOnly = explicit === "true" ? true : null;
  }
  return change;
}

/** Apply routing metadata only. Never touches `kind`, `dir` or `envFile` (credentials stay where they are). */
function applyMetadata(entry: AccountEntry, change: MetadataChange): void {
  const put = <K extends keyof MetadataChange>(key: K) => {
    if (!Object.hasOwn(change, key)) return;
    const value = change[key];
    if (value === null || value === undefined) delete entry[key];
    else Object.assign(entry, { [key]: value });
  };
  put("planTier");
  put("capacity");
  put("reservePct");
  put("priority");
  put("explicitOnly");
  put("label");
}

// ---------- status (shared gate evaluator) ----------

interface StatusRow {
  adapter: string;
  account?: string;
  kind: AccountEntry["kind"];
  authenticated: boolean;
  authError?: string;
  identity?: string;
  planTier: string | null;
  status: CandidateEvaluation["status"] | null;
  healthy: boolean | null;
  headroomPct: number | null;
  usableUnits: number | null;
  unit: string | null;
  resetsAt: number | null;
  reason: string;
  /** The model the gate judged this row with (explicit --model, else the default profile's target). */
  effectiveModel?: string;
  evaluation: CandidateEvaluation | null;
  observation: AdapterObservation | null;
}

interface StatusReport {
  rows: StatusRow[];
  poolTotals: OverviewPoolTotal[];
  samples: QuotaSample[];
  config: RouterConfig;
  nowMs: number;
}

async function evaluateStatus(
  rt: Runtime,
  pools: ResolvedAccount[],
  opts: { refresh: boolean; model?: string },
  deps: AccountDeps,
): Promise<StatusReport> {
  const { config, all } = gateContext(rt);
  const byName = new Map(all.map((a) => [a.name, a]));
  const known = pools.filter((p) => byName.has(p.adapter));
  // The same probe + observation builder and the same pure evaluator as `sdd gate`,
  // so status can never disagree with gate about a multi-window harness.
  // Same warm-daemon selection as runGate: warm snapshots and daemon-only cooldowns count here too.
  const daemon = opts.refresh ? undefined : deps.daemonClient ?? await localDaemon(rt);
  const { observations, evalNowMs } = await observePools(rt, known, byName, config, {
    refresh: opts.refresh,
    ...(daemon && { daemon }),
    ...(deps.limits && { readLimits: deps.limits }),
    ...(deps.which && { which: deps.which }),
  });
  const samples = readQuotaSamples(rt.quotaSamplesPath);
  const defaultProfile = getTaskProfile(config.profiles, "default");
  const evaluated = new Map<ResolvedAccount, { ev: CandidateEvaluation; obs: AdapterObservation; model?: string }>();
  known.forEach((pool, i) => {
    const obs = observations[i]!;
    // Same model/kind the gate binds: an explicit --model, else the default
    // profile's target for this adapter (a customized default counts too).
    // Matches evaluateGate: the first default-profile target for this adapter,
    // whatever account it pins, decides the judged model/kind.
    const target = defaultProfile?.targets.find((t) => t.adapter === pool.adapter);
    const model = opts.model ?? target?.model;
    const kind = target?.kind ?? defaultProfile?.kind;
    evaluated.set(pool, {
      obs,
      ...(model !== undefined && { model }),
      ev: evaluateCandidate(obs, samples, config, evalNowMs, {
        ...(model !== undefined && { model }),
        ...(kind !== undefined && { kind }),
      }),
    });
  });
  const rows: StatusRow[] = [];
  for (const pool of pools) {
    let authError: string | undefined;
    const info = await auth(pool, false, deps.run).catch((error: unknown) => {
      if (pool.adapter !== "grok5") throw error;
      authError = error instanceof Error && error.message.startsWith("grok5:")
        ? error.message : "grok5: unable to verify OAuth login";
      return { authenticated: false, identity: undefined, planTier: undefined };
    });
    const hit = evaluated.get(pool);
    const ev = hit?.ev ?? null;
    const c = ev?.quota ? summaryConstraint(ev.quota) : null;
    rows.push({
      adapter: pool.adapter,
      ...(pool.account !== undefined && { account: pool.account }),
      kind: pool.kind,
      authenticated: info.authenticated,
      ...(authError && { authError }),
      ...(info.identity !== undefined && { identity: info.identity }),
      planTier: pool.planTier ?? ev?.quota?.planTier ?? info.planTier ?? null,
      status: ev?.status ?? null,
      healthy: ev?.healthy ?? null,
      headroomPct: ev?.headroomPct ?? null,
      usableUnits: c?.capacity ? c.usableUnits : null,
      unit: c?.capacity?.unit ?? null,
      resetsAt: c?.resetsAt ?? null,
      reason: authError ?? ev?.reason ?? "not a routable adapter (no quota evaluation)",
      ...(hit?.model !== undefined && { effectiveModel: hit.model }),
      evaluation: ev,
      observation: hit?.obs ?? null,
    });
  }
  return {
    rows,
    poolTotals: capacityRollups(rows.flatMap((r) => (r.evaluation ? [r.evaluation] : []))),
    samples,
    config,
    nowMs: evalNowMs,
  };
}

const label = (r: { adapter: string; account?: string }) => (r.account ? `${r.adapter}@${r.account}` : r.adapter);
const pct = (n: number | null) => (n === null ? "unknown" : `${n}%`);
const units = (n: number | null) => (n === null ? "?" : n.toFixed(2));

function authText(r: StatusRow) {
  if (r.authError) return r.authError;
  return r.authenticated ? (r.identity ?? "authenticated") : "not authenticated";
}

function conciseLine(r: StatusRow, nowMs: number) {
  const parts = [label(r), authText(r), r.status ?? "-", `${pct(r.headroomPct)} headroom`];
  if (r.planTier) parts.push(r.planTier);
  if (r.usableUnits !== null && r.unit) parts.push(`${units(r.usableUnits)} ${r.unit} usable`);
  if (r.resetsAt !== null) parts.push(`resets ${formatEta(r.resetsAt, nowMs)}`);
  return parts.join("  ");
}

function constraintLine(c: QuotaConstraint, nowMs: number) {
  const cap = c.capacity
    ? `capacity ${units(c.capacity.units)} ${c.capacity.unit} (${c.capacity.source})  remaining ${units(c.remainingUnits)}  usable ${units(c.usableUnits)}`
    : "capacity unknown";
  const reset = c.resetsAt === null ? "" : `  resets ${formatEta(c.resetsAt, nowMs)}`;
  return `    ${c.id}  used ${c.usedPct}% / stop ${c.stopPct}%  ${cap}${reset}`;
}

function totalLine(t: OverviewPoolTotal) {
  const sums = t.total === null ? "capacity unknown" : `${units(t.usable)}/${units(t.total)} ${t.unit} usable, ${units(t.remaining)} remaining`;
  const coverage = t.complete ? "" : `, ${t.unknownAccounts} unknown (incomplete coverage)`;
  return `  ${t.adapter} pool  ${sums} (${t.accounts} accounts${coverage})`;
}

function capacityView(report: StatusReport) {
  const lines: string[] = [];
  for (const r of report.rows) {
    const quota = r.evaluation?.quota;
    lines.push(`${label(r)}  tier ${r.planTier ?? "unknown"}${quota ? ` (${quota.planSource})` : ""}  ${r.status ?? "-"}`);
    if (r.authError) lines.push("    " + r.authError);
    if (!quota || !quota.constraints.length) lines.push("    no quota windows observed");
    else for (const c of quota.constraints) lines.push(constraintLine(c, report.nowMs));
  }
  if (report.poolTotals.length) lines.push("Pool totals", ...report.poolTotals.map(totalLine));
  return lines;
}

function windowsView(report: StatusReport) {
  const lines: string[] = [];
  for (const r of report.rows) {
    lines.push(`${label(r)}  ${r.status ?? "-"}  ${r.reason}`);
    const snap = r.observation?.snapshot;
    if (!snap || !snap.windows.length) {
      lines.push(`    ${r.observation?.limitsError ? "limits unavailable" : "no quota windows observed"}`);
      continue;
    }
    const judged = new Map(judgedWindows(r.adapter, snap, report.config, r.effectiveModel).map((j) => [j.window, j.stopPct]));
    for (const w of snap.windows) {
      const stop = judged.get(w);
      const reset = w.resetsAt === null ? "" : `  resets ${formatEta(w.resetsAt * 1000, report.nowMs)}`;
      const len = w.windowMinutes === null ? "" : `  ${w.windowMinutes}m`;
      lines.push(`  ${stop === undefined ? " " : "*"} ${w.name}  used ${w.usedPercent}%${stop === undefined ? "" : ` / stop ${stop}%`}${len}${reset}`);
    }
  }
  lines.push("(* = judged by the gate for this model)");
  return lines;
}

interface PaceWindow {
  window: string;
  samples: number;
  coverageHours: number;
  rise24hPct: number | null;
  note: string;
}

/**
 * Rolling-window rise per judged window, from the shared quota-samples file.
 * A rise from fewer than two distinct sample times is not a measurement: report
 * `insufficient history` instead of the evaluator's 0.
 */
function paceFor(r: StatusRow, report: StatusReport): PaceWindow[] {
  const snap = r.observation?.snapshot;
  if (!snap) return [];
  const key = r.evaluation?.poolKey ?? r.adapter;
  const windowSeconds = report.config.pacing.windowSeconds;
  const nowSec = Math.floor(report.nowMs / 1000);
  const start = nowSec - windowSeconds;
  return judgedWindows(r.adapter, snap, report.config, r.effectiveModel).map(({ window: w }) => {
    // Segment at the last weekly reset FIRST (the gate's own series), so a
    // pre-reset sample never pairs with a post-reset one into a fake 0% rise.
    // Only samples strictly inside the rolling window count toward sufficiency:
    // the gate's edge-straddling anchor alone (one old sample) is not history.
    const used = windowSeries(report.samples, key, w.name, nowSec, windowSeconds).points
      .map((p) => p.t)
      .filter((t) => t > start && t <= nowSec);
    // Two samples at one timestamp measure nothing: require distinct times.
    const distinct = new Set(used).size >= 2;
    const coverageHours = distinct ? Math.round(((used[used.length - 1]! - used[0]!) / 3600) * 10) / 10 : 0;
    if (!distinct) {
      return { window: w.name, samples: used.length, coverageHours, rise24hPct: null, note: "insufficient history" };
    }
    // The gate's own rolling-window math: sorted, reset-aware, edge-straddling.
    const rise = usedInWindow(report.samples, key, w.name, nowSec, windowSeconds);
    const partial = coverageHours < (windowSeconds / 3600) * 0.9;
    return {
      window: w.name,
      samples: used.length,
      coverageHours,
      rise24hPct: rise,
      note: partial ? `partial history (${coverageHours}h of ${windowSeconds / 3600}h)` : "ok",
    };
  });
}

function paceView(report: StatusReport) {
  const lines: string[] = [];
  for (const r of report.rows) {
    const pace = paceFor(r, report);
    // The gate's 24h figure reads 0 on sparse history; show it only when every judged window is measured.
    const measured = pace.length > 0 && pace.every((p) => p.rise24hPct !== null);
    const gate24h = r.evaluation?.used24hPct;
    lines.push(`${label(r)}  ${r.status ?? "-"}${measured && typeof gate24h === "number" ? `  gate 24h +${gate24h}%` : ""}`);
    if (r.authError) lines.push("    " + r.authError);
    if (!pace.length) lines.push("    no judged quota windows");
    for (const p of pace) {
      lines.push(
        p.rise24hPct === null
          ? `    ${p.window}  insufficient history (${p.samples} sample${p.samples === 1 ? "" : "s"} in ${report.config.pacing.windowSeconds / 3600}h)`
          : `    ${p.window}  +${p.rise24hPct}% over ${p.coverageHours}h (${p.samples} samples)${p.note === "ok" ? "" : `  ${p.note}`}`,
      );
    }
  }
  return lines;
}

function rowJson(r: StatusRow, view: View, report: StatusReport) {
  const base = {
    adapter: r.adapter,
    ...(r.account !== undefined && { account: r.account }),
    kind: r.kind,
    authenticated: r.authenticated,
    ...(r.identity !== undefined && { identity: r.identity }),
    planTier: r.planTier,
    status: r.status,
    healthy: r.healthy,
    headroomPct: r.headroomPct,
    usableUnits: r.usableUnits,
    unit: r.unit,
    resetsAt: r.resetsAt,
    reason: r.reason,
    ...(r.effectiveModel !== undefined && { model: r.effectiveModel }),
  };
  if (view === "capacity") return { ...base, quota: r.evaluation?.quota ?? null };
  if (view === "windows") return { ...base, windows: r.observation?.snapshot?.windows ?? [] };
  if (view === "pace") return { ...base, pace: paceFor(r, report) };
  return base;
}

// ---------- command ----------

const OPTIONS: Record<string, ParseArgsOptionsConfig> = {
  list: { json: { type: "boolean" } },
  status: {
    json: { type: "boolean" }, refresh: { type: "boolean" }, view: { type: "string" },
    profile: { type: "string" }, model: { type: "string" },
  },
  env: {},
  login: {},
  add: {
    json: { type: "boolean" }, activate: { type: "boolean" }, ambient: { type: "boolean" },
    "explicit-only": { type: "boolean" }, priority: { type: "string" }, label: { type: "string" },
    dir: { type: "string" }, "env-file": { type: "string" }, login: { type: "boolean" },
    plan: { type: "string" }, capacity: { type: "string", multiple: true }, reserve: { type: "string" },
  },
  set: {
    json: { type: "boolean" }, plan: { type: "string" }, capacity: { type: "string", multiple: true },
    reserve: { type: "string" }, priority: { type: "string" }, "explicit-only": { type: "string" },
    label: { type: "string" },
  },
  remove: { json: { type: "boolean" }, purge: { type: "boolean" } },
  use: { json: { type: "boolean" } },
};

class UsageError extends Error {}

export async function runAccount(argv: readonly string[], deps: AccountDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? ((s) => process.stdout.write(s));
  const stderr = deps.stderr ?? ((s) => process.stderr.write(s));
  const path = deps.accountsConfigPath ?? defaultAccountsConfigPath();
  let exit = 2;
  try {
    const [action, ...args] = argv;
    const options = action !== undefined && Object.hasOwn(OPTIONS, action) ? OPTIONS[action] : undefined;
    const usage = "Expected list|add|set|login|use|status|remove|env with valid arguments";
    if (!options) throw new UsageError(usage);
    let parsed;
    try {
      parsed = parseArgs({ args, allowPositionals: true, options });
    } catch {
      throw new UsageError(usage);
    }
    const { values: v, positionals } = parsed;
    const [adapter, name] = positionals;
    if (
      positionals.length > (action === "list" ? 1 : 2) ||
      positionals.some((s) => !accountNameSchema.safeParse(s).success)
    ) {
      throw new UsageError(usage);
    }
    const json = v.json === true;
    const print = (data: unknown, text: string) => stdout((json ? JSON.stringify(data, null, 2) : text) + "\n");
    if (action === "list" || action === "status") {
      const viewArg = typeof v.view === "string" ? v.view : "concise";
      const view = VIEWS.find((x) => x === viewArg);
      const profile = typeof v.profile === "string" ? v.profile : undefined;
      const model = typeof v.model === "string" ? v.model : undefined;
      if (!view || profile === "" || model === "" || (profile !== undefined && view !== "routing")) {
        throw new UsageError("Expected --view concise|capacity|windows|pace|routing (--profile only with --view routing)");
      }
      exit = 1;
      const config = loadAccounts(path);
      if (adapter && name) resolveAccount(config, adapter, name);
      const rows = Object.entries(config.accounts).flatMap(([a, entries]) =>
        Object.entries(entries)
          .filter(([n]) => (!adapter || adapter === a) && (!name || name === n))
          .map(([account, { kind, label: text, priority, explicitOnly }]) => ({
            adapter: a,
            account,
            kind,
            label: text,
            priority,
            explicitOnly,
            active: config.active[a] === account,
          })),
      );
      if (action === "list") {
        print(
          { accounts: rows },
          rows
            .map((r) => `${r.active ? "*" : " "} ${r.adapter}@${r.account}  ${r.kind} ${r.label ?? ""}`.trimEnd())
            .join("\n") || "No configured accounts",
        );
        return 0;
      }
      const rt = (deps.runtime ?? ((accountsConfigPath) => createCliRuntime({ accountsConfigPath })))(path);
      try {
        if (view === "routing") {
          // Dry run of the real gate: same ranking, never commits route history.
          const decision = await runGate(rt, {
            // Same targeting as `sdd gate <adapter> --account <name>`.
            ...(adapter && { adapter }),
            ...(name !== undefined && { account: name }),
            ...(profile !== undefined && { profile }),
            ...(model !== undefined && { model }),
            refresh: v.refresh === true,
            commit: false,
            ...(deps.limits && { readLimits: deps.limits }),
            ...(deps.which && { which: deps.which }),
            ...(deps.daemonClient && { daemonClient: deps.daemonClient }),
          });
          print({ view, decision }, formatGateDecision(decision));
          return 0;
        }
        const report = await evaluateStatus(
          rt,
          rows.map((r) => resolveAccount(config, r.adapter, r.account)),
          { refresh: v.refresh === true, ...(model !== undefined && { model }) },
          deps,
        );
        const text =
          view === "capacity" ? capacityView(report)
          : view === "windows" ? windowsView(report)
          : view === "pace" ? paceView(report)
          : report.rows.map((r) => conciseLine(r, report.nowMs));
        print(
          {
            view,
            accounts: report.rows.map((r) => rowJson(r, view, report)),
            ...(view === "capacity" && { poolTotals: report.poolTotals }),
          },
          (report.rows.length ? text : ["No configured accounts"]).join("\n"),
        );
        return 0;
      } finally {
        await rt.jobStore.shutdown();
      }
    }
    if (!adapter) throw new UsageError("Expected adapter");
    if (action === "env") {
      exit = 1;
      const pool = resolveAccount(loadAccounts(path), adapter, name);
      if (pool.envFile) throw new Error("Refusing to export env_file credentials");
      for (const line of accountShellExports(pool)) stdout(line + "\n");
      return 0;
    }
    if (!name) throw new UsageError("Expected account name");
    const file = typeof v["env-file"] === "string" ? v["env-file"] : undefined;
    if (adapter === "grok5" && file !== undefined) throw new UsageError("grok5 refuses env_file accounts");
    const dir = typeof v.dir === "string" ? v.dir : undefined;
    const ambient = v.ambient === true;
    const kind = directoryKind(adapter);
    if (
      [ambient || undefined, dir, file].filter((x) => x !== undefined).length > 1 ||
      dir === "" ||
      file === "" ||
      (dir && !kind)
    ) {
      throw new UsageError("Invalid account location or priority");
    }
    let change: MetadataChange;
    try {
      change = parseMetadata(v, action === "set");
    } catch (error) {
      throw new UsageError(error instanceof Error ? error.message : usage);
    }
    if (action === "set" && !Object.keys(change).length) {
      throw new UsageError("Expected at least one of --plan --capacity --reserve --priority --explicit-only --label");
    }
    const login = v.login === true;
    // Refuse before any directory, file or auth process is created.
    if (login && ambient) throw new UsageError("--login cannot be combined with --ambient (use the vendor's own login)");
    if (login && (file !== undefined || !kind)) {
      throw new UsageError("No interactive login for this adapter; set the key in its env file instead");
    }
    exit = 1;
    if (action === "login") {
      const loaded = loadAccounts(path);
      const pool = resolveAccount(loaded, adapter, name);
      const binding = structuredClone(loaded.accounts[adapter]![name]!);
      if (pool.envFile) {
        stdout(`Set ${keyName(adapter)} in ${pool.envFile} (owner-only .env, mode 0600).\n`);
        return 0;
      }
      // Same name + canonical-path reservations as add/remove, so a login can
      // never race a remove + add --login on the same home.
      await holding(reserveAccount(path, adapter, name, binding), async () => {
        // Re-check under the locks: the account must still exist with the
        // exact same credential binding we reserved, or we refuse to log in.
        const current = loadAccounts(path).accounts[adapter]?.[name];
        if (!current || !sameBinding(current, binding)) {
          throw new Error(`Account ${adapter}@${name} changed or was removed; retry`);
        }
        await auth(pool, true, deps.run);
        if (pool.planTier === undefined && canDetectTier(adapter)) {
          const tier = (await auth(pool, false, deps.run).catch(() => undefined))?.planTier;
          if (tier === undefined) stderr("sdd account: login succeeded, but could not detect plan tier\n");
          else if (persistDetectedTier(path, adapter, name, binding, tier)) {
            stdout(`Detected plan ${tier} for ${adapter}@${name}\n`);
          }
        }
      });
      return 0;
    }
    if (action === "set") {
      let updated: AccountEntry | undefined;
      updateAccounts(path, (config) => {
        resolveAccount(config, adapter, name);
        const target = config.accounts[adapter]![name]!;
        applyMetadata(target, change);
        updated = structuredClone(target);
      });
      if (!updated) throw new Error("Unknown account " + adapter + "@" + name);
      const entry = updated;
      const shown = {
        ...(entry.planTier !== undefined && { planTier: entry.planTier }),
        ...(entry.capacity !== undefined && { capacity: entry.capacity }),
        ...(entry.reservePct !== undefined && { reservePct: entry.reservePct }),
        ...(entry.priority !== undefined && { priority: entry.priority }),
        ...(entry.explicitOnly !== undefined && { explicitOnly: entry.explicitOnly }),
      };
      print(
        { ok: true, action, adapter, account: name, ...shown },
        `set ${adapter}@${name}` +
          (Object.keys(shown).length
            ? "  " + Object.entries(shown).map(([k, x]) => `${k}=${typeof x === "object" ? JSON.stringify(x) : String(x)}`).join(" ")
            : ""),
      );
      return 0;
    }
    let source: "daemon" | "local" | undefined;
    if (action === "use") {
      const client = createSddHttpClient({ fetch: deps.fetch });
      const healthy = await client.health({ signal: AbortSignal.timeout(3000) }).then(
        (r) => r.ok,
        () => false,
      );
      source = healthy ? "daemon" : "local";
      if (healthy) {
        await client.useAccount(adapter, name);
        clearLimitsCache();
      } else useAccount(path, adapter, name);
    } else if (action === "remove") {
      const loaded = loadAccounts(path);
      resolveAccount(loaded, adapter, name);
      const binding = loaded.accounts[adapter]![name]!;
      await holding(reserveAccount(path, adapter, name, binding), async () => {
        updateAccounts(path, (config) => {
          resolveAccount(config, adapter, name);
          const entries = config.accounts[adapter]!;
          if (v.purge) purge(path, adapter, name, entries[name]!);
          delete entries[name];
          if (!Object.keys(entries).length) delete config.accounts[adapter];
          if (config.active[adapter] === name) delete config.active[adapter];
        });
      });
      clearLimitsCache();
    } else {
      return await addAccount({ path, adapter, name, ambient, dir, file, change, login, activate: v.activate === true, json, deps, print });
    }
    print(
      { ok: true, action, adapter, account: name, source },
      `${action} ${adapter}@${name}${source ? " (" + source + ")" : ""}`,
    );
    return 0;
  } catch (error) {
    stderr(
      "sdd account: " +
        (error instanceof Error && !(error instanceof SyntaxError) ? error.message : "Invalid account data") +
        "\n",
    );
    return error instanceof UsageError ? 2 : exit;
  }
}

/**
 * Persist a detected tier only when none is set, and only onto the SAME
 * credential binding that just logged in (re-checked under the lock): a
 * concurrent remove + re-add with another dir never inherits the old tier.
 */
function persistDetectedTier(path: string, adapter: string, name: string, binding: AccountEntry, tier: string): boolean {
  let wrote = false;
  updateAccounts(path, (config) => {
    const entry = config.accounts[adapter]?.[name];
    if (entry && entry.planTier === undefined && sameBinding(entry, binding)) {
      entry.planTier = tier;
      wrote = true;
    }
  });
  return wrote;
}

function sameBinding(a: AccountEntry, b: AccountEntry): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "ambient") return true;
  if (a.kind === "env_file") return b.kind === "env_file" && a.envFile === b.envFile;
  return b.kind !== "ambient" && b.kind !== "env_file" && a.dir === b.dir;
}

/** Canonical form of a (possibly not yet existing) credential path. */
function canonicalPath(target: string): string {
  // Resolve the nearest existing ancestor and re-append the missing tail, so
  // nested not-yet-created paths compare on the same canonical prefix.
  let head = resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...tail);
    } catch {
      const parent = dirname(head);
      if (parent === head) return resolve(target);
      tail.unshift(basename(head));
      head = parent;
    }
  }
}

function entryPath(entry: AccountEntry): string | undefined {
  if (entry.kind === "ambient") return undefined;
  return entry.kind === "env_file" ? entry.envFile : entry.dir;
}

/** True when one path equals or contains the other. */
function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

/**
 * Refuse a credential dir/file that equals, contains or lies inside one another
 * registered account already points at, so a failed-login cleanup can never
 * reach into another account's credentials.
 */
function assertUnusedPath(config: ReturnType<typeof loadAccounts>, canonical: string) {
  for (const entries of Object.values(config.accounts)) {
    for (const entry of Object.values(entries)) {
      const p = entryPath(entry);
      if (p !== undefined && overlaps(canonicalPath(p), canonical)) {
        throw new Error("That account directory is already used by another account");
      }
    }
  }
}

/**
 * Name + canonical-path reservations for an existing account binding (login,
 * remove). Acquired in order; anything already held is released on failure.
 */
function reserveAccount(path: string, adapter: string, name: string, binding: AccountEntry): LoginLock[] {
  const locks = [reserveLogin(path, adapter, name)];
  const p = entryPath(binding);
  if (p !== undefined) {
    try {
      locks.push(reservePath(path, canonicalPath(p)));
    } catch (error) {
      releaseAll(locks);
      throw error;
    }
  }
  return locks;
}

/** Release every lock (newest first); one failure never skips the rest. Returns the first failure. */
function releaseAll(locks: readonly LoginLock[]): { error: unknown } | undefined {
  let failure: { error: unknown } | undefined;
  for (const held of [...locks].reverse()) {
    try {
      releaseLogin(held);
    } catch (error) {
      failure ??= { error };
    }
  }
  return failure;
}

/** Run `fn` holding `locks` (which `fn` may extend); always release them all. */
async function holding<T>(locks: LoginLock[], fn: () => Promise<T>): Promise<T> {
  let result: T;
  try {
    result = await fn();
  } catch (error) {
    releaseAll(locks);
    throw error;
  }
  const failure = releaseAll(locks);
  if (failure) throw failure.error;
  return result;
}

function exists(path: string, adapter: string, name: string) {
  const entries = loadAccounts(path).accounts;
  return Object.hasOwn(entries, adapter) && Object.hasOwn(entries[adapter]!, name);
}

/**
 * `sdd account add`. With `--login` the isolated interactive login runs BEFORE
 * the accounts.json lock is taken (it can take minutes), then the entry is
 * registered atomically. A failed or unverified login registers nothing:
 * accounts.json is left untouched, so no unauthenticated account can route.
 */
async function addAccount(a: {
  path: string; adapter: string; name: string; ambient: boolean; dir?: string; file?: string;
  change: MetadataChange; login: boolean; activate: boolean; json: boolean; deps: AccountDeps;
  print: (data: unknown, text: string) => void;
}): Promise<number> {
  const { path, adapter, name, change, deps } = a;
  if (exists(path, adapter, name)) throw new Error("Account already exists");
  const next = `sdd account login ${adapter} ${name}`;
  // One add per adapter+name at a time, with or without --login: two
  // concurrent logins into one managed home would overwrite each other's
  // credentials, and an ordinary add must not race an in-flight login.
  const lock = reserveLogin(path, adapter, name);
  const locks = [lock];
  let entry: AccountEntry | undefined;
  await holding(locks, async () => {
    if (exists(path, adapter, name)) throw new Error("Account already exists");
    // The canonical credential dir/file this add will bind. No other account
    // may already use it, and a second lock keyed by it stops two concurrent
    // adds under different names from racing into the same --dir.
    const managed = join(dirname(lock.path), name);
    const target = a.ambient ? undefined : (a.file ?? (directoryKind(adapter) ? (a.dir ?? managed) : join(managed, ".env")));
    const canonical = target === undefined ? undefined : canonicalPath(target);
    if (canonical !== undefined) {
      locks.push(reservePath(path, canonical));
      // An external --dir/--env-file may never land inside the managed
      // accounts root, except this account's own managed home.
      const root = dirname(dirname(lock.path));
      const own = canonical === managed || canonical.startsWith(managed + "/");
      if (!own && overlaps(canonical, root)) {
        throw new Error("Refusing a --dir or --env-file inside the managed accounts directory");
      }
      assertUnusedPath(loadAccounts(path), canonical);
    }
    // Bind the canonical path, never an unresolved symlink: auth() and
    // accounts.json then both see the same directory the locks cover.
    const canonicalDir = a.dir !== undefined && canonical !== undefined ? canonical : a.dir;
    const canonicalFile = a.file !== undefined && canonical !== undefined ? canonical : a.file;
    const register = (registered: AccountEntry) =>
      updateAccounts(path, (config) => {
        if (!Object.hasOwn(config.accounts, adapter)) config.accounts[adapter] = {};
        const entries = config.accounts[adapter]!;
        if (Object.hasOwn(entries, name)) throw new Error("Account already exists");
        if (canonical !== undefined) assertUnusedPath(config, canonical);
        entries[name] = registered;
        if (a.activate) config.active[adapter] = name;
      });
    if (!a.login) {
      updateAccounts(path, (config) => {
        if (!Object.hasOwn(config.accounts, adapter)) config.accounts[adapter] = {};
        const entries = config.accounts[adapter]!;
        if (Object.hasOwn(entries, name)) throw new Error("Account already exists");
        if (canonical !== undefined) assertUnusedPath(config, canonical);
        const created = createEntry(path, adapter, name, a.ambient, canonicalDir, canonicalFile);
        applyMetadata(created, change);
        entries[name] = created;
        entry = created;
        if (a.activate) config.active[adapter] = name;
      });
    } else {
      // A managed home this add creates is removed again if the login fails.
      const fresh = a.dir === undefined && !lstatSync(managed, { throwIfNoEntry: false });
      const created = createEntry(path, adapter, name, a.ambient, canonicalDir, canonicalFile);
      applyMetadata(created, change);
      const pool = resolveAccount({ version: 1, active: {}, accounts: { [adapter]: { [name]: created } } }, adapter, name);
      // Affirmative authentication only: the login must report success AND an
      // independent status check must confirm it before the account can activate.
      let loggedIn = false;
      try {
        const loginRes = await auth(pool, true, deps.run, a.json);
        if (loginRes.authenticated) {
          const statusRes = await auth(pool, false, deps.run);
          loggedIn = statusRes.authenticated === true;
          if (loggedIn && created.planTier === undefined && canDetectTier(adapter) && statusRes.planTier !== undefined) {
            created.planTier = statusRes.planTier;
          }
        }
      } catch {
        loggedIn = false;
      }
      if (!loggedIn) {
        if (fresh) rmSync(managed, { recursive: true, force: true });
        throw new Error(
          `Interactive login failed; ${adapter}@${name} was not registered. Retry: sdd account add ${adapter} ${name} --login`,
        );
      }
      register(created);
      entry = created;
    }
  });
  clearLimitsCache();
  if (!a.login) {
    const hint = entry?.kind === "ambient" ? undefined : next;
    a.print(
      { ok: true, action: "add", adapter, account: name, ...(hint && { next: hint }) },
      `add ${adapter}@${name}${hint ? `\nNext: ${hint}` : ""}`,
    );
    return 0;
  }
  if (!entry) throw new Error("Account was not registered");
  a.print(
    { ok: true, action: "add", adapter, account: name, login: true, activated: a.activate, ...(entry.planTier !== undefined && { planTier: entry.planTier }) },
    `add ${adapter}@${name} (logged in${a.activate ? ", active" : ""}${entry.planTier !== undefined ? `, plan ${entry.planTier}` : ""})`,
  );
  return 0;
}
