/**
 * Session-scoped adapter quota/rate-limit cooldown tracker.
 *
 * When a harness hits a quota wall (e.g. `agy: QUOTA_EXHAUSTED ... resets in 1h 46m`),
 * recording its cooldown lets `dispatch(..., { fallback: ["claude"] })` route
 * around it automatically instead of burning doomed spawns across a fan-out.
 */

export interface CooldownEntry {
  untilMs: number;
  reason: string;
}

const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const cooldowns = new Map<string, CooldownEntry>();

/** Parse human durations like `1h 46m`, `15m`, `30s`, `2d 3h` into ms. */
export function parseResetDurationMs(text: string): number | undefined {
  const m = /resets?\s+in\s+((?:\d+\s*[dhms]\s*)+)/i.exec(text);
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

export function recordCooldown(adapter: string, reason: string, durationMs?: number): void {
  const ms = Math.min(Math.max(durationMs ?? parseResetDurationMs(reason) ?? DEFAULT_COOLDOWN_MS, 1000), MAX_COOLDOWN_MS);
  cooldowns.set(adapter, { untilMs: Date.now() + ms, reason });
}

export function activeCooldown(adapter: string): CooldownEntry | undefined {
  const entry = cooldowns.get(adapter);
  if (!entry) return undefined;
  if (Date.now() >= entry.untilMs) {
    cooldowns.delete(adapter);
    return undefined;
  }
  return entry;
}

export function clearCooldowns(): void {
  cooldowns.clear();
}
