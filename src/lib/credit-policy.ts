import { isAuthFailure } from "./error-classify.ts";
/**
 * Centralized credit-pool policy, pacing math, and routing engine.
 *
 * Pure domain decisions live here with zero process spawning: callers pass
 * observed snapshots, cooldowns, spend summaries, and binary presence, and
 * receive a deterministic `GateDecision` (JSON-compatible with Omni Floor's
 * `QuotaPort`: `{ allow, decision, recommendedAdapter?, reason }` — note we
 * never emit a non-string `shift` key because Floor's parser reads
 * `parsed.recommendedAdapter ?? parsed.shift`).
 *
 * Config lives in `${XDG_CONFIG_HOME:-~/.config}/sdd/router.json` (optional;
 * sensible defaults when absent). Rolling quota samples persist in
 * SQLite alongside the legacy quota log.
 */
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { stateDbPath, withStore } from "./state-db.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AccountQuota, UsageSnapshot, UsageWindow } from "../types.ts";
import type { AccountCapacity } from "./accounts.ts";
import {
  type AccountRoutingConfig,
  type AccountStrategy,
  type RankedAccount,
  accountMetrics,
  DEFAULT_ACCOUNT_ROUTING,
  explainAccountRanking,
  parseAccountRouting,
  rankAccounts,
  strategyFor,
} from "./account-routing.ts";
import type { CooldownEntry } from "./cooldown.ts";
import { buildAccountQuota } from "./quota-capacity.ts";
import type { SpendSummary } from "./ledger.ts";
import { log } from "./log.ts";
import {
  applyExcludeFilter,
  computeWeightedDeficitRank,
  DEFAULT_ROUTING_MODE,
  type EffortLevel,
  findObsoleteReadOnlyProfiles,
  getTaskProfile,
  mergeTaskProfiles,
  type ProfileTarget,
  parseGlobalWeights,
  parseRoutingMode,
  type RankedTarget,
  type ResolvedTargetOptions,
  type RoutingMode,
  resolveTargetOptions,
  type TaskProfile,
  targetKey,
} from "./task-profiles.ts";

export type BillingTier = "prepaid" | "metered" | "local";
export type TaskKind = "default" | "review" | "code" | "spec";

export interface ClaudePacingConfig {
  weeklyHardStop: number;
  dailyBurst: number;
  fableHardStop: number;
  fableDailyBurst: number;
}

export interface CodexPacingConfig {
  window5hHardStop: number;
  weeklyHardStop: number;
}

export interface AgyPacingConfig {
  window5hHardStop: number;
  weeklyHardStop: number;
}

export interface ShiftPolicyConfig {
  burstFrac: number;
  weeklyFrac: number;
  targetMaxPct: number;
}

export interface RouterConfig {
  /** If non-empty, restricts automatic routing to these adapters (explicit dispatches still work unless disabled). */
  enabled: string[] | null;
  /** Adapters excluded from automatic routing and blocked by `gate`. */
  disabled: string[];
  billingTier: Record<string, BillingTier>;
  /** Adapter names whose billingTier was explicitly set in user router.json. */
  explicitBillingTiers: ReadonlySet<string>;
  pacing: {
    windowSeconds: number;
    claude: ClaudePacingConfig;
    codex: CodexPacingConfig;
    agy: AgyPacingConfig;
    shift: ShiftPolicyConfig;
  };
  routeOrder: Record<TaskKind, string[]>;
  /** Named task profiles (built-ins merged with router.json `profiles` / legacy `routeOrder`). */
  profiles: Record<string, TaskProfile>;
  /** Global routing weights keyed by adapter or `adapter:model`. */
  weights: Record<string, number>;
  routingMode: RoutingMode;
  /** How accounts of one harness are ranked against each other (router.json `accountRouting`). */
  accountRouting: AccountRoutingConfig;
  /** Profiles in router.json that still declare obsolete `readOnly` (refused when selected). */
  obsoleteReadOnlyProfiles?: ReadonlySet<string>;
  /** Path of the router.json file loaded, for error messages. */
  configPath?: string;
}

export interface QuotaSample {
  /** Epoch seconds. */
  t: number;
  adapter: string;
  windows: Record<string, { pct: number; resetsAt: number | null }>;
}

export interface AdapterObservation {
  account?: string;
  poolKey?: string;
  explicitOnly?: boolean;
  priority?: number;
  adapter: string;
  binaryPresent: boolean;
  snapshot?: UsageSnapshot | null;
  limitsError?: string;
  cooldown?: CooldownEntry;
  /** Decision (or single-pool) spend summary for metered adapters like gemini. */
  spend?: SpendSummary | null;
  /** Vision-pool spend summary, when applicable. */
  visionSpend?: SpendSummary | null;
  /** Set when a budgeted adapter's spend ledger could not be read (fail closed). */
  spendUnavailable?: string;
  budgetRefusal?: string;
  /** True when the adapter is currently running on a metered API key rather than subscription quota. */
  apiKeyBilling?: boolean;
  /** Configured plan tier (accounts.json), e.g. `max_20x`; wins over the vendor-reported plan. */
  planTier?: string;
  /** Configured capacity (accounts.json); wins over the documented catalog. */
  capacity?: AccountCapacity;
  /** Percent of each window held back from routing (accounts.json). */
  reservePct?: number;
}

export type CandidateStatus = "RUN" | "TIGHT" | "STOP" | "COOLDOWN" | "MISSING" | "DISABLED";

export interface CandidateEvaluation {
  /** A configuration, authorization or budget refusal, not a quota wait. */
  policyRefusal?: boolean;
  account?: string;
  poolKey?: string;
  explicitOnly?: boolean;
  priority?: number;
  adapter: string;
  tier: BillingTier;
  healthy: boolean;
  tight: boolean;
  /** True when a declared limits probe failed transiently; ranked below verified healthy adapters. */
  limitsUnavailable?: boolean;
  status: CandidateStatus;
  /** Remaining % headroom (0..100), or null when the adapter has no numeric meter (e.g. agy). */
  headroomPct: number | null;
  /** Rolling 24h percentage-point rise (when tracked, e.g. claude weekly). */
  used24hPct?: number | null;
  /** Capacity-aware view of the windows this evaluation judged (the model's own windows). */
  quota?: AccountQuota;
  /** Binding usable units over `quota`, or null when capacity is not known for every judged window. */
  usableUnits?: number | null;
  /**
   * `targetKey()` of the profile target this evaluation judged (e.g.
   * `claude:fable`), so a caller can dispatch the exact healthy target —
   * not merely the adapter — that the gate evaluated.
   */
  targetKey?: string;
  reason: string;
}

export interface GateDecision {
  /** A configuration, authorization or budget refusal, not a quota wait. */
  policyRefusal?: boolean;
  account?: string;
  recommendedAccount?: string;
  /** Resolved task profile name. */
  profile?: string;
  /** Dispatch-ready options for the selected/recommended target. */
  target?: ResolvedTargetOptions;
  recommendedModel?: string;
  recommendedEffort?: EffortLevel;
  /** Top-N distinct healthy targets when a panel was requested. */
  panel?: ResolvedTargetOptions[];
  effectiveWeight?: number;
  targetShare?: number;
  actualShare?: number;
  allow: boolean;
  decision: "RUN" | "STOP";
  adapter: string;
  recommendedAdapter?: string;
  reason: string;
  task: TaskKind;
  tier: BillingTier;
  headroomPct: number | null;
  /** Structured shift advisory (named `shiftAdvisory`, never `shift`, so Floor's `recommendedAdapter ?? shift` stays string-only). */
  shiftAdvisory?: { on: boolean; reason: string };
  /** Account strategy applied to the selected harness's accounts. */
  accountStrategy?: AccountStrategy;
  /** One-line operator explanation of the account choice (e.g. `claude@a 6.50u usable (75%, max_20x) vs claude@b 0.78u · capacity`). */
  accountNote?: string;
  candidates: CandidateEvaluation[];
}

export const DEFAULT_ROUTER_CONFIG: RouterConfig = {
  enabled: null,
  disabled: [],
  billingTier: {
    claude: "prepaid",
    codex: "prepaid",
    agy: "prepaid",
    grok: "metered",
    grok5: "prepaid",
    kimi: "metered",
    qwen: "metered",
    mistral: "metered",
    "image-api": "metered",
    "yt-dlp": "local",
    whisper: "local",
    "ffmpeg-frames": "local",
    shazam: "local",
  },
  explicitBillingTiers: new Set(),
  pacing: {
    windowSeconds: 24 * 3600,
    claude: {
      weeklyHardStop: 90,
      dailyBurst: 20,
      fableHardStop: 75,
      fableDailyBurst: 10,
    },
    codex: {
      window5hHardStop: 95,
      weeklyHardStop: 90,
    },
    agy: {
      window5hHardStop: 95,
      weeklyHardStop: 90,
    },
    shift: {
      burstFrac: 0.7,
      weeklyFrac: 0.7,
      targetMaxPct: 80,
    },
  },
  routeOrder: {
    default: ["claude", "codex", "agy"],
    review: ["codex", "claude", "agy"],
    code: ["claude", "codex", "agy"],
    spec: ["claude", "codex", "agy"],
  },
  profiles: mergeTaskProfiles(null),
  weights: {},
  routingMode: DEFAULT_ROUTING_MODE,
  accountRouting: { ...DEFAULT_ACCOUNT_ROUTING, profiles: {} },
};

