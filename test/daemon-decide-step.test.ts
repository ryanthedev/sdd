import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  TerminalError,
  type DurablePromise,
  type RestatePromise,
  type VirtualObjectDefinition,
} from "@restatedev/restate-sdk/fetch";
import {
  createRuntimeExecutor,
  DaemonExecutorError,
  type DaemonExecutor,
  type EvaluateDecisionOptions,
} from "../src/daemon/executor.ts";
import {
  createRunWorkflowHandlers,
  formatDecisionSummary,
  interpolateDecisionItems,
  RUN_WORKFLOW_STATUS_KEY,
  SESSION_OBJECT_NAME,
  type DecideWorkflowStep,
  type RunWorkflowCtx,
  type RunWorkflowInput,
  type RunWorkflowStatus,
  type SessionObjectHandlers,
} from "../src/daemon/run-workflow.ts";
import type {
  CooldownRecord,
  DecideStepSpec,
  HarnessDispatchInput,
  HarnessDispatchOutput,
  RouteCommit,
  RouteDecision,
  RouteRequest,
  SessionTurnRequest,
  SessionTurnResult,
  WorkflowStepSpec,
  WorkflowStepType,
} from "../src/daemon/types.ts";
import type { DecisionBatchOutcome } from "../src/decisions/engine.ts";
import type {
  DecisionItem,
  DecisionProvider,
  DecisionQuestion,
  DecisionRequest,
  DecisionResponse,
} from "../src/decisions/types.ts";
import { createRuntime } from "../src/tools/runtime.ts";

// ── Deterministic in-memory Restate WorkflowContext harness ──────────────────

interface DeferredPromiseEntry<T> {
  promise: Promise<T>;
  settled: boolean;
  value?: T;
  resolveFn: (value: T) => void;
  rejectFn: (err: Error) => void;
}

function makeRestatePromise<T>(inner: Promise<T>): RestatePromise<T> {
  const rp = inner as RestatePromise<T>;
  rp.orTimeout = (_millis) => rp;
  rp.map = <U>(mapper: (value?: T, failure?: TerminalError) => U) =>
    makeRestatePromise(
      inner.then(
        (v) => mapper(v, undefined),
        (err) => mapper(undefined, err instanceof TerminalError ? err : new TerminalError(String(err))),
      ),
    );
  return rp;
}

class FakeWorkflowHarness {
  readonly key: string;
  nowMs: number;
  state: RunWorkflowStatus | null = null;
  readonly journal = new Map<string, { ok: true; value: unknown } | { ok: false; error: unknown }>();
  readonly runLog: string[] = [];
  readonly sleeps: Array<{ ms: number; name?: string }> = [];
  readonly sessionCalls: Array<{ sessionId: string; request: SessionTurnRequest }> = [];
  private readonly promises = new Map<string, DeferredPromiseEntry<unknown>>();

  constructor(opts: { key?: string; nowMs?: number } = {}) {
    this.key = opts.key ?? "decide-run-1";
    this.nowMs = opts.nowMs ?? 1_700_000_000_000;
  }

  private getOrCreatePromise<T>(name: string): DeferredPromiseEntry<T> {
    let entry = this.promises.get(name);
    if (!entry) {
      let resolveFn!: (v: unknown) => void;
      let rejectFn!: (err: Error) => void;
      const promise = new Promise<unknown>((resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;
      });
      entry = { promise, settled: false, resolveFn, rejectFn };
      this.promises.set(name, entry);
    }
    return entry as DeferredPromiseEntry<T>;
  }

  createContext(): RunWorkflowCtx {
    return {
      key: this.key,
      get: async (name) => {
        if (name !== RUN_WORKFLOW_STATUS_KEY) return null;
        return this.state ? structuredClone(this.state) : null;
      },
      set: (name, value) => {
        if (name === RUN_WORKFLOW_STATUS_KEY) {
          this.state = structuredClone(value);
        }
      },
      run: async <T>(name: string, action: () => Promise<T> | T): Promise<T> => {
        this.runLog.push(name);
        const cached = this.journal.get(name);
        if (cached) {
          if (cached.ok) return structuredClone(cached.value) as T;
          throw cached.error;
        }
        try {
          const value = await action();
          this.journal.set(name, { ok: true, value: structuredClone(value) });
          return value;
        } catch (error) {
          if (error instanceof TerminalError) {
            this.journal.set(name, { ok: false, error });
          }
          throw error;
        }
      },
      sleep: async (duration: number, name?: string): Promise<void> => {
        this.sleeps.push(name !== undefined ? { ms: duration, name } : { ms: duration });
        this.nowMs += duration;
      },
      date: {
        now: async () => this.nowMs,
      },
      promise: <T>(name: string): DurablePromise<T> => {
        const entry = this.getOrCreatePromise<T>(name);
        const dp = entry.promise as DurablePromise<T>;
        dp.peek = async () => (entry.settled ? entry.value : undefined);
        dp.resolve = async (value?: T) => {
          if (!entry.settled) {
            entry.settled = true;
            entry.value = value as T;
            entry.resolveFn(value as T);
          }
        };
        dp.reject = async (errorMsg: string) => {
          if (!entry.settled) {
            entry.settled = true;
            entry.rejectFn(new TerminalError(errorMsg));
          }
        };
        dp.get = () => makeRestatePromise(entry.promise);
        return dp;
      },
      objectClient: (
        opts: VirtualObjectDefinition<typeof SESSION_OBJECT_NAME, SessionObjectHandlers>,
        key: string,
      ) => {
        expect(opts.name).toBe(SESSION_OBJECT_NAME);
        return {
          turn: async (req: SessionTurnRequest) => {
            this.sessionCalls.push({ sessionId: key, request: structuredClone(req) });
            return {
              sessionId: key,
              turn: {
                index: 1,
                adapter: req.adapter ?? "claude",
                prompt: req.prompt,
                status: "done",
                summary: `session:${key}:${req.prompt}`,
                jobId: `job-${key}`,
                startedAtMs: this.nowMs,
                finishedAtMs: this.nowMs + 5,
              },
              handoff: false,
              quotaShifts: [],
              quotaWaitedMs: 0,
            };
          },
        };
      },
    };
  }
}

// ── Fixtures ─────────────────────────────────────────────────────────────────

const SAMPLE_QUESTIONS: DecisionQuestion[] = [
  {
    id: "is_urgent",
    type: "boolean",
    instructions: "Is this issue urgent?",
  },
  {
    id: "category",
    type: "choice",
    instructions: "Which category fits best?",
    options: [
      { label: "bug", description: "Software defect" },
      { label: "feature", description: "Enhancement request" },
    ],
  },
  {
    id: "severity",
    type: "score",
    instructions: "Rate severity 1-5",
    rubric: "1 = trivial, 5 = outage",
  },
];

