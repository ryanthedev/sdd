/**
 * The spend ledger (docs/usage-contract.md §3-4). This module is the ONLY writer:
 * one `appendFileSync` of ONE JSON line per terminal job, never rewritten or
 * truncated. SQLite serializes writers and tracks how far the export has
 * been indexed. Admission fails closed on torn or invalid lines.
 *
 * The ledger never contains prompts, request contents, or env — only the job's
 * identity, outcome, a short result summary (<= SUMMARY_MAX chars; for gemini
 * only counts/cost/stop status, never answers or error text), and its UsageRecord.
 */
import type { Database } from "bun:sqlite";
import { openStateDb, stateDbPath } from "./state-db.ts";
import { openSync, closeSync, readSync, appendFileSync, chmodSync, lstatSync, statSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { UsageRecord } from "../types.ts";
import { log } from "./log.ts";

export interface LedgerEntry {
  account?: string;
  v: 1;
  ts: number;
  jobId: string;
  adapter: string;
  kind: string;
  cwd: string;
  state: "done" | "failed";
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  summary: string;
  usage: UsageRecord | null;
  host: string;
}

/** What a writer supplies; `v` and `host` are stamped by appendLedger. */
export type LedgerInput = Omit<LedgerEntry, "v" | "host">;

export const SUMMARY_MAX = 160;
const DAY_MS = 86_400_000;

/** `$SDD_LEDGER_PATH`, else `${XDG_STATE_HOME:-~/.local/state}/sdd/ledger.jsonl`. */
export function ledgerPath(): string {
  const override = process.env.SDD_LEDGER_PATH;
  if (override) return override;
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(state, "sdd", "ledger.jsonl");
}

let warned = false;

/** Append one line. Never throws; a failure is reported once to stderr. */
export function appendLedger(entry: LedgerInput, path: string = ledgerPath()): boolean {
  try {
    const line: LedgerEntry = {
      v: 1,
      ts: entry.ts,
      jobId: entry.jobId,
      adapter: entry.adapter,
      ...(entry.account && { account: entry.account }),
      kind: entry.kind,
      cwd: entry.cwd,
      state: entry.state,
      exitCode: entry.exitCode,
      signal: entry.signal,
      durationMs: entry.durationMs,
      summary: ledgerSummary(entry.adapter, entry.summary, entry.state, entry.kind),
      usage: entry.usage,
      host: hostname(),
    };
    // Private to the user: the ledger names project dirs and job summaries.
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // mkdir's mode only applies on creation: tighten a pre-existing dir too.
    try { chmodSync(dirname(path), 0o700); } catch { /* best effort */ }
    const db = openStateDb(stateDbPath(path));
    try {
      db.transaction(() => {
        // Append first. A crash before commit leaves a recoverable tail for
        // the next reader, never an uncharged successful export.
        appendFileSync(path, `${JSON.stringify(line)}\n`, { mode: 0o600 });
        importTail(db, resolve(path));
      }).immediate();
    } finally {
      db.close();
    }
    try { chmodSync(path, 0o600); } catch { /* best effort on an existing file */ }
    return true;
  } catch (e) {
    if (warned) return false;
    warned = true;
    log(`ledger: could not append to ${path}: ${e instanceof Error ? e.message : String(e)} (jobs are unaffected)`);
    return false;
  }
}

const IMAGE_API = "image-api";

/** Bundled scripts that quote the provider's free text when they fail. grok's text kind is an ordinary harness. */
const quotesProvider = (adapter: string, kind: string | undefined): boolean =>
  adapter === IMAGE_API || (adapter === "grok" && (kind === "image" || kind === "video"));

/**
 * Adapters whose result summary can restate request content and is therefore
 * reduced to status tokens. `gemini` is the legacy decide/vision script; the
 * decision providers (src/decisions) write the same token grammar under their
 * own name.
 */
export const DECISION_LEDGER_ADAPTERS: ReadonlySet<string> = new Set(["gemini-decisions", "openai-decisions"]);
export const SANITIZED_SUMMARY_ADAPTERS: ReadonlySet<string> = new Set(["gemini", IMAGE_API, ...DECISION_LEDGER_ADAPTERS]);

const SUMMARY_KEEP = new Set([
  "model", "items", "ok", "failed", "skipped", "frames", "dry_run", "calls", "input_tokens", "cached_input_tokens",
  "output_tokens", "cost_usd", "unknown_calls", "est_input_tokens", "est_cost_usd", "problems", "stopped", "fallback",
]);
/** A decision provider's token value must look like a count, cost, model id or status word. */
const SAFE_TOKEN_VALUE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * The summary as stored. Every adapter's is capped at SUMMARY_MAX. A summary
 * from an adapter in SANITIZED_SUMMARY_ADAPTERS can restate request content
 * (`answers=`, `first_error=` quote the model's output and the API's error
 * text), so only its status tokens (counts, cost, `stopped=`, a failed-id
 * COUNT) are kept. A failed `image-api`, grok `image` or grok `video` summary quotes free provider
 * text, which can itself look like tokens, so none of it is kept; a done one is
 * the script's own facts and stays (without `state`, it counts as failed).
 * Idempotent: sanitizing a stored summary returns it unchanged.
 */
export function ledgerSummary(
  adapter: string, summary: unknown, state: LedgerEntry["state"] = "failed", kind?: string,
): string {
  if (typeof summary !== "string") return "";
  if (quotesProvider(adapter, kind)) {
    return state === "done" ? summary.slice(0, SUMMARY_MAX) : `${adapter}: failed (the reason is only in the job result)`;
  }
  if (!SANITIZED_SUMMARY_ADAPTERS.has(adapter)) return summary.slice(0, SUMMARY_MAX);
  const legacy = adapter === "gemini";
  const prefix = legacy ? (/^gemini(?: vision)?:/.exec(summary)?.[0] ?? "gemini:") : `${adapter}:`;
  const code = /exited with code (-?\d+)/.exec(summary)?.[1];
  let body = summary;
  if (code !== undefined) body = /\[([^\]]*)\]\s*(?:\(results:|$)/.exec(summary)?.[1] ?? "";
  body = body.split(" first_error=")[0]!.split(" answers=")[0]!;
  const parts: string[] = code !== undefined ? [`exited with code ${code}`] : [];
  for (const m of body.matchAll(/\b([a-z_]+)=(\S*)/g)) {
    const [, k, v] = m;
    // A decision provider's already-counted value stays a count, so re-sanitizing on read is idempotent.
    if (k === "failed_ids") parts.push(`failed_ids=${!legacy && /^\d+$/.test(v!) ? v : v ? v.split(",").length : 0}`);
    else if (SUMMARY_KEEP.has(k!)) {
      const value = v!.replace(/[)\]]+$/, "");
      // Decision providers keep only values shaped like status data; legacy gemini is unchanged.
      if (legacy || SAFE_TOKEN_VALUE.test(value)) parts.push(`${k}=${value}`);
    }
  }
  return `${prefix} ${parts.join(" ")}`.trim().slice(0, SUMMARY_MAX);
}