export function defaultRouterConfigPath(): string {
  const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(configHome, "sdd", "router.json");
}

export function defaultQuotaSamplesPath(): string {
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(stateHome, "sdd", "quota-samples.jsonl");
}

function finitePos(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;
}

function finiteFrac(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 1 ? v : fallback;
}

function stringList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
}

export interface PluginDefaults {
  profiles: Readonly<Record<string, TaskProfile>>;
  billingTier: Readonly<Record<string, "metered">>;
}

/** Merge a partial user config object onto DEFAULT_ROUTER_CONFIG without throwing. */
export function mergeRouterConfig(raw: unknown, plugins?: PluginDefaults): RouterConfig {
  const explicitBillingTiers = new Set<string>();
  const warnings: string[] = [];
  const base: RouterConfig = {
    enabled: DEFAULT_ROUTER_CONFIG.enabled,
    disabled: [...DEFAULT_ROUTER_CONFIG.disabled],
    billingTier: { ...plugins?.billingTier, ...DEFAULT_ROUTER_CONFIG.billingTier },
    explicitBillingTiers,
    pacing: {
      windowSeconds: DEFAULT_ROUTER_CONFIG.pacing.windowSeconds,
      claude: { ...DEFAULT_ROUTER_CONFIG.pacing.claude },
      codex: { ...DEFAULT_ROUTER_CONFIG.pacing.codex },
      agy: { ...DEFAULT_ROUTER_CONFIG.pacing.agy },
      shift: { ...DEFAULT_ROUTER_CONFIG.pacing.shift },
    },
    routeOrder: {
      default: [...DEFAULT_ROUTER_CONFIG.routeOrder.default],
      review: [...DEFAULT_ROUTER_CONFIG.routeOrder.review],
      code: [...DEFAULT_ROUTER_CONFIG.routeOrder.code],
      spec: [...DEFAULT_ROUTER_CONFIG.routeOrder.spec],
    },
    profiles: mergeTaskProfiles(raw, warnings, plugins?.profiles),
    weights: {},
    routingMode: DEFAULT_ROUTING_MODE,
    accountRouting: { ...DEFAULT_ACCOUNT_ROUTING, profiles: {} },
    obsoleteReadOnlyProfiles: findObsoleteReadOnlyProfiles(raw),
  };

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return base;
  const obj = raw as Record<string, unknown>;
  base.weights = parseGlobalWeights(raw, warnings);
  base.routingMode = parseRoutingMode(raw);
  base.accountRouting = parseAccountRouting(obj.accountRouting, warnings, new Set(Object.keys(base.profiles)));
  for (const w of warnings) log(`router: ${w}`);

  const en = stringList(obj.enabled);
  if (en && en.length > 0) base.enabled = en;

  const dis = stringList(obj.disabled);
  if (dis) base.disabled = dis;

  if (typeof obj.billingTier === "object" && obj.billingTier !== null && !Array.isArray(obj.billingTier)) {
    for (const [k, v] of Object.entries(obj.billingTier as Record<string, unknown>)) {
      if (v === "prepaid" || v === "metered" || v === "local") {
        base.billingTier[k] = v;
        explicitBillingTiers.add(k);
      }
    }
  }

  if (typeof obj.pacing === "object" && obj.pacing !== null && !Array.isArray(obj.pacing)) {
    const p = obj.pacing as Record<string, unknown>;
    base.pacing.windowSeconds = finitePos(p.windowSeconds, base.pacing.windowSeconds);
    if (typeof p.claude === "object" && p.claude !== null) {
      const c = p.claude as Record<string, unknown>;
      base.pacing.claude = {
        weeklyHardStop: finitePos(c.weeklyHardStop, base.pacing.claude.weeklyHardStop),
        dailyBurst: finitePos(c.dailyBurst, base.pacing.claude.dailyBurst),
        fableHardStop: finitePos(c.fableHardStop, base.pacing.claude.fableHardStop),
        fableDailyBurst: finitePos(c.fableDailyBurst, base.pacing.claude.fableDailyBurst),
      };
    }
    if (typeof p.codex === "object" && p.codex !== null) {
      const cx = p.codex as Record<string, unknown>;
      base.pacing.codex = {
        window5hHardStop: finitePos(cx.window5hHardStop, base.pacing.codex.window5hHardStop),
        weeklyHardStop: finitePos(cx.weeklyHardStop, base.pacing.codex.weeklyHardStop),
      };
    }
    if (typeof p.agy === "object" && p.agy !== null) {
      const ag = p.agy as Record<string, unknown>;
      base.pacing.agy = {
        window5hHardStop: finitePos(ag.window5hHardStop, base.pacing.agy.window5hHardStop),
        weeklyHardStop: finitePos(ag.weeklyHardStop, base.pacing.agy.weeklyHardStop),
      };
    }
    if (typeof p.shift === "object" && p.shift !== null) {
      const sh = p.shift as Record<string, unknown>;
      base.pacing.shift = {
        burstFrac: finiteFrac(sh.burstFrac, base.pacing.shift.burstFrac),
        weeklyFrac: finiteFrac(sh.weeklyFrac, base.pacing.shift.weeklyFrac),
        targetMaxPct: finitePos(sh.targetMaxPct, base.pacing.shift.targetMaxPct),
      };
    }
  }

  if (typeof obj.routeOrder === "object" && obj.routeOrder !== null && !Array.isArray(obj.routeOrder)) {
    const ro = obj.routeOrder as Record<string, unknown>;
    for (const k of ["default", "review", "code", "spec"] as const) {
      const list = stringList(ro[k]);
      if (list && list.length > 0) base.routeOrder[k] = list;
    }
  }

  return base;
}

export function loadRouterConfig(configPath?: string, plugins?: PluginDefaults): RouterConfig {
  if (!configPath) return mergeRouterConfig(null, plugins);
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") log(`router: could not read ${configPath}, using defaults`);
    return mergeRouterConfig(null, plugins);
  }
  try {
    return { ...mergeRouterConfig(JSON.parse(text), plugins), configPath };
  } catch {
    log(`router: malformed JSON in ${configPath}, using defaults`);
    return mergeRouterConfig(null, plugins);
  }
}

const SAMPLE_RETENTION_SEC = 14 * 86_400;
const SAMPLE_DEDUPE_SEC = 60;

// Explicit sample paths can also be supplied by account tooling. Detect
// replacement of those exports without rereading them on every append.
function sampleStamp(path: string): string {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat ? `${stat.ino}/${stat.size}/${stat.mtimeMs}` : "";
}

function samplesStore<T>(path: string, use: (db: import("bun:sqlite").Database, source: string) => T): T {
  const custom = path !== defaultQuotaSamplesPath();
  function load(db: import("bun:sqlite").Database, source: string) {
    for (const sample of legacySamples(source)) {
      db.run("INSERT INTO quota_samples VALUES (?,?,?,?)", [source, sample.adapter, sample.t, JSON.stringify(sample.windows)]);
    }
    if (custom) db.run("INSERT OR REPLACE INTO sample_exports VALUES (?,?)", [source, sampleStamp(source)]);
  }
  return withStore(path, "quota_samples", load, (db, source) => {
    if (custom && existsSync(source)) {
      db.transaction(() => {
        const prev = db.query<{ stamp: string }, [string]>("SELECT stamp FROM sample_exports WHERE source=?").get(source);
        if (prev?.stamp === sampleStamp(source)) return;
        db.run("DELETE FROM quota_samples WHERE source=?", [source]);
        load(db, source);
      }).immediate();
    }
    return use(db, source);
  });
}

export function readQuotaSamples(samplesPath?: string, since = 0): QuotaSample[] {
  if (!samplesPath || (!existsSync(samplesPath) && !existsSync(stateDbPath(samplesPath)))) return [];
  try {
    return samplesStore(samplesPath, (db, source) =>
      db.query<{ adapter: string; t: number; windows: string }, [string, number]>(
        "SELECT adapter,t,windows FROM quota_samples WHERE source=? AND t>=? ORDER BY t,rowid",
      ).all(source, since).map(row => ({ ...row, windows: JSON.parse(row.windows) })));
  } catch {
    return [];
  }
}

/** Fetch the rolling series and its baseline, including sparse Fable windows. */
export function readPacingSamples(path: string | undefined, keys: string[], since: number): QuotaSample[] {
  if (!path || !keys.length || (!existsSync(path) && !existsSync(stateDbPath(path)))) return [];
  try {
    return samplesStore(path, (db, source) => {
      const query = db.query<{ t: number; windows: string }, [string, string, number]>(`
        SELECT rowid, t, windows FROM quota_samples
        WHERE source=?1 AND adapter=?2 AND t>=?3
        UNION
        SELECT rowid, t, windows FROM quota_samples WHERE rowid IN (
          SELECT rowid FROM quota_samples WHERE source=?1 AND adapter=?2 AND t<?3
            AND json_type(windows, '$.weekly') IS NOT NULL ORDER BY t DESC,rowid DESC LIMIT 1
        )
        UNION
        SELECT rowid, t, windows FROM quota_samples WHERE rowid IN (
          SELECT rowid FROM quota_samples WHERE source=?1 AND adapter=?2 AND t<?3
            AND json_type(windows, '$."weekly-fable"') IS NOT NULL ORDER BY t DESC,rowid DESC LIMIT 1
        )
        ORDER BY t,rowid`);
      return keys.flatMap(adapter => query.all(source, adapter, since)
        .map(row => ({ adapter, t: row.t, windows: JSON.parse(row.windows) })));
    });
  } catch {
    return readQuotaSamples(path);
  }
}

