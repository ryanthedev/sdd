/**
 * Adapter quota/rate-limit cooldown tracker with SQLite cross-process
 * persistence in sdd.db and an atomic compatibility export.
 *
 * When a harness hits a quota wall (e.g. `agy: QUOTA_EXHAUSTED ... resets_in=1h24m41s`
 * or `resets in 1h 46m`), recording its cooldown lets `dispatch`, `gate`, and external
 * callers like Omni Floor route around it automatically across processes.
 *
 * In-memory state is ALWAYS updated too so a read-only or failed disk write never
 * loses a cooldown inside the recording process, and a shorter later cooldown never
 * shortens a longer active deadline.
 */
import { stateDbPath, withStore } from "./state-db.ts";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CooldownEntry {
  untilMs: number;
  reason: string;
}

const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const memCooldowns = new Map<string, CooldownEntry>();

export function defaultCooldownPath(): string {
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(stateHome, "sdd", "cooldowns.json");
}

/** Parse human durations like `resets in 1h 46m`, `resets_in=1h24m41s`, `resets in 15m`, `resets_in=30s` into ms. */
export function parseResetDurationMs(text: string): number | undefined {
  const m = /resets?(?:_in\s*=|\s+in\s+)((?:\d+\s*[dhms]\s*)+)/i.exec(text);
  if (!m?.[1]) return undefined;
  let total = 0;
  for (const part of m[1].matchAll(/(\d+)\s*([dhms])/gi)) {
    const n = Number.parseInt(part[1]!, 10);
    const unit = part[2]!.toLowerCase();
    if (unit === "d") total += n * 86_400_000;
    else if (unit === "h") total += n * 3_600_000;
    else if (unit === "m") total += n * 60_000;
    else if (unit === "s") total += n * 1_000;
  }
  return total > 0 ? Math.min(total, MAX_COOLDOWN_MS) : undefined;
}

function cooldownStore<T>(path: string, use: (db: import("bun:sqlite").Database, source: string) => T): T {
  return withStore(path, "cooldowns", (db, source) => {
    for (const [adapter, entry] of Object.entries(legacyMap(source, 0))) {
      db.run("INSERT INTO cooldowns VALUES (?,?,?,?)", [source, adapter, entry.untilMs, entry.reason]);
    }
  }, use);
}

function readDiskMap(path: string, now: number): Record<string, CooldownEntry> {
  if (!existsSync(path) && !existsSync(stateDbPath(path))) return {};
  try {
    return cooldownStore(path, (db, source) => {
      const rows = db.query<CooldownEntry & { adapter: string }, [string, number]>(
        "SELECT adapter,untilMs,reason FROM cooldowns WHERE source=? AND untilMs>?",
      ).all(source, now);
      return Object.fromEntries(rows.map(({ adapter, ...entry }) => [adapter, entry]));
    });
  } catch {
    return legacyMap(path, now);
  }
}

function changeCooldown(path: string, now: number, adapter?: string, entry?: CooldownEntry): void {
  try {
    cooldownStore(path, (db, source) => db.transaction(() => {
      db.run("DELETE FROM cooldowns WHERE source=? AND untilMs<=?", [source, now]);
      if (adapter === undefined) db.run("DELETE FROM cooldowns WHERE source=?", [source]);
      else if (!entry) db.run("DELETE FROM cooldowns WHERE source=? AND adapter=?", [source, adapter]);
      else db.run(`INSERT INTO cooldowns VALUES (?,?,?,?) ON CONFLICT(source,adapter)
        DO UPDATE SET untilMs=excluded.untilMs,reason=excluded.reason WHERE excluded.untilMs>=cooldowns.untilMs`,
        [source, adapter, entry.untilMs, entry.reason]);
      const rows = db.query<CooldownEntry & { adapter: string }, [string]>(
        "SELECT adapter,untilMs,reason FROM cooldowns WHERE source=?",
      ).all(source);
      writeDiskMap(source, Object.fromEntries(rows.map(({ adapter, ...entry }) => [adapter, entry])));
    }).immediate());
  } catch {
    // In-memory deadlines still protect this process.
  }
}

function legacyMap(storePath: string, nowMs: number): Record<string, CooldownEntry> {
  try {
    const raw: unknown = JSON.parse(readFileSync(storePath, "utf8"));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
    const out: Record<string, CooldownEntry> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v !== "object" || v === null) continue;
      const rec = v as Record<string, unknown>;
      if (typeof rec.untilMs === "number" && Number.isFinite(rec.untilMs) && rec.untilMs > nowMs && typeof rec.reason === "string") {
        out[k] = { untilMs: rec.untilMs, reason: rec.reason };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeDiskMap(storePath: string, map: Record<string, CooldownEntry>): void {
  try {
    const tmp = `${storePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(map, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, storePath);
  } catch {
    // Best-effort persistence: in-memory map still protects this process.
  }
}

function keepLonger(existing: CooldownEntry | undefined, incoming: CooldownEntry): CooldownEntry {
  if (existing && existing.untilMs > incoming.untilMs) return existing;
  return incoming;
}

export function recordCooldown(
  adapter: string,
  reason: string,
  durationMs?: number,
  storePath?: string,
  nowMs: number = Date.now(),
): void {
  const ms = Math.min(Math.max(durationMs ?? parseResetDurationMs(reason) ?? DEFAULT_COOLDOWN_MS, 1000), MAX_COOLDOWN_MS);
  const entry: CooldownEntry = { untilMs: nowMs + ms, reason };

  // Always update in-memory map (preserving longest deadline) so a disk error never drops the cooldown.
  memCooldowns.set(adapter, keepLonger(memCooldowns.get(adapter), entry));

  if (!storePath) return;
  changeCooldown(storePath, nowMs, adapter, entry);
}

export function activeCooldown(
  adapter: string,
  storePath?: string,
  nowMs: number = Date.now(),
): CooldownEntry | undefined {
  let best: CooldownEntry | undefined;
  if (storePath) {
    const hit = readDiskMap(storePath, nowMs)[adapter];
    if (hit && hit.untilMs > nowMs) best = hit;
  }
  const mem = memCooldowns.get(adapter);
  if (mem) {
    if (nowMs >= mem.untilMs) {
      memCooldowns.delete(adapter);
    } else {
      best = keepLonger(best, mem);
    }
  }
  return best;
}

export function allActiveCooldowns(storePath?: string, nowMs: number = Date.now()): Record<string, CooldownEntry> {
  const out: Record<string, CooldownEntry> = storePath ? readDiskMap(storePath, nowMs) : {};
  for (const [k, v] of memCooldowns.entries()) {
    if (nowMs >= v.untilMs) {
      memCooldowns.delete(k);
    } else {
      out[k] = keepLonger(out[k], v);
    }
  }
  return out;
}

export function clearCooldowns(storePath?: string): void {
  memCooldowns.clear();
  if (!storePath) return;
  changeCooldown(storePath, Date.now());
}

/**
 * Clear ONE adapter's cooldown (in-memory and, when `storePath` is given, on
 * disk under the store lock), leaving every other adapter's deadline intact.
 */
export function clearCooldown(adapter: string, storePath?: string, nowMs: number = Date.now()): void {
  memCooldowns.delete(adapter);
  if (!storePath) return;
  changeCooldown(storePath, nowMs, adapter);
}
