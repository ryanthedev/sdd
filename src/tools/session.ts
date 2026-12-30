/**
 * session — multi-turn conversations with a harness.
 *
 * The worker serializes turns by session id, saves state to SQLite,
 * and supports quota waits and cross-harness
 * handoff. A failed daemon call is reported as an error and NEVER retried in
 * process — the daemon may already have run the turn.
 *
 * Daemon stopped: `turn` runs a standalone stateful turn through this server's
 * Runtime/JobStore, reusing the exact Session turn logic
 * (`createSessionHandlers`) over an in-memory context, so routing, resume
 * (`stateful: true` / `resumeSessionId`) and handoff behave the same. That state
 * lives only as long as this server process and is marked `mode: "standalone"`.
 * What standalone cannot honor it refuses loudly: `onQuota: "wait"` needs a
 * durable park, and `status`/`fork`/`close` need the durable session store.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createRuntimeExecutor, type DaemonExecutor } from "../daemon/executor.ts";
import { createSessionHandlers, SessionError } from "../daemon/session.ts";
import type { SessionState, SessionTurnRequest, SessionTurnResult } from "../daemon/types.ts";
import { containsReadOnlyKey, READ_ONLY_REMOVED_CODE, READ_ONLY_REMOVED_MESSAGE } from "../lib/read-only-removed.ts";
import { defaultDaemonAccess, offlineReason, probeDaemon, type DaemonSessionPort } from "./daemon-access.ts";
import type { Runtime } from "./runtime.ts";
import { err, friendlyMessage, ok, type ToolModule, type ToolResult } from "./shared.ts";

export const name = "session";
export const title = "Run a multi-turn harness session";
export const description =
  "Multi-turn conversation with a harness. action=turn sends a prompt (omit sessionId on the first turn to get a " +
  "generated one; pass it back to continue — the same harness session is resumed). action=status/fork/close inspect, " +
  "branch or end a session. With the sdd daemon running, sessions are durable: one turn at a time per session, " +
  "onQuota:\"wait\" parks until the quota resets, and allowHandoff moves the conversation to another harness on a " +
  "quota wall. Without the daemon, turn runs in-process (mode: \"standalone\", state lost on server restart and not " +
  "shared with daemon sessions) and " +
  "status/fork/close report that the daemon must be started (sdd daemon start). Blocks until the turn finishes.";

export const inputShape = {
  action: z.enum(["turn", "status", "fork", "close"]).describe("turn | status | fork | close."),
  sessionId: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe("Session id. Optional on the first turn (a uuid is generated and returned); required for status/fork/close."),
  prompt: z.string().min(1).optional().describe("Prompt for this turn. Required for action=turn."),
  adapter: z
    .string()
    .min(1)
    .optional()
    .describe('Harness to use (as reported by list_adapters), or "auto"/omitted to route by profile. Pinned on the first successful turn.'),
  profile: z.string().min(1).optional().describe("Task profile for routing (see gate). Used when adapter is omitted or \"auto\"."),
  cwd: z.string().optional().describe("Working directory. Fixed by the first turn; a later mismatch is refused."),
  model: z.string().min(1).optional().describe("Adapter-specific model id (see list_models)."),
  effort: z
    .enum(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"])
    .optional()
    .describe("Adapter-specific reasoning-effort level; unsupported values are rejected loudly."),
  onQuota: z
    .enum(["fail", "wait", "fallback"])
    .optional()
    .describe('On a quota/rate-limit wall: "fail" (default), "wait" (durable park until reset — daemon only), or "fallback" (route to another harness).'),
  allowHandoff: z.boolean().optional().describe("Allow moving the conversation to another harness (with a transcript handoff) on a quota wall."),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(24 * 60 * 60 * 1000)
    .optional()
    .describe("Per-turn harness timeout in ms (max 24h)."),
  targetSessionId: z.string().min(1).max(256).optional().describe("action=fork: id recorded on the returned fork seed."),
};

type Input = z.output<z.ZodObject<typeof inputShape>>;

export interface SessionToolOptions {
  callerDepth?: number;
  /** Executor for standalone turns. Defaults to `createRuntimeExecutor(rt)` (the real JobStore). */
  executor?: DaemonExecutor;
  /** Session id generator. Defaults to `crypto.randomUUID`. */
  newId?: () => string;
}

function turnRequest(args: Input, prompt: string, callerDepth?: number): SessionTurnRequest {
  return {
    prompt,
    ...(callerDepth !== undefined && { callerDepth }),
    ...(args.adapter !== undefined ? { adapter: args.adapter } : {}),
    ...(args.profile !== undefined ? { profile: args.profile } : {}),
    ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
    ...(args.model !== undefined ? { model: args.model } : {}),
    ...(args.effort !== undefined ? { effort: args.effort } : {}),
    ...(args.onQuota !== undefined ? { onQuota: args.onQuota } : {}),
    ...(args.allowHandoff !== undefined ? { allowHandoff: args.allowHandoff } : {}),
    ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
  };
}

function turnText(mode: "durable" | "standalone", r: SessionTurnResult): string {
  const t = r.turn;
  const extras = [
    r.handoff && t.handedOffFrom ? `handed off from ${t.handedOffFrom}` : "",
    r.quotaWaitedMs > 0 ? `waited ${r.quotaWaitedMs}ms for quota` : "",
  ].filter(Boolean);
  return (
    `session ${r.sessionId} turn ${t.index} (${t.adapter}, ${mode}): ${t.status}` +
    (extras.length ? ` [${extras.join("; ")}]` : "") +
    `\n${t.summary}`
  );
}

function turnResult(mode: "durable" | "standalone", r: SessionTurnResult): ToolResult {
  const structured = { mode, ...r };
  return r.turn.status === "done" ? ok(turnText(mode, r), structured) : err(turnText(mode, r), structured);
}