function legacySamples(samplesPath: string): QuotaSample[] {
  let text: string;
  try {
    text = readFileSync(samplesPath, "utf8");
  } catch {
    return [];
  }
  const out: QuotaSample[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed !== "object" || parsed === null) continue;
      const rec = parsed as Record<string, unknown>;
      if (typeof rec.t !== "number" || !Number.isFinite(rec.t)) continue;
      if (typeof rec.adapter !== "string" || rec.adapter.length === 0) continue;
      if (typeof rec.windows !== "object" || rec.windows === null || Array.isArray(rec.windows)) continue;
      const windows: Record<string, { pct: number; resetsAt: number | null }> = {};
      for (const [wName, wVal] of Object.entries(rec.windows as Record<string, unknown>)) {
        if (typeof wVal !== "object" || wVal === null) continue;
        const w = wVal as Record<string, unknown>;
        if (typeof w.pct === "number" && Number.isFinite(w.pct)) {
          const resetsAt = typeof w.resetsAt === "number" && Number.isFinite(w.resetsAt) ? w.resetsAt : null;
          windows[wName] = { pct: w.pct, resetsAt };
        }
      }
      if (Object.keys(windows).length > 0) {
        out.push({ t: rec.t, adapter: rec.adapter, windows });
      }
    } catch {
      // Skip torn line.
    }
  }
  return out;
}

export function snapshotToSample(snapshot: UsageSnapshot, poolKey?: string): QuotaSample | null {
  if (snapshot.windows.length === 0) return null;
  const windows: Record<string, { pct: number; resetsAt: number | null }> = {};
  for (const w of snapshot.windows) {
    if (Number.isFinite(w.usedPercent)) {
      windows[w.name] = { pct: w.usedPercent, resetsAt: w.resetsAt };
    }
  }
  if (Object.keys(windows).length === 0) return null;
  return { t: Math.floor(snapshot.fetchedAt / 1000), adapter: poolKey ?? snapshot.adapter, windows };
}

export function appendQuotaSample(snapshot: UsageSnapshot, samplesPath?: string, poolKey?: string): void {
  if (!samplesPath) return;
  const sample = snapshotToSample(snapshot, poolKey);
  if (!sample) return;
  const windows = JSON.stringify(sample.windows);
  try {
    samplesStore(samplesPath, (db, source) => db.transaction(() => {
      const prev = db.query<{ t: number; windows: string }, [string, string]>(
        "SELECT t,windows FROM quota_samples WHERE source=? AND adapter=? ORDER BY t DESC,rowid DESC LIMIT 1",
      ).get(source, sample.adapter);
      if (prev && sample.t - prev.t < SAMPLE_DEDUPE_SEC && prev.windows === windows) return;
      db.run("INSERT INTO quota_samples VALUES (?,?,?,?)", [source, sample.adapter, sample.t, windows]);
      db.run("DELETE FROM quota_samples WHERE source=? AND t<?", [source, sample.t - SAMPLE_RETENTION_SEC]);
      // Preserve explicit export paths used by account tooling.
      if (samplesPath !== defaultQuotaSamplesPath()) {
        appendFileSync(source, JSON.stringify(sample) + "\n", { mode: 0o600 });
        db.run("INSERT OR REPLACE INTO sample_exports VALUES (?,?)", [source, sampleStamp(source)]);
      }
    }).immediate());
  } catch {
    // Telemetry is best effort.
  }
}

export interface RouteSelection {
  /** Epoch seconds. */
  t: number;
  profile: string;
  adapter: string;
  model?: string;
  kind?: string;
  /** `targetKey` of the selected target (recent-count identity). */
  key: string;
}

const ROUTE_HISTORY_RETENTION_SEC = 14 * 86_400;

export function defaultRouteHistoryPath(): string {
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(stateHome, "sdd", "route-history.jsonl");
}

function readRouteHistory(historyPath: string): RouteSelection[] {
  let text: string;
  try {
    text = readFileSync(historyPath, "utf8");
  } catch {
    return [];
  }
  const out: RouteSelection[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const v: unknown = JSON.parse(line);
      if (typeof v !== "object" || v === null) continue;
      const r = v as Record<string, unknown>;
      if (typeof r.t !== "number" || !Number.isFinite(r.t) || typeof r.adapter !== "string" || typeof r.key !== "string") continue;
      const sel: RouteSelection = {
        t: r.t,
        profile: typeof r.profile === "string" ? r.profile : "default",
        adapter: r.adapter,
        key: r.key,
      };
      if (typeof r.model === "string") sel.model = r.model;
      if (typeof r.kind === "string") sel.kind = r.kind;
      out.push(sel);
    } catch {
      /* skip malformed line */
    }
  }
  return out;
}

function routeStore<T>(path: string, use: (db: import("bun:sqlite").Database, source: string) => T): T {
  return withStore(path, "route_history", (db, source) => {
    for (const entry of readRouteHistory(source)) {
      db.run("INSERT INTO route_history VALUES (?,?,?,?)", [source, entry.t, entry.key, JSON.stringify(entry)]);
    }
  }, use);
}

export function appendRouteSelection(
  selection: { profile: string; target: ProfileTarget },
  historyPath?: string,
  nowMs: number = Date.now(),
): void {
  if (!historyPath) return;
  const t = Math.floor(nowMs / 1000);
  const entry: RouteSelection = {
    t,
    profile: selection.profile,
    adapter: selection.target.adapter,
    key: targetKey(selection.target),
  };
  if (selection.target.model !== undefined) entry.model = selection.target.model;
  if (selection.target.kind !== undefined) entry.kind = selection.target.kind;
  try {
    routeStore(historyPath, (db, source) => db.transaction(() => {
      const latest = db.query<{ t: number }, [string]>(
        "SELECT t FROM route_history WHERE source=? ORDER BY t DESC LIMIT 1",
      ).get(source);
      if (latest && t < latest.t - ROUTE_HISTORY_RETENTION_SEC) return;
      db.run("INSERT INTO route_history VALUES (?,?,?,?)", [source, t, entry.key, JSON.stringify(entry)]);
      db.run("DELETE FROM route_history WHERE source=? AND t<?", [source, t - ROUTE_HISTORY_RETENTION_SEC]);
      appendFileSync(source, JSON.stringify(entry) + "\n", { mode: 0o600 });
    }).immediate());
  } catch {
    // Best-effort: route history never breaks gate or dispatch.
  }
}

/** Count committed selections per `targetKey` within the rolling `windowSeconds`. Read-only. */
export function readRecentAdapterCounts(
  historyPath: string | undefined,
  windowSeconds: number,
  nowMs: number = Date.now(),
): Record<string, number> {
  const counts: Record<string, number> = {};
  if (!historyPath) return counts;
  const nowSec = Math.floor(nowMs / 1000);
  const cutoff = nowSec - windowSeconds;
  if (!existsSync(historyPath) && !existsSync(stateDbPath(historyPath))) return counts;
  try {
    routeStore(historyPath, (db, source) => {
      const rows = db.query<{ target: string; n: number }, [string, number, number]>(
        "SELECT target,count(*) n FROM route_history WHERE source=? AND t BETWEEN ? AND ? GROUP BY target",
      ).all(source, cutoff, nowSec);
      for (const row of rows) counts[row.target] = row.n;
    });
  } catch {
    // Missing history leaves the router at its initial weights.
  }
  return counts;
}

const RESET_DROP_PTS = 10;

interface SeriesPoint {
  t: number;
  pct: number;
  resetsAt: number | null;
}

function isWeeklyReset(prev: SeriesPoint, cur: SeriesPoint): boolean {
  if (prev.pct - cur.pct >= RESET_DROP_PTS) return true;
  if (prev.resetsAt !== null && cur.resetsAt !== null && cur.resetsAt - prev.resetsAt > 86_400) return true;
  return false;
}

/**
 * Pure rolling-window net percentage-point rise since the last weekly reset.
 * Mirrors usage-governor/decide.py `used_in_window`: pre-reset usage never
 * counts, small jitter adds nothing, and a rise straddling the window edge
 * counts via the last sample at or before `nowSec - windowSeconds`.
 */
/**
 * The reset-aware points the rolling-window rise is measured over: the series
 * sorted by time, cut at the last weekly reset, then the last pre-window point
 * plus every in-window point. Shared by `usedInWindow` and `sdd account status`.
 */
