/**
 * SQLite history of settled jobs.
 *
 * Stores one compact record per settled job (without huge `raw` blobs —
 * callers have `logPath` for full output) so `list_jobs`, `status`, and
 * `result` can still inspect recent jobs after an MCP server restart.
 */
import { withStore, stateDbPath } from "./state-db.ts";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Job } from "../types.ts";

export function defaultJobHistoryPath(): string {
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(stateHome, "sdd", "jobs.jsonl");
}

export function appendJobHistory(historyPath: string, job: Job): void {
  try {
    const compact: Job = {
      ...job,
      ...(job.result
        ? {
            result: {
              status: job.result.status,
              summary: job.result.summary.slice(0, 2000),
              artifacts: job.result.artifacts,
              ...(job.result.cacheHit !== undefined ? { cacheHit: job.result.cacheHit } : {}),
              ...(job.result.artifactDigests !== undefined ? { artifactDigests: job.result.artifactDigests } : {}),
              raw: "",
              ...(job.result.errorCode ? { errorCode: job.result.errorCode } : {}),
            },
          }
        : {}),
    };
    jobsStore(historyPath, (db, source) => {
      db.run("INSERT OR REPLACE INTO jobs VALUES (?,?,?)", [source, job.id, JSON.stringify(compact)]);
    });
  } catch {
    // Best-effort: never fail a job settle on history I/O.
  }
}

function jobsStore<T>(path: string, use: (db: import("bun:sqlite").Database, source: string) => T): T {
  return withStore(path, "jobs", (db, source) => {
    for (const job of parseJobs(readFileSync(source, "utf8").split("\n"))) {
      db.run("INSERT OR REPLACE INTO jobs VALUES (?,?,?)", [source, job.id, JSON.stringify(job)]);
    }
  }, use);
}

export function loadJobHistory(historyPath: string, limit = 200): Job[] {
  if (!existsSync(historyPath) && !existsSync(stateDbPath(historyPath))) return [];
  try {
    return jobsStore(historyPath, (db, source) => {
      const rows = db.query<{ data: string }, [string, number]>(
        "SELECT data FROM jobs WHERE source=? ORDER BY rowid DESC LIMIT ?",
      ).all(source, limit);
      return parseJobs(rows.reverse().map(row => row.data));
    });
  } catch {
    return [];
  }
}

function parseJobs(lines: string[]): Job[] {
  const out: Job[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as Partial<Job>;
      if (
        typeof parsed.id === "string" &&
        typeof parsed.adapter === "string" &&
        (parsed.state === "done" || parsed.state === "failed") &&
        typeof parsed.cwd === "string" &&
        typeof parsed.logPath === "string" &&
        typeof parsed.createdAt === "number"
      ) {
        out.push({
          id: parsed.id,
          ...((parsed.termination === "cancelled" || parsed.termination === "timeout" || parsed.termination === "interrupted")
            && { termination: parsed.termination }),
          adapter: parsed.adapter,
          ...(typeof parsed.account === "string" && { account: parsed.account }),
          kind: typeof parsed.kind === "string" ? parsed.kind : "default",
          cwd: parsed.cwd,
          state: parsed.state,
          logPath: parsed.logPath,
          createdAt: parsed.createdAt,
          ...(typeof parsed.finishedAt === "number" ? { finishedAt: parsed.finishedAt } : {}),
          ...(typeof parsed.exitCode === "number" ? { exitCode: parsed.exitCode } : {}),
          ...(parsed.usage ? { usage: parsed.usage } : {}),
          ...(parsed.result ? { result: parsed.result } : {}),
        });
      }
    } catch {
      // Skip torn/corrupt lines
    }
  }
  return out.reverse(); // chronological order (oldest -> newest)
}

/** Read beyond the bounded in-memory cache when reconciling a durable binding. */
export function historicalJob(historyPath: string, id: string): Job | undefined {
  return jobsStore(historyPath, (db, source) => {
    const row = db.query<{ data: string }, [string, string]>("SELECT data FROM jobs WHERE source=? AND id=?").get(source, id);
    return row ? parseJobs([row.data])[0] : undefined;
  });
}