export interface ReadLedgerOpts {
  /** Reuse an active spend admission transaction. */
  connection?: Database;
  path?: string;
  /** Keep only entries at or after this epoch-ms. */
  since?: number;
  adapter?: string;
}

/** All valid entries, oldest first. Missing file = []. Torn/invalid lines are skipped. */
export function readLedger(opts: ReadLedgerOpts = {}): LedgerEntry[] {
  return readLedgerChecked(opts).entries;
}

/** Like readLedger, but a read failure (anything but a missing file) is returned
 *  in `error` so callers can report spend as unavailable instead of as $0. */
export function readLedgerChecked(opts: ReadLedgerOpts = {}): { entries: LedgerEntry[]; error: string | null } {
  return readEntries(opts, false);
}

/** Admission must never mistake unavailable spend for a fresh ledger. */
export function readLedgerStrict(opts: ReadLedgerOpts = {}): { entries: LedgerEntry[]; error: string | null } {
  return readEntries(opts, true);
}

// ENOENT can refer to a dangling ancestor as well as the final component.
function genuinelyMissing(path: string): boolean {
  if (lstatSync(path, { throwIfNoEntry: false })) return false;
  let parent = dirname(path);
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    const next = dirname(parent);
    if (next === parent) return false;
    parent = next;
  }
  return statSync(parent).isDirectory();
}

