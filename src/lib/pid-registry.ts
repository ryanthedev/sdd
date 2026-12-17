/**
 * On-disk active-PID registry for orphan reaping across server crashes/SIGKILL.
 *
 * When a server process is SIGKILLed or OOM-killed, its detached child process
 * groups survive. Recording `{ jobId, pid, pgid, serverPid, startedAt }` on
 * spawn and removing on settle lets the next server startup detect dead
 * `serverPid` entries and reap their surviving process groups.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { log } from "./log.ts";

export interface ActivePidEntry {
  jobId: string;
  pid: number;
  pgid: number;
  serverPid: number;
  startedAt: number;
}

export function defaultPidRegistryPath(): string {
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(stateHome, "sdd", "active-pids.json");
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readEntries(registryPath: string): ActivePidEntry[] {
  try {
    const raw = readFileSync(registryPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is ActivePidEntry =>
        typeof e === "object" &&
        e !== null &&
        typeof (e as ActivePidEntry).jobId === "string" &&
        typeof (e as ActivePidEntry).pid === "number" &&
        typeof (e as ActivePidEntry).pgid === "number" &&
        typeof (e as ActivePidEntry).serverPid === "number",
    );
  } catch {
    return [];
  }
}

function writeEntries(registryPath: string, entries: ActivePidEntry[]): void {
  try {
    mkdirSync(dirname(registryPath), { recursive: true, mode: 0o700 });
    const tmp = `${registryPath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(entries), { mode: 0o600 });
    renameSync(tmp, registryPath);
  } catch {
    // Best-effort: never fail a dispatch or settle because of registry I/O.
  }
}

export function registerActivePid(registryPath: string, entry: ActivePidEntry): void {
  const entries = readEntries(registryPath).filter((e) => e.jobId !== entry.jobId);
  entries.push(entry);
  writeEntries(registryPath, entries);
}

export function unregisterActivePid(registryPath: string, jobId: string): void {
  const entries = readEntries(registryPath);
  const next = entries.filter((e) => e.jobId !== jobId);
  if (next.length !== entries.length) writeEntries(registryPath, next);
}

/**
 * Scan `registryPath` for entries whose owning `serverPid` is dead, signal
 * their process groups (SIGTERM, then SIGKILL after 1s if still alive), and
 * prune them from the registry. Returns the count of reaped orphan entries.
 */
export function reapOrphanedPids(registryPath: string): number {
  const entries = readEntries(registryPath);
  if (entries.length === 0) return 0;

  const live: ActivePidEntry[] = [];
  let reaped = 0;

  for (const entry of entries) {
    if (entry.serverPid === process.pid || isPidAlive(entry.serverPid)) {
      live.push(entry);
      continue;
    }
    // Owning server is dead — reap the orphaned process group if still alive.
    if (isPidAlive(entry.pid)) {
      reaped++;
      log(`reaping orphaned job ${entry.jobId} (pgid ${entry.pgid} from dead server pid ${entry.serverPid})`);
      try {
        process.kill(-entry.pgid, "SIGTERM");
      } catch {
        try {
          process.kill(entry.pid, "SIGTERM");
        } catch {
          /* already gone */
        }
      }
      const timer = setTimeout(() => {
        if (!isPidAlive(entry.pid)) return;
        try {
          process.kill(-entry.pgid, "SIGKILL");
        } catch {
          try {
            process.kill(entry.pid, "SIGKILL");
          } catch {
            /* already gone */
          }
        }
      }, 1000);
      timer.unref?.();
    }
  }

  if (live.length !== entries.length) writeEntries(registryPath, live);
  return reaped;
}
