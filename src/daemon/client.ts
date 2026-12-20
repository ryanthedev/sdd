/**
 * Daemon client — the caller-side adapter onto a running sdd daemon.
 *
 * Wraps `connect({ url: ingressUrl })` from `@restatedev/restate-sdk-clients`
 * with typed accessors for the four daemon services (QuotaPool, Session,
 * RunWorkflow, HarnessService), plus the two things a caller needs BEFORE it
 * talks to the daemon at all: where it lives (`defaultDaemonConfig`, env-driven,
 * loopback by default) and whether it is up (`isDaemonHealthy`, a fast bounded
 * probe so an MCP tool can fall back to in-process execution without stalling).
 *
 * The service definitions below are name-only typed references (the same
 * pattern as `QUOTA_POOL_READ`): the handler types come from the real service
 * factories, so a client call can never drift from what the worker serves, and
 * importing this module never constructs a service or touches a DaemonExecutor.
 */
import { connect, rpc, type Ingress, type IngressClient, type IngressSendClient, type IngressWorkflowClient, type VirtualObject, type Service, type Workflow } from "@restatedev/restate-sdk-clients";
import type { HarnessService, HarnessServiceDispatchInput, HarnessServiceDispatchResult, HarnessRouteResult } from "./harness-service.ts";
import { QUOTA_POOL_OBJECT_NAME, type QuotaPoolObject, type StartPollingRequest } from "./quota-pool.ts";
import { RUN_WORKFLOW_NAME, SESSION_OBJECT_NAME, type createRunWorkflow, type RunWorkflowInput, type RunWorkflowSignalInput, type RunWorkflowStatus } from "./run-workflow.ts";
import type { createSessionObject } from "./session.ts";
import { HARNESS_SERVICE_NAME } from "./harness-service.ts";
import { DEFAULT_DAEMON_CONFIG, resolveDaemonConfig, type DaemonConfig, type EnsembleInput, type EnsembleOutput, type QuotaPoolObjectState, type RouteRequest, type SessionState, type SessionTurnRequest, type SessionTurnResult, type ForkSeed } from "./types.ts";

// ── Typed service references ────────────────────────────────────────────────

export type SessionObject = ReturnType<typeof createSessionObject>;
export type RunWorkflowDefinition = ReturnType<typeof createRunWorkflow>;

export const QUOTA_POOL_DEF: QuotaPoolObject = { name: QUOTA_POOL_OBJECT_NAME };
export const SESSION_DEF: SessionObject = { name: SESSION_OBJECT_NAME };
export const RUN_WORKFLOW_DEF: RunWorkflowDefinition = { name: RUN_WORKFLOW_NAME };
export const HARNESS_SERVICE_DEF: HarnessService = { name: HARNESS_SERVICE_NAME };

/** Every service the worker serves, in registration order (reported by `/healthz`). */
export const DAEMON_SERVICE_NAMES: readonly string[] = Object.freeze([
  QUOTA_POOL_OBJECT_NAME,
  SESSION_OBJECT_NAME,
  RUN_WORKFLOW_NAME,
  HARNESS_SERVICE_NAME,
]);

// ── Config ──────────────────────────────────────────────────────────────────