function makeDecisionResponse(overrides: Partial<DecisionResponse> = {}): DecisionResponse {
  return {
    provider: "gemini-decisions",
    model: "gemini-2.5-flash",
    calibration: "native",
    results: [
      {
        id: "item-1",
        ok: true,
        answers: {
          is_urgent: { type: "boolean", probability: 0.92, answer: true, confidence: 0.84 },
          category: { type: "choice", choice: "bug", probabilities: { bug: 0.85, feature: 0.15 }, confidence: 0.7 },
          severity: { type: "score", expectedScore: 4.2, probabilities: { "4": 0.8, "5": 0.2 }, confidence: 0.75 },
        },
        usage: { calls: 1, inputTokens: 120, outputTokens: 12, costUsd: 0.0002 },
        seconds: 0.3,
      },
    ],
    summary: { items: 1, ok: 1, failed: 0, skipped: 0 },
    usage: { calls: 1, inputTokens: 120, outputTokens: 12, costUsd: 0.0002 },
    ...overrides,
  };
}

function makeFakeExecutor(opts: {
  onDispatch?: (input: HarnessDispatchInput) => Promise<HarnessDispatchOutput> | HarnessDispatchOutput;
  onEvaluateDecision?: (
    req: DecisionRequest,
    evalOpts?: EvaluateDecisionOptions,
  ) => Promise<DecisionBatchOutcome> | DecisionBatchOutcome;
  omitEvaluateDecision?: boolean;
} = {}): {
  exec: DaemonExecutor;
  dispatches: HarnessDispatchInput[];
  decisionCalls: Array<{ req: DecisionRequest; opts: EvaluateDecisionOptions | undefined }>;
} {
  const dispatches: HarnessDispatchInput[] = [];
  const decisionCalls: Array<{ req: DecisionRequest; opts: EvaluateDecisionOptions | undefined }> = [];

  const exec: DaemonExecutor = {
    async probeLimits(adapter) {
      return {
        adapter,
        healthy: true,
        headroomPct: 100,
        windows: [],
        limitReached: null,
        cooldownUntilMs: null,
        reason: "ok",
        probedAtMs: 1_000,
      };
    },
    async executeHarness(input) {
      dispatches.push(structuredClone(input));
      if (opts.onDispatch) return opts.onDispatch(input);
      return {
        jobId: `job-${dispatches.length}`,
        adapter: input.adapter,
        kind: input.kind ?? "default",
        status: "done",
        summary: `summary:${input.adapter}:${input.prompt}`,
        artifacts: [],
        logPath: "/tmp/fake.log",
        exitCode: 0,
        startedAtMs: 1_000,
        finishedAtMs: 1_100,
      };
    },
    async route(req: RouteRequest): Promise<RouteDecision> {
      const adapter = req.adapter && req.adapter !== "auto" ? req.adapter : "claude";
      return {
        allow: true,
        tier: "prepaid",
        profile: req.profile ?? "default",
        adapter,
        target: { adapter },
        reason: "ok",
        headroomPct: 100,
      };
    },
    async recordCooldown(adapter, reason, durationMs): Promise<CooldownRecord> {
      return { adapter, reason, untilMs: 1_000 + (durationMs ?? 60_000) };
    },
    async recordRouteCommit(_commit: RouteCommit): Promise<void> {},
    async listAdapters() {
      return [];
    },
  };

  if (!opts.omitEvaluateDecision) {
    exec.evaluateDecision = async (req, evalOpts) => {
      decisionCalls.push({ req: structuredClone(req), opts: evalOpts ? { ...evalOpts } : undefined });
      if (opts.onEvaluateDecision) return opts.onEvaluateDecision(req, evalOpts);
      const response = makeDecisionResponse();
      return {
        ok: true,
        dryRun: false,
        response,
        byProvider: [
          {
            provider: response.provider,
            model: response.model,
            items: response.summary.items,
            ok: response.summary.ok,
            failed: response.summary.failed,
            usage: response.usage,
          },
        ],
        skipped: [],
      };
    };
  }

  return { exec, dispatches, decisionCalls };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("DecideStepSpec type surface & pure helpers", () => {
  test("DecideStepSpec is assignable to WorkflowStepSpec and DecideWorkflowStep", () => {
    const spec: DecideStepSpec = {
      kind: "decide",
      key: "triage",
      questions: SAMPLE_QUESTIONS,
      items: [{ id: "item-1", parts: [{ type: "text", text: "Crash on boot" }] }],
      provider: "gemini",
      model: "gemini-2.5-flash",
      allowFallback: true,
      continueOnError: false,
    };
    const asUnion: WorkflowStepSpec = spec;
    const asWorkflowStep: DecideWorkflowStep = spec;
    const allStepTypes: WorkflowStepType[] = ["dispatch", "session_turn", "sleep", "wait_signal", "decide"];
    expect(asUnion.kind).toBe("decide");
    expect(asWorkflowStep.key).toBe("triage");
    expect(allStepTypes).toHaveLength(5);
  });

  test("interpolateDecisionItems interpolates text parts only and never mutates inputs", () => {
    const original: DecisionItem[] = [
      {
        id: "ticket-1",
        parts: [
          { type: "text", text: "Diff: {{steps.build.summary}} | Reviewer: {{signals.approval}} | Keep: {{unknown.key}}" },
          { type: "json", data: { raw: "{{steps.build.summary}}" } },
          { type: "image", source: { kind: "uri", uri: "https://example.com/{{steps.build.summary}}.png" } },
        ],
      },
    ];
    const snapshot = structuredClone(original);
    const out = interpolateDecisionItems(original, {
      steps: { build: { summary: "all green" } },
      signals: { approval: { approvedBy: "alice" } },
    });

    expect(out[0]?.parts[0]).toEqual({
      type: "text",
      text: 'Diff: all green | Reviewer: {"approvedBy":"alice"} | Keep: {{unknown.key}}',
    });
    expect(out[0]?.parts[1]).toEqual(snapshot[0]?.parts[1]);
    expect(out[0]?.parts[2]).toEqual(snapshot[0]?.parts[2]);
    // Input must remain untouched.
    expect(original).toEqual(snapshot);
  });

  test("formatDecisionSummary formats boolean, choice, score, and failed items deterministically", () => {
    const response = makeDecisionResponse({
      results: [
        ...makeDecisionResponse().results,
        { id: "item-2", ok: false, error: "timed out", errorCode: "timeout" },
      ],
    });
    expect(formatDecisionSummary(response)).toBe(
      "item-1: is_urgent=true (p=0.92), category=bug (p=0.85), severity=4.20\nitem-2: failed (timeout: timed out)",
    );
  });
});

describe("RunWorkflow decide step validation", () => {
  test("rejects empty questions, empty items, invalid item/question fields, and bad limits", async () => {
    const { exec } = makeFakeExecutor();
    const handlers = createRunWorkflowHandlers(exec);
    const harness = new FakeWorkflowHarness();

    const invalidInputs: RunWorkflowInput[] = [
      {
        steps: [
          {
            kind: "decide",
            key: "d1",
            questions: [],
            items: [{ id: "i1", parts: [{ type: "text", text: "hi" }] }],
          },
        ],
      },
      {
        steps: [
          {
            kind: "decide",
            key: "d1",
            questions: SAMPLE_QUESTIONS,
            items: [],
          },
        ],
      },
      {
        steps: [
          {
            kind: "decide",
            key: "d1",
            questions: [{ id: " ", type: "boolean", instructions: "ok?" }],
            items: [{ id: "i1", parts: [{ type: "text", text: "hi" }] }],
          },
        ],
      },
      {
        steps: [
          {
            kind: "decide",
            key: "d1",
            questions: SAMPLE_QUESTIONS,
            items: [{ id: "i1", parts: [] }],
          },
        ],
      },
      {
        steps: [
          {
            kind: "decide",
            key: "d1",
            questions: SAMPLE_QUESTIONS,
            items: [{ id: "i1", parts: [{ type: "text", text: "hi" }] }],
            maxCostUsd: 0,
          },
        ],
      },
      {
        steps: [
          {
            kind: "decide",
            key: "d1",
            questions: SAMPLE_QUESTIONS,
            items: [{ id: "i1", parts: [{ type: "text", text: "hi" }] }],
            concurrency: 0,
          },
        ],
      },
    ];

    for (const input of invalidInputs) {
      await expect(handlers.run(harness.createContext(), input)).rejects.toThrow(TerminalError);
    }
  });

  test("rejects malformed parts and question variants from JSON with TerminalError before ctx.run", async () => {
    const { exec, decisionCalls } = makeFakeExecutor();
    const handlers = createRunWorkflowHandlers(exec);

    const validQuestion = { id: "is_urgent", type: "boolean", instructions: "Is it urgent?" };
    const validItem = { id: "i1", parts: [{ type: "text", text: "ok" }] };

    const malformedPayloads: Array<{ label: string; raw: Record<string, unknown> }> = [
      // Malformed parts (previously passed validation and threw TypeError in interpolateDecisionItems)
      {
        label: "parts containing null",
        raw: { steps: [{ kind: "decide", key: "d1", questions: [validQuestion], items: [{ id: "i1", parts: [null] }] }] },
      },
      {
        label: "text part missing text field",
        raw: { steps: [{ kind: "decide", key: "d1", questions: [validQuestion], items: [{ id: "i1", parts: [{ type: "text" }] }] }] },
      },
      {
        label: "text part with non-string text",
        raw: { steps: [{ kind: "decide", key: "d1", questions: [validQuestion], items: [{ id: "i1", parts: [{ type: "text", text: 42 }] }] }] },
      },
      {
        label: "json part with primitive data",
        raw: { steps: [{ kind: "decide", key: "d1", questions: [validQuestion], items: [{ id: "i1", parts: [{ type: "json", data: "not-an-object" }] }] }] },
      },
      {
        label: "json part with array containing non-object",
        raw: { steps: [{ kind: "decide", key: "d1", questions: [validQuestion], items: [{ id: "i1", parts: [{ type: "json", data: [{ ok: true }, 123] }] }] }] },
      },
      {
        label: "unsupported part type",
        raw: { steps: [{ kind: "decide", key: "d1", questions: [validQuestion], items: [{ id: "i1", parts: [{ type: "binary", data: "abc" }] }] }] },
      },
      {
        label: "media part missing source",
        raw: { steps: [{ kind: "decide", key: "d1", questions: [validQuestion], items: [{ id: "i1", parts: [{ type: "image" }] }] }] },
      },
      {
        label: "media part with non-https uri",
        raw: {
          steps: [
            {
              kind: "decide",
              key: "d1",
              questions: [validQuestion],
              items: [{ id: "i1", parts: [{ type: "image", source: { kind: "uri", uri: "file:///etc/passwd" } }] }],
            },
          ],
        },
      },
      {
        label: "media part with YouTube uri",
        raw: {
          steps: [
            {
              kind: "decide",
              key: "d1",
              questions: [validQuestion],
              items: [{ id: "i1", parts: [{ type: "video", source: { kind: "uri", uri: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" } }] }],
            },
          ],
        },
      },
      {
        label: "media part with invalid base64 data",
        raw: {
          steps: [
            {
              kind: "decide",
              key: "d1",
              questions: [validQuestion],
              items: [{ id: "i1", parts: [{ type: "pdf", source: { kind: "data", data: "not base64 ***" } }] }],
            },
          ],
        },
      },
      {
        label: "non-image part with resolution",
        raw: {
          steps: [
            {
              kind: "decide",
              key: "d1",
              questions: [validQuestion],
              items: [{ id: "i1", parts: [{ type: "pdf", source: { kind: "path", path: "doc.pdf" }, resolution: "high" }] }],
            },
          ],
        },
      },
      {
        label: "image part with invalid resolution",
        raw: {
          steps: [
            {
              kind: "decide",
              key: "d1",
              questions: [validQuestion],
              items: [{ id: "i1", parts: [{ type: "image", source: { kind: "path", path: "pic.png" }, resolution: "extreme" }] }],
            },
          ],
        },
      },
      {
        label: "duplicate item id",
        raw: {
          steps: [
            {
              kind: "decide",
              key: "d1",
              questions: [validQuestion],
              items: [validItem, { id: "i1", parts: [{ type: "text", text: "dup" }] }],
            },
          ],
        },
      },
      // Malformed question variants
      {
        label: "null question element",
        raw: { steps: [{ kind: "decide", key: "d1", questions: [null], items: [validItem] }] },
      },
      {
        label: "invalid question id characters",
        raw: { steps: [{ kind: "decide", key: "d1", questions: [{ id: "bad id!", type: "boolean", instructions: "ok?" }], items: [validItem] }] },
      },
      {
        label: "duplicate question id",
        raw: { steps: [{ kind: "decide", key: "d1", questions: [validQuestion, { ...validQuestion }], items: [validItem] }] },
      },
      {
        label: "unknown question type",
        raw: { steps: [{ kind: "decide", key: "d1", questions: [{ id: "q1", type: "freeform", instructions: "describe" }], items: [validItem] }] },
      },
      {
        label: "boolean question with non-string trueDescription",
        raw: {
          steps: [
            {
              kind: "decide",
              key: "d1",
              questions: [{ id: "q1", type: "boolean", instructions: "ok?", trueDescription: 123 }],
              items: [validItem],
            },
          ],
        },
      },
      {
        label: "choice question with fewer than two options",
        raw: {
          steps: [
            {
              kind: "decide",
              key: "d1",
              questions: [{ id: "q1", type: "choice", instructions: "pick", options: [{ label: "only", description: "" }] }],
              items: [validItem],
            },
          ],
        },
      },
      {
        label: "choice question with duplicate option labels",
        raw: {
          steps: [
            {
              kind: "decide",
              key: "d1",
              questions: [
                {
                  id: "q1",
                  type: "choice",
                  instructions: "pick",
                  options: [
                    { label: "bug", description: "a" },
                    { label: "bug", description: "b" },
                  ],
                },
              ],
              items: [validItem],
            },
          ],
        },
      },
      {
        label: "choice question with non-string option description",
        raw: {
          steps: [
            {
              kind: "decide",
              key: "d1",
              questions: [
                {
                  id: "q1",
                  type: "choice",
                  instructions: "pick",
                  options: [
                    { label: "a", description: "ok" },
                    { label: "b", description: null },
                  ],
                },
              ],
              items: [validItem],
            },
          ],
        },
      },
      {
        label: "score question with missing rubric",
        raw: {
          steps: [
            {
              kind: "decide",
              key: "d1",
              questions: [{ id: "q1", type: "score", instructions: "rate" }],
              items: [validItem],
            },
          ],
        },
      },
      {
        label: "non-boolean allowFallback",
        raw: {
          steps: [
            {
              kind: "decide",
              key: "d1",
              questions: [validQuestion],
              items: [validItem],
              allowFallback: "yes",
            },
          ],
        },
      },
    ];

    for (const { label, raw } of malformedPayloads) {
      const harness = new FakeWorkflowHarness();
      const deserialized: RunWorkflowInput = JSON.parse(JSON.stringify(raw));
      try {
        await handlers.run(harness.createContext(), deserialized);
        throw new Error(`expected TerminalError for ${label}`);
      } catch (err) {
        expect(err, label).toBeInstanceOf(TerminalError);
        expect(harness.runLog, label).toHaveLength(0);
      }
    }
    expect(decisionCalls).toHaveLength(0);
  });
});

describe("RunWorkflow decide step execution, interpolation, and replay safety", () => {
  test("executes decide inside ctx.run(step.key), interpolates inputs, and exposes summary + structured output to later steps", async () => {
    const { exec, dispatches, decisionCalls } = makeFakeExecutor({
      onDispatch: async (input) => ({
        jobId: `job-${input.adapter}`,
        adapter: input.adapter,
        kind: "default",
        status: "done",
        summary: input.prompt === "scan repo" ? "found 2 regressions" : `acted on: ${input.prompt}`,
        artifacts: [],
        logPath: "/tmp/fake.log",
        exitCode: 0,
        startedAtMs: 1_000,
        finishedAtMs: 1_050,
      }),
    });

    const handlers = createRunWorkflowHandlers(exec);
    const harness = new FakeWorkflowHarness();
    const ctx = harness.createContext();

    const input: RunWorkflowInput = {
      cwd: "/tmp/work",
      steps: [
        { kind: "dispatch", key: "scan", adapter: "claude", prompt: "scan repo" },
        { kind: "wait_signal", key: "context", signalName: "operator_note" },
        {
          kind: "decide",
          key: "triage",
          provider: "gemini",
          model: "gemini-2.5-flash",
          allowFallback: true,
          maxCostUsd: 0.5,
          concurrency: 2,
          questions: SAMPLE_QUESTIONS,
          items: [
            {
              id: "item-1",
              parts: [
                {
                  type: "text",
                  text: "Scan: {{steps.scan.summary}} | Note: {{signals.operator_note}}",
                },
              ],
            },
          ],
        },
        {
          kind: "dispatch",
          key: "followup",
          adapter: "codex",
          prompt: "Triage verdict:\n{{steps.triage.summary}}",
        },
      ],
    };

    const runPromise = handlers.run(ctx, input);
    await new Promise((r) => setTimeout(r, 0));
    await handlers.signal(ctx, { name: "operator_note", payload: "prod impacted" });

    const final = await runPromise;
    expect(final.status).toBe("done");
    expect(final.completedSteps).toEqual(["scan", "context", "triage", "followup"]);

    // Verified journaled under ctx.run(step.key, ...).
    expect(harness.runLog).toContain("triage");
    expect(harness.journal.has("triage")).toBe(true);

    // Verified options & interpolated text input forwarded to evaluateDecision.
    expect(decisionCalls).toHaveLength(1);
    expect(decisionCalls[0]?.req.items[0]?.parts[0]).toEqual({
      type: "text",
      text: "Scan: found 2 regressions | Note: prod impacted",
    });
    expect(decisionCalls[0]?.req.provider).toBe("gemini");
    expect(decisionCalls[0]?.req.model).toBe("gemini-2.5-flash");
    expect(decisionCalls[0]?.req.maxCostUsd).toBe(0.5);
    expect(decisionCalls[0]?.req.concurrency).toBe(2);
    expect(decisionCalls[0]?.req.dryRun).toBe(false);
    expect(decisionCalls[0]?.opts).toEqual({
      cwd: "/tmp/work",
      fallback: true,
      concurrency: 2,
    });
    expect(decisionCalls[0]?.opts?.provider).toBeUndefined();

    // Verified structured decision output and formatted summary in status.outputs.
    const triageOut = final.outputs["triage"];
    expect(triageOut?.kind).toBe("decide");
    expect(triageOut?.status).toBe("done");
    expect(triageOut?.summary).toBe("item-1: is_urgent=true (p=0.92), category=bug (p=0.85), severity=4.20");
    expect(triageOut?.decision?.provider).toBe("gemini-decisions");
    expect(triageOut?.decision?.results[0]?.ok).toBe(true);

    // Verified downstream dispatch step received {{steps.triage.summary}}.
    expect(dispatches[1]?.prompt).toBe(
      "Triage verdict:\nitem-1: is_urgent=true (p=0.92), category=bug (p=0.85), severity=4.20",
    );
  });

  test("memoizes decide step across Restate replay so decision APIs are never re-billed", async () => {
    let secondStepAttempts = 0;
    const { exec, decisionCalls } = makeFakeExecutor({
      onDispatch: async (input) => {
        secondStepAttempts += 1;
        if (secondStepAttempts === 1) {
          // Simulate a transient crash after the decide step already completed.
          throw new Error("transient worker restart");
        }
        return {
          jobId: "job-2",
          adapter: input.adapter,
          kind: "default",
          status: "done",
          summary: `recovered: ${input.prompt}`,
          artifacts: [],
          logPath: "/tmp/fake.log",
          exitCode: 0,
          startedAtMs: 1_000,
          finishedAtMs: 1_010,
        };
      },
    });

    const handlers = createRunWorkflowHandlers(exec);
    const harness = new FakeWorkflowHarness();
    const input: RunWorkflowInput = {
      steps: [
        {
          kind: "decide",
          key: "classify",
          questions: SAMPLE_QUESTIONS,
          items: [{ id: "item-1", parts: [{ type: "text", text: "payload" }] }],
        },
        {
          kind: "dispatch",
          key: "act",
          adapter: "claude",
          prompt: "Result={{steps.classify.summary}}",
        },
      ],
    };

    // First attempt: decide succeeds (journaled under "classify"), then "act" crashes.
    await expect(handlers.run(harness.createContext(), input)).rejects.toThrow("transient worker restart");
    expect(decisionCalls).toHaveLength(1);

    // Replay: Restate replays from step 0 using the same journal.
    const final = await handlers.run(harness.createContext(), input);
    expect(final.status).toBe("done");
    // Critical invariant: evaluateDecision was NOT called again on replay.
    expect(decisionCalls).toHaveLength(1);
    expect(final.outputs["classify"]?.decision?.provider).toBe("gemini-decisions");
    expect(final.outputs["act"]?.summary).toBe(
      "recovered: Result=item-1: is_urgent=true (p=0.92), category=bug (p=0.85), severity=4.20",
    );
  });
});

describe("RunWorkflow decide step failure handling & continueOnError", () => {
  test("stops workflow on refused decision batch by default, and continues when continueOnError is true", async () => {
    const { exec, dispatches } = makeFakeExecutor({
      onEvaluateDecision: async () => ({
        ok: false,
        code: "budget_refused",
        error: "daily cap reached",
        skipped: [],
      }),
    });
    const handlers = createRunWorkflowHandlers(exec);

    // Default: stop on failure
    const h1 = new FakeWorkflowHarness();
    const stopped = await handlers.run(h1.createContext(), {
      steps: [
        {
          kind: "decide",
          key: "gate",
          questions: SAMPLE_QUESTIONS,
          items: [{ id: "item-1", parts: [{ type: "text", text: "check" }] }],
        },
        { kind: "dispatch", key: "after", adapter: "claude", prompt: "should not run" },
      ],
    });
    expect(stopped.status).toBe("failed");
    expect(stopped.currentStep).toBe("gate");
    expect(stopped.error).toBe("budget_refused: daily cap reached");
    expect(stopped.outputs["gate"]?.status).toBe("failed");
    expect(stopped.outputs["after"]).toBeUndefined();
    expect(dispatches).toHaveLength(0);

    // With continueOnError: true
    const h2 = new FakeWorkflowHarness();
    const continued = await handlers.run(h2.createContext(), {
      steps: [
        {
          kind: "decide",
          key: "gate",
          continueOnError: true,
          questions: SAMPLE_QUESTIONS,
          items: [{ id: "item-1", parts: [{ type: "text", text: "check" }] }],
        },
        { kind: "dispatch", key: "after", adapter: "claude", prompt: "prev={{steps.gate.summary}}" },
      ],
    });
    expect(continued.status).toBe("done");
    expect(continued.completedSteps).toEqual(["gate", "after"]);
    expect(continued.outputs["gate"]?.status).toBe("failed");
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]?.prompt).toBe("prev=budget_refused: daily cap reached");
  });

  test("marks step failed when all decision items fail, while keeping structured decision output", async () => {
    const failedResponse = makeDecisionResponse({
      results: [{ id: "item-1", ok: false, error: "provider timeout", errorCode: "timeout" }],
      summary: { items: 1, ok: 0, failed: 1, skipped: 0 },
    });
    const { exec } = makeFakeExecutor({
      onEvaluateDecision: async () => ({
        ok: true,
        dryRun: false,
        response: failedResponse,
        byProvider: [
          {
            provider: failedResponse.provider,
            model: failedResponse.model,
            items: 1,
            ok: 0,
            failed: 1,
            usage: failedResponse.usage,
          },
        ],
        skipped: [],
      }),
    });
    const handlers = createRunWorkflowHandlers(exec);
    const harness = new FakeWorkflowHarness();

    const final = await handlers.run(harness.createContext(), {
      steps: [
        {
          kind: "decide",
          key: "triage",
          questions: SAMPLE_QUESTIONS,
          items: [{ id: "item-1", parts: [{ type: "text", text: "x" }] }],
        },
      ],
    });

    expect(final.status).toBe("failed");
    expect(final.error).toBe("timeout: provider timeout");
    expect(final.outputs["triage"]?.decision).toEqual(failedResponse);
  });

  test("fails cleanly when executor omits evaluateDecision or throws DaemonExecutorError", async () => {
    const { exec: noDecideExec } = makeFakeExecutor({ omitEvaluateDecision: true });
    const h1 = new FakeWorkflowHarness();
    const r1 = await createRunWorkflowHandlers(noDecideExec).run(h1.createContext(), {
      steps: [
        {
          kind: "decide",
          key: "d1",
          questions: SAMPLE_QUESTIONS,
          items: [{ id: "item-1", parts: [{ type: "text", text: "x" }] }],
        },
      ],
    });
    expect(r1.status).toBe("failed");
    expect(r1.error).toContain("evaluateDecision");

    const { exec: errExec } = makeFakeExecutor({
      onEvaluateDecision: async () => {
        throw new DaemonExecutorError("dispatch_failed", "bad decision config");
      },
    });
    const h2 = new FakeWorkflowHarness();
    const r2 = await createRunWorkflowHandlers(errExec).run(h2.createContext(), {
      steps: [
        {
          kind: "decide",
          key: "d1",
          questions: SAMPLE_QUESTIONS,
          items: [{ id: "item-1", parts: [{ type: "text", text: "x" }] }],
        },
      ],
    });
    expect(r2.status).toBe("failed");
    expect(r2.error).toBe("bad decision config");
  });

  test("partial failure (1 ok, 1 failed) fails step and blocks downstream steps unless continueOnError is true", async () => {
    const partialResponse = makeDecisionResponse({
      results: [
        makeDecisionResponse().results[0]!,
        { id: "item-2", ok: false, error: "upstream 503", errorCode: "transient" },
      ],
      summary: { items: 2, ok: 1, failed: 1, skipped: 0 },
    });

    const { exec, dispatches } = makeFakeExecutor({
      onEvaluateDecision: async () => ({
        ok: true,
        dryRun: false,
        response: partialResponse,
        byProvider: [
          {
            provider: partialResponse.provider,
            model: partialResponse.model,
            items: 2,
            ok: 1,
            failed: 1,
            usage: partialResponse.usage,
          },
        ],
        skipped: [],
      }),
    });
    const handlers = createRunWorkflowHandlers(exec);

    // Default (continueOnError omitted / false): fail workflow, preserve partial decision output, block downstream step.
    const h1 = new FakeWorkflowHarness();
    const stopped = await handlers.run(h1.createContext(), {
      steps: [
        {
          kind: "decide",
          key: "triage",
          questions: SAMPLE_QUESTIONS,
          items: [
            { id: "item-1", parts: [{ type: "text", text: "first" }] },
            { id: "item-2", parts: [{ type: "text", text: "second" }] },
          ],
        },
        { kind: "dispatch", key: "after", adapter: "claude", prompt: "Verdict:\n{{steps.triage.summary}}" },
      ],
    });
    expect(stopped.status).toBe("failed");
    expect(stopped.currentStep).toBe("triage");
    expect(stopped.error).toContain("partially failed (1/2 ok, 1 failed, 0 skipped)");
    expect(stopped.error).toContain("transient: upstream 503");
    expect(stopped.outputs["triage"]?.status).toBe("failed");
    expect(stopped.outputs["triage"]?.decision).toEqual(partialResponse);
    expect(stopped.outputs["after"]).toBeUndefined();
    expect(dispatches).toHaveLength(0);

    // With continueOnError: true: step stays marked failed with partial output, downstream step executes.
    const h2 = new FakeWorkflowHarness();
    const continued = await handlers.run(h2.createContext(), {
      steps: [
        {
          kind: "decide",
          key: "triage",
          continueOnError: true,
          questions: SAMPLE_QUESTIONS,
          items: [
            { id: "item-1", parts: [{ type: "text", text: "first" }] },
            { id: "item-2", parts: [{ type: "text", text: "second" }] },
          ],
        },
        { kind: "dispatch", key: "after", adapter: "claude", prompt: "Verdict:\n{{steps.triage.summary}}" },
      ],
    });
    expect(continued.status).toBe("done");
    expect(continued.completedSteps).toEqual(["triage", "after"]);
    expect(continued.outputs["triage"]?.status).toBe("failed");
    expect(continued.outputs["triage"]?.decision).toEqual(partialResponse);
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]?.prompt).toContain("item-1: is_urgent=true");
    expect(dispatches[0]?.prompt).toContain("item-2: failed (transient: upstream 503)");
  });

  test("batch stopped by cost limit (1 ok, 2 skipped) fails step and blocks downstream steps unless continueOnError is true", async () => {
    const budgetStoppedResponse = makeDecisionResponse({
      results: [
        makeDecisionResponse().results[0]!,
        { id: "item-2", ok: false, error: "skipped: the batch's budget cap was reached", skipped: true },
        { id: "item-3", ok: false, error: "skipped: the batch's budget cap was reached", skipped: true },
      ],
      summary: { items: 3, ok: 1, failed: 0, skipped: 2, stopped: "budget" },
    });

    const { exec, dispatches } = makeFakeExecutor({
      onEvaluateDecision: async () => ({
        ok: true,
        dryRun: false,
        response: budgetStoppedResponse,
        byProvider: [
          {
            provider: budgetStoppedResponse.provider,
            model: budgetStoppedResponse.model,
            items: 1,
            ok: 1,
            failed: 0,
            usage: budgetStoppedResponse.usage,
          },
        ],
        skipped: [],
      }),
    });
    const handlers = createRunWorkflowHandlers(exec);

    // Default (continueOnError false): fail workflow and do not run downstream step on incomplete batch.
    const h1 = new FakeWorkflowHarness();
    const stopped = await handlers.run(h1.createContext(), {
      steps: [
        {
          kind: "decide",
          key: "triage",
          continueOnError: false,
          maxCostUsd: 0.01,
          questions: SAMPLE_QUESTIONS,
          items: [
            { id: "item-1", parts: [{ type: "text", text: "a" }] },
            { id: "item-2", parts: [{ type: "text", text: "b" }] },
            { id: "item-3", parts: [{ type: "text", text: "c" }] },
          ],
        },
        { kind: "dispatch", key: "after", adapter: "claude", prompt: "Followup: {{steps.triage.summary}}" },
      ],
    });
    expect(stopped.status).toBe("failed");
    expect(stopped.currentStep).toBe("triage");
    expect(stopped.error).toBe("decision batch stopped (budget): 1/3 ok, 0 failed, 2 skipped");
    expect(stopped.outputs["triage"]?.status).toBe("failed");
    expect(stopped.outputs["triage"]?.decision).toEqual(budgetStoppedResponse);
    expect(stopped.outputs["after"]).toBeUndefined();
    expect(dispatches).toHaveLength(0);

    // With continueOnError: true: workflow continues with partial decision preserved.
    const h2 = new FakeWorkflowHarness();
    const continued = await handlers.run(h2.createContext(), {
      steps: [
        {
          kind: "decide",
          key: "triage",
          continueOnError: true,
          maxCostUsd: 0.01,
          questions: SAMPLE_QUESTIONS,
          items: [
            { id: "item-1", parts: [{ type: "text", text: "a" }] },
            { id: "item-2", parts: [{ type: "text", text: "b" }] },
            { id: "item-3", parts: [{ type: "text", text: "c" }] },
          ],
        },
        { kind: "dispatch", key: "after", adapter: "claude", prompt: "Followup:\n{{steps.triage.summary}}" },
      ],
    });
    expect(continued.status).toBe("done");
    expect(continued.completedSteps).toEqual(["triage", "after"]);
    expect(continued.outputs["triage"]?.status).toBe("failed");
    expect(continued.outputs["triage"]?.decision?.summary.stopped).toBe("budget");
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]?.prompt).toContain("item-2: failed (skipped: the batch's budget cap was reached)");
  });
});

