import { createDaemonClient, defaultDaemonConfig, probeDaemonHealth, type DaemonHealth } from "../daemon/client.ts";
import type { ForkSeed, SessionState, SessionTurnRequest, SessionTurnResult } from "../daemon/types.ts";

/** The durable `Session` handlers, keyed by session id. */
export interface DaemonSessionPort {
  turn(req: SessionTurnRequest): PromiseLike<SessionTurnResult>;
  getState(): PromiseLike<SessionState | null>;
  fork(req: { targetSessionId?: string }): PromiseLike<ForkSeed>;
  close(): PromiseLike<void>;
}

export interface DaemonPort {
  session(sessionId: string): DaemonSessionPort;
}

export interface DaemonAccess {
  /** Bounded, never-throwing-for-network probe. May throw on malformed daemon env config. */
  probe(): Promise<DaemonHealth>;
  /** Client onto the daemon. Called only after `probe()` reported healthy. */
  client(): DaemonPort;
}

export const DAEMON_NOT_RUNNING = "sdd daemon is not running — run sdd daemon start";

type Env = Readonly<Record<string, string | undefined>>;

/** Production access: env-resolved loopback config, `probeDaemonHealth`, `createDaemonClient`. */
export function defaultDaemonAccess(env: Env = process.env): DaemonAccess {
  return {
    probe: async () => {
      const cfg = defaultDaemonConfig(env);
      return await probeDaemonHealth(cfg.workerUrl);
    },
    client: () => {
      const client = createDaemonClient(defaultDaemonConfig(env).workerUrl);
      return {
        session: id => ({
          turn: req => client.sessionTurn(id, req),
          close: () => client.closeSession(id),
          getState: () => client.getSessionState(id),
          async fork({ targetSessionId }) {
            const state = await client.getSessionState(id);
            if (!state) throw new Error("Cannot fork an unknown session");
            return { targetSessionId, turns: state.turns, cwd: state.cwd, profile: state.profile,
              adapter: state.currentAdapter, account: state.currentAccount, vendorSessionId: state.vendorSessionId };
          },
        }),
      };
    },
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
  return `${DAEMON_NOT_RUNNING} (worker down)`;
}