interface Cursor {
  offset: number;
  lines: number;
  error: string | null;
}

function cursor(db: Database, source: string): Cursor | null {
  return db.query<Cursor, [string]>("SELECT offset,lines,error FROM ledger_cursor WHERE source=?").get(source);
}

function importTail(db: Database, source: string): void {
  const stat = statSync(source);
  if (!stat.isFile()) throw new Error("ledger is not a regular file");
  const prior = cursor(db, source);
  const offset = prior?.offset ?? 0;
  if (stat.size < offset) throw new Error("ledger export was truncated");
  if (stat.size === offset) return;
  const fd = openSync(source, "r");
  const data = Buffer.alloc(stat.size - offset);
  try {
    let n = 0;
    while (n < data.length) {
      const count = readSync(fd, data, n, data.length - n, offset + n);
      if (!count) throw new Error("short ledger read");
      n += count;
    }
  } finally {
    closeSync(fd);
  }
  let error = prior?.error ?? null;
  let lines = prior?.lines ?? 0;
  const insert = db.query("INSERT INTO ledger VALUES (?,?,?,?)");
  for (const raw of data.toString().trimEnd().split("\n")) {
    lines++;
    if (!raw.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      error ??= `invalid ledger JSON at line ${lines}`;
      continue;
    }
    const entry = coerceEntry(value);
    if (!entry || !validSpendFields(value)) error ??= `invalid ledger entry at line ${lines}`;
    if (entry) insert.run(source, entry.ts, entry.adapter, JSON.stringify(entry));
  }
  db.run("INSERT OR REPLACE INTO ledger_cursor VALUES (?,?,?,?)", [source, stat.size, lines, error]);
}

export function spendSince(now: number): number {
  const date = new Date(now);
  return Math.min(now - DAY_MS, new Date(date.getFullYear(), date.getMonth(), 1).getTime());
}

function readEntries(opts: ReadLedgerOpts, strict: boolean) {
  const source = resolve(opts.path ?? ledgerPath());
  const path = stateDbPath(source);
  try {
    const missing = genuinelyMissing(source);
    if (missing && !existsSync(path)) return { entries: [], error: null };
    const db = opts.connection ?? openStateDb(path);
    try {
      if (!missing) {
        const stat = statSync(source);
        if (!stat.isFile()) throw new Error("ledger is not a regular file");
        if (stat.size !== (cursor(db, source)?.offset ?? 0)) {
          db.transaction(() => importTail(db, source)).immediate();
        }
      }
      const error = strict ? cursor(db, source)?.error : null;
      if (error) return { entries: [], error };
      const sql = "SELECT data FROM ledger WHERE source=? AND ts>=?" +
        (opts.adapter === undefined ? "" : " AND adapter=?") + " ORDER BY rowid";
      const rows = db.query<{ data: string }, (number | string)[]>(sql)
        .all(source, opts.since ?? -Number.MAX_VALUE, ...(opts.adapter === undefined ? [] : [opts.adapter]));
      const entries: LedgerEntry[] = rows.map(row => JSON.parse(row.data));
      return { entries, error: null };
    } finally {
      if (!opts.connection) db.close();
    }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    log(`ledger: could not read ${source}: ${error}`);
    return { entries: [], error };
  }
}