/** In-memory fallback with a per-session queue when the worker is offline. */
class StandaloneSessions {
  readonly #states = new Map<string, SessionState>();
  readonly #tails = new Map<string, Promise<unknown>>();
  readonly #handlers: ReturnType<typeof createSessionHandlers>;
  readonly #newId: () => string;

  constructor(exec: DaemonExecutor, newId: () => string) {
    this.#handlers = createSessionHandlers(exec);
    this.#newId = newId;
  }

  turn(sessionId: string, req: SessionTurnRequest): Promise<SessionTurnResult> {
    const states = this.#states;
    const ctx = {
      key: sessionId,
      get: async (_key: "state") => {
        const s = states.get(sessionId);
        return s === undefined ? null : structuredClone(s);
      },
      set: (_key: "state", value: SessionState) => {
        states.set(sessionId, structuredClone(value));
      },
      date: { now: async () => Date.now() },
      rand: { uuidv4: () => this.#newId() },
      run: async <T>(_name: string, action: () => Promise<T>) => await action(),
      sleep: async (_ms: number): Promise<void> => {
        // `turn` refuses onQuota:"wait" before reaching here; a park is never faked in-process.
        throw new Error("standalone sessions cannot park for quota; start the daemon (sdd daemon start)");
      },
    };
    const run = (this.#tails.get(sessionId) ?? Promise.resolve()).then(
      () => this.#handlers.turn(ctx, req),
      () => this.#handlers.turn(ctx, req),
    );
    const tail = run.catch(() => undefined);
    this.#tails.set(sessionId, tail);
    void tail.then(() => {
      if (this.#tails.get(sessionId) === tail) this.#tails.delete(sessionId);
    });
    return run;
  }
}

export function createSessionTool(rt: Runtime, opts: SessionToolOptions = {}): ToolModule<typeof inputShape> {
  const newId = opts.newId ?? randomUUID;
  let standalone: StandaloneSessions | undefined;
  const standaloneSessions = (): StandaloneSessions =>
    (standalone ??= new StandaloneSessions(opts.executor ?? createRuntimeExecutor(rt), newId));

  async function durable(port: DaemonSessionPort, sessionId: string, args: Input): Promise<ToolResult> {
    switch (args.action) {
      case "turn": {
        if (args.prompt === undefined) return err("session turn requires a prompt", { code: "invalid_input" });
        return turnResult("durable", await port.turn(turnRequest(args, args.prompt, opts.callerDepth)));
      }
      case "status": {
        const state = await port.getState();
        if (state === null) return err(`unknown session "${sessionId}"`, { code: "unknown_session", mode: "durable", sessionId });
        const text = `session ${sessionId} (${state.currentAdapter ?? "unrouted"}): ${state.status ?? "active"}, ${state.turns.length} turn(s)`;
        return ok(text, { mode: "durable", sessionId, state });
      }
      case "fork": {
        const seed = await port.fork(args.targetSessionId === undefined ? {} : { targetSessionId: args.targetSessionId });
        return ok(`forked session ${sessionId} (${seed.turns.length} turn(s))`, { mode: "durable", sessionId, seed });
      }
      case "close": {
        await port.close();
        return ok(`closed session ${sessionId}`, { mode: "durable", sessionId, closed: true });
      }
    }
  }

  async function offline(sessionId: string, args: Input, reason: string): Promise<ToolResult> {
    if (args.action !== "turn") {
      return err(`session ${args.action} needs the durable session store: ${reason}`, {
        code: "daemon_unavailable",
        mode: "standalone",
        sessionId,
      });
    }
    if (args.prompt === undefined) return err("session turn requires a prompt", { code: "invalid_input" });
    if (args.onQuota === "wait") {
      return err(`onQuota "wait" needs a durable quota park: ${reason}. Use onQuota "fail" or "fallback" without the daemon.`, {
        code: "daemon_unavailable",
        mode: "standalone",
        sessionId,
      });
    }
    return turnResult("standalone", await standaloneSessions().turn(sessionId, turnRequest(args, args.prompt, opts.callerDepth)));
  }

  return {
    name,
    title,
    description,
    inputShape,
    handler: async (args: Input) => {
      if (containsReadOnlyKey(args)) {
        return err(READ_ONLY_REMOVED_MESSAGE, { code: READ_ONLY_REMOVED_CODE });
      }
      if (args.action !== "turn" && args.sessionId === undefined) {
        return err(`session ${args.action} requires a sessionId`, { code: "invalid_input" });
      }
      if (args.action === "turn" && args.prompt === undefined) return err("session turn requires a prompt", { code: "invalid_input" });
      const sessionId = args.sessionId ?? newId();
      const probe = await probeDaemon(rt.daemon ?? defaultDaemonAccess());
      if ("configError" in probe) return err(offlineReason(probe), { code: "daemon_config", sessionId });
      try {
        if (probe.healthy) return await durable(probe.client.session(sessionId), sessionId, args);
        return await offline(sessionId, args, offlineReason(probe));
      } catch (e) {
        if (e instanceof SessionError && e.reasonCode === READ_ONLY_REMOVED_CODE) {
          return err(e.message, { code: READ_ONLY_REMOVED_CODE, sessionId });
        }
        const mode = probe.healthy ? "durable" : "standalone";
        // A durable turn can outlive the ingress call (long harness run, quota park): say so, so a
        // caller checks status instead of blindly re-sending the prompt into the mailbox.
        const hint = probe.healthy && args.action === "turn" ? ` — the turn may still be running; check action=status before retrying` : "";
        return err(`session ${args.action} failed (${mode}): ${friendlyMessage(e)}${hint}`, { code: "session_failed", mode, sessionId });
      }
    },
  };
}