export function windowSeries(
  samples: readonly QuotaSample[],
  adapter: string,
  windowName: string,
  nowSec: number,
  windowSeconds: number,
): { points: { t: number; pct: number }[]; lastPct: number | null } {
  const series: SeriesPoint[] = [];
  for (const s of samples) {
    if (s.adapter !== adapter || s.t > nowSec) continue;
    const w = s.windows[windowName];
    if (!w || !Number.isFinite(w.pct)) continue;
    series.push({ t: s.t, pct: w.pct, resetsAt: w.resetsAt });
  }
  if (series.length === 0) return { points: [], lastPct: null };
  series.sort((a, b) => a.t - b.t);

  let first = 0;
  for (let i = 1; i < series.length; i++) {
    if (isWeeklyReset(series[i - 1]!, series[i]!)) first = i;
  }
  const seg = series.slice(first);
  const start = nowSec - windowSeconds;
  const before = seg.filter((p) => p.t <= start);
  const inside = seg.filter((p) => p.t > start);
  const points = [...before.slice(-1), ...inside].map((p) => ({ t: p.t, pct: p.pct }));
  return { points, lastPct: seg[seg.length - 1]!.pct };
}

export function usedInWindow(
  samples: readonly QuotaSample[],
  adapter: string,
  windowName: string,
  nowSec: number,
  windowSeconds: number,
): number {
  const { points, lastPct } = windowSeries(samples, adapter, windowName, nowSec, windowSeconds);
  if (points.length === 0 || lastPct === null) return 0;
  const minPct = Math.min(...points.map((p) => p.pct));
  return Math.max(0, Number((lastPct - minPct).toFixed(2)));
}

export function billingTierOf(adapter: string, config: RouterConfig, obs?: AdapterObservation): BillingTier {
  if (config.explicitBillingTiers.has(adapter)) {
    return config.billingTier[adapter] ?? "metered";
  }
  if (obs?.apiKeyBilling === true) return "metered";
  return config.billingTier[adapter] ?? "metered";
}

function formatCooldownEta(untilMs: number, nowMs: number): string {
  const remSec = Math.max(1, Math.round((untilMs - nowMs) / 1000));
  if (remSec < 60) return `${remSec}s`;
  const mins = Math.round(remSec / 60);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}


const CODEX_SECONDARY_SUFFIX = " (secondary)";

/**
 * A Codex window's bucket: `id` is the structured `bucketId`, else its display
 * name minus the `(secondary)` suffix; `aliases` are the id and that label,
 * the names a model may be matched against.
 */
function codexBucketOf(w: UsageWindow): { id: string; aliases: string[] } {
  const label = (w.name.endsWith(CODEX_SECONDARY_SUFFIX) ? w.name.slice(0, -CODEX_SECONDARY_SUFFIX.length) : w.name).toLowerCase();
  const id = (w.bucketId ?? label).toLowerCase();
  return { id, aliases: id === label ? [id] : [id, label] };
}

const CODEX_BASE_BUCKETS: ReadonlySet<string> = new Set(["codex", "5h", "weekly", "primary", "secondary"]);

/** `_` and `-` are interchangeable in Codex bucket names (`codex_bengalfox` == `codex-bengalfox`). */
const normalizeCodexId = (s: string): string => s.replace(/_/g, "-");

/**
 * Select Codex windows relevant to the requested model (avoid letting an
 * unrelated model bucket block standard Codex). Selection is per BUCKET, and a
 * selected bucket always contributes every slot — the secondary (weekly)
 * window can never be dropped while its primary is kept.
 *
 * Matching is one-directional: a model-specific bucket applies when the model
 * name equals or CONTAINS one of the bucket's names (longest name wins). A
 * shorter model name (`gpt-5.3`) never matches a longer bucket name
 * (`gpt-5.3-codex-spark`), so it is judged by the base Codex buckets, which
 * are never matched by model name.
 */
export function selectCodexWindows(windows: readonly UsageWindow[], model?: string): UsageWindow[] {
  const valid = windows.filter((w) => Number.isFinite(w.usedPercent));
  if (valid.length <= 1) return valid;
  const buckets = valid.map((w) => ({ w, b: codexBucketOf(w) }));
  const isBase = (b: { id: string; aliases: string[] }) => b.aliases.some((a) => CODEX_BASE_BUCKETS.has(a));
  if (model) {
    const norm = normalizeCodexId(model.toLowerCase());
    let best: { id: string; len: number } | undefined;
    for (const { b } of buckets) {
      if (isBase(b)) continue;
      for (const alias of b.aliases) {
        const k = normalizeCodexId(alias);
        if (k.length === 0 || (norm !== k && !norm.includes(k))) continue;
        if (!best || k.length > best.len || (k.length === best.len && b.id < best.id)) best = { id: b.id, len: k.length };
      }
    }
    if (best) {
      const id = best.id;
      return buckets.filter(({ b }) => b.id === id).map(({ w }) => w);
    }
  }
  const base = buckets.filter(({ b }) => isBase(b)).map(({ w }) => w);
  return base.length > 0 ? base : valid;
}

function codexStopFor(w: UsageWindow, config: RouterConfig): number {
  const isShort = w.name === "5h" || (w.windowMinutes !== null && w.windowMinutes <= 720);
  return isShort ? config.pacing.codex.window5hHardStop : config.pacing.codex.weeklyHardStop;
}

function agyStopFor(w: UsageWindow, config: RouterConfig): number {
  return w.name.endsWith("-5h") ? config.pacing.agy.window5hHardStop : config.pacing.agy.weeklyHardStop;
}

function wantsFableModel(model: string | undefined): boolean {
  return typeof model === "string" && model.toLowerCase().includes("fable");
}

/** Whether a Claude account's plan includes Fable, as far as its usage report shows. */
export type FableAccess = "included" | "not-included" | "unknown";

const FABLE_WINDOW = "weekly-fable";

/**
 * The ONE decision on whether a Claude account can run Fable, read from its
 * usage snapshot. `not-included` needs positive evidence: the general weekly
 * window is there (the report was understood), the parser asserted the Fable
 * meter absent (`confirmedAbsent`), and no window is named after Fable at all.
 * Everything else that lacks the window (a snapshot with no assertion, a
 * renamed `weekly-fable-*` window, a partial report) is `unknown`, which
 * callers treat exactly like the pre-existing "no Fable window to judge".
 */
export function claudeFableAccess(snapshot: Pick<UsageSnapshot, "windows" | "confirmedAbsent">): FableAccess {
  if (snapshot.windows.some((w) => w.name === FABLE_WINDOW)) return "included";
  const understood = snapshot.windows.some((w) => w.name === "weekly");
  const renamed = snapshot.windows.some((w) => w.name.toLowerCase().includes("fable"));
  return understood && !renamed && snapshot.confirmedAbsent?.includes(FABLE_WINDOW) === true ? "not-included" : "unknown";
}

/**
 * The windows an evaluation judges for `model`, each with its hard stop H —
 * the SAME selection and stops the STOP checks use, so the capacity view can
 * never drift from the health verdict.
 */
export function judgedWindows(
  adapter: string, snapshot: Pick<UsageSnapshot, "windows">, config: RouterConfig, model?: string,
): { window: UsageWindow; stopPct: number }[] {
  if (adapter === "claude") {
    const c = config.pacing.claude;
    const out: { window: UsageWindow; stopPct: number }[] = [];
    const weekly = snapshot.windows.find((w) => w.name === "weekly");
    if (weekly) out.push({ window: weekly, stopPct: c.weeklyHardStop });
    const fable = wantsFableModel(model) ? snapshot.windows.find((w) => w.name === "weekly-fable") : undefined;
    if (fable) out.push({ window: fable, stopPct: c.fableHardStop });
    return out;
  }
  if (adapter === "codex") {
    return selectCodexWindows(snapshot.windows, model).map((w) => ({ window: w, stopPct: codexStopFor(w, config) }));
  }
  if (adapter === "agy") {
    return selectAgyWindows(snapshot.windows, model).map((w) => ({ window: w, stopPct: agyStopFor(w, config) }));
  }
  return [];
}

/**
 * Select the agy quota pool relevant to the requested model. agy meters Gemini
 * models and third-party models (Claude, GPT) in separate pools, so a drained
 * third-party pool must not block Gemini work and vice versa. Unspecified
 * models default to agy's native Gemini pool.
 */
function selectAgyWindows(windows: readonly UsageWindow[], model?: string): UsageWindow[] {
  const norm = model?.toLowerCase() ?? "";
  const thirdParty = norm.startsWith("claude-") || norm.startsWith("gpt-");
  const names = thirdParty ? ["third-party-5h", "third-party-weekly"] : ["gemini-5h", "gemini-weekly"];
  return windows.filter((w) => names.includes(w.name) && Number.isFinite(w.usedPercent));
}

/**
 * Pure single-adapter health & headroom evaluation.
 */
export function evaluateCandidate(
  obs: AdapterObservation,
  samples: readonly QuotaSample[],
  config: RouterConfig,
  nowMs: number,
  opts: { model?: string; kind?: string } = {},
): CandidateEvaluation {
  const result = evaluateHealth(obs, samples, config, nowMs, opts);
  // A cooldown or policy refusal blocks dispatch without measuring Grok quota.
  if (obs.adapter === "grok5" && !obs.snapshot) result.headroomPct = null;
  if (obs.account !== undefined) result.account = obs.account;
  if (obs.poolKey !== undefined) result.poolKey = obs.poolKey;
  if (obs.explicitOnly !== undefined) result.explicitOnly = obs.explicitOnly;
  if (obs.priority !== undefined) result.priority = obs.priority;
  attachQuota(result, obs, config, nowMs, opts.model);
  return result;
}