/** Resolved daemon location: the core config plus the three URLs callers use. */
export interface DaemonClientConfig extends DaemonConfig {
  /** Restate ingress (service invocations), e.g. `http://127.0.0.1:8080`. */
  ingressUrl: string;
  /** Restate admin API (deployment registration), e.g. `http://127.0.0.1:9070`. */
  adminUrl: string;
  /** The worker endpoint Restate calls back, `http://<host>:<workerPort>`. */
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

function parseHttpUrl(raw: string, key: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError(`${key} must be an http(s) URL, got ${JSON.stringify(raw)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError(`${key} must be an http(s) URL, got ${JSON.stringify(raw)}`);
  }
  return url;
}

function urlPort(url: URL): number {
  if (url.port !== "") return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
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

/**
 * Daemon location from the environment. Every address defaults to loopback
 * (`127.0.0.1`); `0.0.0.0` is only ever used when the caller sets it in
 * `SDD_DAEMON_HOST` explicitly. Malformed values throw rather than fall back.
 *
 * - `SDD_DAEMON_HOST`       worker bind address (default `127.0.0.1`)
 * - `SDD_WORKER_PORT`       worker port (default 9080)
 * - `SDD_RESTATE_URL`       Restate ingress URL (default `http://127.0.0.1:8080`)
 * - `SDD_RESTATE_ADMIN_URL` Restate admin URL (default `http://127.0.0.1:9070`)
 */
export function defaultDaemonConfig(env: Env = process.env): DaemonClientConfig {
  const host = envValue(env, "SDD_DAEMON_HOST") ?? DEFAULT_DAEMON_CONFIG.host;
  const portRaw = envValue(env, "SDD_WORKER_PORT");
  const ingressRaw = envValue(env, "SDD_RESTATE_URL") ?? hostUrl(DEFAULT_DAEMON_CONFIG.host, DEFAULT_DAEMON_CONFIG.restateIngressPort);
  const adminRaw = envValue(env, "SDD_RESTATE_ADMIN_URL") ?? hostUrl(DEFAULT_DAEMON_CONFIG.host, DEFAULT_DAEMON_CONFIG.restateAdminPort);
  const ingress = parseHttpUrl(ingressRaw, "SDD_RESTATE_URL");
  const admin = parseHttpUrl(adminRaw, "SDD_RESTATE_ADMIN_URL");

  const cfg = resolveDaemonConfig({
    host,
    workerPort: portRaw === undefined ? undefined : parsePort(portRaw, "SDD_WORKER_PORT"),
    restateIngressPort: urlPort(ingress),
    restateAdminPort: urlPort(admin),
  });
  return {
    ...cfg,
    ingressUrl: trimBase(ingress.toString()),
    adminUrl: trimBase(admin.toString()),
    workerUrl: hostUrl(cfg.host, cfg.workerPort),
  };
}

// ── Health ──────────────────────────────────────────────────────────────────

export interface DaemonHealth {
  healthy: boolean;
  /** Worker `/healthz` answered `{ ok: true }`. */
  worker: boolean;
  /** Restate ingress `/restate/health` answered 2xx. */
  restate: boolean;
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

/**
 * Probe the worker and the Restate ingress in parallel, both bounded by ONE
 * shared `timeoutMs` deadline. Never throws: an unreachable, slow, or
 * malformed endpoint reads as unhealthy.
 */
export async function probeDaemonHealth(
  ingressUrl: string,
  workerUrl: string,
  timeoutMs = 300,
  doFetch: typeof globalThis.fetch = globalThis.fetch,
): Promise<DaemonHealth> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<DaemonHealth>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ healthy: false, worker: false, restate: false });
    }, timeoutMs);
    timer.unref?.();
  });

  const probe = (async (): Promise<DaemonHealth> => {
    const [workerRes, restateRes] = await Promise.all([
      fetchWithin(doFetch, `${trimBase(workerUrl)}/healthz`, controller.signal),
      fetchWithin(doFetch, `${trimBase(ingressUrl)}/restate/health`, controller.signal),
    ]);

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
    const restate = restateRes?.ok ?? false;
    await restateRes?.body?.cancel().catch(() => undefined);

    return {
      healthy: worker && restate,
      worker,
      restate,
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

/** Fast yes/no: is both the worker and the Restate ingress answering within `timeoutMs`? */
export async function isDaemonHealthy(ingressUrl: string, workerUrl: string, timeoutMs = 300): Promise<boolean> {
  return (await probeDaemonHealth(ingressUrl, workerUrl, timeoutMs)).healthy;
}

// ── Typed client ────────────────────────────────────────────────────────────

export interface DaemonClient {
  /** The underlying Restate ingress connection. */
  readonly ingress: Ingress;

  quotaPool(adapter: string): IngressClient<VirtualObject<QuotaPoolObject>>;
  quotaPoolSend(adapter: string): IngressSendClient<VirtualObject<QuotaPoolObject>>;
  session(sessionId: string): IngressClient<VirtualObject<SessionObject>>;
  runWorkflow(runId: string): IngressWorkflowClient<Workflow<RunWorkflowDefinition>>;
  harness(): IngressClient<Service<HarnessService>>;

  // QuotaPool
  getQuotaPoolState(adapter: string, signal?: AbortSignal): Promise<QuotaPoolObjectState>;
  refreshQuotaPool(adapter: string): Promise<QuotaPoolObjectState>;
  startQuotaPolling(adapter: string, req?: StartPollingRequest): Promise<QuotaPoolObjectState>;
  stopQuotaPolling(adapter: string): Promise<QuotaPoolObjectState>;

  // Session
  sessionTurn(sessionId: string, req: SessionTurnRequest): Promise<SessionTurnResult>;
  getSessionState(sessionId: string): Promise<SessionState | null>;
  forkSession(sessionId: string, targetSessionId?: string): Promise<ForkSeed>;
  closeSession(sessionId: string): Promise<void>;

  // RunWorkflow
  /** Submit a run (idempotent by `runId`); returns its invocation id. */
  submitRun(runId: string, input: RunWorkflowInput): Promise<string>;
  /** Wait for a submitted run to finish and return its final status. */
  attachRun(runId: string): Promise<RunWorkflowStatus>;
  runStatus(runId: string): Promise<RunWorkflowStatus>;
  signalRun(runId: string, signal: RunWorkflowSignalInput): Promise<{ ok: true; name: string }>;

  // HarnessService
  dispatch(input: HarnessServiceDispatchInput): Promise<HarnessServiceDispatchResult>;
  ensemble(input: EnsembleInput): Promise<EnsembleOutput>;
  route(input?: RouteRequest): Promise<HarnessRouteResult>;
}

export interface DaemonClientOptions {
  /** Headers attached to every ingress request (e.g. auth). */
  headers?: Record<string, string>;
  /** Custom fetch (tests). */
  fetch?: typeof globalThis.fetch;
}

export function createDaemonClient(ingressUrl: string, opts: DaemonClientOptions = {}): DaemonClient {
  const ingress = connect({
    url: trimBase(ingressUrl),
    ...(opts.headers ? { headers: opts.headers } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });

  const quotaPool = (adapter: string) => ingress.objectClient(QUOTA_POOL_DEF, adapter);
  const session = (sessionId: string) => ingress.objectClient(SESSION_DEF, sessionId);
  const runWorkflow = (runId: string) => ingress.workflowClient(RUN_WORKFLOW_DEF, runId);
  const harness = () => ingress.serviceClient(HARNESS_SERVICE_DEF);

  return {
    ingress,
    quotaPool,
    quotaPoolSend: (adapter) => ingress.objectSendClient(QUOTA_POOL_DEF, adapter),
    session,
    runWorkflow,
    harness,

    getQuotaPoolState: async (adapter, signal) => await quotaPool(adapter).getState(rpc.opts({ signal })),
    refreshQuotaPool: async (adapter) => await quotaPool(adapter).refresh(),
    startQuotaPolling: async (adapter, req) => await quotaPool(adapter).startPolling(req),
    stopQuotaPolling: async (adapter) => await quotaPool(adapter).stopPolling(),

    sessionTurn: async (sessionId, req) => await session(sessionId).turn(req),
    getSessionState: async (sessionId) => await session(sessionId).getState(),
    forkSession: async (sessionId, targetSessionId) => await session(sessionId).fork(targetSessionId === undefined ? {} : { targetSessionId }),
    closeSession: async (sessionId) => await session(sessionId).close(),

    submitRun: async (runId, input) => (await runWorkflow(runId).workflowSubmit(input)).invocationId,
    attachRun: async (runId) => await runWorkflow(runId).workflowAttach(),
    runStatus: async (runId) => await runWorkflow(runId).status(),
    signalRun: async (runId, signal) => await runWorkflow(runId).signal(signal),

    dispatch: async (input) => await harness().dispatch(input),
    ensemble: async (input) => await harness().ensemble(input),
    route: async (input) => await harness().route(input),
  };
}
