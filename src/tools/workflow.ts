/**
 * workflow — durable multi-step runs on the sdd daemon's `RunWorkflow`.
 *
 * `start` submits an ordered list of steps (`dispatch`, `session_turn`,
 * `sleep`, `wait_signal`, `decide`) under a run id (idempotent per id), `status` reads
 * the live progress, `signal` resolves a `wait_signal` step. All three route
 * through `createDaemonClient().runWorkflow(runId)`. There is no in-process
 * fallback: a workflow's whole point is surviving restarts, so with the daemon
 * stopped every action returns an actionable error instead of degrading.
 */
import { randomUUID } from "node:crypto";
import { dispatchParams } from "./params.ts";
import { z } from "zod";
import type { RunWorkflowInput, RunWorkflowStatus } from "../daemon/run-workflow.ts";
import { defaultDaemonAccess, offlineReason, probeDaemon, type DaemonWorkflowPort } from "./daemon-access.ts";
import type { Runtime } from "./runtime.ts";
import { err, friendlyMessage, ok, type ToolModule, type ToolResult } from "./shared.ts";

export const name = "workflow";
export const title = "Run a durable multi-step workflow";
export const description =
  "Durable multi-step workflow on the sdd daemon (requires `sdd daemon start`). action=start submits ordered steps " +
  "(dispatch | session_turn | sleep | wait_signal | decide) under runId (generated if omitted) and returns immediately; " +
  "prompts may reference {{steps.<key>.summary}} and {{signals.<name>}}. action=status reports progress and step " +
  "outputs. Use {{steps.<key>.artifacts[0]}} as a complete local media path under cwd. " +
  "Metered dispatch requires allowMetered=true. action=signal resolves a wait_signal step with signalName + payload.";

const effort = z.enum(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
const onQuota = z.enum(["fail", "wait", "fallback"]);
const stepBase = {
  key: z.string().min(1).describe("Unique step id; referenced as {{steps.<key>.summary}}."),
  continueOnError: z.boolean().optional().describe("Record a failure and keep running later steps."),
};

const dispatchStep = z.object({
  ...stepBase,
  kind: z.literal("dispatch"),
  params: dispatchParams,
  maxCostUsd: z.number().positive().optional(),
  idempotencyKey: z.string().regex(/\S/).optional(),
  allowMetered: z.boolean().optional(),
  prompt: z.string(),
  adapter: z.string().min(1).optional(),
  profile: z.string().min(1).optional(),
  dispatchKind: z.string().min(1).optional().describe("Adapter work-unit kind (e.g. \"image\")."),
  model: z.string().min(1).optional(),
  effort: effort.optional(),
  cwd: z.string().optional(),
  readOnly: z.boolean().optional(),
  images: z.array(z.string().min(1)).optional(),
  audio: z.array(z.string().min(1)).optional(),
  video: z.array(z.string().min(1)).optional(),
  outputPath: z.string().min(1).optional(),
  outputDir: z.string().min(1).optional(),
  serviceTier: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().optional(),
  onQuota: onQuota.optional(),
  fallback: z.array(z.string().min(1)).optional(),
  maxQuotaWaitMs: z.number().int().positive().optional(),
});

const sessionTurnStep = z.object({
  ...stepBase,
  kind: z.literal("session_turn"),
  sessionId: z.string().min(1),
  prompt: z.string(),
  adapter: z.string().min(1).optional(),
  profile: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: effort.optional(),
  dispatchKind: z.string().min(1).optional(),
  cwd: z.string().optional(),
  readOnly: z.boolean().optional(),
  timeoutMs: z.number().int().positive().optional(),
  onQuota: onQuota.optional(),
  fallback: z.array(z.string().min(1)).optional(),
});

const sleepStep = z.object({ ...stepBase, kind: z.literal("sleep"), ms: z.number().nonnegative() });

const waitSignalStep = z.object({
  ...stepBase,
  kind: z.literal("wait_signal"),
  signalName: z.string().min(1),
  timeoutMs: z.number().int().positive().optional(),
});

// Durable steps use canonical decision objects. Path resolution belongs inside the journaled step.
const questionBase = { id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), instructions: z.string().min(1) };
const question = z.discriminatedUnion("type", [
  z.strictObject({
    ...questionBase,
    type: z.literal("boolean"),
    trueDescription: z.string().optional(),
    falseDescription: z.string().optional(),
  }),
  z.strictObject({
    ...questionBase,
    type: z.literal("choice"),
    options: z.array(z.strictObject({ label: z.string().min(1), description: z.string() })).min(2),
  }),
  z.strictObject({ ...questionBase, type: z.literal("score"), rubric: z.string().min(1) }),
]);

const source = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("path"), path: z.string().min(1) }),
  z.strictObject({ kind: z.literal("uri"), uri: z.string().min(1) }),
  z.strictObject({ kind: z.literal("data"), data: z.string().min(1) }),
]);
const media = { source, mimeType: z.string().min(1).optional() };
const jsonObject = z.record(z.string(), z.unknown());
const part = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), text: z.string() }),
  z.strictObject({ type: z.literal("json"), data: z.union([jsonObject, z.array(jsonObject)]) }),
  z.strictObject({ type: z.literal("image"), ...media, resolution: z.enum(["low", "medium", "high", "ultra_high"]).optional() }),
  z.strictObject({ type: z.literal("audio"), ...media }),
  z.strictObject({ type: z.literal("video"), ...media }),
  z.strictObject({ type: z.literal("pdf"), ...media }),
]);

