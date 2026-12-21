/**
 * session + workflow MCP tools — the daemon-backed tools.
 *
 * Every test injects `Runtime.daemon` (health probe + client), so nothing here
 * talks to a live daemon. Healthy-daemon tests hand in recording fakes of the
 * Session / RunWorkflow ports; stopped-daemon session turns run for real
 * through a fixture adapter on a throwaway JobStore, proving the standalone
 * path passes `stateful: true` and then `resumeSessionId` to the harness.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonHealth } from "../src/daemon/client.ts";
import type { DaemonExecutor } from "../src/daemon/executor.ts";
import type { RunWorkflowInput, RunWorkflowSignalInput, RunWorkflowStatus, RunWorkflowStep } from "../src/daemon/run-workflow.ts";
import type { SessionTurnRequest, SessionTurnResult } from "../src/daemon/types.ts";
import { DAEMON_NOT_RUNNING, defaultDaemonAccess, probeDaemon, type DaemonAccess, type DaemonPort } from "../src/tools/daemon-access.ts";
import { createRuntime, type Runtime } from "../src/tools/runtime.ts";
import { createSessionTool, inputShape as sessionShape } from "../src/tools/session.ts";
import type { ToolResult } from "../src/tools/shared.ts";
import { createWorkflowTool, inputShape as workflowShape } from "../src/tools/workflow.ts";
import { z } from "zod";

const BUN = process.execPath;
const tmpDirs: string[] = [];
const runtimes: Runtime[] = [];

function freshDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(async () => {
  for (const rt of runtimes.splice(0)) await rt.jobStore.shutdown();
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// Echoes the session-relevant dispatch opts as JSON; reports a vendor session id
// (the resumed one, or a fresh "vendor-1") the way a real resumable harness does.
const SESSION_ADAPTER = `
export const name = "sess";
export const binary = "sh";
export const supportsSessions = true;
export function injectContract(prompt) { return prompt; }
export function buildArgs(prompt, opts) {
  const echo = JSON.stringify({ prompt, stateful: opts.stateful ?? null, resumeSessionId: opts.resumeSessionId ?? null, sessionId: opts.sessionId ?? null });
  return [${JSON.stringify(BUN)}, "-e", "process.stdout.write(process.argv[1])", echo];
}
export function parseResult(stdout, stderr, exitCode) {
  let echo;
  try { echo = JSON.parse(stdout); } catch { return { status: "failed", summary: "no echo", artifacts: [], raw: stdout }; }
  return { status: exitCode === 0 ? "done" : "failed", summary: stdout, artifacts: [], raw: stdout,
    vendorSessionId: echo.resumeSessionId ?? "vendor-1" };
}
`;

const STATELESS_ADAPTER = `
export const name = "plain";
export const binary = "sh";
export function injectContract(prompt) { return prompt; }
export function buildArgs(prompt, opts) { return [${JSON.stringify(BUN)}, "-e", "process.stdout.write('ok')"]; }
export function parseResult(stdout) { return { status: "done", summary: stdout, artifacts: [], raw: stdout }; }
`;

function adaptersDir(): string {
  const dir = freshDir("sdd-durable-adapters-");
  writeFileSync(join(dir, "sess.ts"), SESSION_ADAPTER, "utf8");
  writeFileSync(join(dir, "plain.ts"), STATELESS_ADAPTER, "utf8");
  return dir;
}

const DOWN: DaemonHealth = { healthy: false, worker: false, restate: false };
const UP: DaemonHealth = { healthy: true, worker: true, restate: true };

interface Calls {
  probes: number;
  clients: number;
  sessionIds: string[];
  turns: SessionTurnRequest[];
  getState: number;
  forks: { targetSessionId?: string }[];
  closes: number;
  runIds: string[];
  submits: RunWorkflowInput[];
  statuses: number;
  signals: RunWorkflowSignalInput[];
}

function newCalls(): Calls {
  return { probes: 0, clients: 0, sessionIds: [], turns: [], getState: 0, forks: [], closes: 0, runIds: [], submits: [], statuses: 0, signals: [] };
}

const RUN_STATUS: RunWorkflowStatus = {
  status: "waiting_signal",
  currentStep: "approve",
  totalCostUsd: 0,
  completedSteps: ["build"],
  waitingFor: "signal:approve",
  outputs: {},
  error: null,
};

function turnResult(sessionId: string, req: SessionTurnRequest): SessionTurnResult {
  return {
    sessionId,
    turn: { index: 1, adapter: "claude", prompt: req.prompt, status: "done", summary: "durable done", jobId: "j1", startedAtMs: 1, finishedAtMs: 2 },
    handoff: false,
    quotaShifts: [],
    quotaWaitedMs: 0,
  };
}

function fakeDaemon(health: DaemonHealth, calls: Calls, opts: { throwOn?: "turn" | "submit"; probeThrows?: string } = {}): DaemonAccess {
  const port: DaemonPort = {
    session: (sessionId) => {
      calls.sessionIds.push(sessionId);
      return {
        turn: async (req) => {
          calls.turns.push(req);
          if (opts.throwOn === "turn") throw new Error("ingress 500");
          return turnResult(sessionId, req);
        },
        getState: async () => {
          calls.getState++;
          return sessionId === "missing"
            ? null
            : { sessionId, status: "active", currentAdapter: "claude", turns: [], createdAtMs: 1, updatedAtMs: 2 };
        },
        fork: async (req) => {
          calls.forks.push(req);
          return { ...(req.targetSessionId !== undefined ? { targetSessionId: req.targetSessionId } : {}), turns: [], adapter: "claude" };
        },
        close: async () => {
          calls.closes++;
        },
      };
    },
    runWorkflow: (runId) => {
      calls.runIds.push(runId);
      return {
        workflowSubmit: async (input) => {
          calls.submits.push(input);
          if (opts.throwOn === "submit") throw new Error("ingress 503");
          return { invocationId: "inv_1" };
        },
        status: async () => {
          calls.statuses++;
          return RUN_STATUS;
        },
        signal: async (s) => {
          calls.signals.push(s);
          return { ok: true, name: s.name };
        },
      };
    },
  };
  return {
    probe: async () => {
      calls.probes++;
      if (opts.probeThrows !== undefined) throw new RangeError(opts.probeThrows);
      return health;
    },
    client: () => {
      calls.clients++;
      return port;
    },
  };
}

function newRuntime(daemon: DaemonAccess): Runtime {
  const rt = createRuntime({ adaptersDir: adaptersDir(), jobStoreOptions: { logDir: freshDir("sdd-durable-logs-") }, daemon });
  runtimes.push(rt);
  return rt;
}

function structured(r: ToolResult): Record<string, unknown> {
  return r.structuredContent ?? {};
}

/** The harness echo (JSON) carried in a turn result's summary. */
function echoOf(r: ToolResult): Record<string, unknown> {
  const turn = structured(r).turn;
  if (typeof turn !== "object" || turn === null || !("summary" in turn) || typeof turn.summary !== "string") {
    throw new Error("turn result has no summary");
  }
  const parsed: unknown = JSON.parse(turn.summary);
  if (typeof parsed !== "object" || parsed === null) throw new Error("echo is not an object");
  return { ...parsed };
}