function validSpendFields(value: unknown): boolean {
  if (!value || typeof value !== "object" || !("usage" in value) || value.usage === null) return true;
  const u = value.usage;
  if (!u || typeof u !== "object" || Array.isArray(u)) return false;
  if ("calls" in u && (typeof u.calls !== "number" || !Number.isSafeInteger(u.calls) || u.calls < 0)) return false;
  return !("costUsd" in u) || u.costUsd === null ||
    (typeof u.costUsd === "number" && Number.isFinite(u.costUsd) && u.costUsd >= 0);
}

function coerceEntry(o: unknown): LedgerEntry | null {
  if (typeof o !== "object" || o === null || Array.isArray(o)) return null;
  const r = o as Record<string, unknown>;
  if (typeof r.ts !== "number" || !Number.isFinite(r.ts)) return null;
  if (typeof r.adapter !== "string" || r.adapter.length === 0) return null;
  const usage = r.usage;
  let u: UsageRecord | null = null;
  if (typeof usage === "object" && usage !== null && !Array.isArray(usage)) {
    const x = usage as Record<string, unknown>;
    const n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
    // A record with no `calls` (and no cost) must not read as "0 calls = free":
    // treat it as no usage at all, which the spend rule charges (fail closed).
    const calls = n(x.calls);
    u = calls === null && n(x.costUsd) === null ? null : {
      model: typeof x.model === "string" ? x.model : null,
      calls: calls ?? 0,
      items: n(x.items),
      ok: n(x.ok),
      failed: n(x.failed),
      inputTokens: n(x.inputTokens),
      outputTokens: n(x.outputTokens),
      costUsd: n(x.costUsd),
      ...((n(x.unknownCalls) ?? 0) > 0 ? { unknownCalls: n(x.unknownCalls)! } : {}),
      costIsEstimate: x.costIsEstimate !== false,
    };
  }
  return {
    v: 1,
    ts: r.ts,
    jobId: typeof r.jobId === "string" ? r.jobId : "",
    adapter: r.adapter,
    ...(typeof r.account === "string" && { account: r.account }),
    kind: typeof r.kind === "string" ? r.kind : "default",
    cwd: typeof r.cwd === "string" ? r.cwd : "",
    state: r.state === "done" ? "done" : "failed",
    exitCode: typeof r.exitCode === "number" ? r.exitCode : null,
    signal: typeof r.signal === "string" ? r.signal : null,
    durationMs: typeof r.durationMs === "number" ? r.durationMs : 0,
    summary: typeof r.summary === "string" ? r.summary : "",
    usage: u,
    host: typeof r.host === "string" ? r.host : "",
  };
}

// ── Budget ──────────────────────────────────────────────────────────────────

export interface PoolLimits {
  dailyUsd?: number;
  monthlyUsd?: number;
}
/** `dailyUsd`/`monthlyUsd` are the DECISION pool (every ledger kind but "vision");
 *  the nested `vision` block is the VISION pool (kind "vision"). Contract section 4. */
export interface AdapterBudget extends PoolLimits {
  vision?: PoolLimits;
}
export type Budget = Record<string, AdapterBudget>;
/** Which slice of an adapter's ledger lines a summary covers. */
export type Pool = "decision" | "vision";

export const DEFAULT_BUDGET: Budget = { gemini: { dailyUsd: 5, monthlyUsd: 50, vision: { dailyUsd: 15, monthlyUsd: 150 } } };

/** Built-in decision-pool limits of the metered decision providers (src/decisions). */
export const DECISION_PROVIDER_DEFAULT_BUDGETS: Readonly<Record<string, { dailyUsd: number; monthlyUsd: number }>> = {
  "gemini-decisions": { dailyUsd: 5, monthlyUsd: 50 },
  "openai-decisions": { dailyUsd: 5, monthlyUsd: 50 },
};

/** Legacy budget block whose TOP-LEVEL (decision-pool) limits a provider inherits per field. */
export const INHERITED_BUDGET_BLOCKS: Readonly<Record<string, string>> = {
  "gemini-decisions": "gemini",
};