export const decideStep = z.strictObject({
  ...stepBase,
  kind: z.literal("decide"),
  questions: z.array(question).min(1),
  items: z.array(z.strictObject({ id: z.string().min(1), parts: z.array(part).min(1) })).min(1),
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  maxCostUsd: z.number().positive().optional(),
  concurrency: z.number().int().positive().optional(),
  cwd: z.string().min(1).optional(),
  allowFallback: z.boolean().optional(),
});

export const stepSchema = z.discriminatedUnion("kind", [dispatchStep, sessionTurnStep, sleepStep, waitSignalStep, decideStep]);

export const inputShape = {
  action: z.enum(["start", "status", "signal"]).describe("start | status | signal."),
  runId: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe("Run id. Optional for start (a uuid is generated and returned); required for status/signal."),
      maxTotalCostUsd: z.number().positive().optional().describe("Cumulative workflow budget in USD."),
  steps: z.array(stepSchema).min(1).optional().describe("action=start: ordered workflow steps."),
  cwd: z.string().optional().describe("action=start: default working directory for steps that set none."),
  onQuota: onQuota.optional().describe("action=start: default quota policy for steps that set none."),
  signalName: z.string().min(1).optional().describe("action=signal: the wait_signal step's signalName."),
  payload: z.unknown().optional().describe("action=signal: value delivered to the waiting step ({{signals.<name>}})."),
};

type Input = z.output<z.ZodObject<typeof inputShape>>;

export interface WorkflowToolOptions {
  /** Run id generator. Defaults to `crypto.randomUUID`. */
  newId?: () => string;
}

function statusText(runId: string, s: RunWorkflowStatus): string {
  const where = s.waitingFor ? `, waiting for ${s.waitingFor}` : s.currentStep ? `, at ${s.currentStep}` : "";
  return `workflow ${runId}: ${s.status} (${s.completedSteps.length} step(s) done${where})` + (s.error ? `\n${s.error}` : "");
}

async function durable(port: DaemonWorkflowPort, runId: string, args: Input): Promise<ToolResult> {
  switch (args.action) {
    case "start": {
      if (args.steps === undefined) return err("workflow start requires steps", { code: "invalid_input" });
      const input: RunWorkflowInput = {
        steps: args.steps,
        ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
        ...(args.maxTotalCostUsd !== undefined ? { maxTotalCostUsd: args.maxTotalCostUsd } : {}),
        ...(args.onQuota !== undefined ? { onQuota: args.onQuota } : {}),
      };
      const { invocationId } = await port.workflowSubmit(input);
      return ok(`workflow ${runId} started (${input.steps.length} step(s)); poll with action=status`, {
        mode: "durable",
        runId,
        invocationId,
      });
    }
    case "status": {
      const status = await port.status();
      return ok(statusText(runId, status), { mode: "durable", runId, ...status });
    }
    case "signal": {
      if (args.signalName === undefined) return err("workflow signal requires a signalName", { code: "invalid_input" });
      const res = await port.signal({ name: args.signalName, ...(args.payload !== undefined ? { payload: args.payload } : {}) });
      return ok(`workflow ${runId}: signal "${res.name}" delivered`, { mode: "durable", runId, signal: res.name });
    }
  }
}

export function createWorkflowTool(rt: Runtime, opts: WorkflowToolOptions = {}): ToolModule<typeof inputShape> {
  const newId = opts.newId ?? randomUUID;
  return {
    name,
    title,
    description,
    inputShape,
    handler: async (args: Input) => {
      if (args.action !== "start" && args.runId === undefined) {
        return err(`workflow ${args.action} requires a runId`, { code: "invalid_input" });
      }
      if (args.action === "start") {
        if (args.steps === undefined) return err("workflow start requires steps", { code: "invalid_input" });
        const seen = new Set<string>();
        for (const step of args.steps) {
          if (seen.has(step.key)) return err(`workflow start: duplicate step key "${step.key}"`, { code: "invalid_input" });
          seen.add(step.key);
        }
      }
      if (args.action === "signal" && args.signalName === undefined) {
        return err("workflow signal requires a signalName", { code: "invalid_input" });
      }
      const runId = args.runId ?? newId();
      const probe = await probeDaemon(rt.daemon ?? defaultDaemonAccess());
      if ("configError" in probe) return err(offlineReason(probe), { code: "daemon_config", runId });
      if (!probe.healthy) return err(offlineReason(probe), { code: "daemon_unavailable", runId });
      try {
        return await durable(probe.client.runWorkflow(runId), runId, args);
      } catch (e) {
        return err(`workflow ${args.action} failed: ${friendlyMessage(e)}`, { code: "workflow_failed", mode: "durable", runId });
      }
    },
  };
}