function indexOf(r: ToolResult): number {
  const turn = structured(r).turn;
  if (typeof turn !== "object" || turn === null || !("index" in turn) || typeof turn.index !== "number") throw new Error("no index");
  return turn.index;
}

function text(r: ToolResult): string {
  return r.content.map((c) => c.text).join("\n");
}

const sessionArgs = z.object(sessionShape);
const workflowArgs = z.object(workflowShape);

// ── session: healthy daemon ─────────────────────────────────────────────────

test("session turn routes through the durable Session object with every option, never the JobStore", async () => {
  const calls = newCalls();
  const rt = newRuntime(fakeDaemon(UP, calls));
  const tool = createSessionTool(rt);
  const r = await tool.handler(
    sessionArgs.parse({
      action: "turn", sessionId: "s1", prompt: "hello", adapter: "claude", profile: "code", cwd: "/repo",
      model: "opus", effort: "high", readOnly: true, onQuota: "wait", allowHandoff: true, timeoutMs: 5000,
    }),
  );
  expect(r.isError).toBeUndefined();
  expect(calls.sessionIds).toEqual(["s1"]);
  expect(calls.turns).toEqual([
    { prompt: "hello", adapter: "claude", profile: "code", cwd: "/repo", model: "opus", effort: "high", readOnly: true, onQuota: "wait", allowHandoff: true, timeoutMs: 5000 },
  ]);
  expect(structured(r)).toMatchObject({ mode: "durable", sessionId: "s1", handoff: false, turn: { status: "done", summary: "durable done" } });
  expect(text(r)).toContain("durable done");
  expect(rt.jobStore.list()).toHaveLength(0);
});