/** Does this ledger entry belong to the pool? Vision = kind "vision"; decision = anything else. */
export function inPool(e: { kind: string }, pool: Pool): boolean {
  return (e.kind === "vision") === (pool === "vision");
}

/** `$XDG_CONFIG_HOME/sdd/budget.json` (default `~/.config/sdd/budget.json`). */
export function budgetPath(): string {
  const cfg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(cfg, "sdd", "budget.json");
}

export interface LoadBudgetOpts {
  /**
   * Decision providers to materialize even when the file has no block for
   * them, so a usage view shows the limits the decision engine would enforce.
   */
  include?: readonly string[];
}

/**
 * The budget file, or the defaults when it is missing or unusable. Never throws.
 * This is the lenient VIEW used for reporting; the decision engine enforces
 * through the fail-closed `src/decisions/budget.ts` instead.
 *
 * A decision provider's block (or one named in `opts.include`) merges per field
 * over: its inherited legacy block's top level (`gemini-decisions` ← `gemini`),
 * then DECISION_PROVIDER_DEFAULT_BUDGETS — the same layering the engine uses.
 */
export function loadBudget(path: string = budgetPath(), opts: LoadBudgetOpts = {}): Budget {
  const defaults = (): Budget => structuredClone(DEFAULT_BUDGET);
  let parsed: unknown;
  try {
    parsed = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  } catch (e) {
    log(`budget: could not read ${path}: ${e instanceof Error ? e.message : String(e)}; using defaults`);
    parsed = {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) parsed = {};
  // Per-field merge over the defaults, like the scripts' readBudget: a file with
  // no gemini block (or `{"gemini":{}}`) still enforces $5/$50; negative or
  // non-finite values are ignored in favour of the default.
  const out: Budget = defaults();
  const file = parsed as Record<string, unknown>;
  const limit = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  for (const [adapter, v] of Object.entries(file)) {
    if (typeof v !== "object" || v === null || Array.isArray(v)) continue;
    const b = v as Record<string, unknown>;
    const entry: AdapterBudget = { ...out[adapter] };
    const d = limit(b.dailyUsd);
    const m = limit(b.monthlyUsd);
    if (d !== undefined) entry.dailyUsd = d;
    if (m !== undefined) entry.monthlyUsd = m;
    // Nested vision pool, merged per field over the vision defaults (or over nothing for other adapters).
    const vb = b.vision;
    if (typeof vb === "object" && vb !== null && !Array.isArray(vb)) {
      const v = vb as Record<string, unknown>;
      const vd = limit(v.dailyUsd);
      const vm = limit(v.monthlyUsd);
      entry.vision = { ...entry.vision };
      if (vd !== undefined) entry.vision.dailyUsd = vd;
      if (vm !== undefined) entry.vision.monthlyUsd = vm;
    }
    out[adapter] = entry;
  }
  // Decision providers: fill each unset decision-pool field from the inherited
  // legacy block (already merged above), then the built-in default.
  const decisionProviders = new Set([
    ...Object.keys(out).filter((k) => Object.hasOwn(DECISION_PROVIDER_DEFAULT_BUDGETS, k)),
    ...(opts.include ?? []).filter((k) => Object.hasOwn(DECISION_PROVIDER_DEFAULT_BUDGETS, k)),
  ]);
  for (const provider of decisionProviders) {
    const own: AdapterBudget = { ...out[provider] };
    const inheritName = Object.hasOwn(INHERITED_BUDGET_BLOCKS, provider) ? INHERITED_BUDGET_BLOCKS[provider] : undefined;
    const inherited = inheritName !== undefined && Object.hasOwn(out, inheritName) ? out[inheritName] : undefined;
    const def = DECISION_PROVIDER_DEFAULT_BUDGETS[provider];
    own.dailyUsd ??= inherited?.dailyUsd ?? def?.dailyUsd;
    own.monthlyUsd ??= inherited?.monthlyUsd ?? def?.monthlyUsd;
    out[provider] = own;
  }
  return out;
}

// ── Spend summary (pure) ────────────────────────────────────────────────────

/** A billed job whose cost is unknown is charged this much (fail closed). Must
 *  equal the scripts' value (assets/gemini-common.ts) and the usage governor's,
 *  so every view of spend agrees with what the budget enforces. */
export const UNKNOWN_COST_CHARGE_USD = 0.25;

export interface SpendWindow {
  /** Known costs plus UNKNOWN_COST_CHARGE_USD per unknown-cost job: the figure the budget enforces. */
  costUsd: number;
  jobs: number;
  failedJobs: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  /** Billed jobs whose cost is unknown (no usage, or a null cost with calls != 0); each is charged UNKNOWN_COST_CHARGE_USD. */
  unknownCostJobs: number;
}

export interface SpendSummary {
  adapter: string;
  /** Set when the summary covers one pool only. */
  pool?: Pool;
  last24h: SpendWindow;
  month: SpendWindow;
  /** The limits that apply to this summary: the pool's own (vision block for "vision"), else the adapter's top-level. */
  budget: AdapterBudget | null;
}

function emptyWindow(): SpendWindow {
  return { costUsd: 0, jobs: 0, failedJobs: 0, calls: 0, inputTokens: 0, outputTokens: 0, unknownCostJobs: 0 };
}

function addTo(w: SpendWindow, e: LedgerEntry): void {
  w.jobs += 1;
  if (e.state === "failed") w.failedJobs += 1;
  const u = e.usage;
  if (u) {
    w.calls += u.calls;
    if (u.inputTokens !== null) w.inputTokens += u.inputTokens;
    if (u.outputTokens !== null) w.outputTokens += u.outputTokens;
  }
  if (u && u.costUsd !== null) {
    w.costUsd += u.costUsd; // already includes the flat charge for any unknown-cost calls
    if ((u.unknownCalls ?? 0) > 0) w.unknownCostJobs += 1;
  } else if (u && u.calls === 0) return; // nothing was billed
  else {
    w.unknownCostJobs += 1;
    w.costUsd += UNKNOWN_COST_CHARGE_USD;
  }
}

/**
 * Rolling-24h (ts > now - 24h) and calendar-month (local time, ts >= first of
 * this month 00:00 local) totals for one adapter. Pure. With `pool`, only that
 * pool's entries count ("vision" = kind "vision", "decision" = every other kind)
 * and `budget` carries that pool's limits.
 */
export function summarizeSpend(
  entries: LedgerEntry[],
  opts: { now: number; adapter: string; budget?: Budget; pool?: Pool },
): SpendSummary {
  const dayStart = opts.now - DAY_MS;
  const d = new Date(opts.now);
  const monthStart = new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0, 0).getTime();
  const last24h = emptyWindow();
  const month = emptyWindow();
  for (const e of entries) {
    if (e.adapter !== opts.adapter || e.ts > opts.now) continue;
    if (opts.pool !== undefined && !inPool(e, opts.pool)) continue;
    if (e.ts > dayStart) addTo(last24h, e);
    if (e.ts >= monthStart) addTo(month, e);
  }
  const ab = opts.budget?.[opts.adapter] ?? null;
  const budget = opts.pool === "vision" ? (ab?.vision ?? null) : opts.pool === "decision" && ab ? { dailyUsd: ab.dailyUsd, monthlyUsd: ab.monthlyUsd } : ab;
  return { adapter: opts.adapter, ...(opts.pool ? { pool: opts.pool } : {}), last24h, month, budget };
}

