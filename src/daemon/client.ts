import { createSddHttpClient, SddHttpError } from "./http-client.ts";
import { DEFAULT_DAEMON_CONFIG, resolveDaemonConfig, type DaemonConfig, type SessionTurnRequest, type SessionTurnResult, type SessionState } from "./types.ts";

export const DAEMON_SERVICE_NAMES = ["Session"] as const;
export interface DaemonClientConfig extends DaemonConfig {
  workerUrl: string;
}

type Env = Readonly<Record<string, string | undefined>>;

function envValue(env: Env, key: string): string | undefined {
  const v = env[key]?.trim();
  return v === undefined || v === "" ? undefined : v;
}

function parsePort(raw: string, key: string): number {
  if (!/^\d+$/.test(raw)) throw new RangeError(`${key} must be an integer port 1-65535, got ${JSON.stringify(raw)}`);
  return Number(raw);
}

/** Drop a trailing slash so `${base}/path` never doubles it. */
export function trimBase(url: string): string {
  return url.replace(/\/+$/, "");
}

/** `http://host:port`, bracketing an IPv6 literal. */
export function hostUrl(host: string, port: number): string {
  const h = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${h}:${port}`;
}

export function defaultDaemonConfig(env: Env = process.env): DaemonClientConfig {
  const host = envValue(env, "SDD_DAEMON_HOST") ?? DEFAULT_DAEMON_CONFIG.host;
  const portRaw = envValue(env, "SDD_WORKER_PORT");
  const cfg = resolveDaemonConfig({
    host,
    workerPort: portRaw === undefined ? undefined : parsePort(portRaw, "SDD_WORKER_PORT"),
  });
  return {
    ...cfg,
    workerUrl: hostUrl(cfg.host, cfg.workerPort),
  };
}

// ── Health ──────────────────────────────────────────────────────────────────

export interface DaemonHealth {
  healthy: boolean;
  /** Worker `/healthz` answered `{ ok: true }`. */
  worker: boolean;
  /** Worker-reported version, when the worker answered. */
  version?: string;
  /** Worker-reported service names, when the worker answered. */
  services?: string[];
}

async function fetchWithin(doFetch: typeof globalThis.fetch, url: string, signal: AbortSignal): Promise<Response | null> {
  try {
    return await doFetch(url, { signal });
  } catch {
    return null;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export async function probeDaemonHealth(
  workerUrl: string,
  timeoutMs = 300,
  doFetch: typeof globalThis.fetch = globalThis.fetch,
): Promise<DaemonHealth> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<DaemonHealth>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ healthy: false, worker: false });
    }, timeoutMs);
    timer.unref?.();
  });

  const probe = (async (): Promise<DaemonHealth> => {
    const workerRes = await fetchWithin(doFetch, `${trimBase(workerUrl)}/healthz`, controller.signal);
    let worker = false;
    let version: string | undefined;
    let services: string[] | undefined;
    if (workerRes?.ok) {
      const body: unknown = await workerRes.json().catch(() => null);
      if (isRecord(body) && body.ok === true) {
        worker = true;
        if (typeof body.version === "string") version = body.version;
        if (Array.isArray(body.services)) services = body.services.filter((s): s is string => typeof s === "string");
      }
    } else {
      await workerRes?.body?.cancel().catch(() => undefined);
    }
    return {
      healthy: worker,
      worker,
      ...(version !== undefined ? { version } : {}),
      ...(services !== undefined ? { services } : {}),
    };
  })();

  try {
    return await Promise.race([probe, timedOut]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
  }
}

export async function isDaemonHealthy(workerUrl: string, timeoutMs = 300): Promise<boolean> {
  return (await probeDaemonHealth(workerUrl, timeoutMs)).healthy;
}

export interface DaemonClient {
  sessionTurn(id: string, req: SessionTurnRequest): Promise<SessionTurnResult>;
  getSessionState(id: string): Promise<SessionState | null>;
  closeSession(id: string): Promise<void>;
}

export function createDaemonClient(baseUrl: string): DaemonClient {
  // A quota wait can span hours. Use the same transport bound as the
  // longest allowed turn plus a quota wait and retry.
  const http = createSddHttpClient({ baseUrl, timeoutMs: 2 * 86_400_000 + DEFAULT_DAEMON_CONFIG.maxQuotaWaitMs });
  return {
    sessionTurn: (id, req) => http.sessionTurn(id, req),
    async getSessionState(id) {
      try {
        return (await http.sessionStatus(id)).state;
      } catch (error) {
        if (error instanceof SddHttpError && error.code === "unknown_session") return null;
        throw error;
      }
    },
    async closeSession(id) { await http.sessionClose(id); },
  };
}
