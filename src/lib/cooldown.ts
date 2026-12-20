/**
 * Adapter quota/rate-limit cooldown tracker with lock-serialized cross-process
 * file persistence (`~/.local/state/sdd/cooldowns.json`, mode 0600, atomic rename).
 *
 * When a harness hits a quota wall (e.g. `agy: QUOTA_EXHAUSTED ... resets_in=1h24m41s`
 * or `resets in 1h 46m`), recording its cooldown lets `dispatch`, `gate`, and external
 * callers like Omni Floor route around it automatically across processes.
 *
 * In-memory state is ALWAYS updated too so a read-only or failed disk write never
 * loses a cooldown inside the recording process, and a shorter later cooldown never
 * shortens a longer active deadline.
 */
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface CooldownEntry {
  untilMs: number;
  reason: string;
}

const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 5_000;
const LOCK_WAIT_MS = 1_500;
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

function withFileLock<T>(targetPath: string, fn: () => T): T | undefined {
  const lockPath = `${targetPath}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;
  try {
    mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  } catch {
    return undefined;
  }

  while (!acquired) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      closeSync(fd);
      acquired = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") return undefined;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) return undefined;
      Bun.sleepSync(10);
    }
  }

  try {
    return fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      /* already removed */
    }
  }
}

function readDiskMap(storePath: string, nowMs: number): Record<string, CooldownEntry> {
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
    mkdirSync(dirname(storePath), { recursive: true, mode: 0o700 });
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
  withFileLock(storePath, () => {
    const disk = readDiskMap(storePath, nowMs);
    disk[adapter] = keepLonger(disk[adapter], entry);
    writeDiskMap(storePath, disk);
  });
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
  withFileLock(storePath, () => {
    writeDiskMap(storePath, {});
  });
}

/**
 * Clear ONE adapter's cooldown (in-memory and, when `storePath` is given, on
 * disk under the store lock), leaving every other adapter's deadline intact.
 */
export function clearCooldown(adapter: string, storePath?: string, nowMs: number = Date.now()): void {
  memCooldowns.delete(adapter);
  if (!storePath) return;
  withFileLock(storePath, () => {
    const disk = readDiskMap(storePath, nowMs);
    if (!(adapter in disk)) return;
    delete disk[adapter];
    writeDiskMap(storePath, disk);
  });
}
