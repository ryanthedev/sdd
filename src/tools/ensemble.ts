/**
 * ensemble — first-class multi-vendor parallel review/second-opinion primitive.
 *
 * Dispatches the same prompt across multiple adapters in parallel (defaulting
 * to `readOnly: true`), waits up to `timeoutMs` for all of them, extracts each
 * reviewer's `VERDICT:` line, and returns a unified comparison table so callers
 * don't burn turns on manual fan-out/wait/collect choreography.
 */
import { z } from "zod";
import { resolveWorkUnit } from "../adapters/types.ts";
import type { DispatchOpts } from "../types.ts";
import { findAdapter, type Runtime } from "./runtime.ts";
import { err, friendlyMessage, ok, type ToolExtra, type ToolModule } from "./shared.ts";

export const name = "ensemble";
export const title = "Run a parallel multi-adapter review or second-opinion ensemble";
export const description =
  "Fans out a prompt across multiple named adapters in parallel (defaulting to readOnly: true), " +
  "waits for all jobs up to timeoutMs (default 180s), extracts VERDICT lines, and returns a unified " +
  "comparison summary plus per-adapter jobIds, statuses, verdicts, summaries, and logPaths.";

export const inputShape = {
  adapters: z
    .array(z.string().min(1))
    .min(2)
    .max(8)
    .describe("Two or more adapter names to fan out across in parallel (e.g. ['claude', 'codex'])."),
  prompt: z.string().min(1).describe("The shared review or analysis prompt sent to every adapter."),
  cwd: z.string().optional().describe("Working directory for all jobs. Defaults to the server's cwd."),
  readOnly: z
    .boolean()
    .optional()
    .describe("Run adapters in native read-only mode (default: true). Set false only if write access is required."),
  effort: z
    .enum(["low", "medium", "high", "xhigh", "max", "ultra"])
    .optional()
    .describe("Optional reasoning-effort level forwarded to adapters that support it."),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(600_000)
    .optional()
    .describe("Max time to wait for the ensemble in ms (default: 180000, max: 600000)."),
};

type Input = z.output<z.ZodObject<typeof inputShape>>;

const DEFAULT_ENSEMBLE_WAIT_MS = 180_000;
const VERDICT_LINE_RE = /^[ \t]*(?:[*_#>]{1,4}[ \t]*)?VERDICT:[ \t]*(.+)$/gim;

function extractVerdict(text: string): string | undefined {
  let last: string | undefined;
  for (const m of text.matchAll(VERDICT_LINE_RE)) {
    if (m[1]) last = m[1].trim();
  }
  return last;
}

export function createEnsembleTool(rt: Runtime): ToolModule<typeof inputShape> {
  return {
    name,
    title,
    description,
    inputShape,
    handler: async (args: Input, extra?: ToolExtra) => {
      const readOnly = args.readOnly ?? true;
      const waitMs = args.timeoutMs ?? DEFAULT_ENSEMBLE_WAIT_MS;
      const dispatched: Array<{ adapter: string; jobId: string }> = [];
      const dispatchErrors: Array<{ adapter: string; error: string }> = [];

      for (const adapterName of args.adapters) {
        const adapter = findAdapter(rt, adapterName);
        if (!adapter) {
          dispatchErrors.push({ adapter: adapterName, error: `unknown adapter "${adapterName}"` });
          continue;
        }
        const unit = resolveWorkUnit(adapter);
        if ("error" in unit) {
          dispatchErrors.push({ adapter: adapterName, error: unit.error });
          continue;
        }
        const opts: DispatchOpts = {
          ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
          ...(args.effort !== undefined ? { effort: args.effort } : {}),
          readOnly,
        };
        try {
          const jobId = rt.jobStore.dispatch(unit, args.prompt, opts);
          dispatched.push({ adapter: adapter.name, jobId });
        } catch (e) {
          dispatchErrors.push({ adapter: adapter.name, error: friendlyMessage(e) });
        }
      }

      if (dispatched.length === 0) {
        return err(
          `ensemble failed to dispatch any adapter: ${dispatchErrors.map((e) => `${e.adapter}: ${e.error}`).join("; ")}`,
          { code: "ensemble_dispatch_failed", dispatchErrors },
        );
      }

      const jobIds = dispatched.map((d) => d.jobId);
      const token = extra?._meta?.progressToken;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      if (token !== undefined && extra?.sendNotification) {
        let tick = 0;
        heartbeat = setInterval(() => {
          tick++;
          const doneCount = jobIds.filter((id) => rt.jobStore.get(id)?.state !== "running").length;
          void extra
            .sendNotification?.({
              method: "notifications/progress",
              params: {
                progressToken: token,
                progress: tick,
                message: `ensemble: ${doneCount}/${jobIds.length} done (${tick * 15}s)`,
              },
            })
            ?.catch(() => {});
        }, 15_000);
        heartbeat.unref?.();
      }

      let waited: Awaited<ReturnType<typeof rt.jobStore.wait>>;
      try {
        waited = await rt.jobStore.wait(jobIds, waitMs, "all");
      } finally {
        if (heartbeat) clearInterval(heartbeat);
      }

      const results = dispatched.map(({ adapter, jobId }) => {
        const job = rt.jobStore.get(jobId);
        const status = job?.result?.status ?? job?.state ?? "unknown";
        const summary = job?.result?.summary ?? "";
        const verdict = status === "done" ? extractVerdict(summary) : undefined;
        return {
          adapter,
          jobId,
          status,
          ...(verdict ? { verdict } : {}),
          summary: summary.slice(0, 1000),
          logPath: job?.logPath ?? "",
          ...(job?.result?.errorCode ? { errorCode: job.result.errorCode } : {}),
        };
      });

      const doneCount = results.filter((r) => r.status === "done").length;
      const failedCount = results.filter((r) => r.status === "failed").length;
      const lines = [
        `ensemble: ${doneCount} done, ${failedCount} failed, ${waited.stillRunning.length} stillRunning`,
        ...results.map(
          (r) =>
            `- ${r.adapter} (${r.jobId}) [${r.status}]${r.verdict ? ` VERDICT: ${r.verdict}` : r.errorCode ? ` [${r.errorCode}]` : ""}`,
        ),
        ...dispatchErrors.map((e) => `- ${e.adapter} [dispatch_error]: ${e.error}`),
      ];

      return ok(lines.join("\n"), {
        done: waited.done,
        stillRunning: waited.stillRunning,
        dispatchErrors,
        results,
      });
    },
  };
}