/**
 * Attach the capacity view of the judged windows and enforce `reservePct`:
 * usable units stop at min(H, 100 - reservePct), and a healthy account whose
 * raw headroom is at or below its reserve is TIGHT (never STOP — the hard stop
 * stays the only STOP threshold). `headroomPct` stays the raw vendor figure.
 */
function attachQuota(
  result: CandidateEvaluation, obs: AdapterObservation, config: RouterConfig, nowMs: number, model?: string,
): void {
  const snap = obs.snapshot;
  if (snap && !obs.limitsError && result.status !== "DISABLED" && result.status !== "MISSING") {
    const judged = judgedWindows(obs.adapter, snap, config, model);
    if (judged.length > 0) {
      const stops = new Map(judged.map((j) => [j.window, j.stopPct]));
      const account: { planTier?: string; capacity?: AccountCapacity; reservePct?: number } = {};
      if (obs.planTier !== undefined) account.planTier = obs.planTier;
      if (obs.capacity !== undefined) account.capacity = obs.capacity;
      if (obs.reservePct !== undefined) account.reservePct = obs.reservePct;
      result.quota = buildAccountQuota({
        harness: obs.adapter,
        // No fetchedAt: a decision stays a function of quota values, not of when the probe ran.
        snapshot: { plan: snap.plan, windows: judged.map((j) => j.window) },
        account,
        stopPctFor: (w) => stops.get(w) ?? 100,
        nowMs,
      });
      result.usableUnits = accountMetrics(result.quota).usableUnits;
    }
  }
  const reserve = obs.reservePct;
  if (reserve !== undefined && reserve > 0 && result.healthy && result.headroomPct !== null) {
    // Compare the UNROUNDED headroom of the judged windows: a rounded integer
    // would let 30.6% remaining slip past a 30.7% reserve.
    const judged = snap && !obs.limitsError ? judgedWindows(obs.adapter, snap, config, model) : [];
    const exact = judged.length > 0
      ? Math.min(...judged.map((j) => Math.max(0, 100 - j.window.usedPercent)))
      : result.headroomPct;
    if (exact <= reserve) {
      result.tight = true;
      if (result.status === "RUN") result.status = "TIGHT";
      result.reason = `${result.reason}; reserve ${reserve}% protected (headroom ${result.headroomPct}%)`;
    }
  }
}

