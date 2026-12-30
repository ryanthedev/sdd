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
import { containsReadOnlyKey, READ_ONLY_REMOVED_CODE, READ_ONLY_REMOVED_MESSAGE } from "../lib/read-only-removed.ts";
import { applyReviewInstruction } from "../lib/review-contract.ts";
import { agyModelPinsEffort, applyExcludeFilter, EFFORT_LEVELS, type ResolvedTargetOptions } from "../lib/task-profiles.ts";
import type { DispatchOpts } from "../types.ts";
import { jobBackendOf } from "./job-backend.ts";
import { runGate } from "./gate.ts";
import { findAdapter, type Runtime } from "./runtime.ts";
import { err, friendlyMessage, ok, type ToolExtra, type ToolModule } from "./shared.ts";

export const name = "ensemble";
export const title = "Run a parallel multi-adapter review or second-opinion ensemble";
export const description =
  "Fans out a prompt across named adapters or a healthy profile panel in parallel (with an advisory review instruction), " +
  "waits for all jobs up to timeoutMs (default 180s), extracts VERDICT lines, and returns a unified " +
  "comparison summary plus per-adapter jobIds, statuses, verdicts, summaries, and logPaths.";

export const inputShape = {
  account: z.string().min(1).optional(),
  adapters: z
    .array(z.string().min(1))
    .min(2)
    .max(8)
    .optional()
    .describe("Two or more adapter names to fan out across in parallel (e.g. ['claude', 'codex'])."),
  profile: z.string().min(1).optional().describe(
    "Route healthy reviewers using a task profile (e.g. review). Explicit adapters restrict candidates.",
  ),
  exclude: z.array(z.string().min(1)).optional().describe("Exclude by adapter name, adapter:model, or target key."),
  prompt: z.string().min(1).describe("The shared review or analysis prompt sent to every adapter."),
  cwd: z.string().optional().describe("Working directory for all jobs. Defaults to the server's cwd."),
  effort: z
    .enum(EFFORT_LEVELS)
    .optional()
    .describe("Default effort for reviewers without a calibrated effort or a tier-pinned agy model."),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(600_000)
    .optional()
    .describe("Max time to wait for the ensemble in ms (default: 180000, max: 600000)."),
};

export type EnsembleInput = z.output<z.ZodObject<typeof inputShape>>;

const DEFAULT_ENSEMBLE_WAIT_MS = 180_000;
const VERDICT_LINE_RE = /^[ \t]*(?:[*_#>]{1,4}[ \t]*)?VERDICT:[ \t]*(.+)$/gim;

export function extractVerdict(text: string): string | undefined {
  let last: string | undefined;
  for (const m of text.matchAll(VERDICT_LINE_RE)) {
    if (m[1]) last = m[1].trim();
  }
  return last;
}

export function createEnsembleTool(rt: Runtime, callerDepth?: number): ToolModule<typeof inputShape> {
  return {
    name,
    title,
    description,
    inputShape,
    handler: async (args: EnsembleInput, extra?: ToolExtra) => {
      if (containsReadOnlyKey(args)) {
        return err(READ_ONLY_REMOVED_MESSAGE, { code: READ_ONLY_REMOVED_CODE });
      }
      const backend = jobBackendOf(rt);
      if (backend.plane === "daemon") {
        if (!backend.ensemble) return err("daemon backend lacks ensemble support", { code: "daemon_unavailable" });
        return backend.ensemble(args);
      }
      let targets: ResolvedTargetOptions[];
      if (args.profile) {
        const decision = await runGate(rt, {
          profile: args.profile,
          account: args.account,
          candidates: args.adapters,
          exclude: args.exclude,
          panel: true,
          cachedOnly: true,
        });
        if (!decision.allow || !decision.panel?.length) {
          const isReadOnlyProfile = decision.policyRefusal === true && decision.reason.includes('sets obsolete "readOnly"');
          return err(`ensemble: ${decision.reason}`, { code: isReadOnlyProfile ? READ_ONLY_REMOVED_CODE : "ensemble_no_targets" });
        }
        targets = decision.panel;
      } else {
        if (!args.adapters || args.adapters.length < 2) {
          return err("ensemble requires a profile or at least two adapters", { code: "ensemble_invalid_input" });
        }
        targets = applyExcludeFilter(args.adapters.map((adapter) => ({ adapter, account: args.account })), args.exclude);
        if (!targets.length) {
          return err("ensemble: no adapters remain after exclusions", { code: "ensemble_no_targets" });
        }
      }

      const waitMs = args.timeoutMs ?? DEFAULT_ENSEMBLE_WAIT_MS;
      const dispatched: Array<{ adapter: string; jobId: string }> = [];
      const dispatchErrors: Array<{ adapter: string; error: string }> = [];

      for (const target of targets) {
        const { adapter: adapterName, model, serviceTier } = target;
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
        const effort = agyModelPinsEffort(adapterName, model) ? undefined : target.effort ?? args.effort;
        const opts: DispatchOpts = {
          ...(callerDepth !== undefined && { callerDepth }),
          ...(target.account && { account: target.account }),
          ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(serviceTier !== undefined ? { serviceTier } : {}),
        };
        try {
          const jobId = rt.jobStore.dispatch(unit, applyReviewInstruction(args.prompt), opts);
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
          ...(job?.account && { account: job.account }),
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
