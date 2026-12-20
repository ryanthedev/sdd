/**
 * wait — opt-in blocking poll over a fan-out of jobs. Thin wrapper over
 * `JobStore.wait`, which already never blocks past its (clamped) timeout and
 * reports unknown ids instead of throwing; this handler shapes the args and the
 * reply, and attaches each terminal job's result (minus `raw`) so a caller needs
 * no follow-up `result` call.
 */
import { z } from "zod";
import type { Job } from "../types.ts";
import type { Runtime } from "./runtime.ts";
import { backendErrorResult, jobBackendOf, type JobWaitOutcome } from "./job-backend.ts";
import { ok, type ToolExtra, type ToolModule } from "./shared.ts";

export const name = "wait";
export const title = "Block until a set of jobs is terminal, or a timeout elapses";
export const description =
  "Blocks until every job in jobIds is terminal (done|failed) or timeoutMs elapses, whichever comes first — " +
  "never blocks past the timeout. Returns a partial classification: done, stillRunning, and unknown " +
  "(ids that name no tracked job — reported, not thrown), plus `results` for every terminal job " +
  "({jobId, adapter, kind, status, summary, artifacts}, no raw output) so no extra `result` call is needed; " +
  "call `result` only when you need the raw output.";

export const inputShape = {
  jobIds: z.array(z.string().min(1)).min(1).describe("Job ids to wait on."),
  timeoutMs: z.number().int().positive().optional().describe("Max time to block, in ms. Defaults to a short poll-friendly timeout."),
  mode: z
    .enum(["all", "any"])
    .optional()
    .describe('Wait mode: "all" (default) waits for every job; "any" returns as soon as any one job finishes.'),
};

type Input = z.output<z.ZodObject<typeof inputShape>>;

const SUMMARY_TEXT_MAX = 300;
const HEARTBEAT_MS = 15_000;
/** Max concurrent `get` lookups one heartbeat issues. */
export const HEARTBEAT_LOOKUP_CONCURRENCY = 4;

/** Count terminal jobs, with at most HEARTBEAT_LOOKUP_CONCURRENCY lookups in flight. */
async function countTerminal(ids: readonly string[], get: (id: string) => Promise<Job | undefined>): Promise<number> {
  let next = 0;
  let terminal = 0;
  const worker = async (): Promise<void> => {
    while (next < ids.length) {
      const id = ids[next++];
      if (id === undefined) return;
      const job = await get(id);
      if (job?.state !== "running") terminal++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(HEARTBEAT_LOOKUP_CONCURRENCY, ids.length) }, worker));
  return terminal;
}

export interface WaitToolOptions {
  /** Progress heartbeat period. Defaults to 15 s; tests shorten it. */
  heartbeatMs?: number;
}

export function createWaitTool(rt: Runtime, opts: WaitToolOptions = {}): ToolModule<typeof inputShape> {
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  return {
    name,
    title,
    description,
    inputShape,
    handler: async (args: Input, extra?: ToolExtra) => {
      const backend = jobBackendOf(rt);
      const token = extra?._meta?.progressToken;
      const send = extra?.sendNotification;
      // `settled` flips before the handler returns: a heartbeat whose lookups
      // finish after that must not emit a progress notification.
      let settled = false;
      let inFlight = false;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      if (token !== undefined && send) {
        let tick = 0;
        heartbeat = setInterval(() => {
          tick++;
          // A slow backend (the daemon plane) must not pile heartbeats up.
          if (inFlight || settled) return;
          inFlight = true;
          const at = tick;
          void countTerminal(args.jobIds, (id) => backend.get(id))
            .then(async (doneCount) => {
              if (settled) return;
              await send({
                method: "notifications/progress",
                params: {
                  progressToken: token,
                  progress: at,
                  message: `wait: ${doneCount}/${args.jobIds.length} terminal (${Math.round((at * heartbeatMs) / 1000)}s)`,
                },
              });
            })
            .catch(() => {})
            .finally(() => {
              inFlight = false;
            });
        }, heartbeatMs);
        heartbeat.unref?.();
      }
      let outcome: JobWaitOutcome;
      try {
        outcome = await backend.wait(args.jobIds, args.timeoutMs, args.mode ?? "all", extra?.signal);
      } catch (e) {
        return backendErrorResult(e);
      } finally {
        settled = true;
        if (heartbeat) clearInterval(heartbeat);
      }
      const { results, ...result } = outcome;
      const head = `done: ${result.done.length}, stillRunning: ${result.stillRunning.length}, unknown: ${result.unknown.length}`;
      const lines = results.map(
        (r) => `- ${r.jobId} [${r.adapter}/${r.kind}] ${r.status}: ${r.summary.replace(/\s+/g, " ").slice(0, SUMMARY_TEXT_MAX)}`,
      );
      return ok(lines.length > 0 ? `${head}\n${lines.join("\n")}` : head, { ...result, results });
    },
  };
}
