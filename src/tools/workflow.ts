import { dispatchParams } from "./params.ts";
import { z } from "zod";
import { containsReadOnlyKey, READ_ONLY_REMOVED_CODE, READ_ONLY_REMOVED_MESSAGE } from "../lib/read-only-removed.ts";
import type { Runtime } from "./runtime.ts";
import { err, type ToolModule } from "./shared.ts";

export const name = "workflow";
const effort = z.enum(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
const onQuota = z.enum(["fail", "wait", "fallback"]);
const stepBase = {
  key: z.string().min(1).describe("Unique step id; referenced as {{steps.<key>.summary}}."),
  continueOnError: z.boolean().optional().describe("Record a failure and keep running later steps."),
};

const dispatchStep = z.looseObject({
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

const sessionTurnStep = z.looseObject({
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

export const title = "Workflow (unsupported)";
export const description = "Workflow and signal execution has been retired.";

export function createWorkflowTool(_rt: Runtime): ToolModule<typeof inputShape> {
  return {
    name, title, description, inputShape,
    handler: async (args) => {
      if (containsReadOnlyKey(args)) {
        return err(READ_ONLY_REMOVED_MESSAGE, { code: READ_ONLY_REMOVED_CODE });
      }
      return err("Unsupported: " + description, { code: "unsupported" });
    },
  };
}
