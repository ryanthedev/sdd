import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { loadOptionalAccounts, routingAccounts } from "../lib/accounts.ts";
import { log } from "../lib/log.ts";
import { stateDbPath } from "../lib/state-db.ts";
import type { DaemonSessionPort } from "../tools/daemon-access.ts";
import type { DaemonExecutor } from "./executor.ts";
import { createSessionHandlers } from "./session.ts";
import type { DaemonConfig, QuotaProbeRecord, QuotaPoolState, SessionState } from "./types.ts";

export function createSessionStore(db: Database, exec: DaemonExecutor, config: Partial<DaemonConfig> = {}) {
  const handlers = createSessionHandlers(exec, config);
  // Serialize mutations per session without holding the SQLite writer lock
  // across vendor calls. The worker owns this queue for all transports.
  const tails = new Map<string, Promise<void>>();
  return (key: string): DaemonSessionPort => {
    const ctx = {
      key,
      async get(): Promise<SessionState | null> {
        const row = db.query<{ data: string }, [string]>("SELECT data FROM sessions WHERE id=?").get(key);
        return row ? JSON.parse(row.data) : null;
      },
      set(_field: "state", state: SessionState) {
        db.run("INSERT OR REPLACE INTO sessions VALUES (?,?,?,?)",
          [key, state.vendorSessionId ?? null, state.updatedAtMs, JSON.stringify(state)]);
      },
      date: { now: async () => Date.now() },
      rand: { uuidv4: () => randomUUID() },
      run: <T>(_name: string, action: () => Promise<T>) => action(),
      sleep: (ms: number) => Bun.sleep(ms),
    };
    function enqueue<T>(action: () => Promise<T>): Promise<T> {
      const result = (tails.get(key) ?? Promise.resolve()).then(action);
      const tail = result.then(() => {}, () => {});
      tails.set(key, tail);
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      return result;
    }
    return {
      turn: req => enqueue(() => handlers.turn(ctx, req)),
      close: () => enqueue(() => handlers.close(ctx)),
      fork: req => handlers.fork(ctx, req),
      getState: () => handlers.getState(ctx),
    };
  };
}

export function startQuotaPoller(
  db: Database, exec: DaemonExecutor, intervalMs: number, accountsConfigPath?: string,
) {
  let stopped = false;
  let pending: Promise<void> | undefined;
  async function poll() {
    const adapters = (await exec.listAdapters()).filter(adapter => adapter.supportsLimits);
    const accounts = loadOptionalAccounts(accountsConfigPath);
    const keys = new Set(adapters.flatMap(a => routingAccounts(accounts, a.name).map(pool => pool.poolKey)));
    await Promise.all(Array.from(keys, async key => {
      try {
        const snapshot = await exec.probeLimits(key, { refresh: true });
        if (!stopped) db.run("INSERT OR REPLACE INTO quota_probes VALUES (?,?,?)", [key, intervalMs, JSON.stringify(snapshot)]);
      } catch (error) {
        log("quota probe failed", key, String(error));
      }
    }));
  }
  function tick() {
    if (stopped || pending) return;
    pending = poll().catch(error => log("quota poll failed", String(error))).finally(() => { pending = undefined; });
  }
  const timer = setInterval(tick, intervalMs);
  tick();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await pending;
    },
  };
}

export function quotaReader(samplesPath: string) {
  const path = stateDbPath(samplesPath);
  return {
    async getQuotaPoolState(adapter: string): Promise<QuotaProbeRecord> {
      if (!existsSync(path)) throw new Error("no quota database");
      const db = new Database(path, { readonly: true });
      try {
        const row = db.query<{ data: string; intervalMs: number }, [string]>(
          "SELECT data,intervalMs FROM quota_probes WHERE adapter=?",
        ).get(adapter);
        if (!row) throw new Error("no quota probe");
        const snapshot: QuotaPoolState = JSON.parse(row.data);
        return {
          adapter, snapshot, pollIntervalMs: row.intervalMs, lastRefreshedAt: snapshot.probedAtMs,
          limitsError: snapshot.error ?? null,
          cooldown: null,
        };
      } finally {
        db.close();
      }
    },
  };
}