// ── Usage breakdown (pure) ──────────────────────────────────────────────────

/** A SpendWindow plus the decide batch size (`usage.items`, null for vision) summed. */
export interface UsageWindow extends SpendWindow {
  items: number;
}

export interface UsageBreakdown {
  adapter: string;
  pool?: Pool;
  /** Local calendar days covered, oldest first: today and the `days - 1` before it. */
  days: number;
  /** Local midnight that starts the window (ms). */
  since: number;
  total: UsageWindow;
  /** One row per local date in the window, oldest first, including days with no jobs. */
  byDay: Array<{ date: string } & UsageWindow>;
  /** One row per project (see `projectOf`), most expensive first. */
  byProject: Array<{ project: string } & UsageWindow>;
}

export const BREAKDOWN_MAX_DAYS = 90;

function emptyUsage(): UsageWindow {
  return { ...emptyWindow(), items: 0 };
}

function addUsage(w: UsageWindow, e: LedgerEntry): void {
  addTo(w, e); // same counting and fail-closed $0.25 rule as the budget
  if (e.usage?.items != null) w.items += e.usage.items;
}

function localDate(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const TEMP_ROOTS = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];

/**
 * A HEURISTIC project label for a job's cwd, for grouping only. The ledger
 * records cwd, not who asked, and most callers run in git worktrees or temp
 * scratch dirs, so this is approximate by design:
 *   - anything under a temp root (/tmp, /private/tmp, /var/folders) is "(temp)";
 *   - under `home`, the first two path segments ("~/repos/omni"), which folds a
 *     repo's in-tree worktrees (repos/omni/build/wt/x) into the repo;
 *   - elsewhere, the first two segments ("/opt/work").
 * Worktrees kept outside the repo they belong to are NOT folded back into it.
 */
