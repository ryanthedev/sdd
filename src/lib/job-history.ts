/**
 * Lightweight persistent job history (`~/.local/state/sdd/jobs.jsonl`).
 *
 * Appends one compact JSON line per settled job (without huge `raw` blobs —
 * callers have `logPath` for full output) so `list_jobs`, `status`, and
 * `result` can still inspect recent jobs after an MCP server restart.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Job } from "../types.ts";

export function defaultJobHistoryPath(): string {
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(stateHome, "sdd", "jobs.jsonl");
}

export function appendJobHistory(historyPath: string, job: Job): void {
  try {
    mkdirSync(dirname(historyPath), { recursive: true, mode: 0o700 });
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
    appendFileSync(historyPath, `${JSON.stringify(compact)}\n`, { mode: 0o600 });
  } catch {
    // Best-effort: never fail a job settle on history I/O.
  }
}

export function loadJobHistory(historyPath: string, limit = 200): Job[] {
  let raw: string;
  try {
    raw = readFileSync(historyPath, "utf8");
  } catch {
    return [];
  }
  const lines = raw.split("\n");
  const out: Job[] = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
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