describe("createRuntimeExecutor.evaluateDecision wiring", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const d = dirs.pop();
      if (d) rmSync(d, { recursive: true, force: true });
    }
  });

  test("wires evaluateDecision to runDecisionBatch using Runtime ledger/budget/cooldown paths and clock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sdd-decide-exec-"));
    dirs.push(dir);
    const ledgerPath = join(dir, "ledger.jsonl");
    const budgetPath = join(dir, "budget.json");
    const cooldownPath = join(dir, "cooldowns.json");
    writeFileSync(
      budgetPath,
      JSON.stringify({
        "gemini-decisions": { dailyUsd: 10, monthlyUsd: 100 },
      }),
    );

    const fakeProvider: DecisionProvider = {
      name: "gemini-decisions",
      defaultModel: "gemini-2.5-flash",
      models: ["gemini-2.5-flash"],
      modalities: { json: true, image: true },
      pricing: { "gemini-2.5-flash": { inputPerMTokUsd: 0.15, outputPerMTokUsd: 0.6 } },
      supportsCaching: false,
      maxQuestionsPerRequest: 20,
      isConfigured: () => true,
      async evaluateItem({ item }) {
        return {
          id: item.id,
          ok: true,
          answers: {
            is_urgent: { type: "boolean", probability: 0.9, answer: true, confidence: 0.8 },
          },
          usage: { calls: 1, inputTokens: 100, outputTokens: 10, costUsd: 0.0001 },
          seconds: 0.05,
        };
      },
    };

    const rt = createRuntime({
      ledgerPath,
      budgetPath,
      cooldownPath,
    });
    const exec = createRuntimeExecutor(rt, { now: () => 1_700_000_000_000 });
    expect(typeof exec.evaluateDecision).toBe("function");

    const req: DecisionRequest = {
      provider: "gemini",
      questions: [{ id: "is_urgent", type: "boolean", instructions: "Urgent?" }],
      items: [{ id: "item-1", parts: [{ type: "text", text: "Production DB down" }] }],
      maxCostUsd: 1.0,
      dryRun: false,
      concurrency: 1,
    };

    const outcome = await exec.evaluateDecision!(req, {
      cwd: dir,
      providers: [fakeProvider],
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok || outcome.dryRun) throw new Error("expected live decision response");
    expect(outcome.response.provider).toBe("gemini-decisions");
    expect(outcome.response.summary).toEqual({ items: 1, ok: 1, failed: 0, skipped: 0 });
    expect(outcome.response.results[0]?.ok).toBe(true);

    // Ledger line was appended to rt.ledgerPath.
    const ledgerRaw = readFileSync(ledgerPath, "utf8").trim();
    expect(ledgerRaw.length).toBeGreaterThan(0);
    const ledgerEntry = JSON.parse(ledgerRaw);
    expect(ledgerEntry.adapter).toBe("gemini-decisions");
    expect(ledgerEntry.kind).toBe("decision");
  });

  test("marks workflow failed when real runDecisionBatch stops mid-batch on maxCostUsd", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sdd-decide-budget-"));
    dirs.push(dir);
    const ledgerPath = join(dir, "ledger.jsonl");
    const budgetPath = join(dir, "budget.json");
    const cooldownPath = join(dir, "cooldowns.json");
    writeFileSync(
      budgetPath,
      JSON.stringify({
        "gemini-decisions": { dailyUsd: 10, monthlyUsd: 100 },
      }),
    );

    const fakeProvider: DecisionProvider = {
      name: "gemini-decisions",
      defaultModel: "gemini-2.5-flash",
      models: ["gemini-2.5-flash"],
      modalities: { json: true, image: true },
      pricing: { "gemini-2.5-flash": { inputPerMTokUsd: 0.15, outputPerMTokUsd: 0.6 } },
      supportsCaching: false,
      maxQuestionsPerRequest: 20,
      isConfigured: () => true,
      async evaluateItem({ item }) {
        // First item consumes the full 0.05 USD per-job cap so item-2 must be skipped.
        return {
          id: item.id,
          ok: true,
          answers: {
            is_urgent: { type: "boolean", probability: 0.9, answer: true, confidence: 0.8 },
          },
          usage: { calls: 1, inputTokens: 100, outputTokens: 10, costUsd: 0.05 },
          seconds: 0.05,
        };
      },
    };

    const rt = createRuntime({ ledgerPath, budgetPath, cooldownPath });
    const runtimeExec = createRuntimeExecutor(rt, { now: () => 1_700_000_000_000 });
    const dispatches: HarnessDispatchInput[] = [];
    const exec: DaemonExecutor = {
      ...runtimeExec,
      executeHarness: async (input) => {
        dispatches.push(input);
        return {
          jobId: "job-1",
          adapter: input.adapter,
          kind: "default",
          status: "done",
          summary: "ran",
          artifacts: [],
          logPath: "/tmp/fake.log",
          exitCode: 0,
          startedAtMs: 1_000,
          finishedAtMs: 1_010,
        };
      },
      evaluateDecision: (req, evalOpts) =>
        runtimeExec.evaluateDecision!(req, {
          ...evalOpts,
          providers: [fakeProvider],
        }),
    };

    const handlers = createRunWorkflowHandlers(exec);
    const harness = new FakeWorkflowHarness();
    const final = await handlers.run(harness.createContext(), {
      cwd: dir,
      steps: [
        {
          kind: "decide",
          key: "triage",
          provider: "gemini",
          maxCostUsd: 0.05,
          concurrency: 1,
          questions: [{ id: "is_urgent", type: "boolean", instructions: "Urgent?" }],
          items: [
            { id: "item-1", parts: [{ type: "text", text: "first item" }] },
            { id: "item-2", parts: [{ type: "text", text: "second item" }] },
          ],
        },
        { kind: "dispatch", key: "after", adapter: "claude", prompt: "should not run" },
      ],
    });

    expect(final.status).toBe("failed");
    expect(final.currentStep).toBe("triage");
    expect(final.error).toBe("decision batch stopped (budget): 1/2 ok, 0 failed, 1 skipped");
    expect(final.outputs["triage"]?.status).toBe("failed");
    expect(final.outputs["triage"]?.decision?.summary).toEqual({
      items: 2,
      ok: 1,
      failed: 0,
      skipped: 1,
      stopped: "budget",
    });
    expect(final.outputs["after"]).toBeUndefined();
    expect(dispatches).toHaveLength(0);
  });
});

