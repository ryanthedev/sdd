/**
 * RunWorkflow — durable multi-step workflow service built on Restate.
 *
 * Orchestrates ordered steps (`dispatch`, `session_turn`, `sleep`,
 * `wait_signal`) with live status persistence, prompt template interpolation
 * (`{{steps.<key>.summary}}` and `{{signals.<name>}}`), quota wait/fallback
 * handling, and human-in-the-loop signal resolution.
 *
 * Determinism rule: every external side effect runs strictly inside `ctx.run`
 * or Restate durable primitives (`ctx.sleep`, `ctx.promise`, `ctx.objectClient`,
 * `ctx.date.now`). No direct I/O, timers, or wall-clock calls occur outside
 * those boundaries.
 */
import { createHash } from "node:crypto";
import { chmodSync, constants, copyFileSync, mkdirSync, realpathSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import { remainingBudgetUsd, requiresMeteredConsent, settledCostUsd, settledHarnessCostUsd, workflowBudgetError } from "../lib/spend-guard.ts";
import { artifactDigest } from "../lib/jobs.ts";
import { resolveContainedPath } from "../lib/path-barricade.ts";
import { dispatchMedia, type DispatchMedia } from "../lib/modalities.ts";
import {
  handlers,
  TerminalError,
  workflow,
  type DurablePromise,
  type ObjectContext,
  type VirtualObjectDefinition,
  type WorkflowContext,
  type WorkflowSharedContext,
} from "@restatedev/restate-sdk/fetch";
import { DEFAULT_ENGINE_CONCURRENCY } from "../decisions/engine.ts";
import {
  DecisionSchemaError,
  HARD_MAX_ITEMS,
  MAX_QUESTIONS,
  parseDecisionRequest,
} from "../decisions/schema.ts";
import type {
  DecisionItem,
  DecisionPart,
  DecisionQuestion,
  DecisionResponse,
} from "../decisions/types.ts";
import {
  DaemonExecutorError,
  orderedFallback,
  targetFromDecision as resolveTargetFromDecision,
  parseQuotaWaitMs,
  type DaemonExecutor,
  type DaemonExecutorErrorCode,
  type EvaluateDecisionOptions,
} from "./executor.ts";
import {
  DEFAULT_DAEMON_CONFIG,
  type DaemonEffort,
  type HarnessDispatchInput,
  type HarnessDispatchOutput,
  type QuotaPolicy,
  type RouteDecision,
  type RouteTarget,
  type SessionTurnRequest,
  type SessionTurnResult,
} from "./types.ts";

// ── Constants & Session Virtual Object contract ─────────────────────────────

export const RUN_WORKFLOW_NAME = "RunWorkflow";
export const RUN_WORKFLOW_STATUS_KEY = "status";
export const SESSION_OBJECT_NAME = "Session";

export interface SessionObjectHandlers {
  turn: (ctx: ObjectContext, req: SessionTurnRequest) => Promise<SessionTurnResult>;
}

/**
 * Typed reference to the `Session` Virtual Object for `ctx.objectClient`.
 * Keeps `RunWorkflow` decoupled from the Session implementation module.
 */
export const SESSION_OBJECT: VirtualObjectDefinition<typeof SESSION_OBJECT_NAME, SessionObjectHandlers> = {
  name: SESSION_OBJECT_NAME,
};

// ── Workflow input, step, signal & status types ─────────────────────────────

interface RunWorkflowStepBase {
  /** Unique, non-empty identifier for this step (used for memoization and `{{steps.<key>.summary}}`). */
  key: string;
  /** When true, a failure in this step is recorded and subsequent steps still execute. */
  continueOnError?: boolean;
}

export interface DispatchWorkflowStep extends RunWorkflowStepBase, DispatchMedia {
  params?: Record<string, unknown>;
  allowMetered?: boolean;
  idempotencyKey?: string;
  kind: "dispatch";
  account?: string;
  prompt: string;
  /** Explicit adapter name, or omitted / `"auto"` to route by `profile`. */
  adapter?: string;
  profile?: string;
  /** Adapter work-unit kind (e.g. `"default"`, `"image"`). */
  dispatchKind?: string;
  model?: string;
  effort?: DaemonEffort;
  cwd?: string;
  readOnly?: boolean;
  serviceTier?: string;
  timeoutMs?: number;
  maxCostUsd?: number;
  /** Policy when the harness reports quota or rate-limit exhaustion. Defaults to input `onQuota` or `"fail"`. */
  onQuota?: QuotaPolicy;
  /** Explicit fallback adapters to try in order under `onQuota: "fallback"`. */
  fallback?: string[];
  /** Override ceiling on durable quota waiting for this step, in ms. */
  maxQuotaWaitMs?: number;
}

export interface SessionTurnWorkflowStep extends RunWorkflowStepBase {
  kind: "session_turn";
  sessionId: string;
  prompt: string;
  adapter?: string;
  profile?: string;
  model?: string;
  effort?: DaemonEffort;
  dispatchKind?: string;
  cwd?: string;
  readOnly?: boolean;
  timeoutMs?: number;
  onQuota?: QuotaPolicy;
  fallback?: string[];
}

export interface SleepWorkflowStep extends RunWorkflowStepBase {
  kind: "sleep";
  ms: number;
}

export interface WaitSignalWorkflowStep extends RunWorkflowStepBase {
  kind: "wait_signal";
  /** Name of the signal to await (durable promise key is `signal:<signalName>`). */
  signalName: string;
  /** Optional durable timeout in ms. */
  timeoutMs?: number;
}

/**
 * Durable typed-decision step executed inside `ctx.run(step.key, ...)`.
 *
 * Partial-failure policy: a `decide` step is marked `"done"` only when every
 * item succeeds and the batch is not stopped early (`failed === 0`,
 * `skipped === 0`, `stopped === undefined`). Any failed item, skipped item, or
 * early stop (e.g. `"budget"`, `"deadline"`, `"fatal"`, `"circuit"`) marks the
 * step `"failed"` while preserving the partial `DecisionResponse` in
 * `status.outputs[key].decision`. Downstream steps execute on incomplete
 * decisions only when `continueOnError: true`.
 */
export interface DecideWorkflowStep extends RunWorkflowStepBase {
  kind: "decide";
  questions: DecisionQuestion[];
  /** Text supports summaries and signals. Local media paths accept whole `{{steps.<k>.artifacts[0]}}` references. */
  items: DecisionItem[];
  provider?: string;
  account?: string;
  model?: string;
  maxCostUsd?: number;
  concurrency?: number;
  cwd?: string;
  allowFallback?: boolean;
}

export type RunWorkflowStep =
  | DispatchWorkflowStep
  | SessionTurnWorkflowStep
  | SleepWorkflowStep
  | WaitSignalWorkflowStep
  | DecideWorkflowStep;

export interface RunWorkflowInput {
  maxTotalCostUsd?: number;
  steps: RunWorkflowStep[];
  /** Default working directory for steps that do not specify one. */
  cwd?: string;
  /** Default quota policy for steps that do not specify `onQuota`. */
  onQuota?: QuotaPolicy;
}

export interface RunWorkflowSignalInput {
  name: string;
  payload?: unknown;
}

export type RunWorkflowPhase =
  | "pending"
  | "running"
  | "waiting_quota"
  | "waiting_signal"
  | "sleeping"
  | "done"
  | "failed";

export interface RunWorkflowStepOutput {
  kind: RunWorkflowStep["kind"];
  status: "done" | "failed";
  summary: string;
  dispatch?: HarnessDispatchOutput;
  sessionTurn?: SessionTurnResult;
  decision?: DecisionResponse;
  signalPayload?: unknown;
  sleptMs?: number;
  error?: string;
}

export interface RunWorkflowStatus {
  totalCostUsd: number;
  status: RunWorkflowPhase;
  currentStep: string | null;
  completedSteps: string[];
  waitingFor: string | null;
  outputs: Record<string, RunWorkflowStepOutput>;
  error: string | null;
}

type StoredStatus = Omit<RunWorkflowStatus, "totalCostUsd"> & { totalCostUsd?: number };

export type RunWorkflowStore = {
  [RUN_WORKFLOW_STATUS_KEY]: RunWorkflowStatus;
};

export interface RunWorkflowOptions {
  /** Fallback poll interval (ms) when a quota wall provides no reset hint. Defaults to `DEFAULT_DAEMON_CONFIG.pollIntervalMs`. */
  pollIntervalMs?: number;
  /** Ceiling (ms) on durable quota waiting for one step. Defaults to `DEFAULT_DAEMON_CONFIG.maxQuotaWaitMs`. */
  maxQuotaWaitMs?: number;
}

// ── Context surface (satisfied by Restate WorkflowContext & test fakes) ─────

export interface RunWorkflowSharedCtx {
  readonly key: string;
  get(name: typeof RUN_WORKFLOW_STATUS_KEY): Promise<StoredStatus | null>;
  promise<T>(name: string): DurablePromise<T>;
}

export interface RunWorkflowCtx extends RunWorkflowSharedCtx {
  set(name: typeof RUN_WORKFLOW_STATUS_KEY, value: RunWorkflowStatus): void;
  run<T>(name: string, action: () => Promise<T> | T): Promise<T>;
  sleep(duration: number, name?: string): Promise<void>;
  date: { now(): Promise<number> };
  objectClient(
    opts: VirtualObjectDefinition<typeof SESSION_OBJECT_NAME, SessionObjectHandlers>,
    key: string,
  ): { turn: (req: SessionTurnRequest) => Promise<SessionTurnResult> };
}

// ── Pure helpers ────────────────────────────────────────────────────────────

export interface TemplateContext {
  steps: Readonly<Record<string, { summary: string }>>;
  signals: Readonly<Record<string, unknown>>;
}

/**
 * Format a resolved signal payload as a string suitable for prompt
 * interpolation and step summaries.
 */
export function formatSignalPayload(payload: unknown): string {
  if (payload === undefined || payload === null) return "";
  if (typeof payload === "string") return payload;
  return JSON.stringify(payload);
}

/**
 * Interpolate `{{steps.<key>.summary}}` and `{{signals.<name>}}` placeholders
 * in a prompt template. Unrecognized or unresolved placeholders are preserved
 * verbatim so literal `{{...}}` syntax in prompts is never corrupted.
 */
export function interpolateTemplate(template: string, context: TemplateContext): string {
  return renderTemplate(template, context, false);
}

// Match only the original template. Inserted values are opaque, even if they
// contain another workflow reference or literal template-language syntax.
function renderTemplate(template: string, context: TemplateContext, strict = true): string {
  return template.replace(/\{\{\s*(steps|signals)\.([^{}\s]+?)\s*\}\}/g, (match, namespace: string, name: string) => {
    if (namespace === "signals" && Object.hasOwn(context.signals, name)) {
      return formatSignalPayload(context.signals[name]);
    }
    if (namespace === "steps" && name.endsWith(".summary")) {
      const key = name.slice(0, -".summary".length);
      const entry = Object.hasOwn(context.steps, key) ? context.steps[key] : undefined;
      if (entry) return entry.summary;
    }
    if (strict) throw new TerminalError("RunWorkflow: unresolved template reference", { errorCode: 400 });
    return match;
  });
}

function rejectTemplates(value: unknown): void {
  if (typeof value === "string" && /\{\{\s*(?:steps|signals)\./.test(value)) {
    throw new TerminalError("RunWorkflow: unresolved or forbidden template reference", { errorCode: 400 });
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      rejectTemplates(key);
      rejectTemplates(child);
    }
  }
}

type ArtifactStep = {
  cwd?: string;
  status: RunWorkflowStepOutput["status"];
  summary: string;
  dispatch?: Pick<HarnessDispatchOutput, "status" | "artifacts" | "artifactDigests">;
};
type ArtifactSteps = Readonly<Record<string, ArtifactStep>>;

// A producer can replace its file while the consumer is running. Verify the
// private copy that the consumer will open. JobStore fingerprints media paths,
// so keep these stable for the same journaled dispatch attempt.
class ArtifactSnapshots {
  private directory?: string;
  private readonly files: string[] = [];

  constructor(private readonly scope: string) {}

  copy(root: string, file: string): string {
    if (!this.directory) {
      const id = createHash("sha256").update(this.scope).digest("hex");
      const directory = join(root, `.workflow-${id}`);
      mkdirSync(directory, { mode: 0o700 });
      this.directory = directory;
    }
    const path = join(this.directory, `${this.files.length}${extname(file)}`);
    copyFileSync(file, path, constants.COPYFILE_EXCL);
    this.files.push(path);
    chmodSync(path, 0o400);
    return path;
  }

  cleanup(): void {
    try {
      for (const file of this.files) unlinkSync(file);
      if (this.directory) rmdirSync(this.directory);
    } catch (err) {
      // Never retry a paid call because local cleanup failed.
      throw new TerminalError(`RunWorkflow: artifact cleanup failed: ${String(err)}`, { errorCode: 500 });
    }
  }
}

/** Only call inside ctx.run. A path reference must name one complete upstream file. */
export function resolveArtifactPath(value: string, cwd: string | undefined, steps: ArtifactSteps, snapshots?: ArtifactSnapshots): string {
  if (!value.includes("{{")) return value;
  const match = /^\{\{\s*steps\.([^{}\s]+?)\.artifacts(?:\[(\d+)\]|\.(\d+))\s*\}\}$/.exec(value);
  const key = match?.[1];
  const step = key && Object.hasOwn(steps, key) ? steps[key] : undefined;
  const output = step?.dispatch;
  const index = Number(match?.[2] ?? match?.[3]);
  const path = output?.artifacts[index];
  if (!isNonEmptyString(path) || step?.status !== "done" || output?.status !== "done") {
    throw new TerminalError("RunWorkflow: unresolved or invalid artifact reference", { errorCode: 400 });
  }
  try {
    rejectTemplates(path);
    const root = realpathSync(cwd ?? process.cwd());
    const file = realpathSync(resolveContainedPath("RunWorkflow", path, step.cwd, "artifact"));
    const rel = relative(root, file);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || !statSync(file).isFile()) {
      throw new Error("expected a regular artifact file within cwd");
    }
    resolveContainedPath("RunWorkflow", file, root, "artifact");
    const digests = output.artifactDigests;
    if (!digests) return file;
    const verified = snapshots ? snapshots.copy(root, file) : file;
    if ((digests[file] ?? digests[path]) !== artifactDigest(verified)) {
      throw new Error("artifact digest mismatch");
    }
    return verified;
  } catch (err) {
    throw new TerminalError(`RunWorkflow: invalid artifact: ${err instanceof Error ? err.message : String(err)}`, { errorCode: 400 });
  }
}

/**
 * Interpolate `{{steps.<key>.summary}}` and `{{signals.<name>}}` placeholders
 * in every text part of a `decide` step's items without mutating the input.
 */
export function interpolateDecisionItems(
  items: readonly DecisionItem[],
  context: TemplateContext,
  strict = false,
): DecisionItem[] {
  return items.map((item) => ({
    ...item,
    parts: item.parts.map((part) =>
      part.type === "text" ? { ...part, text: renderTemplate(part.text, context, strict) } : part,
    ),
  }));
}

/**
 * Format a `DecisionResponse` into a deterministic, concise summary string
 * suitable for `{{steps.<key>.summary}}` interpolation in downstream steps.
 */
export function formatDecisionSummary(response: DecisionResponse): string {
  if (response.results.length === 0) {
    return `${response.provider}/${response.model}: 0 items`;
  }
  return response.results
    .map((item) => {
      if (!item.ok) {
        const prefix = item.errorCode ? `${item.errorCode}: ` : "";
        return `${item.id}: failed (${prefix}${item.error})`;
      }
      const formatted = Object.entries(item.answers).map(([qId, ans]) => {
        switch (ans.type) {
          case "boolean":
            return `${qId}=${ans.answer} (p=${ans.probability.toFixed(2)})`;
          case "choice": {
            const prob = ans.probabilities[ans.choice];
            return prob !== undefined ? `${qId}=${ans.choice} (p=${prob.toFixed(2)})` : `${qId}=${ans.choice}`;
          }
          case "score":
            return `${qId}=${ans.expectedScore.toFixed(2)}`;
        }
      });
      return `${item.id}: ${formatted.join(", ")}`;
    })
    .join("\n");
}

type WorkflowDispatchResult =
  | (HarnessDispatchOutput & { billingTier?: RouteDecision["tier"] })
  | { status: "unavailable"; summary: string };

// Only a definite quota refusal can start a new attempt. Metered jobs without
// usage accounting may already have submitted work before encountering quota.
function canRetryQuota(output: WorkflowDispatchResult): boolean {
  if (output.status === "unavailable") return true; // No submission occurred.
  if (output.status !== "failed" || (output.errorCode !== "quota" && output.errorCode !== "rate_limit")) return false;
  if (output.artifacts.length > 0) return false;
  const usage = output.usage;
  if (!usage) return !requiresMeteredConsent(output.billingTier);
  return usage.calls === 0 && !usage.unknownCalls && !usage.costUsd;
}

function initialStatus(): RunWorkflowStatus {
  return {
    totalCostUsd: 0,
    status: "pending",
    currentStep: null,
    completedSteps: [],
    waitingFor: null,
    outputs: {},
    error: null,
  };
}

function snapshotStatus(state: StoredStatus): RunWorkflowStatus {
  return {
    totalCostUsd: state.totalCostUsd ?? 0,
    status: state.status,
    currentStep: state.currentStep,
    completedSteps: [...state.completedSteps],
    waitingFor: state.waitingFor,
    outputs: { ...state.outputs },
    error: state.error,
  };
}

function persistStatus(ctx: RunWorkflowCtx, state: RunWorkflowStatus): void {
  ctx.set(RUN_WORKFLOW_STATUS_KEY, snapshotStatus(state));
}

const DECISION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DECISION_MEDIA_TYPES: ReadonlySet<string> = new Set(["image", "audio", "video", "pdf"]);
const DECISION_RESOLUTIONS: ReadonlySet<string> = new Set(["low", "medium", "high", "ultra_high"]);
const DECISION_BASE64_RE = /^[A-Za-z0-9+/=\r\n]+$/;
const DECISION_YOUTUBE_HOST_RES: readonly RegExp[] = [/(^|\.)youtube\.com$/, /^(www\.)?youtu\.be$/];

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

/**
 * Pure structural validation for a `decide` step's questions and items
 * (no filesystem I/O, safe before `ctx.run`). Full path barricade, symlink
 * containment, and normalization run via `parseDecisionRequest` inside
 * `ctx.run(step.key, ...)`.
 */
function validateDecideStepStructure(step: DecideWorkflowStep): void {
  const prefix = `RunWorkflow: decide step "${step.key}"`;
  function fail(msg: string): never {
    throw new TerminalError(`${prefix}: ${msg}`, { errorCode: 400 });
  }

  const rawQuestions: unknown = step.questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    fail("questions must be a non-empty array");
  }
  if (rawQuestions.length > MAX_QUESTIONS) {
    fail(`request has ${rawQuestions.length} questions; at most ${MAX_QUESTIONS} are allowed`);
  }
  const seenQuestions = new Set<string>();
  const questions: readonly unknown[] = rawQuestions;
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    if (!isPlainRecord(q)) fail(`questions[${i}] must be an object`);
    if (typeof q.id !== "string" || !DECISION_ID_RE.test(q.id)) {
      fail(`questions[${i}].id must match [A-Za-z0-9_-] and be at most 64 chars`);
    }
    if (seenQuestions.has(q.id)) fail(`duplicate question id "${q.id}"`);
    seenQuestions.add(q.id);
    if (!isNonEmptyString(q.instructions)) {
      fail(`question "${q.id}" needs non-empty instructions`);
    }
    switch (q.type) {
      case "boolean":
        if (q.trueDescription !== undefined && typeof q.trueDescription !== "string") {
          fail(`question "${q.id}" (boolean): trueDescription must be a string`);
        }
        if (q.falseDescription !== undefined && typeof q.falseDescription !== "string") {
          fail(`question "${q.id}" (boolean): falseDescription must be a string`);
        }
        break;
      case "choice": {
        if (!Array.isArray(q.options) || q.options.length < 2) {
          fail(`question "${q.id}" (choice): options must list at least two entries`);
        }
        const seenLabels = new Set<string>();
        const options: readonly unknown[] = q.options;
        for (let j = 0; j < options.length; j++) {
          const opt = options[j];
          if (!isPlainRecord(opt) || !isNonEmptyString(opt.label) || typeof opt.description !== "string") {
            fail(`question "${q.id}" (choice): options[${j}] must have a non-empty string label and string description`);
          }
          const label = opt.label.trim();
          if (seenLabels.has(label)) fail(`question "${q.id}" (choice): duplicate option label "${label}"`);
          seenLabels.add(label);
        }
        break;
      }
      case "score":
        if (!isNonEmptyString(q.rubric)) {
          fail(`question "${q.id}" (score): rubric must be a non-empty string`);
        }
        break;
      default:
        fail(`question "${q.id}" needs type "boolean", "choice", or "score", got: ${JSON.stringify(q.type)}`);
    }
  }

  const rawItems: unknown = step.items;
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    fail("items must be a non-empty array");
  }
  if (rawItems.length > HARD_MAX_ITEMS) {
    fail(`request has ${rawItems.length} items, over the cap of ${HARD_MAX_ITEMS}`);
  }
  const seenItems = new Set<string>();
  const items: readonly unknown[] = rawItems;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!isPlainRecord(item) || !isNonEmptyString(item.id)) {
      fail(`items[${i}] needs a non-empty string id`);
    }
    if (seenItems.has(item.id)) fail(`duplicate item id "${item.id}"`);
    seenItems.add(item.id);
    if (!Array.isArray(item.parts) || item.parts.length === 0) {
      fail(`item "${item.id}" needs a non-empty parts array`);
    }
    const parts: readonly unknown[] = item.parts;
    for (let j = 0; j < parts.length; j++) {
      const part = parts[j];
      const label = `item "${item.id}" parts[${j}]`;
      if (!isPlainRecord(part) || typeof part.type !== "string") {
        fail(`${label} must be an object with a string "type"`);
      }
      if (part.type === "text") {
        if (typeof part.text !== "string") fail(`${label} text part needs a string "text"`);
        continue;
      }
      if (part.type === "json") {
        const data = part.data;
        if (!isPlainRecord(data) && !(Array.isArray(data) && data.every(isPlainRecord))) {
          fail(`${label} json part needs an object or array of objects in "data"`);
        }
        continue;
      }
      if (!DECISION_MEDIA_TYPES.has(part.type)) {
        fail(`${label} has unsupported type "${part.type}" (text, json, image, audio, video, pdf)`);
      }
      if (!isPlainRecord(part.source) || typeof part.source.kind !== "string") {
        fail(`${label} ${part.type} part needs a "source" object with "kind"`);
      }
      switch (part.source.kind) {
        case "path":
          if (!isNonEmptyString(part.source.path) || part.source.path.includes("\0")) {
            fail(`${label}.source.path must be a non-empty string`);
          }
          break;
        case "uri": {
          const uri = part.source.uri;
          if (!isNonEmptyString(uri)) fail(`${label}.source.uri must be a non-empty string`);
          let parsed: URL;
          try {
            parsed = new URL(uri);
          } catch {
            fail(`${label}.source.uri must be an absolute https:// URL`);
          }
          if (parsed.protocol !== "https:") {
            fail(`${label}.source.uri must use https://, got: ${parsed.protocol}`);
          }
          if (DECISION_YOUTUBE_HOST_RES.some((re) => re.test(parsed.hostname))) {
            fail(`${label}.source.uri: YouTube URLs are not accepted`);
          }
          break;
        }
        case "data":
          if (!isNonEmptyString(part.source.data) || !DECISION_BASE64_RE.test(part.source.data)) {
            fail(`${label}.source.data must be a non-empty base64 string`);
          }
          break;
        default:
          fail(`${label}.source.kind must be "path", "uri", or "data", got: ${JSON.stringify(part.source.kind)}`);
      }
      if (part.mimeType !== undefined && !isNonEmptyString(part.mimeType)) {
        fail(`${label} mimeType must be a non-empty string`);
      }
      if (part.resolution !== undefined) {
        if (part.type !== "image") fail(`${label}: resolution applies to image parts only`);
        if (typeof part.resolution !== "string" || !DECISION_RESOLUTIONS.has(part.resolution)) {
          fail(`${label} resolution must be one of low, medium, high, ultra_high`);
        }
      }
    }
  }
}

