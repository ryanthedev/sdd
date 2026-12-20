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
  DEFAULT_MAX_COST_USD,
  validateCanonicalDecisionItems,
  validateCanonicalDecisionQuestions,
} from "../decisions/schema.ts";
import type { DecisionItem, DecisionQuestion, DecisionRequest, DecisionResponse } from "../decisions/types.ts";
import { DaemonExecutorError, parseQuotaWaitMs, type DaemonExecutor, type EvaluateDecisionOptions } from "./executor.ts";
import {
  DEFAULT_DAEMON_CONFIG,
  type DaemonEffort,
  type DaemonErrorCode,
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

export interface DispatchWorkflowStep extends RunWorkflowStepBase {
  kind: "dispatch";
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
  /** Items to evaluate; text parts support `{{steps.<k>.summary}}` and `{{signals.<name>}}` interpolation. */
  items: DecisionItem[];
  provider?: string;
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
  status: RunWorkflowPhase;
  currentStep: string | null;
  completedSteps: string[];
  waitingFor: string | null;
  outputs: Record<string, RunWorkflowStepOutput>;
  error: string | null;
}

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
  get(name: typeof RUN_WORKFLOW_STATUS_KEY): Promise<RunWorkflowStatus | null>;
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
  const withSteps = template.replace(/\{\{\s*steps\.([^}\s]+?)\.summary\s*\}\}/g, (match, rawKey: string) => {
    const entry = Object.prototype.hasOwnProperty.call(context.steps, rawKey) ? context.steps[rawKey] : undefined;
    return entry !== undefined ? entry.summary : match;
  });
  return withSteps.replace(/\{\{\s*signals\.([^}\s]+?)\s*\}\}/g, (match, rawName: string) => {
    if (!Object.prototype.hasOwnProperty.call(context.signals, rawName)) return match;
    return formatSignalPayload(context.signals[rawName]);
  });
}

/**
 * Interpolate `{{steps.<key>.summary}}` and `{{signals.<name>}}` placeholders
 * in every text part of a `decide` step's items without mutating the input.
 */
