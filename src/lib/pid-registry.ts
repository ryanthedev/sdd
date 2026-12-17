/**
 * Per-job on-disk active-PID registry for orphan reaping across server crashes.
 *
 * Uses ONE file per job inside a directory (`<registryDir>/<jobId>.json`) so
 * concurrent servers never perform unlocked read-modify-write races against a
 * shared file. Records OS process start time (`ps -o lstart= -p <pid>`) at
 * spawn and verifies exact process identity before signaling `-pgid` (never
 * falling back to bare `pid`) so PID reuse after a crash or reboot can NEVER
 * kill an unrelated process.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { log } from "./log.ts";

export interface ActivePidEntry {
  jobId: string;
  pid: number;
  pgid: number;
  serverPid: number;
  startedAt: number;
  /** OS-reported process start time (`ps -o lstart= -p <pid>`) for PID-reuse protection. */
  lstart: string | null;
}

export function defaultPidRegistryPath(): string {
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(stateHome, "sdd", "active-pids");
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Read the OS process start-time string via `ps -o lstart= -p <pid>`. */
export function readProcessStartTime(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    const res = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status !== 0) return null;
    const trimmed = (res.stdout || "").trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function entryFile(registryDir: string, jobId: string): string {
  const safe = jobId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return join(registryDir, `${safe}.json`);
}

export function registerActivePid(registryDir: string, entry: Omit<ActivePidEntry, "lstart"> & { lstart?: string | null }): void {
  try {
    mkdirSync(registryDir, { recursive: true, mode: 0o700 });
    const full: ActivePidEntry = {
      ...entry,
      lstart: entry.lstart !== undefined ? entry.lstart : readProcessStartTime(entry.pid),
    };
    const dest = entryFile(registryDir, full.jobId);
    const tmp = `${dest}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(full), { mode: 0o600 });
    renameSync(tmp, dest);
  } catch {
    // Best-effort: never fail a dispatch because of registry I/O.
  }
}

export function unregisterActivePid(registryDir: string, jobId: string): void {
  try {
    rmSync(entryFile(registryDir, jobId), { force: true });
  } catch {
    /* ignore */
  }
}

function readEntry(filePath: string): ActivePidEntry | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const e = parsed as Partial<ActivePidEntry>;
    if (
      typeof e.jobId !== "string" ||
      typeof e.pid !== "number" ||
      typeof e.pgid !== "number" ||
      typeof e.serverPid !== "number"
    ) {
      return null;
    }
    return {
      jobId: e.jobId,
      pid: e.pid,
      pgid: e.pgid,
      serverPid: e.serverPid,
      startedAt: typeof e.startedAt === "number" ? e.startedAt : 0,
      lstart: typeof e.lstart === "string" ? e.lstart : null,
    };
  } catch {
    return null;
  }
}

/**
 * Scan per-job files in `registryDir`. For entries whose owning `serverPid` is
 * dead, verify the target PID's OS start time matches `entry.lstart` before
 * signaling its process group (`-pgid` only, never bare `pid`), then remove the
 * stale file. Returns the count of verified orphans signaled.
 */
export function reapOrphanedPids(registryDir: string): number {
  let files: string[];
  try {
    files = readdirSync(registryDir).filter((f) => f.endsWith(".json"));
  } catch {
    return 0;
  }

  let reaped = 0;
  for (const file of files) {
    const fullPath = join(registryDir, file);
    const entry = readEntry(fullPath);
    if (!entry) {
      rmSync(fullPath, { force: true });
      continue;
    }
    if (entry.serverPid === process.pid || isPidAlive(entry.serverPid)) {
      continue;
    }

    // Owning server is dead. Remove the stale file first; only signal if identity matches.
    rmSync(fullPath, { force: true });
    if (!Number.isInteger(entry.pgid) || entry.pgid <= 1) continue;
    if (!entry.lstart) continue; // fail safe: refuse to kill without verified start time
    if (!isPidAlive(entry.pid)) continue;

    const currentStart = readProcessStartTime(entry.pid);
    if (currentStart !== entry.lstart) {
      log(`skipping stale pid entry ${entry.jobId}: pid ${entry.pid} was reused (start time mismatch)`);
      continue;
    }

    reaped++;
    log(`reaping orphaned job ${entry.jobId} (pgid ${entry.pgid} from dead server pid ${entry.serverPid})`);
    try {
      process.kill(-entry.pgid, "SIGTERM");
    } catch {
      /* group already gone — never fall back to bare pid */
    }
    const pgid = entry.pgid;
    const pid = entry.pid;
    const expectedStart = entry.lstart;
    const timer = setTimeout(() => {
      if (!isPidAlive(pid)) return;
      if (readProcessStartTime(pid) !== expectedStart) return;
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        /* group already gone */
      }
    }, 1000);
    timer.unref?.();
  }

  return reaped;
}