/**
 * Convert a canonical `DecisionPart` to the raw input shape expected by
 * `parseDecisionRequest`, so every media path goes through `resolveMediaPath`
 * (containment, symlink, sensitive-dir, MIME inference) with zero bypasses.
 */
function toRawDecisionPart(part: DecisionPart): Record<string, unknown> {
  if (part.type === "text") return { type: "text", text: part.text };
  if (part.type === "json") return { type: "json", data: part.data };
  const base: Record<string, unknown> = {
    type: part.type,
    ...(part.mimeType !== undefined ? { mimeType: part.mimeType } : {}),
    ...(part.type === "image" && part.resolution !== undefined ? { resolution: part.resolution } : {}),
  };
  switch (part.source.kind) {
    case "path":
      return { ...base, path: part.source.path };
    case "uri":
      return { ...base, uri: part.source.uri };
    case "data":
      return { ...base, data: part.source.data };
  }
}

function daemonExecutorErrorCodeToStatus(code: DaemonExecutorErrorCode): number {
  switch (code) {
    case "unknown_adapter":
    case "unknown_kind":
    case "invalid_params":
      return 400;
    case "budget_refused":
    case "unsupported_session":
    case "unsupported_read_only":
    case "unsupported_modality":
    case "unsupported_effort":
      return 422;
    case "dispatch_failed":
      return 500;
  }
}