export function interpolateDecisionItems(
  items: readonly DecisionItem[],
  context: TemplateContext,
): DecisionItem[] {
  return items.map((item) => ({
    ...item,
    parts: item.parts.map((part) =>
      part.type === "text" ? { ...part, text: interpolateTemplate(part.text, context) } : part,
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

function isQuotaError(code: DaemonErrorCode | undefined): boolean {
  return code === "quota" || code === "rate_limit";
}

function initialStatus(): RunWorkflowStatus {
  return {
    status: "pending",
    currentStep: null,
    completedSteps: [],
    waitingFor: null,
    outputs: {},
    error: null,
  };
}

function snapshotStatus(state: RunWorkflowStatus): RunWorkflowStatus {
  return {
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

function validateInput(input: RunWorkflowInput): void {
  if (!input || !Array.isArray(input.steps) || input.steps.length === 0) {
    throw new TerminalError("RunWorkflow: steps must be a non-empty array", { errorCode: 400 });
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
        try {
          validateCanonicalDecisionQuestions(step.questions);
          validateCanonicalDecisionItems(step.items);
        } catch (err) {
          if (err instanceof DecisionSchemaError) {
            throw new TerminalError(`RunWorkflow: decide step "${step.key}": ${err.message}`, { errorCode: 400 });
          }
          throw err;
        }
        if (step.provider !== undefined && (typeof step.provider !== "string" || step.provider.trim() === "")) {
          throw new TerminalError(`RunWorkflow: decide step "${step.key}" provider must be a non-empty string`, {
            errorCode: 400,
          });
        }
        if (step.model !== undefined && (typeof step.model !== "string" || step.model.trim() === "")) {
          throw new TerminalError(`RunWorkflow: decide step "${step.key}" model must be a non-empty string`, {
            errorCode: 400,
          });
        }
        if (step.cwd !== undefined && (typeof step.cwd !== "string" || step.cwd.trim() === "")) {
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
): HarnessDispatchInput {
  const cwd = step.cwd ?? defaultCwd;
  const kind = step.dispatchKind ?? target.kind;
  const model = step.model ?? target.model;
  const effort = step.effort ?? target.effort;
  const readOnly = step.readOnly ?? target.readOnly;
  const serviceTier = step.serviceTier ?? target.serviceTier;
  return {
    adapter: target.adapter,
    prompt,
    ...(kind !== undefined ? { kind } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(readOnly !== undefined ? { readOnly } : {}),
    ...(serviceTier !== undefined ? { serviceTier } : {}),
    ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
  };
}

function targetFromDecision(decision: RouteDecision): RouteTarget | null {
  if (!decision.allow) return null;
  if (decision.target) return decision.target;
  const adapter = decision.recommendedAdapter ?? decision.adapter;
  return adapter ? { adapter } : null;
}

// ── Step executors ──────────────────────────────────────────────────────────

async function executeHarnessMemoized(
  ctx: RunWorkflowCtx,
  exec: DaemonExecutor,
  runName: string,
  dispatchInput: HarnessDispatchInput,
): Promise<HarnessDispatchOutput> {
  return ctx.run(runName, async () => {
    try {
      return await exec.executeHarness(dispatchInput);
    } catch (err) {
      if (err instanceof DaemonExecutorError) {
        throw new TerminalError(err.message, { errorCode: 400 });
      }
      throw err;
    }
  });
}

async function executeDispatchStep(
  ctx: RunWorkflowCtx,
  exec: DaemonExecutor,
  step: DispatchWorkflowStep,
  prompt: string,
  input: RunWorkflowInput,
  state: RunWorkflowStatus,
  pollIntervalMs: number,
  defaultMaxQuotaWaitMs: number,
): Promise<RunWorkflowStepOutput> {
  const onQuota: QuotaPolicy = step.onQuota ?? input.onQuota ?? "fail";
  const maxQuotaWaitMs = step.maxQuotaWaitMs ?? defaultMaxQuotaWaitMs;

  let routedProfile: string | undefined;
  let currentTarget: RouteTarget | null = null;

  if (step.adapter !== undefined && step.adapter !== "" && step.adapter !== "auto") {
    currentTarget = { adapter: step.adapter };
  } else {
    let waitedForRouteMs = 0;
    let routeAttempt = 0;
    while (currentTarget === null) {
      const routeName = routeAttempt === 0 ? `${step.key}:route` : `${step.key}:route:${routeAttempt}`;
      const decision = await ctx.run(routeName, () =>
        exec.route({
          ...(step.profile !== undefined ? { profile: step.profile } : {}),
          ...(step.model !== undefined ? { model: step.model } : {}),
          ...(step.dispatchKind !== undefined ? { kind: step.dispatchKind } : {}),
        }),
      );
      currentTarget = targetFromDecision(decision);
      if (currentTarget !== null) {
        routedProfile = decision.profile;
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

  let dispatchInput = buildDispatchInput(step, prompt, currentTarget, input.cwd);
  let output = await executeHarnessMemoized(ctx, exec, step.key, dispatchInput);

  if (output.status === "failed" && isQuotaError(output.errorCode)) {
    if (onQuota === "wait") {
      let waitedMs = 0;
      let attempt = 0;
      while (output.status === "failed" && isQuotaError(output.errorCode) && waitedMs < maxQuotaWaitMs) {
        const nowMs = await ctx.date.now();
        const hintMs = parseQuotaWaitMs(output.summary, null, nowMs);
        const cooldown = await ctx.run(`${step.key}:cooldown:${attempt}`, () =>
          exec.recordCooldown(dispatchInput.adapter, output.summary, hintMs ?? undefined),
        );
        const waitMs = parseQuotaWaitMs(output.summary, cooldown.untilMs, nowMs) ?? pollIntervalMs;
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
        output = await executeHarnessMemoized(ctx, exec, `${step.key}:attempt:${attempt}`, dispatchInput);
      }
    } else if (onQuota === "fallback") {
      const tried = new Set<string>([dispatchInput.adapter]);
      let attempt = 0;
      while (output.status === "failed" && isQuotaError(output.errorCode)) {
        const nowMs = await ctx.date.now();
        const hintMs = parseQuotaWaitMs(output.summary, null, nowMs);
        await ctx.run(`${step.key}:cooldown:${attempt}`, () =>
          exec.recordCooldown(dispatchInput.adapter, output.summary, hintMs ?? undefined),
        );

        let nextTarget: RouteTarget | null = null;
        if (step.fallback && step.fallback.length > 0) {
          const explicit = step.fallback.find((candidate) => !tried.has(candidate));
          if (explicit !== undefined) {
            nextTarget = { adapter: explicit };
          }
        }
        if (nextTarget === null) {
          const decision = await ctx.run(`${step.key}:fallback-route:${attempt}`, () =>
            exec.route({
              ...(step.profile !== undefined ? { profile: step.profile } : {}),
              exclude: [...tried],
              ...(step.model !== undefined ? { model: step.model } : {}),
              ...(step.dispatchKind !== undefined ? { kind: step.dispatchKind } : {}),
            }),
          );
          const candidate = targetFromDecision(decision);
          if (candidate !== null && !tried.has(candidate.adapter)) {
            nextTarget = candidate;
            routedProfile = decision.profile;
          }
        }

        if (nextTarget === null) break;
        tried.add(nextTarget.adapter);
        currentTarget = nextTarget;
        dispatchInput = buildDispatchInput(step, prompt, nextTarget, input.cwd);
        output = await executeHarnessMemoized(ctx, exec, `${step.key}:fallback:${nextTarget.adapter}`, dispatchInput);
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
): Promise<RunWorkflowStepOutput> {
  const cwd = step.cwd ?? input.cwd;
  const quotaPolicy = step.onQuota ?? input.onQuota;
  const req: SessionTurnRequest = {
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
  templateCtx: TemplateContext,
  input: RunWorkflowInput,
): Promise<RunWorkflowStepOutput> {
  const evaluateDecision = exec.evaluateDecision;
  if (!evaluateDecision) {
    throw new TerminalError(
      `RunWorkflow: decide step "${step.key}" requires executor.evaluateDecision`,
      { errorCode: 501 },
    );
  }

  const items = interpolateDecisionItems(step.items, templateCtx);
  const request: DecisionRequest = {
    ...(step.provider !== undefined ? { provider: step.provider } : {}),
    ...(step.model !== undefined ? { model: step.model } : {}),
    questions: step.questions,
    items,
    maxCostUsd: step.maxCostUsd ?? DEFAULT_MAX_COST_USD,
    dryRun: false,
    concurrency: step.concurrency ?? DEFAULT_ENGINE_CONCURRENCY,
  };
  const cwd = step.cwd ?? input.cwd;
  const evalOpts: EvaluateDecisionOptions = {
    ...(cwd !== undefined ? { cwd } : {}),
    ...(step.provider !== undefined ? { provider: step.provider } : {}),
    ...(step.allowFallback !== undefined ? { fallback: step.allowFallback } : {}),
    ...(step.concurrency !== undefined ? { concurrency: step.concurrency } : {}),
  };

  // Every decide call runs strictly inside ctx.run(step.key, ...) so Restate
  // replays return the journaled outcome without re-billing decision APIs.
  const outcome = await ctx.run(step.key, async () => {
    try {
      return await evaluateDecision(request, evalOpts);
    } catch (err) {
      if (err instanceof DaemonExecutorError) {
        throw new TerminalError(err.message, { errorCode: 400 });
      }
      throw err;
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
        status: "running",
        currentStep: input.steps[0]?.key ?? null,
        completedSteps: [],
        waitingFor: null,
        outputs: {},
        error: null,
      };
      const signals: Record<string, unknown> = {};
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
              const prompt = interpolateTemplate(step.prompt, templateCtx);
              stepOutput = await executeDispatchStep(
                ctx,
                exec,
                step,
                prompt,
                input,
                state,
                pollIntervalMs,
                maxQuotaWaitMs,
              );
              break;
            }
            case "session_turn": {
              const prompt = interpolateTemplate(step.prompt, templateCtx);
              stepOutput = await executeSessionTurnStep(ctx, step, prompt, input);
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
              stepOutput = await executeDecideStep(ctx, exec, step, templateCtx, input);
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
      return stored ?? initialStatus();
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
