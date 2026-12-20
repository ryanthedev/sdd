/**
 * Daemon access — the injectable seam the durable MCP tools (`session`,
 * `workflow`) use to reach a running sdd daemon.
 *
 * `DaemonAccess` is two things: a bounded health probe and a factory for the
 * narrow slice of the Restate ingress client those tools call. The ports below
 * are structural subsets of `createDaemonClient()`'s `session(id)` and
 * `runWorkflow(runId)` clients, so the production client satisfies them as-is
 * while a test hands in a plain object literal — no live daemon, no casts.
 *
 * `runtime.ts` imports these types type-only: a value import would close the
 * cycle client.ts → run-workflow.ts → executor.ts → tools/runtime.ts.
 */
import { createDaemonClient, defaultDaemonConfig, probeDaemonHealth, type DaemonHealth } from "../daemon/client.ts";
import type { RunWorkflowInput, RunWorkflowSignalInput, RunWorkflowStatus } from "../daemon/run-workflow.ts";
import type { ForkSeed, SessionState, SessionTurnRequest, SessionTurnResult } from "../daemon/types.ts";

/** The durable `Session` Virtual Object handlers, keyed by session id. */
export interface DaemonSessionPort {
  turn(req: SessionTurnRequest): PromiseLike<SessionTurnResult>;
  getState(): PromiseLike<SessionState | null>;
  fork(req: { targetSessionId?: string }): PromiseLike<ForkSeed>;
  close(): PromiseLike<void>;
}

/** The durable `RunWorkflow` handlers, keyed by run id. */
export interface DaemonWorkflowPort {
  workflowSubmit(input: RunWorkflowInput): PromiseLike<{ invocationId: string }>;
  status(): PromiseLike<RunWorkflowStatus>;
  signal(input: RunWorkflowSignalInput): PromiseLike<{ ok: true; name: string }>;
}

export interface DaemonPort {
  session(sessionId: string): DaemonSessionPort;
  runWorkflow(runId: string): DaemonWorkflowPort;
}

export interface DaemonAccess {
  /** Bounded, never-throwing-for-network probe. May throw on malformed daemon env config. */
  probe(): Promise<DaemonHealth>;
  /** Client onto the daemon's ingress. Called only after `probe()` reported healthy. */
  client(): DaemonPort;
}

export const DAEMON_NOT_RUNNING = "sdd daemon is not running — run sdd daemon start";

type Env = Readonly<Record<string, string | undefined>>;

/** Production access: env-resolved loopback config, `probeDaemonHealth`, `createDaemonClient`. */
export function defaultDaemonAccess(env: Env = process.env): DaemonAccess {
  return {
    probe: async () => {
      const cfg = defaultDaemonConfig(env);
      return await probeDaemonHealth(cfg.ingressUrl, cfg.workerUrl);
    },
    client: () => createDaemonClient(defaultDaemonConfig(env).ingressUrl),
  };
}

export type DaemonProbeOutcome =
  | { healthy: true; client: DaemonPort; health: DaemonHealth }
  | { healthy: false; health: DaemonHealth }
  | { healthy: false; configError: string };

/**
 * Probe once. A malformed daemon config is reported as its own outcome — it is
 * a misconfiguration to fix, not evidence the daemon is stopped.
 */
export async function probeDaemon(access: DaemonAccess): Promise<DaemonProbeOutcome> {
  let health: DaemonHealth;
  try {
    health = await access.probe();
  } catch (e) {
    return { healthy: false, configError: e instanceof Error ? e.message : String(e) };
  }
  if (!health.healthy) return { healthy: false, health };
  return { healthy: true, client: access.client(), health };
}

/** Human-readable reason the daemon is unusable, for an offline/misconfigured probe outcome. */
export function offlineReason(outcome: Exclude<DaemonProbeOutcome, { healthy: true }>): string {
  if ("configError" in outcome) return `sdd daemon config is invalid: ${outcome.configError}`;
  const parts = [`worker ${outcome.health.worker ? "up" : "down"}`, `restate ${outcome.health.restate ? "up" : "down"}`];
  return `${DAEMON_NOT_RUNNING} (${parts.join(", ")})`;
}