function validateInput(input: RunWorkflowInput): void {
  if (!input || !Array.isArray(input.steps) || input.steps.length === 0) {
    throw new TerminalError("RunWorkflow: steps must be a non-empty array", { errorCode: 400 });
  }
  if (input.maxTotalCostUsd !== undefined && (!Number.isFinite(input.maxTotalCostUsd) || input.maxTotalCostUsd <= 0)) {
    throw new TerminalError("RunWorkflow: maxTotalCostUsd must be positive and finite", { errorCode: 400 });
  }
  if (input.cwd !== undefined && !isNonEmptyString(input.cwd)) {
    throw new TerminalError("RunWorkflow: cwd must be a non-empty string", { errorCode: 400 });
  }
  const seenKeys = new Set<string>();
  for (let i = 0; i < input.steps.length; i++) {
    const step = input.steps[i];
    if (!step || typeof step !== "object") {
      throw new TerminalError(`RunWorkflow: step at index ${i} must be an object`, { errorCode: 400 });
    }
    if (typeof step.key !== "string" || step.key.trim() === "") {
      throw new TerminalError(`RunWorkflow: step at index ${i} must have a non-empty string key`, { errorCode: 400 });
    }
    if (seenKeys.has(step.key)) {
      throw new TerminalError(`RunWorkflow: duplicate step key "${step.key}"`, { errorCode: 400 });
    }
    seenKeys.add(step.key);

    switch (step.kind) {
      case "dispatch":
        if (step.allowMetered !== undefined && typeof step.allowMetered !== "boolean") {
          throw new TerminalError("RunWorkflow: allowMetered must be boolean", { errorCode: 400 });
        }
        if (step.idempotencyKey !== undefined && !isNonEmptyString(step.idempotencyKey)) {
          throw new TerminalError("RunWorkflow: idempotencyKey must be non-empty", { errorCode: 400 });
        }
        if (step.maxCostUsd !== undefined && (!Number.isFinite(step.maxCostUsd) || step.maxCostUsd <= 0)) {
          throw new TerminalError(`RunWorkflow: dispatch step "${step.key}" maxCostUsd must be positive`, { errorCode: 400 });
        }
        if (typeof step.prompt !== "string") {
          throw new TerminalError(`RunWorkflow: dispatch step "${step.key}" requires a string prompt`, { errorCode: 400 });
        }
        break;
      case "session_turn":
        if (typeof step.sessionId !== "string" || step.sessionId.trim() === "") {
          throw new TerminalError(`RunWorkflow: session_turn step "${step.key}" requires a non-empty sessionId`, {
            errorCode: 400,
          });
        }
        if (typeof step.prompt !== "string") {
          throw new TerminalError(`RunWorkflow: session_turn step "${step.key}" requires a string prompt`, {
            errorCode: 400,
          });
        }
        break;
      case "sleep":
        if (typeof step.ms !== "number" || !Number.isFinite(step.ms) || step.ms < 0) {
          throw new TerminalError(`RunWorkflow: sleep step "${step.key}" requires a non-negative finite ms`, {
            errorCode: 400,
          });
        }
        break;
      case "wait_signal":
        if (typeof step.signalName !== "string" || step.signalName.trim() === "") {
          throw new TerminalError(`RunWorkflow: wait_signal step "${step.key}" requires a non-empty signalName`, {
            errorCode: 400,
          });
        }
        if (step.timeoutMs !== undefined && (!Number.isFinite(step.timeoutMs) || step.timeoutMs <= 0)) {
          throw new TerminalError(`RunWorkflow: wait_signal step "${step.key}" timeoutMs must be positive`, {
            errorCode: 400,
          });
        }
        break;
      case "decide":
        validateDecideStepStructure(step);
        if (step.provider !== undefined && !isNonEmptyString(step.provider)) {
          throw new TerminalError(`RunWorkflow: decide step "${step.key}" provider must be a non-empty string`, {
            errorCode: 400,
          });
        }
        if (step.model !== undefined && !isNonEmptyString(step.model)) {
          throw new TerminalError(`RunWorkflow: decide step "${step.key}" model must be a non-empty string`, {
            errorCode: 400,
          });
        }
        if (step.cwd !== undefined && !isNonEmptyString(step.cwd)) {
          throw new TerminalError(`RunWorkflow: decide step "${step.key}" cwd must be a non-empty string`, {
            errorCode: 400,
          });
        }
        if (step.allowFallback !== undefined && typeof step.allowFallback !== "boolean") {
          throw new TerminalError(`RunWorkflow: decide step "${step.key}" allowFallback must be a boolean`, {
            errorCode: 400,
          });
        }
        if (step.maxCostUsd !== undefined && (typeof step.maxCostUsd !== "number" || !Number.isFinite(step.maxCostUsd) || step.maxCostUsd <= 0)) {
          throw new TerminalError(`RunWorkflow: decide step "${step.key}" maxCostUsd must be positive`, {
            errorCode: 400,
          });
        }
        if (step.concurrency !== undefined && (typeof step.concurrency !== "number" || !Number.isInteger(step.concurrency) || step.concurrency < 1)) {
          throw new TerminalError(`RunWorkflow: decide step "${step.key}" concurrency must be a positive integer`, {
            errorCode: 400,
          });
        }
        break;
      default: {
        const exhaustive: never = step;
        throw new TerminalError(`RunWorkflow: unsupported step kind in ${JSON.stringify(exhaustive)}`, {
          errorCode: 400,
        });
      }
    }
  }
}

