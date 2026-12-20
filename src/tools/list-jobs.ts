/**
 * list_jobs — inspect tracked jobs in the current session (running and recent
 * terminal jobs), so callers can recover lost job IDs, inspect log paths, or
 * audit active concurrency without keeping separate state.
 */
import { z } from "zod";
import type { Runtime } from "./runtime.ts";
import { backendErrorResult, jobBackendOf, type JobListRow } from "./job-backend.ts";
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
      let rows: JobListRow[];
      try {
        rows = await jobBackendOf(rt).list(args.state);
      } catch (e) {
        return backendErrorResult(e);
      }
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