test("session turn without sessionId generates one and returns it", async () => {
  const calls = newCalls();
  const tool = createSessionTool(newRuntime(fakeDaemon(UP, calls)), { newId: () => "gen-uuid" });
  const r = await tool.handler(sessionArgs.parse({ action: "turn", prompt: "hi" }));
  expect(calls.sessionIds).toEqual(["gen-uuid"]);
  expect(structured(r).sessionId).toBe("gen-uuid");
});

test("session generated ids default to RFC 4122 uuids", async () => {
  const calls = newCalls();
  const r = await createSessionTool(newRuntime(fakeDaemon(UP, calls))).handler(sessionArgs.parse({ action: "turn", prompt: "hi" }));
  expect(String(structured(r).sessionId)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("session status/fork/close hit the durable handlers", async () => {
  const calls = newCalls();
  const tool = createSessionTool(newRuntime(fakeDaemon(UP, calls)));

  const status = await tool.handler(sessionArgs.parse({ action: "status", sessionId: "s1" }));
  expect(status.isError).toBeUndefined();
  expect(structured(status)).toMatchObject({ mode: "durable", sessionId: "s1", state: { currentAdapter: "claude" } });

  const fork = await tool.handler(sessionArgs.parse({ action: "fork", sessionId: "s1", targetSessionId: "branch" }));
  expect(calls.forks).toEqual([{ targetSessionId: "branch" }]);
  expect(structured(fork)).toMatchObject({ mode: "durable", seed: { targetSessionId: "branch", adapter: "claude" } });

  const close = await tool.handler(sessionArgs.parse({ action: "close", sessionId: "s1" }));
  expect(calls.closes).toBe(1);
  expect(structured(close)).toMatchObject({ mode: "durable", closed: true });
  expect(calls.getState).toBe(1);
});

test("session status of an unknown durable session is an error", async () => {
  const calls = newCalls();
  const r = await createSessionTool(newRuntime(fakeDaemon(UP, calls))).handler(sessionArgs.parse({ action: "status", sessionId: "missing" }));
  expect(r.isError).toBe(true);
  expect(structured(r).code).toBe("unknown_session");
});

test("a failing durable call is an error and is never re-run standalone", async () => {
  const calls = newCalls();
  const executor: DaemonExecutor = {
    executeHarness: async () => {
      throw new Error("standalone must not run");
    },
    route: async () => {
      throw new Error("standalone must not route");
    },
    probeLimits: async () => {
      throw new Error("unexpected");
    },
    recordCooldown: async () => {
      throw new Error("unexpected");
    },
    recordRouteCommit: async () => undefined,
    listAdapters: async () => [],
  };
  const rt = newRuntime(fakeDaemon(UP, calls, { throwOn: "turn" }));
  const r = await createSessionTool(rt, { executor }).handler(sessionArgs.parse({ action: "turn", sessionId: "s1", prompt: "x", adapter: "sess" }));
  expect(r.isError).toBe(true);
  expect(text(r)).toContain("ingress 500");
  expect(text(r)).toContain("may still be running; check action=status before retrying");
  expect(structured(r)).toMatchObject({ code: "session_failed", mode: "durable" });
  expect(rt.jobStore.list()).toHaveLength(0);
});

// ── session: input validation ───────────────────────────────────────────────

test("session validates per-action inputs before touching the daemon", async () => {
  const calls = newCalls();
  const tool = createSessionTool(newRuntime(fakeDaemon(UP, calls)));
  for (const action of ["status", "fork", "close"] as const) {
    const r = await tool.handler(sessionArgs.parse({ action }));
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("requires a sessionId");
  }
  const noPrompt = await tool.handler(sessionArgs.parse({ action: "turn", sessionId: "s1" }));
  expect(noPrompt.isError).toBe(true);
  expect(text(noPrompt)).toContain("requires a prompt");
  expect(calls.probes).toBe(0);
  expect(sessionArgs.safeParse({ action: "turn", prompt: "x", onQuota: "later" }).success).toBe(false);
});

test("malformed daemon config is reported as such, not as a stopped daemon", async () => {
  const calls = newCalls();
  const r = await createSessionTool(newRuntime(fakeDaemon(UP, calls, { probeThrows: "SDD_WORKER_PORT must be an integer" }))).handler(
    sessionArgs.parse({ action: "turn", prompt: "x", adapter: "sess" }),
  );
  expect(r.isError).toBe(true);
  expect(structured(r).code).toBe("daemon_config");
  expect(text(r)).toContain("SDD_WORKER_PORT must be an integer");
  expect(calls.clients).toBe(0);
});

// ── session: daemon stopped ─────────────────────────────────────────────────

test("standalone turn runs through the JobStore statefully, then resumes the vendor session", async () => {
  const calls = newCalls();
  const rt = newRuntime(fakeDaemon(DOWN, calls));
  const tool = createSessionTool(rt);

  const first = await tool.handler(sessionArgs.parse({ action: "turn", sessionId: "s1", prompt: "one", adapter: "sess" }));
  expect(first.isError).toBeUndefined();
  expect(structured(first)).toMatchObject({ mode: "standalone", sessionId: "s1", turn: { index: 1, adapter: "sess", status: "done", vendorSessionId: "vendor-1" } });
  const firstEcho = echoOf(first);
  expect(firstEcho).toMatchObject({ prompt: "one", stateful: true, resumeSessionId: null });

  const second = await tool.handler(sessionArgs.parse({ action: "turn", sessionId: "s1", prompt: "two" }));
  expect(structured(second)).toMatchObject({ mode: "standalone", turn: { index: 2, adapter: "sess" } });
  const secondEcho = echoOf(second);
  expect(secondEcho).toMatchObject({ prompt: "two", stateful: true, resumeSessionId: "vendor-1" });

  expect(rt.jobStore.list()).toHaveLength(2);
  expect(calls.clients).toBe(0);
});

test("standalone sessions are isolated by sessionId", async () => {
  const calls = newCalls();
  const tool = createSessionTool(newRuntime(fakeDaemon(DOWN, calls)));
  await tool.handler(sessionArgs.parse({ action: "turn", sessionId: "a", prompt: "one", adapter: "sess" }));
  const other = await tool.handler(sessionArgs.parse({ action: "turn", sessionId: "b", prompt: "fresh", adapter: "sess" }));
  expect(structured(other)).toMatchObject({ sessionId: "b", turn: { index: 1 } });
  const echo = echoOf(other);
  expect(echo.resumeSessionId).toBeNull();
});

test("concurrent standalone turns on one session run single-flight", async () => {
  const calls = newCalls();
  const tool = createSessionTool(newRuntime(fakeDaemon(DOWN, calls)));
  const [a, b] = await Promise.all([
    tool.handler(sessionArgs.parse({ action: "turn", sessionId: "s1", prompt: "one", adapter: "sess" })),
    tool.handler(sessionArgs.parse({ action: "turn", sessionId: "s1", prompt: "two", adapter: "sess" })),
  ]);
  const indexes = [a, b].map(indexOf).sort();
  expect(indexes).toEqual([1, 2]);
});

test("standalone turn refuses an adapter without resumable sessions", async () => {
  const calls = newCalls();
  const rt = newRuntime(fakeDaemon(DOWN, calls));
  const r = await createSessionTool(rt).handler(sessionArgs.parse({ action: "turn", sessionId: "s1", prompt: "x", adapter: "plain" }));
  expect(r.isError).toBe(true);
  expect(text(r)).toContain("does not support resumable sessions");
  expect(structured(r)).toMatchObject({ code: "session_failed", mode: "standalone" });
  expect(rt.jobStore.list()).toHaveLength(0);
});

test("standalone turn refuses onQuota wait rather than faking a durable park", async () => {
  const calls = newCalls();
  const rt = newRuntime(fakeDaemon(DOWN, calls));
  const r = await createSessionTool(rt).handler(sessionArgs.parse({ action: "turn", prompt: "x", adapter: "sess", onQuota: "wait" }));
  expect(r.isError).toBe(true);
  expect(text(r)).toContain(DAEMON_NOT_RUNNING);
  expect(structured(r).code).toBe("daemon_unavailable");
  expect(rt.jobStore.list()).toHaveLength(0);
});

test("standalone status/fork/close say the daemon is not running and how to start it", async () => {
  const calls = newCalls();
  const tool = createSessionTool(newRuntime(fakeDaemon(DOWN, calls)));
  for (const action of ["status", "fork", "close"] as const) {
    const r = await tool.handler(sessionArgs.parse({ action, sessionId: "s1" }));
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("sdd daemon is not running");
    expect(text(r)).toContain("run sdd daemon start");
    expect(structured(r)).toMatchObject({ code: "daemon_unavailable", mode: "standalone", sessionId: "s1" });
  }
  expect(calls.clients).toBe(0);
});

test("a partially up daemon (worker only) counts as stopped", async () => {
  const calls = newCalls();
  const r = await createSessionTool(newRuntime(fakeDaemon({ healthy: false, worker: true, restate: false }, calls))).handler(
    sessionArgs.parse({ action: "status", sessionId: "s1" }),
  );
  expect(text(r)).toContain("worker up, restate down");
  expect(calls.clients).toBe(0);
});

// ── workflow ────────────────────────────────────────────────────────────────

const STEPS: RunWorkflowStep[] = [
  { key: "build", kind: "dispatch", prompt: "build it", adapter: "codex", effort: "high" },
  { key: "approve", kind: "wait_signal", signalName: "approve", timeoutMs: 60_000 },
  { key: "pause", kind: "sleep", ms: 10 },
  { key: "talk", kind: "session_turn", sessionId: "s1", prompt: "{{steps.build.summary}}", onQuota: "fallback" },
];

test("workflow start submits steps to RunWorkflow under the given runId", async () => {
  const calls = newCalls();
  const tool = createWorkflowTool(newRuntime(fakeDaemon(UP, calls)));
  const r = await tool.handler(workflowArgs.parse({ action: "start", runId: "run-1", steps: STEPS, cwd: "/repo", onQuota: "wait", maxTotalCostUsd: 1.25 }));
  expect(r.isError).toBeUndefined();
  expect(calls.runIds).toEqual(["run-1"]);
  const expected: RunWorkflowInput = { steps: STEPS, cwd: "/repo", onQuota: "wait", maxTotalCostUsd: 1.25 };
  expect(calls.submits).toEqual([expected]);
  expect(structured(r)).toEqual({ mode: "durable", runId: "run-1", invocationId: "inv_1" });
});

test("workflow start without runId generates one", async () => {
  const calls = newCalls();
  const r = await createWorkflowTool(newRuntime(fakeDaemon(UP, calls)), { newId: () => "run-gen" }).handler(
    workflowArgs.parse({ action: "start", steps: STEPS }),
  );
  expect(calls.runIds).toEqual(["run-gen"]);
  expect(structured(r).runId).toBe("run-gen");
});

test("workflow status and signal route to the durable workflow", async () => {
  const calls = newCalls();
  const tool = createWorkflowTool(newRuntime(fakeDaemon(UP, calls)));
  const status = await tool.handler(workflowArgs.parse({ action: "status", runId: "run-1" }));
  expect(structured(status)).toMatchObject({ mode: "durable", runId: "run-1", status: "waiting_signal", waitingFor: "signal:approve" });
  expect(text(status)).toContain("waiting for signal:approve");

  const signal = await tool.handler(workflowArgs.parse({ action: "signal", runId: "run-1", signalName: "approve", payload: { ok: true } }));
  expect(calls.signals).toEqual([{ name: "approve", payload: { ok: true } }]);
  expect(structured(signal)).toMatchObject({ mode: "durable", signal: "approve" });
});

test("workflow validates inputs before probing", async () => {
  const calls = newCalls();
  const tool = createWorkflowTool(newRuntime(fakeDaemon(UP, calls)));
  expect(text(await tool.handler(workflowArgs.parse({ action: "start" })))).toContain("requires steps");
  expect(text(await tool.handler(workflowArgs.parse({ action: "status" })))).toContain("requires a runId");
  expect(text(await tool.handler(workflowArgs.parse({ action: "signal", runId: "r" })))).toContain("requires a signalName");
  expect(text(await tool.handler(workflowArgs.parse({ action: "start", steps: [STEPS[2], STEPS[2]] })))).toContain('duplicate step key "pause"');
  expect(calls.probes).toBe(0);
  expect(workflowArgs.safeParse({ action: "start", steps: [{ key: "x", kind: "teleport" }] }).success).toBe(false);
  expect(workflowArgs.safeParse({ action: "start", steps: [] }).success).toBe(false);
  expect(workflowArgs.safeParse({ action: "start", steps: [{ key: "x", kind: "sleep", ms: -1 }] }).success).toBe(false);
});

test("workflow with the daemon stopped returns the actionable error for every action", async () => {
  const calls = newCalls();
  const rt = newRuntime(fakeDaemon(DOWN, calls));
  const tool = createWorkflowTool(rt);
  for (const args of [
    { action: "start", steps: STEPS },
    { action: "status", runId: "run-1" },
    { action: "signal", runId: "run-1", signalName: "approve" },
  ]) {
    const r = await tool.handler(workflowArgs.parse(args));
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("sdd daemon is not running — run sdd daemon start");
    expect(structured(r).code).toBe("daemon_unavailable");
  }
  expect(calls.clients).toBe(0);
  expect(rt.jobStore.list()).toHaveLength(0);
});

test("a failing durable workflow call surfaces as an error", async () => {
  const calls = newCalls();
  const r = await createWorkflowTool(newRuntime(fakeDaemon(UP, calls, { throwOn: "submit" }))).handler(
    workflowArgs.parse({ action: "start", runId: "r", steps: STEPS }),
  );
  expect(r.isError).toBe(true);
  expect(text(r)).toContain("ingress 503");
  expect(structured(r)).toMatchObject({ code: "workflow_failed", runId: "r" });
});

test("the production DaemonClient satisfies the injectable DaemonPort", async () => {
  const { createDaemonClient } = await import("../src/daemon/client.ts");
  const port: DaemonPort = createDaemonClient("http://127.0.0.1:1");
  expect(typeof port.session("s").turn).toBe("function");
  expect(typeof port.runWorkflow("r").workflowSubmit).toBe("function");
});

test("default daemon access reports a malformed env as a config error without touching the network", async () => {
  const outcome = await probeDaemon(defaultDaemonAccess({ SDD_WORKER_PORT: "abc" }));
  expect(outcome.healthy).toBe(false);
  expect("configError" in outcome && outcome.configError).toContain("SDD_WORKER_PORT");
});