function evaluateHealth(
  obs: AdapterObservation, samples: readonly QuotaSample[], config: RouterConfig,
  nowMs: number, opts: { model?: string; kind?: string },
): CandidateEvaluation {
  const tier = billingTierOf(obs.adapter, config, obs);
  const disabledSet = new Set(config.disabled);

  if (disabledSet.has(obs.adapter)) {
    return { adapter: obs.adapter, tier, healthy: false, policyRefusal: true, tight: false, status: "DISABLED", headroomPct: null, reason: "disabled in router config" };
  }
  if (!obs.binaryPresent) {
    return { adapter: obs.adapter, tier, healthy: false, policyRefusal: true, tight: false, status: "MISSING", headroomPct: null, reason: "binary not found on PATH" };
  }
  if (obs.limitsError && isAuthFailure(obs.limitsError)) {
    return {
      adapter: obs.adapter, tier, healthy: false, tight: false, limitsUnavailable: true,
      status: "STOP", headroomPct: 0, policyRefusal: true, reason: "auth_required",
    };
  }
  if (obs.budgetRefusal) {
    return { adapter: obs.adapter, tier, healthy: false, policyRefusal: true, tight: true, status: "STOP", headroomPct: 0, reason: obs.budgetRefusal };
  }
  if (obs.cooldown && obs.cooldown.untilMs > nowMs) {
    const eta = formatCooldownEta(obs.cooldown.untilMs, nowMs);
    return {
      adapter: obs.adapter,
      tier,
      healthy: false,
      tight: false,
      status: "COOLDOWN",
      headroomPct: 0,
      reason: `cooldown (${eta} left: ${obs.cooldown.reason})`,
    };
  }

  // Claude weekly + Fable + rolling 24h pacing
  if (obs.adapter === "claude") {
    if (obs.limitsError) {
      return {
        adapter: "claude",
        tier,
        healthy: true,
        tight: false,
        limitsUnavailable: true,
        status: "RUN",
        headroomPct: null,
        used24hPct: null,
        reason: `limits unavailable (${obs.limitsError})`,
      };
    }
    const snap = obs.snapshot;
    if (!snap) {
      return {
        adapter: "claude",
        tier,
        healthy: true,
        tight: false,
        limitsUnavailable: true,
        status: "RUN",
        headroomPct: null,
        used24hPct: null,
        reason: "ok (limits not cached)",
      };
    }
    const weekly = snap.windows.find((w) => w.name === "weekly");
    const nowSec = Math.max(Math.floor(nowMs / 1000), Math.floor(snap.fetchedAt / 1000));
    const liveSample = snapshotToSample(snap, obs.poolKey);
    const combinedSamples = liveSample ? [...samples, liveSample] : samples;
    if (!weekly) {
      // A partial snapshot (no general weekly window) still carries hard
      // limits: an exhausted 5h session and, for Fable work, the model-specific
      // weekly-fable window. Only when none of them stops is it "limits unavailable".
      const c = config.pacing.claude;
      const partialStops: string[] = [];
      const session = snap.windows.find((w) => w.name === "5h");
      if (snap.limitReached) partialStops.push(`limit reached (${snap.limitReached})`);
      else if (session && session.usedPercent >= 100) partialStops.push(`5h ${session.usedPercent}% exhausted`);
      const fableWin = wantsFableModel(opts.model) ? snap.windows.find((w) => w.name === "weekly-fable") : undefined;
      let fableHeadroom: number | null = null;
      if (fableWin) {
        fableHeadroom = Math.max(0, Math.round(100 - fableWin.usedPercent));
        if (fableWin.usedPercent >= c.fableHardStop) {
          partialStops.push(`fable weekly ${fableWin.usedPercent}% >= hard stop ${c.fableHardStop}%`);
        }
        const fableUsed24h = usedInWindow(combinedSamples, obs.poolKey ?? obs.adapter, "weekly-fable", nowSec, config.pacing.windowSeconds);
        if (fableUsed24h > c.fableDailyBurst) {
          partialStops.push(`fable 24h rise ${fableUsed24h}% > daily burst ${c.fableDailyBurst}%`);
        }
      }
      if (partialStops.length > 0) {
        return {
          adapter: "claude",
          tier,
          healthy: false,
          tight: true,
          status: "STOP",
          headroomPct: fableHeadroom ?? 0,
          used24hPct: null,
          reason: `claude halted: ${partialStops.join("; ")}`,
        };
      }
      return {
        adapter: "claude",
        tier,
        healthy: true,
        tight: false,
        limitsUnavailable: true,
        status: "RUN",
        headroomPct: null,
        used24hPct: null,
        reason: "limits unavailable (no weekly window parsed)",
      };
    }
    const wantsFable = wantsFableModel(opts.model);
    if (wantsFable && claudeFableAccess(snap) === "not-included") {
      // An entitlement the plan lacks, not a quota wait: no reset brings it
      // back, and a Fable run on this account dies asking for usage credits.
      return {
        adapter: "claude",
        tier,
        healthy: false,
        tight: false,
        status: "STOP",
        headroomPct: 0,
        used24hPct: null,
        policyRefusal: true,
        reason: "this account has no Fable limit on its plan, so Fable is not included (usage report lists no Fable window)",
      };
    }
    const used24h = usedInWindow(combinedSamples, obs.poolKey ?? obs.adapter, "weekly", nowSec, config.pacing.windowSeconds);
    const c = config.pacing.claude;
    const sh = config.pacing.shift;
    let headroomPct = Math.max(0, Math.round(100 - weekly.usedPercent));

    const stopReasons: string[] = [];
    if (snap.limitReached || weekly.usedPercent >= c.weeklyHardStop) {
      stopReasons.push(`weekly ${weekly.usedPercent}% >= hard stop ${c.weeklyHardStop}%`);
    }
    if (used24h > c.dailyBurst) {
      stopReasons.push(`24h rise ${used24h}% > daily burst ${c.dailyBurst}%`);
    }

    const fableWin = snap.windows.find((w) => w.name === "weekly-fable");
    const fableUsed24h = fableWin
      ? usedInWindow(combinedSamples, obs.poolKey ?? obs.adapter, "weekly-fable", nowSec, config.pacing.windowSeconds)
      : null;

    if (wantsFable && fableWin) {
      headroomPct = Math.min(headroomPct, Math.max(0, Math.round(100 - fableWin.usedPercent)));
      if (fableWin.usedPercent >= c.fableHardStop) {
        stopReasons.push(`fable weekly ${fableWin.usedPercent}% >= hard stop ${c.fableHardStop}%`);
      }
      if (fableUsed24h !== null && fableUsed24h > c.fableDailyBurst) {
        stopReasons.push(`fable 24h rise ${fableUsed24h}% > daily burst ${c.fableDailyBurst}%`);
      }
    }

    if (stopReasons.length > 0) {
      return {
        adapter: "claude",
        tier,
        healthy: false,
        tight: true,
        status: "STOP",
        headroomPct,
        used24hPct: used24h,
        reason: `claude halted: ${stopReasons.join("; ")}`,
      };
    }

    const tightReasons: string[] = [];
    if (weekly.usedPercent >= sh.weeklyFrac * c.weeklyHardStop) {
      tightReasons.push(`weekly ${weekly.usedPercent}% >= ${Math.round(sh.weeklyFrac * 100)}% of ${c.weeklyHardStop}%`);
    }
    if (used24h >= sh.burstFrac * c.dailyBurst) {
      tightReasons.push(`24h rise ${used24h}% >= ${Math.round(sh.burstFrac * 100)}% of ${c.dailyBurst}%`);
    }
    if (wantsFable && fableWin) {
      if (fableWin.usedPercent >= sh.weeklyFrac * c.fableHardStop) {
        tightReasons.push(`fable weekly ${fableWin.usedPercent}% >= ${Math.round(sh.weeklyFrac * 100)}% of ${c.fableHardStop}%`);
      }
      if (fableUsed24h !== null && fableUsed24h >= sh.burstFrac * c.fableDailyBurst) {
        tightReasons.push(`fable 24h rise ${fableUsed24h}% >= ${Math.round(sh.burstFrac * 100)}% of ${c.fableDailyBurst}%`);
      }
    }
    if (tightReasons.length > 0) {
      return {
        adapter: "claude",
        tier,
        healthy: true,
        tight: true,
        status: "TIGHT",
        headroomPct,
        used24hPct: used24h,
        reason: `claude tight (${tightReasons.join("; ")})`,
      };
    }

    const fableNote = fableWin && fableWin.usedPercent > 0 ? `, fable ${fableWin.usedPercent}%` : "";
    return {
      adapter: "claude",
      tier,
      healthy: true,
      tight: false,
      status: "RUN",
      headroomPct,
      used24hPct: used24h,
      reason: `ok (weekly ${weekly.usedPercent}%, 24h +${used24h}%${fableNote})`,
    };
  }

  // Codex windows (bucket-named e.g. "codex" 7d, or "5h"/"weekly") + spend control
  if (obs.adapter === "codex") {
    if (obs.limitsError) {
      return {
        adapter: "codex",
        tier,
        healthy: true,
        tight: false,
        limitsUnavailable: true,
        status: "RUN",
        headroomPct: null,
        reason: `limits unavailable (${obs.limitsError})`,
      };
    }
    const snap = obs.snapshot;
    if (!snap) {
      return {
        adapter: "codex",
        tier,
        healthy: true,
        tight: false,
        limitsUnavailable: true,
        status: "RUN",
        headroomPct: null,
        reason: "ok (limits not cached)",
      };
    }
    const relevantWindows = selectCodexWindows(snap.windows, opts.model);
    if (relevantWindows.length === 0 && !snap.limitReached && snap.spendControlReached !== true) {
      return {
        adapter: "codex",
        tier,
        healthy: true,
        tight: false,
        limitsUnavailable: true,
        status: "RUN",
        headroomPct: null,
        reason: "limits unavailable (no windows reported)",
      };
    }
    const maxUsed = relevantWindows.length > 0 ? Math.max(...relevantWindows.map((w) => w.usedPercent)) : null;
    const headroomPct = maxUsed !== null ? Math.max(0, Math.round(100 - maxUsed)) : null;

    const stopReasons: string[] = [];
    if (snap.limitReached) stopReasons.push(`limit reached (${snap.limitReached})`);
    if (snap.spendControlReached === true) stopReasons.push("spend control reached");
    for (const w of relevantWindows) {
      const limit = codexStopFor(w, config);
      if (w.usedPercent >= limit) {
        stopReasons.push(`${w.name} ${w.usedPercent}% >= ${limit}%`);
      }
    }
    if (stopReasons.length > 0) {
      return {
        adapter: "codex",
        tier,
        healthy: false,
        tight: true,
        status: "STOP",
        headroomPct,
        reason: `codex halted: ${stopReasons.join("; ")}`,
      };
    }

    const tight = maxUsed !== null && maxUsed >= config.pacing.shift.targetMaxPct;
    const summary = relevantWindows.map((w) => `${w.name} ${w.usedPercent}%`).join(", ");
    return {
      adapter: "codex",
      tier,
      healthy: true,
      tight,
      status: tight ? "TIGHT" : "RUN",
      headroomPct,
      reason: summary ? `${tight ? "tight" : "ok"} (${summary})` : "ok",
    };
  }

  // agy quota pools (gemini-* vs third-party-*), selected by requested model
  if (obs.adapter === "agy") {
    if (obs.limitsError) {
      return {
        adapter: "agy",
        tier,
        healthy: true,
        tight: false,
        limitsUnavailable: true,
        status: "RUN",
        headroomPct: null,
        reason: `limits unavailable (${obs.limitsError})`,
      };
    }
    const relevantWindows = obs.snapshot ? selectAgyWindows(obs.snapshot.windows, opts.model) : [];
    if (relevantWindows.length > 0) {
      const maxUsed = Math.max(...relevantWindows.map((w) => w.usedPercent));
      const headroomPct = Math.max(0, Math.round(100 - maxUsed));
      const stopReasons: string[] = [];
      for (const w of relevantWindows) {
        const limit = agyStopFor(w, config);
        if (w.usedPercent >= limit) stopReasons.push(`${w.name} ${w.usedPercent}% >= ${limit}%`);
      }
      if (stopReasons.length > 0) {
        return {
          adapter: "agy",
          tier,
          healthy: false,
          tight: true,
          status: "STOP",
          headroomPct,
          reason: `agy halted: ${stopReasons.join("; ")}`,
        };
      }
      const tight = maxUsed >= config.pacing.shift.targetMaxPct;
      const summary = relevantWindows.map((w) => `${w.name} ${w.usedPercent}%`).join(", ");
      return {
        adapter: "agy",
        tier,
        healthy: true,
        tight,
        status: tight ? "TIGHT" : "RUN",
        headroomPct,
        reason: `${tight ? "tight" : "ok"} (${summary})`,
      };
    }
    // No cached snapshot or no relevant windows: fall through to the unmeasured path.
  }

  // Metered budget-tracked adapters (e.g. gemini decision & vision pools): fail closed on unreadable ledger or $0 cap
  if (obs.spendUnavailable) {
    return {
      adapter: obs.adapter,
      tier,
      healthy: false,
      tight: true,
      status: "STOP",
      headroomPct: 0,
      policyRefusal: true,
      reason: `spend ledger unreadable (${obs.spendUnavailable})`,
    };
  }
  const activeSpend = opts.kind === "vision" && obs.visionSpend ? obs.visionSpend : obs.spend;
  if (activeSpend?.budget) {
    const b = activeSpend.budget;
    const dayReached = b.dailyUsd !== undefined && (b.dailyUsd <= 0 || activeSpend.last24h.costUsd >= b.dailyUsd);
    const monthReached = b.monthlyUsd !== undefined && (b.monthlyUsd <= 0 || activeSpend.month.costUsd >= b.monthlyUsd);
    const dayPct = b.dailyUsd !== undefined ? (b.dailyUsd <= 0 ? 100 : (activeSpend.last24h.costUsd / b.dailyUsd) * 100) : 0;
    const monthPct = b.monthlyUsd !== undefined ? (b.monthlyUsd <= 0 ? 100 : (activeSpend.month.costUsd / b.monthlyUsd) * 100) : 0;
    const maxPct = Math.max(dayPct, monthPct);
    const headroomPct = Math.max(0, Math.round(100 - maxPct));
    const poolLabel = opts.kind === "vision" ? "vision " : "";
    if (dayReached || monthReached) {
      return {
        adapter: obs.adapter,
        tier,
        healthy: false,
        tight: true,
        status: "STOP",
        headroomPct: 0,
        policyRefusal: true,
        reason: `${poolLabel}budget cap reached ($${activeSpend.last24h.costUsd.toFixed(2)}/24h, $${activeSpend.month.costUsd.toFixed(2)}/mo)`,
      };
    }
    const tight = maxPct >= 80;
    return {
      adapter: obs.adapter,
      tier,
      healthy: true,
      tight,
      status: tight ? "TIGHT" : "RUN",
      headroomPct,
      reason: `ok (${poolLabel}$${activeSpend.last24h.costUsd.toFixed(2)}/24h, $${activeSpend.month.costUsd.toFixed(2)}/mo)`,
    };
  }

  // Account-backed unmeasured (agy) or local/other healthy adapter
  return {
    adapter: obs.adapter,
    tier,
    healthy: true,
    tight: false,
    status: "RUN",
    headroomPct: null,
    reason: tier === "prepaid" ? "ok (prepaid, no active cooldown)" : `ok (${tier})`,
  };
}

/** A candidate evaluation bound to the profile target it was evaluated for. */
interface TargetEval {
  /** targetKey of the unbound profile target (ranking / recent-count identity). */
  key: string;
  target: ProfileTarget;
  ev: CandidateEvaluation;
}

/** Billing-tier order: prepaid (0) < local (1) < metered (2). */
export const tierRankOf = (t: BillingTier): number => (t === "prepaid" ? 0 : t === "local" ? 1 : 2);