export function projectOf(cwd: string, home: string = homedir()): string {
  if (cwd === "") return "(unknown)";
  if (TEMP_ROOTS.some((r) => cwd === r || cwd.startsWith(`${r}/`))) return "(temp)";
  const h = home.replace(/\/+$/, "");
  if (h !== "" && (cwd === h || cwd.startsWith(`${h}/`))) {
    const rest = cwd.slice(h.length).split("/").filter(Boolean).slice(0, 2);
    return rest.length === 0 ? "~" : `~/${rest.join("/")}`;
  }
  const segs = cwd.split("/").filter(Boolean).slice(0, 2);
  return segs.length === 0 ? "/" : `/${segs.join("/")}`;
}

/**
 * Per-day and per-project usage for one adapter over the last `days` LOCAL
 * calendar days (today included; clamped to 1..BREAKDOWN_MAX_DAYS). Pure, apart
 * from `projectOf`'s default home dir (pass `home` to pin it). Costs follow the
 * budget's rules exactly (an unknown cost is charged $0.25), so a breakdown
 * always adds up to what the budget enforces.
 */
export function breakdownSpend(
  entries: LedgerEntry[],
  opts: { now: number; adapter: string; days: number; pool?: Pool; home?: string },
): UsageBreakdown {
  const days = Math.min(BREAKDOWN_MAX_DAYS, Math.max(1, Math.floor(opts.days)));
  const today = new Date(opts.now);
  const since = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1), 0, 0, 0, 0).getTime();

  const byDay = new Map<string, UsageWindow>();
  for (let i = 0; i < days; i++) {
    byDay.set(localDate(new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1) + i, 12).getTime()), emptyUsage());
  }
  const byProject = new Map<string, UsageWindow>();
  const total = emptyUsage();

  for (const e of entries) {
    if (e.adapter !== opts.adapter || e.ts < since || e.ts > opts.now) continue;
    if (opts.pool !== undefined && !inPool(e, opts.pool)) continue;
    addUsage(total, e);
    const day = byDay.get(localDate(e.ts));
    if (day) addUsage(day, e);
    const key = projectOf(e.cwd, opts.home);
    let p = byProject.get(key);
    if (!p) byProject.set(key, (p = emptyUsage()));
    addUsage(p, e);
  }

  return {
    adapter: opts.adapter,
    ...(opts.pool ? { pool: opts.pool } : {}),
    days,
    since,
    total,
    byDay: [...byDay].map(([date, w]) => ({ date, ...w })),
    byProject: [...byProject]
      .map(([project, w]) => ({ project, ...w }))
      .sort((a, b) => b.costUsd - a.costUsd || b.jobs - a.jobs || a.project.localeCompare(b.project)),
  };
}