function buildDispatchInput(
  step: DispatchWorkflowStep,
  prompt: string,
  target: RouteTarget,
  defaultCwd: string | undefined,
  attempt: "primary" | "fallback",
): HarnessDispatchInput {
  const cwd = step.cwd ?? defaultCwd;
  const kind = step.dispatchKind ?? target.kind;
  const model = attempt === "primary" ? step.model ?? target.model : target.model;
  const effort = step.effort ?? target.effort;
  const readOnly = step.readOnly ?? target.readOnly;
  const serviceTier = attempt === "primary" ? step.serviceTier ?? target.serviceTier : target.serviceTier;
  return {
    adapter: target.adapter,
    ...(target.account !== undefined && { account: target.account }),
    prompt,
    ...dispatchMedia(step),
    ...(step.params !== undefined ? { params: step.params } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(readOnly !== undefined ? { readOnly } : {}),
    ...(serviceTier !== undefined ? { serviceTier } : {}),
    ...(step.maxCostUsd !== undefined ? { maxCostUsd: step.maxCostUsd } : {}),
    ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
  };
}

function checkRoutePolicy(decision: RouteDecision, allowMetered = false): void {
  if (!allowMetered && requiresMeteredConsent(decision.tier)) {
    throw new TerminalError("routing refused: allowMetered required", { errorCode: 400 });
  }
  if (decision.policyRefusal) {
    throw new TerminalError(`routing refused: ${decision.reason}`, { errorCode: 400 });
  }
}

function targetFromDecision(decision: RouteDecision, allowMetered = false): RouteTarget | null {
  checkRoutePolicy(decision, allowMetered);
  return resolveTargetFromDecision(decision);
}
// ── Step executors ──────────────────────────────────────────────────────────

function remainingUsd(input: RunWorkflowInput, state: RunWorkflowStatus): number | undefined {
  return input.maxTotalCostUsd === undefined ? undefined : remainingBudgetUsd(input.maxTotalCostUsd, state.totalCostUsd);
}

function checkBudget(remaining: number | undefined, estimate?: number): void {
  const error = workflowBudgetError(remaining, estimate);
  if (error) throw new TerminalError(error, { errorCode: 402 });
}

async function executeHarnessMemoized(
  ctx: RunWorkflowCtx,
  exec: DaemonExecutor,
  runName: string,
  step: DispatchWorkflowStep,
  steps: ArtifactSteps,
  autoRoute: RouteDecision | undefined,
  attempt: number,
  dispatchInput: HarnessDispatchInput,
  workflow: RunWorkflowInput,
  state: RunWorkflowStatus,
): Promise<WorkflowDispatchResult> {
  // Journal the gate separately. A crash after submission must replay the
  // same attempt, even if the adapter has since entered cooldown.
  const decision = autoRoute ?? await ctx.run(`${runName}:gate`, async () => {
    try {
      return await exec.route({
        adapter: dispatchInput.adapter,
        ...(dispatchInput.account !== undefined && { account: dispatchInput.account }),
        candidates: [dispatchInput.adapter],
        profile: step.profile,
        kind: dispatchInput.kind,
        model: dispatchInput.model,
        allowMetered: step.allowMetered === true,
      });
    } catch (err) {
      if (err instanceof DaemonExecutorError) {
        throw new TerminalError(err.message, { errorCode: daemonExecutorErrorCodeToStatus(err.code) });
      }
      throw err;
    }
  });
  const result = await ctx.run(runName, async () => {
    try {
      // Encode the tuple so separators in user-supplied keys cannot collide.
      const tuple = ["RunWorkflow", ctx.key, step.key, attempt];
      if (step.idempotencyKey !== undefined) tuple.push(step.idempotencyKey);
      const input = { ...dispatchInput, idempotencyKey: JSON.stringify(tuple) };
      checkRoutePolicy(decision, step.allowMetered);
      if (!autoRoute && decision.adapter !== input.adapter) {
        throw new TerminalError(`routing refused for ${input.adapter}: ${decision.reason}`, { errorCode: 400 });
      }
      if (!decision.allow) return { status: "unavailable" as const, summary: decision.reason };
      const snapshots = new ArtifactSnapshots(input.idempotencyKey);
      try {
        for (const field of ["images", "audio", "video"] as const) {
          const paths = input[field];
          if (paths) input[field] = paths.map((path) => resolveArtifactPath(path, input.cwd, steps, snapshots));
        }
        const remaining = remainingUsd(workflow, state);
        if (remaining !== undefined) {
          // Even a prepaid route can return billable usage.
          checkBudget(remaining, 0);
          const estimate = input.maxCostUsd ?? exec.estimateHarnessCost?.(input);
          if (estimate !== undefined || requiresMeteredConsent(decision.tier)) {
            checkBudget(remaining, estimate);
            // Keep the store's independent global admission check bounded too.
            input.maxCostUsd ??= remaining;
          }
        }
        const output = await exec.executeHarness(input);
        return { ...output, billingTier: decision.tier ?? "metered" };
      } finally {
        snapshots.cleanup();
      }
    } catch (err) {
      if (err instanceof DaemonExecutorError) {
        throw new TerminalError(err.message, { errorCode: err.code === "budget_refused" ? daemonExecutorErrorCodeToStatus(err.code) : 400 });
      }
      throw err;
    }
  });
  // Replay reconstructs the running sum from each memoized attempt exactly once.
  state.totalCostUsd += settledHarnessCostUsd(result);
  return result;
}

async function executeDispatchStep(
  ctx: RunWorkflowCtx,
  exec: DaemonExecutor,
  step: DispatchWorkflowStep,
  prompt: string,
  input: RunWorkflowInput,
  state: RunWorkflowStatus,
  artifacts: ArtifactSteps,
  pollIntervalMs: number,
  defaultMaxQuotaWaitMs: number,
): Promise<RunWorkflowStepOutput> {
  rejectTemplates([step.cwd ?? input.cwd, step.outputPath, step.outputDir, step.params]);
  const onQuota: QuotaPolicy = step.onQuota ?? input.onQuota ?? "fail";
  const maxQuotaWaitMs = step.maxQuotaWaitMs ?? defaultMaxQuotaWaitMs;

  let autoRoute: RouteDecision | undefined;
  let currentTarget: RouteTarget | null = null;

  if (step.adapter !== undefined && step.adapter !== "" && step.adapter !== "auto") {
    currentTarget = { adapter: step.adapter, account: step.account };
  } else {
    let waitedForRouteMs = 0;
    let routeAttempt = 0;
    while (currentTarget === null) {
      const routeName = routeAttempt === 0 ? `${step.key}:route` : `${step.key}:route:${routeAttempt}`;
      const decision = await ctx.run(routeName, () =>
        exec.route({
          allowMetered: step.allowMetered === true,
          ...(step.account !== undefined && { account: step.account }),
          ...(step.profile !== undefined ? { profile: step.profile } : {}),
          ...(step.model !== undefined ? { model: step.model } : {}),
          ...(step.dispatchKind !== undefined ? { kind: step.dispatchKind } : {}),
        }),
      );
      currentTarget = targetFromDecision(decision, step.allowMetered);
      if (currentTarget !== null) {
        autoRoute = decision;
        break;
      }
      if (onQuota !== "wait" || waitedForRouteMs >= maxQuotaWaitMs) {
        return {
          kind: "dispatch",
          status: "failed",
          summary: decision.reason,
          error: `routing refused: ${decision.reason}`,
        };
      }
      const sleepMs = Math.min(pollIntervalMs, maxQuotaWaitMs - waitedForRouteMs);
      state.status = "waiting_quota";
      state.waitingFor = decision.adapter || step.profile || "route";
      persistStatus(ctx, state);
      await ctx.sleep(sleepMs, `${step.key}:route-wait:${routeAttempt}`);
      waitedForRouteMs += sleepMs;
      state.status = "running";
      state.waitingFor = null;
      persistStatus(ctx, state);
      routeAttempt += 1;
    }
  }

  // A named fallback still wins the original profile's route, but it must
  // pass its own authorization and health check.
  let routedProfile = autoRoute?.profile;
  let dispatchInput = buildDispatchInput(step, prompt, currentTarget, input.cwd, "primary");
  let output = await executeHarnessMemoized(ctx, exec, step.key, step, artifacts, autoRoute, 0, dispatchInput, input, state);

  if (canRetryQuota(output)) {
    if (onQuota === "wait") {
      let waitedMs = 0;
      let attempt = 0;
      while (canRetryQuota(output) && waitedMs < maxQuotaWaitMs) {
        const nowMs = await ctx.date.now();
        const hintMs = parseQuotaWaitMs(output.summary, null, nowMs);
        const cooldownTarget = output.status === "unavailable" ? null : (output.poolKey ?? dispatchInput.adapter);
        const cooldown = cooldownTarget === null ? null : await ctx.run(`${step.key}:cooldown:${attempt}`, () =>
          exec.recordCooldown(cooldownTarget, output.summary, hintMs ?? undefined),
        );
        const waitMs = parseQuotaWaitMs(output.summary, cooldown?.untilMs ?? null, nowMs) ?? pollIntervalMs;
        const clampedMs = Math.min(waitMs, maxQuotaWaitMs - waitedMs);
        if (clampedMs <= 0) break;

        state.status = "waiting_quota";
        state.waitingFor = dispatchInput.adapter;
        persistStatus(ctx, state);

        await ctx.sleep(clampedMs, `${step.key}:quota-wait:${attempt}`);
        waitedMs += clampedMs;

        state.status = "running";
        state.waitingFor = null;
        persistStatus(ctx, state);

        attempt += 1;
        output = await executeHarnessMemoized(
          ctx, exec, `${step.key}:attempt:${attempt}`, step, artifacts, autoRoute, attempt, dispatchInput, input, state,
        );
      }
    } else if (onQuota === "fallback" && (output.status === "unavailable" || !output.explicitOnly)) {
      const tried = new Set<string>([dispatchInput.adapter]);
      let attempt = 0;
      while (canRetryQuota(output) && (output.status === "unavailable" || !output.explicitOnly)) {
        if (output.status !== "unavailable") {
          const nowMs = await ctx.date.now();
          const hintMs = parseQuotaWaitMs(output.summary, null, nowMs);
          const cooldownTarget = output.poolKey ?? dispatchInput.adapter;
          await ctx.run(`${step.key}:cooldown:${attempt}`, () =>
            exec.recordCooldown(cooldownTarget, output.summary, hintMs ?? undefined),
          );
        }

        let nextTarget: RouteTarget | null = null;
        if (step.fallback && step.fallback.length > 0) {
          const explicit = step.fallback.filter(candidate => !tried.has(candidate));
          if (explicit.length) {
            nextTarget = exec.accountPools
              ? await ctx.run(`${step.key}:fallback-account:${attempt}`, () => orderedFallback(exec, explicit, step.dispatchKind))
              : { adapter: explicit[0]! };
          }
        }
        autoRoute = undefined;
        if (nextTarget === null) {
          const decision = await ctx.run(`${step.key}:fallback-route:${attempt}`, () =>
            exec.route({
              allowMetered: step.allowMetered === true,
              ...(step.profile !== undefined ? { profile: step.profile } : {}),
              exclude: [...tried],
              ...(step.dispatchKind !== undefined ? { kind: step.dispatchKind } : {}),
            }),
          );
          const candidate = targetFromDecision(decision, step.allowMetered);
          if (candidate !== null && !tried.has(candidate.adapter)) {
            nextTarget = candidate;
            autoRoute = decision;
            routedProfile = decision.profile;
          }
        }

        if (nextTarget === null) break;
        tried.add(nextTarget.adapter);
        currentTarget = nextTarget;
        dispatchInput = buildDispatchInput(step, prompt, nextTarget, input.cwd, "fallback");
        output = await executeHarnessMemoized(
          ctx, exec, `${step.key}:fallback:${nextTarget.adapter}`, step, artifacts, autoRoute, attempt + 1, dispatchInput, input, state,
        );
        attempt += 1;
      }
    }
  }

  if (output.status === "done" && routedProfile !== undefined && currentTarget !== null) {
    const commitTarget = currentTarget;
    const commitProfile = routedProfile;
    await ctx.run(`${step.key}:commit`, () => exec.recordRouteCommit({ profile: commitProfile, target: commitTarget }));
  }

  if (output.status === "done") {
    return {
      kind: "dispatch",
      status: "done",
      summary: output.summary,
      dispatch: output,
    };
  }
  if (output.status === "unavailable") {
    return { kind: "dispatch", status: "failed", summary: output.summary, error: `routing refused: ${output.summary}` };
  }
  const errorMessage = output.errorCode ? `${output.errorCode}: ${output.summary}` : output.summary;
  return {
    kind: "dispatch",
    status: "failed",
    summary: output.summary,
    dispatch: output,
    error: errorMessage,
  };
}

async function executeSessionTurnStep(
  ctx: RunWorkflowCtx,
  step: SessionTurnWorkflowStep,
  prompt: string,
  input: RunWorkflowInput,
  state: RunWorkflowStatus,
): Promise<RunWorkflowStepOutput> {
  const workflowRemainingUsd = remainingUsd(input, state);
  checkBudget(workflowRemainingUsd, 0);
  const cwd = step.cwd ?? input.cwd;
  const quotaPolicy = step.onQuota ?? input.onQuota;
  const req: SessionTurnRequest = {
    workflowBudget: { remainingUsd: workflowRemainingUsd },
    prompt,
    ...(step.adapter !== undefined ? { adapter: step.adapter } : {}),
    ...(step.profile !== undefined ? { profile: step.profile } : {}),
    ...(step.model !== undefined ? { model: step.model } : {}),
    ...(step.effort !== undefined ? { effort: step.effort } : {}),
    ...(step.dispatchKind !== undefined ? { kind: step.dispatchKind } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(step.readOnly !== undefined ? { readOnly: step.readOnly } : {}),
    ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
    ...(quotaPolicy !== undefined ? { quotaPolicy } : {}),
    ...(step.fallback !== undefined ? { fallback: step.fallback } : {}),
  };

  const result = await ctx.objectClient(SESSION_OBJECT, step.sessionId).turn(req);
  state.totalCostUsd += result.costUsd ?? settledCostUsd();
  if (result.turn.status === "done") {
    return {
      kind: "session_turn",
      status: "done",
      summary: result.turn.summary,
      sessionTurn: result,
    };
  }
  const errorMessage = result.turn.errorCode
    ? `${result.turn.errorCode}: ${result.turn.summary}`
    : result.turn.summary;
  return {
    kind: "session_turn",
    status: "failed",
    summary: result.turn.summary,
    sessionTurn: result,
    error: errorMessage,
  };
}

async function executeSleepStep(
  ctx: RunWorkflowCtx,
  step: SleepWorkflowStep,
  state: RunWorkflowStatus,
): Promise<RunWorkflowStepOutput> {
  state.status = "sleeping";
  state.waitingFor = `sleep:${step.ms}ms`;
  persistStatus(ctx, state);

  await ctx.sleep(step.ms, step.key);

  state.status = "running";
  state.waitingFor = null;
  persistStatus(ctx, state);

  return {
    kind: "sleep",
    status: "done",
    summary: `slept ${step.ms}ms`,
    sleptMs: step.ms,
  };
}

async function executeWaitSignalStep(
  ctx: RunWorkflowCtx,
  step: WaitSignalWorkflowStep,
  state: RunWorkflowStatus,
  signals: Record<string, unknown>,
): Promise<RunWorkflowStepOutput> {
  state.status = "waiting_signal";
  state.waitingFor = step.signalName;
  persistStatus(ctx, state);

  const promiseName = `signal:${step.signalName}`;
  const durablePromise = ctx.promise<unknown>(promiseName);
  const payload =
    step.timeoutMs !== undefined ? await durablePromise.get().orTimeout(step.timeoutMs) : await durablePromise;

  signals[step.signalName] = payload;
  state.status = "running";
  state.waitingFor = null;
  persistStatus(ctx, state);

  return {
    kind: "wait_signal",
    status: "done",
    summary: formatSignalPayload(payload),
    signalPayload: payload,
  };
}

async function executeDecideStep(
  ctx: RunWorkflowCtx,
  exec: DaemonExecutor,
  step: DecideWorkflowStep,
  outputs: ArtifactSteps,
  templateCtx: TemplateContext,
  input: RunWorkflowInput,
  state: RunWorkflowStatus,
): Promise<RunWorkflowStepOutput> {
  const evaluateDecision = exec.evaluateDecision;
  if (!evaluateDecision) {
    throw new TerminalError(
      `RunWorkflow: decide step "${step.key}" requires executor.evaluateDecision`,
      { errorCode: 501 },
    );
  }

  const explicitCwd = step.cwd ?? input.cwd;
  if (explicitCwd !== undefined && !isNonEmptyString(explicitCwd)) {
    throw new TerminalError(`RunWorkflow: decide step "${step.key}" effective cwd must be a non-empty string`, {
      errorCode: 400,
    });
  }

  rejectTemplates(explicitCwd);
  const interpolatedItems = interpolateDecisionItems(step.items, templateCtx, true);
  const rawReq: Record<string, unknown> = {
    ...(step.account !== undefined && { account: step.account }),
    ...(step.provider !== undefined ? { provider: step.provider } : {}),
    ...(step.model !== undefined ? { model: step.model } : {}),
    questions: step.questions,
    ...(step.maxCostUsd !== undefined ? { maxCostUsd: step.maxCostUsd } : {}),
    dryRun: false,
    concurrency: step.concurrency ?? DEFAULT_ENGINE_CONCURRENCY,
  };

  // Every decide call runs strictly inside ctx.run(step.key, ...) so Restate
  // replays return the journaled outcome without re-billing decision APIs.
  // Validation via parseDecisionRequest (path barricade, symlink containment,
  // sensitive-dir refusal, YouTube URL & maxCostUsd checks) runs inside the
  // same journaled closure before evaluateDecision is ever invoked.
  const outcome = await ctx.run(step.key, async () => {
    const snapshots = new ArtifactSnapshots(JSON.stringify(["RunWorkflow", ctx.key, step.key, "decide"]));
    try {
      const effectiveCwd = explicitCwd ?? process.cwd();
      const items = interpolatedItems.map((item) => ({
        id: item.id,
        parts: item.parts.map((part) => {
          const raw = toRawDecisionPart(part);
          if (typeof raw.path === "string") raw.path = resolveArtifactPath(raw.path, effectiveCwd, outputs, snapshots);
          if (part.type !== "text") rejectTemplates(raw);
          return raw;
        }),
      }));
      const request = parseDecisionRequest({ ...rawReq, items }, { cwd: effectiveCwd });
      const remaining = remainingUsd(input, state);
      if (remaining !== undefined) {
        // Parsing supplies a default cap even when the step omitted it.
        checkBudget(remaining, step.maxCostUsd ?? 0);
        request.maxCostUsd = step.maxCostUsd === undefined ? remaining : Math.min(request.maxCostUsd, remaining);
      }
      const evalOpts: EvaluateDecisionOptions = {
        cwd: effectiveCwd,
        ...(step.allowFallback !== undefined ? { fallback: step.allowFallback } : {}),
        ...(step.concurrency !== undefined ? { concurrency: request.concurrency } : {}),
      };
      return await evaluateDecision(request, evalOpts);
    } catch (err) {
      if (err instanceof TerminalError) {
        throw err;
      }
      if (err instanceof DecisionSchemaError) {
        throw new TerminalError(`RunWorkflow: decide step "${step.key}": ${err.message}`, { errorCode: 400 });
      }
      if (err instanceof DaemonExecutorError) {
        throw new TerminalError(err.message, { errorCode: daemonExecutorErrorCodeToStatus(err.code) });
      }
      // Convert any unexpected error into a TerminalError so Restate journals
      // the failure instead of retrying ctx.run and re-billing decision APIs.
      throw new TerminalError(err instanceof Error ? err.message : String(err), { errorCode: 500 });
    } finally {
      snapshots.cleanup();
    }
  });

  if (!outcome.ok) {
    const errorMessage = `${outcome.code}: ${outcome.error}`;
    return {
      kind: "decide",
      status: "failed",
      summary: errorMessage,
      error: errorMessage,
    };
  }

  if (outcome.dryRun) {
    return {
      kind: "decide",
      status: "done",
      summary: `${outcome.provider}/${outcome.model}: dry run`,
    };
  }

  const response = outcome.response;
  state.totalCostUsd += settledCostUsd(response.usage);
  const summary = formatDecisionSummary(response);
  const { items: totalItems, ok: okCount, failed: failedCount, skipped: skippedCount, stopped } = response.summary;
  // Partial-failure policy: a decide step succeeds only when every item
  // succeeded and the batch was not stopped early. Any failed item, skipped
  // item, or early stop marks the step failed (preserving partial results in
  // `decision`) so downstream steps never run on incomplete decisions unless
  // `continueOnError: true`.
  if (failedCount > 0 || skippedCount > 0 || stopped !== undefined) {
    const firstFailed = response.results.find((r) => !r.ok && r.skipped !== true) ?? response.results.find((r) => !r.ok);
    const firstDetail =
      firstFailed && !firstFailed.ok
        ? `${firstFailed.errorCode ? `${firstFailed.errorCode}: ` : ""}${firstFailed.error}`
        : undefined;
    let reason: string;
    if (stopped !== undefined) {
      reason = `decision batch stopped (${stopped}): ${okCount}/${totalItems} ok, ${failedCount} failed, ${skippedCount} skipped`;
    } else if (okCount === 0) {
      reason = firstDetail ?? "all decision items failed";
    } else {
      const counts = `decision batch partially failed (${okCount}/${totalItems} ok, ${failedCount} failed, ${skippedCount} skipped)`;
      reason = firstDetail ? `${counts}: ${firstDetail}` : counts;
    }
    return {
      kind: "decide",
      status: "failed",
      summary,
      decision: response,
      error: reason,
    };
  }

  return {
    kind: "decide",
    status: "done",
    summary,
    decision: response,
  };
}

// ── Handler factory & Restate workflow definition ───────────────────────────

export interface RunWorkflowHandlers {
  run(ctx: RunWorkflowCtx, input: RunWorkflowInput): Promise<RunWorkflowStatus>;
  signal(ctx: RunWorkflowSharedCtx, input: RunWorkflowSignalInput): Promise<{ ok: true; name: string }>;
  status(ctx: RunWorkflowSharedCtx): Promise<RunWorkflowStatus>;
}

/**
 * Pure handler implementations for `RunWorkflow`. Exposed so unit tests can
 * drive the workflow directly with a deterministic in-memory context without
 * spinning up a Restate server.
 */
export function createRunWorkflowHandlers(
  exec: DaemonExecutor,
  opts: RunWorkflowOptions = {},
): RunWorkflowHandlers {
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_DAEMON_CONFIG.pollIntervalMs;
  const maxQuotaWaitMs = opts.maxQuotaWaitMs ?? DEFAULT_DAEMON_CONFIG.maxQuotaWaitMs;

  return {
    async run(ctx: RunWorkflowCtx, input: RunWorkflowInput): Promise<RunWorkflowStatus> {
      validateInput(input);

      const state: RunWorkflowStatus = {
        totalCostUsd: 0,
        status: "running",
        currentStep: input.steps[0]?.key ?? null,
        completedSteps: [],
        waitingFor: null,
        outputs: {},
        error: null,
      };
      const signals: Record<string, unknown> = {};
      const artifacts: Record<string, ArtifactStep> = {};
      persistStatus(ctx, state);

      for (const step of input.steps) {
        state.status = "running";
        state.currentStep = step.key;
        state.waitingFor = null;
        persistStatus(ctx, state);

        const templateCtx: TemplateContext = { steps: state.outputs, signals };
        let stepOutput: RunWorkflowStepOutput;

        try {
          switch (step.kind) {
            case "dispatch": {
              const prompt = renderTemplate(step.prompt, templateCtx);
              stepOutput = await executeDispatchStep(
                ctx,
                exec,
                step,
                prompt,
                input,
                state,
                artifacts,
                pollIntervalMs,
                maxQuotaWaitMs,
              );
              break;
            }
            case "session_turn": {
              const prompt = renderTemplate(step.prompt, templateCtx);
              rejectTemplates(step.cwd ?? input.cwd);
              stepOutput = await executeSessionTurnStep(ctx, step, prompt, input, state);
              break;
            }
            case "sleep": {
              stepOutput = await executeSleepStep(ctx, step, state);
              break;
            }
            case "wait_signal": {
              stepOutput = await executeWaitSignalStep(ctx, step, state, signals);
              break;
            }
            case "decide": {
              stepOutput = await executeDecideStep(ctx, exec, step, artifacts, templateCtx, input, state);
              break;
            }
          }
        } catch (err) {
          // Only catch TerminalError (which includes TimeoutError and rejected
          // durable promises). Non-terminal errors and Restate suspension
          // signals must propagate untouched to the Restate runtime.
          if (!(err instanceof TerminalError)) throw err;
          stepOutput = {
            kind: step.kind,
            status: "failed",
            summary: err.message,
            error: err.message,
          };
        }

        state.outputs[step.key] = stepOutput;
        if (step.kind === "dispatch" && stepOutput.status === "done") {
          artifacts[step.key] = { ...stepOutput, cwd: step.cwd ?? input.cwd };
        }

        if (stepOutput.status === "failed") {
          if (step.continueOnError === true) {
            state.completedSteps.push(step.key);
            state.waitingFor = null;
            persistStatus(ctx, state);
            continue;
          }
          state.status = "failed";
          state.currentStep = step.key;
          state.waitingFor = null;
          state.error = stepOutput.error ?? `step "${step.key}" failed`;
          persistStatus(ctx, state);
          return snapshotStatus(state);
        }

        state.completedSteps.push(step.key);
        state.waitingFor = null;
        persistStatus(ctx, state);
      }

      state.status = "done";
      state.currentStep = null;
      state.waitingFor = null;
      persistStatus(ctx, state);
      return snapshotStatus(state);
    },

    async signal(ctx: RunWorkflowSharedCtx, input: RunWorkflowSignalInput): Promise<{ ok: true; name: string }> {
      if (!input || typeof input.name !== "string" || input.name.trim() === "") {
        throw new TerminalError("RunWorkflow.signal: name must be a non-empty string", { errorCode: 400 });
      }
      await ctx.promise<unknown>(`signal:${input.name}`).resolve(input.payload);
      return { ok: true, name: input.name };
    },

    async status(ctx: RunWorkflowSharedCtx): Promise<RunWorkflowStatus> {
      const stored = await ctx.get(RUN_WORKFLOW_STATUS_KEY);
      return stored ? snapshotStatus(stored) : initialStatus();
    },
  };
}

/**
 * Create the Restate `RunWorkflow` workflow definition (key = `runId`).
 */
export function createRunWorkflow(exec: DaemonExecutor, opts: RunWorkflowOptions = {}) {
  const impl = createRunWorkflowHandlers(exec, opts);

  return workflow({
    name: RUN_WORKFLOW_NAME,
    handlers: {
      run: async (ctx: WorkflowContext<RunWorkflowStore>, input: RunWorkflowInput): Promise<RunWorkflowStatus> =>
        impl.run(ctx, input),
      signal: handlers.workflow.shared(
        async (ctx: WorkflowSharedContext<RunWorkflowStore>, input: RunWorkflowSignalInput) =>
          impl.signal(ctx, input),
      ),
      status: handlers.workflow.shared(async (ctx: WorkflowSharedContext<RunWorkflowStore>) => impl.status(ctx)),
    },
  });
}