/** Inputs `rankAccounts` needs beyond the candidates themselves. */
export interface AccountRankingInput {
  strategy: AccountStrategy;
  nowMs: number;
  expiringHorizonHours: number;
  /** True for each harness's active account (tie-break only). */
  isActive: (ev: CandidateEvaluation) => boolean;
}

/** The account-ranking context gate and dispatch share for `profile`. */
export function accountRankingFor(
  config: RouterConfig, profile: string | undefined, nowMs: number,
  isActive: (ev: CandidateEvaluation) => boolean = () => false,
): AccountRankingInput {
  return {
    strategy: strategyFor(config.accountRouting, profile),
    nowMs,
    expiringHorizonHours: config.accountRouting.expiringHorizonHours,
    isActive,
  };
}

/** Rank one harness's (or target's) accounts best-first under a single group-wide basis. */
export function rankAccountEvaluations<T extends CandidateEvaluation>(
  evals: readonly T[], ctx: AccountRankingInput, groupOf?: (ev: T) => string,
): RankedAccount<T>[] {
  return rankAccounts(evals, {
    strategy: ctx.strategy,
    nowMs: ctx.nowMs,
    expiringHorizonHours: ctx.expiringHorizonHours,
    isActive: ctx.isActive,
    ...(groupOf && { groupOf }),
  });
}

/**
 * Strictly transitive ranking over healthy eligible candidates. Each target
 * key's accounts are ranked ONCE by `rankAccounts` (one basis per group); the
 * resulting position is one more number in a fixed tuple:
 *   1. Billing tier: prepaid < local < metered (prepaid ALWAYS beats metered)
 *   2. Non-tight before tight (within the same billing tier)
 *   3. Verified/unmetered healthy before transient limits-probe failures
 *   4. Weighted-deficit rank (weighted mode) or profile order — deterministic, zero cycles
 *   5. Target key, then the account's position within its key's group
 */
function rankHealthyCandidates(
  evals: readonly TargetEval[],
  order: ReadonlyMap<string, number>,
  allowMetered: boolean,
  accounts: AccountRankingInput,
): { ranked: TargetEval[]; byGroup: Map<string, RankedAccount<CandidateEvaluation>[]> } {
  const eligible = evals.filter((e) => e.ev.healthy && (allowMetered || e.ev.tier !== "metered"));
  // One account group per (target key, billing tier): a metered account with no
  // quota must never force prepaid accounts onto the percentage basis.
  const groupOf = new Map(eligible.map((e) => [e.ev, accountGroupId(e)]));
  const accountRanks = rankAccountEvaluations(eligible.map((e) => e.ev), accounts, (ev) => groupOf.get(ev) ?? ev.adapter);
  const position = new Map(accountRanks.map((r, i) => [r.candidate, i]));
  const byGroup = new Map<string, RankedAccount<CandidateEvaluation>[]>();
  for (const r of accountRanks) {
    const list = byGroup.get(r.group);
    if (list) list.push(r);
    else byGroup.set(r.group, [r]);
  }
  const scoreKey = (e: TargetEval): [number, number, number, number, string, number] => [
    tierRankOf(e.ev.tier),
    e.ev.tight ? 1 : 0,
    e.ev.limitsUnavailable ? 1 : 0,
    order.get(e.key) ?? 999,
    e.key,
    position.get(e.ev) ?? 0,
  ];
  const ranked = [...eligible].sort((a, b) => {
    const ka = scoreKey(a);
    const kb = scoreKey(b);
    for (let i = 0; i < 4; i++) {
      if (ka[i] !== kb[i]) return (ka[i] as number) - (kb[i] as number);
    }
    return ka[4] < kb[4] ? -1 : ka[4] > kb[4] ? 1 : ka[5] - kb[5];
  });
  return { ranked, byGroup };
}

/** Account-ranking group of a target evaluation: its target key plus billing tier. */
function accountGroupId(e: TargetEval): string {
  return `${e.key}\u0000${e.ev.tier}`;
}

/**
 * Backward-compatible two-account comparator: ranks `{a, b}` as a two-member
 * group in raw percentage order (tight, unverified, headroom, priority). For
 * three or more accounts use `rankAccounts`, which resolves one basis per
 * group — a per-pair capacity basis would not be transitive.
 */
export function compareAccounts(a: CandidateEvaluation, b: CandidateEvaluation): number {
  if (a === b) return 0;
  const [first, second] = rankAccounts([a, b], { strategy: "balance", nowMs: 0, groupOf: () => "" });
  if (!first || !second) return 0;
  // Identity fields (active flag, pool key, account) are not compared: equal accounts keep input order.
  for (let i = 0; i < 6; i++) {
    if (first.rank[i] !== second.rank[i]) return first.candidate === a ? -1 : 1;
  }
  return 0;
}

export interface EvaluateGateInput {
  account?: string;
  recommendedAccount?: string;
  preferredAdapter?: string;
  /** Task profile name (built-in or router.json). Wins over `task`. */
  profile?: string;
  /** Backward-compatible alias for `profile`. */
  task?: TaskKind;
  /**
   * Model that will actually run. Applied to the preferred adapter only when
   * one is named (never cross-adapter to a shift target); with `auto` it is
   * applied to every target, matching dispatch, which runs the caller's model
   * on whichever target wins.
   */
  model?: string;
  kind?: string;
  /** Targets to drop from routing: adapter, `adapter:model`, or full targetKey. */
  exclude?: readonly string[];
  /** Return the top-N distinct healthy targets as `panel`. */
  panel?: number;
  /** Recent committed selections keyed by targetKey (weighted-deficit input). */
  recentCounts?: Readonly<Record<string, number>>;
  observations: readonly AdapterObservation[];
  samples: readonly QuotaSample[];
  config: RouterConfig;
  allowMetered?: boolean;
  nowMs?: number;
}

function isTaskKind(v: string): v is TaskKind {
  return v === "default" || v === "review" || v === "code" || v === "spec";
}

/**
 * Pure gate + route decision.
 *
 * - With `preferredAdapter` (not `"auto"`): evaluates that adapter and returns
 *   `allow: true` when healthy (plus `recommendedAdapter` + `shiftAdvisory.on: true`
 *   if tight and a healthier prepaid alternative exists), or `allow: false` when
 *   stopped/cooldown/missing/disabled (plus `recommendedAdapter` for fallback).
 * - Without `preferredAdapter` (or `"auto"`): picks the highest-ranked healthy
 *   target of the profile, honoring prepaid-first, weight-0 exclusion and
 *   (in weighted mode) the weighted-deficit order among equally healthy peers.
 * - Unknown profile name: `allow: false` (never a silent fallback).
 */
