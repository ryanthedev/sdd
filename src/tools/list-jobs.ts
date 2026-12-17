/**
 * list_jobs — inspect tracked jobs in the current session (running and recent
 * terminal jobs), so callers can recover lost job IDs, inspect log paths, or
 * audit active concurrency without keeping separate state.
 */
import { z } from "zod";
import type { Runtime } from "./runtime.ts";
import { ok, type ToolModule } from "./shared.ts";

export const name = "list_jobs";
export const title = "List tracked jobs in this session";
export const description =
  "Lists running and recently completed jobs tracked by the JobStore (newest first), " +
  "including jobId, adapter, kind, state, elapsed/duration ms, logPath, and summary/errorCode.";

export const inputShape = {
  state: z
    .enum(["running", "done", "failed"])
    .optional()
    .describe("Optional filter by lifecycle state (running | done | failed). Omit to list all tracked jobs."),
};

type Input = z.output<z.ZodObject<typeof inputShape>>;

export function createListJobsTool(rt: Runtime): ToolModule<typeof inputShape> {
  return {
    name,
    title,
    description,
    inputShape,
    handler: async (args: Input) => {
      const jobs = rt.jobStore.list(args.state);
      const now = Date.now();
      const rows = jobs.map((j) => ({
        jobId: j.id,
        adapter: j.adapter,
        kind: j.kind,
        state: j.state,
        cwd: j.cwd,
        logPath: j.logPath,
        createdAt: j.createdAt,
        durationMs: Math.max(0, (j.finishedAt ?? now) - j.createdAt),
        ...(j.exitCode !== undefined ? { exitCode: j.exitCode } : {}),
        ...(j.result?.errorCode ? { errorCode: j.result.errorCode } : {}),
        ...(j.result?.summary ? { summary: j.result.summary.replace(/\s+/g, " ").slice(0, 200) } : {}),
      }));
      if (rows.length === 0) {
        return ok(args.state ? `no ${args.state} jobs` : "no tracked jobs", { jobs: rows });
      }
      const lines = rows.map(
        (r) =>
          `- ${r.jobId} [${r.adapter}/${r.kind}] ${r.state} (${Math.round(r.durationMs / 1000)}s)` +
          `${r.errorCode ? ` [${r.errorCode}]` : ""}${r.summary ? `: ${r.summary}` : ""}`,
      );
      return ok(`${rows.length} job(s):\n${lines.join("\n")}`, { jobs: rows });
    },
  };
}