describe("RunWorkflow decide step media path barricade, cwd validation, and retry safety", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const d = dirs.pop();
      if (d) rmSync(d, { recursive: true, force: true });
    }
  });

  test("blocks path traversal, sensitive paths (.ssh), and symlink escapes inside ctx.run with zero provider calls", async () => {
    const root = mkdtempSync(join(tmpdir(), "sdd-decide-barricade-"));
    dirs.push(root);
    const workdir = join(root, "work");
    const outsideDir = join(root, "outside");
    mkdirSync(workdir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const outsideFile = join(outsideDir, "secret.png");
    writeFileSync(outsideFile, "secret-image");

    const escapeLink = join(workdir, "escape.png");
    symlinkSync(outsideFile, escapeLink);

    const validFile = join(workdir, "ok.png");
    writeFileSync(validFile, "png-bytes");

    const { exec, decisionCalls } = makeFakeExecutor();
    const handlers = createRunWorkflowHandlers(exec);

    const blockedCases: Array<{ label: string; cwd: string; path: string }> = [
      { label: "path traversal", cwd: workdir, path: "../outside/secret.png" },
      { label: "sensitive .ssh path", cwd: homedir(), path: join(homedir(), ".ssh", "id_rsa") },
      { label: "symlink escape outside cwd", cwd: workdir, path: "escape.png" },
    ];

    for (const { label, cwd, path } of blockedCases) {
      const harness = new FakeWorkflowHarness();
      const result = await handlers.run(harness.createContext(), {
        cwd,
        steps: [
          {
            kind: "decide",
            key: "barricade",
            questions: SAMPLE_QUESTIONS,
            items: [
              {
                id: "item-1",
                parts: [{ type: "image", source: { kind: "path", path } }],
              },
            ],
          },
        ],
      });
      expect(result.status, label).toBe("failed");
      expect(result.outputs["barricade"]?.status, label).toBe("failed");
      expect(harness.runLog, label).toEqual(["barricade"]);
      const journaled = harness.journal.get("barricade");
      expect(journaled?.ok, label).toBe(false);
      if (journaled && !journaled.ok) {
        expect(journaled.error, label).toBeInstanceOf(TerminalError);
        expect((journaled.error as TerminalError).code, label).toBe(400);
      }
    }
    expect(decisionCalls).toHaveLength(0);

    // Valid contained media path passes barricade and is resolved to canonical realpath.
    const okHarness = new FakeWorkflowHarness();
    const okResult = await handlers.run(okHarness.createContext(), {
      cwd: workdir,
      steps: [
        {
          kind: "decide",
          key: "allowed",
          questions: SAMPLE_QUESTIONS,
          items: [
            {
              id: "item-1",
              parts: [{ type: "image", source: { kind: "path", path: "ok.png" } }],
            },
          ],
        },
      ],
    });
    expect(okResult.status).toBe("done");
    expect(decisionCalls).toHaveLength(1);
    const resolvedPart = decisionCalls[0]?.req.items[0]?.parts[0];
    expect(resolvedPart).toEqual({
      type: "image",
      source: { kind: "path", path: realpathSync(validFile) },
      mimeType: "image/png",
    });
  });

  test("rejects numeric or malformed top-level input.cwd and step.cwd with TerminalError and zero provider calls", async () => {
    const { exec, decisionCalls } = makeFakeExecutor();
    const handlers = createRunWorkflowHandlers(exec);

    const malformedCwdPayloads: Array<{ label: string; raw: Record<string, unknown> }> = [
      {
        label: "numeric top-level input.cwd",
        raw: {
          cwd: 12345,
          steps: [
            {
              kind: "decide",
              key: "d1",
              questions: SAMPLE_QUESTIONS,
              items: [{ id: "i1", parts: [{ type: "text", text: "hi" }] }],
            },
          ],
        },
      },
      {
        label: "empty string top-level input.cwd",
        raw: {
          cwd: "   ",
          steps: [
            {
              kind: "decide",
              key: "d1",
              questions: SAMPLE_QUESTIONS,
              items: [{ id: "i1", parts: [{ type: "text", text: "hi" }] }],
            },
          ],
        },
      },
      {
        label: "numeric step.cwd",
        raw: {
          steps: [
            {
              kind: "decide",
              key: "d1",
              cwd: 99,
              questions: SAMPLE_QUESTIONS,
              items: [{ id: "i1", parts: [{ type: "text", text: "hi" }] }],
            },
          ],
        },
      },
    ];

    for (const { label, raw } of malformedCwdPayloads) {
      const harness = new FakeWorkflowHarness();
      const deserialized: RunWorkflowInput = JSON.parse(JSON.stringify(raw));
      try {
        await handlers.run(harness.createContext(), deserialized);
        throw new Error(`expected TerminalError for ${label}`);
      } catch (err) {
        expect(err, label).toBeInstanceOf(TerminalError);
        expect((err as TerminalError).code, label).toBe(400);
        expect(harness.runLog, label).toHaveLength(0);
      }
    }
    expect(decisionCalls).toHaveLength(0);
  });

  test("converts unexpected errors in evaluateDecision to TerminalError so Restate never retries and re-bills", async () => {
    let calls = 0;
    const { exec, dispatches } = makeFakeExecutor({
      onEvaluateDecision: async () => {
        calls += 1;
        throw new TypeError("unexpected provider crash after billing");
      },
    });
    const handlers = createRunWorkflowHandlers(exec);

    // Without continueOnError: journaled as TerminalError(500), workflow fails cleanly, replay does not re-call.
    const h1 = new FakeWorkflowHarness();
    const input: RunWorkflowInput = {
      steps: [
        {
          kind: "decide",
          key: "classify",
          questions: SAMPLE_QUESTIONS,
          items: [{ id: "item-1", parts: [{ type: "text", text: "payload" }] }],
        },
        { kind: "dispatch", key: "after", adapter: "claude", prompt: "should not run" },
      ],
    };
    const r1 = await handlers.run(h1.createContext(), input);
    expect(r1.status).toBe("failed");
    expect(r1.error).toBe("unexpected provider crash after billing");
    expect(calls).toBe(1);
    const journaled = h1.journal.get("classify");
    expect(journaled?.ok).toBe(false);
    if (journaled && !journaled.ok) {
      expect(journaled.error).toBeInstanceOf(TerminalError);
      expect((journaled.error as TerminalError).code).toBe(500);
    }

    // Replaying the same workflow context uses the journaled TerminalError and does NOT re-call evaluateDecision.
    const r1Replay = await handlers.run(h1.createContext(), input);
    expect(r1Replay.status).toBe("failed");
    expect(calls).toBe(1);
    expect(dispatches).toHaveLength(0);

    // With continueOnError: true, records failed step output and continues without retrying evaluateDecision.
    const h2 = new FakeWorkflowHarness();
    const r2 = await handlers.run(h2.createContext(), {
      steps: [
        {
          kind: "decide",
          key: "classify",
          continueOnError: true,
          questions: SAMPLE_QUESTIONS,
          items: [{ id: "item-1", parts: [{ type: "text", text: "payload" }] }],
        },
        { kind: "dispatch", key: "after", adapter: "claude", prompt: "err={{steps.classify.summary}}" },
      ],
    });
    expect(r2.status).toBe("done");
    expect(r2.outputs["classify"]?.status).toBe("failed");
    expect(r2.outputs["classify"]?.error).toBe("unexpected provider crash after billing");
    expect(calls).toBe(2);
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]?.prompt).toBe("err=unexpected provider crash after billing");
  });

  test("maps DaemonExecutorError codes to accurate HTTP status codes in journaled TerminalError", async () => {
    const cases: Array<{ code: ConstructorParameters<typeof DaemonExecutorError>[0]; expectedStatus: number }> = [
      { code: "unknown_adapter", expectedStatus: 400 },
      { code: "unknown_kind", expectedStatus: 400 },
      { code: "unsupported_session", expectedStatus: 422 },
      { code: "unsupported_read_only", expectedStatus: 422 },
      { code: "unsupported_effort", expectedStatus: 422 },
      { code: "dispatch_failed", expectedStatus: 500 },
    ];

    for (const { code, expectedStatus } of cases) {
      const { exec } = makeFakeExecutor({
        onEvaluateDecision: async () => {
          throw new DaemonExecutorError(code, `failed with ${code}`);
        },
      });
      const harness = new FakeWorkflowHarness();
      const result = await createRunWorkflowHandlers(exec).run(harness.createContext(), {
        steps: [
          {
            kind: "decide",
            key: "d1",
            questions: SAMPLE_QUESTIONS,
            items: [{ id: "item-1", parts: [{ type: "text", text: "x" }] }],
          },
        ],
      });
      expect(result.status, code).toBe("failed");
      expect(result.error, code).toBe(`failed with ${code}`);
      const journaled = harness.journal.get("d1");
      expect(journaled?.ok, code).toBe(false);
      if (journaled && !journaled.ok) {
        expect(journaled.error, code).toBeInstanceOf(TerminalError);
        expect((journaled.error as TerminalError).code, code).toBe(expectedStatus);
      }
    }
  });
});

test("decision admission uses remaining workflow dollars and settles response usage once", async () => {
  const { exec, decisionCalls } = makeFakeExecutor();
  const step: DecideWorkflowStep = {
    key: "first", kind: "decide", questions: SAMPLE_QUESTIONS, maxCostUsd: 0.5,
    items: [{ id: "one", parts: [{ type: "text", text: "sample" }] }],
  };
  const result = await createRunWorkflowHandlers(exec).run(new FakeWorkflowHarness().createContext(), {
    cwd: "/tmp", maxTotalCostUsd: 0.5, steps: [step, { ...step, key: "second" }],
  });
  expect(result.totalCostUsd).toBe(0.0002);
  expect(result.error).toContain("maxTotalCostUsd");
  expect(decisionCalls).toHaveLength(1);
});