export function evaluateGate(input: EvaluateGateInput): GateDecision {
  const profileName = input.profile ?? input.task ?? "default";
  const task: TaskKind = isTaskKind(profileName) ? profileName : (input.task ?? "default");
  const nowMs = input.nowMs ?? Date.now();
  const allowMetered = input.allowMetered === true;
  const config = input.config;
  const pref = input.preferredAdapter && input.preferredAdapter !== "auto" ? input.preferredAdapter : undefined;

  const profile = getTaskProfile(config.profiles, profileName);
  if (!profile) {
    const known = Object.keys(config.profiles).sort().join(", ");
    return {
      allow: false,
      decision: "STOP",
      adapter: pref ?? "auto",
      policyRefusal: true,
      reason: `unknown profile "${profileName}" (known: ${known})`,
      profile: profileName,
      task,
      tier: pref ? billingTierOf(pref, config) : "prepaid",
      headroomPct: null,
      candidates: [],
    };
  }

  // The first observation for each adapter is its active account.
  const obsByAdapter = new Map<string, AdapterObservation[]>();
  for (const obs of input.observations) {
    const group = obsByAdapter.get(obs.adapter) ?? [];
    group.push(obs);
    obsByAdapter.set(obs.adapter, group);
  }
  // Profile targets first, then any observed adapter the profile doesn't name (bare target).
  const allTargets: ProfileTarget[] = profile.targets.map((t) => ({ ...t }));
  for (const o of input.observations) {
    if (!allTargets.some((t) => t.adapter === o.adapter)) allTargets.push({ adapter: o.adapter });
  }
  const targets = applyExcludeFilter(allTargets, input.exclude).filter((t) => obsByAdapter.has(t.adapter));

  const evalTarget = (target: ProfileTarget, obs: AdapterObservation, isPref: boolean): TargetEval => {
    const model = isPref || pref === undefined ? (input.model ?? target.model) : target.model;
    const kind = input.kind ?? target.kind ?? profile.kind;
    const bound: ProfileTarget = { ...target };
    if (obs.account !== undefined) bound.account = obs.account;
    if (model !== undefined) bound.model = model;
    if (kind !== undefined) bound.kind = kind;
    const ev = evaluateCandidate(obs, input.samples, config, nowMs, { model, kind });
    const key = targetKey(target);
    ev.targetKey = key;
    return { key, target: bound, ev };
  };

  const evals = targets.flatMap(t => (obsByAdapter.get(t.adapter) ?? [])
    .filter(o => t.account === undefined || t.account === o.account || t.adapter === pref)
    .map(o => evalTarget(t, o, t.adapter === pref)));
  const enabledSet = config.enabled ? new Set(config.enabled) : null;

  const ranking: RankedTarget[] = computeWeightedDeficitRank({
    targets,
    recentCounts: input.recentCounts,
    globalWeights: config.weights,
    routingMode: config.routingMode,
  });
  const rankOrder = new Map<string, number>();
  ranking.forEach((r, i) => {
    const k = targetKey(r.target);
    if (!rankOrder.has(k)) rankOrder.set(k, i);
  });
  const rankByKey = new Map(ranking.map((r) => [targetKey(r.target), r]));
  // Weight-0 targets are absent from `ranking` and never auto-routed.
  const poolForAuto = evals.filter((e) =>
    !e.ev.explicitOnly &&
    (pref !== undefined || input.account === undefined || e.ev.account === input.account) &&
    rankByKey.has(e.key) && (!enabledSet || enabledSet.has(e.ev.adapter))
  );
  // Each harness's first observation is its active account (identity, not array position, so ranking is permutation invariant).
  const isActive = (ev: CandidateEvaluation): boolean => {
    const first = obsByAdapter.get(ev.adapter)?.[0];
    return first !== undefined && first.account === ev.account && first.poolKey === ev.poolKey;
  };
  const accountCtx = accountRankingFor(config, profile.name, nowMs, isActive);
  const { ranked: rankedKeyed, byGroup: accountGroups } = rankHealthyCandidates(poolForAuto, rankOrder, allowMetered, accountCtx);
  const accountExplanation = (ranked: readonly RankedAccount[] | undefined): Partial<GateDecision> =>
    ranked && ranked.length > 0
      ? { accountStrategy: accountCtx.strategy, accountNote: explainAccountRanking(ranked) }
      : {};

  const candidates = evals.map((e) => e.ev);
  const extras = (sel: TargetEval | undefined): Partial<GateDecision> => {
    const out: Partial<GateDecision> = { profile: profile.name };
    if (input.panel !== undefined && input.panel > 0) {
      const seen = new Set<string>();
      const panel: ResolvedTargetOptions[] = [];
      for (const e of rankedKeyed) {
        if (panel.length >= input.panel) break;
        if (seen.has(e.target.adapter)) continue;
        seen.add(e.target.adapter);
        panel.push(resolveTargetOptions(e.target, {}, profile));
      }
      out.panel = panel;
    }
    if (!sel) return out;
    const resolved = resolveTargetOptions(sel.target, {}, profile);
    out.target = resolved;
    if (resolved.account !== undefined) out.recommendedAccount = resolved.account;
    if (resolved.model !== undefined) out.recommendedModel = resolved.model;
    if (resolved.effort !== undefined) out.recommendedEffort = resolved.effort;
    const r = rankByKey.get(sel.key);
    if (r) {
      out.effectiveWeight = r.weight;
      out.targetShare = r.targetShare;
      out.actualShare = r.actualShare;
    }
    return out;
  };

  if (!pref) {
    const best = rankedKeyed[0];
    if (!best) {
      return {
        allow: false,
        decision: "STOP",
        adapter: "auto",
        reason: "no healthy eligible adapter available",
        task,
        tier: "prepaid",
        headroomPct: 0,
        candidates,
        ...extras(undefined),
      };
    }
    return {
      allow: true,
      decision: "RUN",
      adapter: best.ev.adapter,
      ...(best.ev.account && { account: best.ev.account }),
      recommendedAdapter: best.ev.adapter,
      reason: `selected ${best.ev.adapter} (${best.ev.reason})`,
      task,
      tier: best.ev.tier,
      headroomPct: best.ev.headroomPct,
      candidates,
      ...accountExplanation(accountGroups.get(accountGroupId(best))),
      ...extras(best),
    };
  }

  const prefTarget = allTargets.find(t => t.adapter === pref) ?? { adapter: pref };
  const requested = input.account ?? prefTarget.account;
  const group = obsByAdapter.get(pref) ?? [];
  const active = requested === undefined ? group[0] : group.find(o => o.account === requested);
  if (!active) {
    const fallback = requested === undefined ? rankedKeyed[0] : undefined;
    return {
      allow: false,
      decision: "STOP",
      adapter: pref,
      ...(requested && { account: requested }),
      ...(fallback ? { recommendedAdapter: fallback.ev.adapter } : {}),
      policyRefusal: true,
      reason: requested ? `unknown account ${pref}@${requested}` : `adapter "${pref}" not discovered`,
      task,
      tier: billingTierOf(pref, config),
      headroomPct: null,
      candidates,
      ...extras(fallback),
    };
  }

  let prefEval = evalTarget(prefTarget, active, true);
  if (!evals.some(e => e.ev.adapter === pref && e.ev.account === active.account)) candidates.push(prefEval.ev);
  const pinned = requested !== undefined || active.explicitOnly;
  const status = prefEval.ev.status;
  const policy = config.accountRouting.preferred;
  const activeEval = prefEval;
  const usable = (ev: CandidateEvaluation) => ev.healthy && (allowMetered || ev.tier !== "metered");
  let accountNote: Partial<GateDecision> = {};
  // `active` (default): keep the active account while healthy and not tight.
  // `best` (opt-in): always take the top-ranked account. Pins never move.
  if (!pinned && (policy === "best" || status === "STOP" || status === "COOLDOWN" || status === "TIGHT")) {
    const others = group.filter(o => o !== active && !o.explicitOnly).map(o => evalTarget(prefTarget, o, true));
    const pool = policy === "best"
      ? [activeEval, ...others].filter(({ ev }) => usable(ev))
      : others.filter(({ ev }) => usable(ev) && (status !== "TIGHT"
        // A tight-but-healthy active account only yields to a non-tight one
        // in the same or a cheaper billing tier — never to a metered key.
        || (!ev.tight && !ev.limitsUnavailable && tierRankOf(ev.tier) <= tierRankOf(activeEval.ev.tier))));
    // Billing tier first: only the cheapest usable tier is ranked, so a metered
    // account (often quota-less) can never force prepaid accounts onto the
    // percentage basis nor outrank a healthy (even tight) prepaid account.
    const bestTier = Math.min(...pool.map(({ ev }) => tierRankOf(ev.tier)));
    const tierPool = pool.filter(({ ev }) => tierRankOf(ev.tier) === bestTier);
    const byEv = new Map(tierPool.map((e) => [e.ev, e]));
    const ranked = rankAccountEvaluations(tierPool.map((e) => e.ev), accountCtx, (ev) => `${pref}\u0000${ev.tier}`);
    const top = ranked[0] && byEv.get(ranked[0].candidate);
    if (top) {
      prefEval = top;
      accountNote = accountExplanation(ranked);
    }
  }
  const target = prefEval.ev;
  const identity = target.account ? { account: target.account } : {};
  const alternatives = pinned || target.account !== active.account ? [] : rankedKeyed.filter(e => e.ev.adapter !== pref);
  const altEntry = alternatives.find(e => !e.ev.tight && !e.ev.limitsUnavailable);
  const alt = altEntry?.ev;

  if (!target.healthy) {
    const anyAltEntry = altEntry ?? alternatives[0];
    const anyAlt = anyAltEntry?.ev;
    return {
      allow: false,
      decision: "STOP",
      adapter: pref,
      ...(anyAlt ? { recommendedAdapter: anyAlt.adapter } : {}),
      ...(target.policyRefusal ? { policyRefusal: true } : {}),
      reason: anyAlt ? `${target.reason}; shift to ${anyAlt.adapter} (${anyAlt.reason})` : target.reason,
      task,
      ...identity,
      tier: target.tier,
      headroomPct: target.headroomPct,
      ...(anyAlt ? { shiftAdvisory: { on: true, reason: `${pref} stopped; ${anyAlt.adapter} available` } } : {}),
      candidates,
      ...extras(anyAltEntry),
    };
  }

  // Only recommend shifting away from a tight adapter to a non-tight alternative in the same or cheaper tier.
  if (target.tight && alt && altEntry && tierRankOf(alt.tier) <= tierRankOf(target.tier)) {
    const shiftReason = `${target.reason}; ${alt.adapter} has headroom (${alt.reason})`;
    return {
      allow: true,
      decision: "RUN",
      adapter: pref,
      recommendedAdapter: alt.adapter,
      reason: `${pref} RUN (recommends shift to ${alt.adapter}: ${target.reason})`,
      task,
      ...identity,
      tier: target.tier,
      headroomPct: target.headroomPct,
      shiftAdvisory: { on: true, reason: shiftReason },
      candidates,
      ...extras(altEntry),
    };
  }

  return {
    allow: true,
    decision: "RUN",
    adapter: pref,
    ...(target.account !== active.account && { recommendedAdapter: pref }),
    reason: target.account !== active.account
      ? `${pref}@${active.account ?? "ambient"} ${policy === "best" && activeEval.ev.healthy && !activeEval.ev.tight ? "outranked" : status.toLowerCase()}; selected ${pref}@${target.account ?? "ambient"} (${target.reason})`
      : `${pref} RUN: ${target.reason}`,
    task,
    ...identity,
    tier: target.tier,
    headroomPct: target.headroomPct,
    shiftAdvisory: { on: false, reason: target.tight ? "no healthier shift target available" : `${pref} has headroom` },
    candidates,
    ...accountNote,
    ...extras(prefEval),
  };
}
