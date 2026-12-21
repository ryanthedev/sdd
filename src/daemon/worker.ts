/**
 * Daemon worker — the Restate service endpoint process.
 *
 * Assembles the four durable services (QuotaPool, Session, RunWorkflow,
 * HarnessService) into ONE `createEndpointHandler` fetch handler and serves it
 * with `Bun.serve` on the configured host/port (loopback by default — never
 * `0.0.0.0` unless the caller configures it). A fast `GET /healthz` is answered
 * before the Restate handler so liveness checks never touch the SDK. When
 * `WorkerOptions.api` is given, the local `/v1/*` HTTP/JSON API
 * (`http-api.ts`) is mounted right after `/healthz` and before Restate; it
 * claims only `/v1/` pathnames, so `/discover` and `/invoke/*` are untouched.
 * The API is unauthenticated, so it answers only loopback peers (127.0.0.0/8,
 * `::1`, IPv4-mapped loopback): when `SDD_DAEMON_HOST` widens the bind, a
 * remote `/v1/*` request gets a 403 `forbidden_remote_client` while Restate's
 * routes keep their existing binding behavior.
 *
 * `registerDeployment` tells a Restate admin where the worker lives;
 * `bootstrapQuotaPolling` starts each adapter's QuotaPool poll loop through the
 * ingress. Run directly with `bun run src/daemon/worker.ts`: it builds the
 * production Runtime, serves, registers, bootstraps polling, and shuts down
 * gracefully on SIGINT/SIGTERM. Logging goes to stderr only.
 */
import { createEndpointHandler } from "@restatedev/restate-sdk/fetch";
import { defaultAccountsConfigPath, loadOptionalAccounts, routingAccounts } from "../lib/accounts.ts";
import { defaultCooldownPath } from "../lib/cooldown.ts";
import { defaultQuotaSamplesPath, defaultRouteHistoryPath, defaultRouterConfigPath } from "../lib/credit-policy.ts";
import { governorDir } from "../lib/governor.ts";
import { defaultJobHistoryPath } from "../lib/job-history.ts";
import { appendLedger } from "../lib/ledger.ts";
import { log } from "../lib/log.ts";
import { defaultPidRegistryPath } from "../lib/pid-registry.ts";
import { readVersion } from "../register.ts";
import { defaultPluginDirs } from "../lib/plugins.ts";
import { createRuntime } from "../tools/runtime.ts";
import { DAEMON_SERVICE_NAMES, createDaemonClient, defaultDaemonConfig, hostUrl, trimBase } from "./client.ts";
import { createRuntimeExecutor, type DaemonExecutor } from "./executor.ts";
import { createHarnessService, type HarnessServiceOptions } from "./harness-service.ts";
import { createHttpApiHandler, HTTP_API_PREFIX, remoteClientRefused, type HttpApiDeps } from "./http-api.ts";
import { createQuotaPoolObject } from "./quota-pool.ts";
import { createRunWorkflow, type RunWorkflowOptions } from "./run-workflow.ts";
import { createSessionObject } from "./session.ts";
import { resolveDaemonConfig, type DaemonConfig } from "./types.ts";

// ── Endpoint assembly ───────────────────────────────────────────────────────

export interface WorkerOptions {
  exec: DaemonExecutor;
  /** Daemon config overrides (host, workerPort, poll/wait bounds). Loopback by default. */
  config?: Partial<DaemonConfig>;
  /** Version reported by `/healthz`. Defaults to the plugin manifest version. */
  version?: string;
  /** Listen port override; `0` binds an ephemeral port (tests). Defaults to `config.workerPort`. */
  port?: number;
  harness?: HarnessServiceOptions;
  runWorkflow?: RunWorkflowOptions;
  /**
   * Mount the `/v1/*` HTTP/JSON API on this worker. Omitted = no API (every
   * `/v1/...` request reaches the Restate handler as before). `version` and
   * `services` default to the worker's own `/healthz` values.
   */
  api?: HttpApiDeps;
}

export interface HealthzBody {
  ok: true;
  version: string;
  services: string[];
}

/** Where the worker learns a request's peer address. `Bun.Server` satisfies it as-is. */
export interface RequestPeer {
  timeout?(request: Request, sec: number): void;
  requestIP(request: Request): { address: string } | null;
}

/**
 * The worker's request handler: `/healthz` first, then `/v1/*` (when mounted,
 * loopback peers only), everything else to Restate.
 */
export type WorkerFetch = (request: Request, peer: RequestPeer) => Promise<Response>;

/** True for a loopback peer address: IPv4 127.0.0.0/8, IPv6 `::1`, or IPv4-mapped loopback. */
export function isLoopbackAddress(address: string): boolean {
  const a = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (a === "::1" || a === "0:0:0:0:0:0:0:1") return true;
  const v4 = a.startsWith("::ffff:") ? a.slice("::ffff:".length) : a;
  const parts = v4.split(".");
  if (parts.length !== 4 || parts[0] !== "127") return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

/** Where the loopback-only `/v1` API is reachable for a given worker bind (startup log line). */
export function describeApiReach(hostname: string, port: number): string {
  const h = hostname.trim().toLowerCase();
  if (isLoopbackAddress(h) || h === "localhost") return `HTTP API ${hostUrl(hostname, port)}/v1/ (loopback clients only)`;
  if (h === "0.0.0.0" || h === "::" || h === "[::]") {
    return `HTTP API ${hostUrl("127.0.0.1", port)}/v1/ (loopback clients only; non-loopback peers on ${hostname} get 403 forbidden_remote_client)`;
  }
  return `HTTP API unreachable: worker bound to non-loopback ${hostname}, and /v1/* answers loopback peers only (every request gets 403 forbidden_remote_client)`;
}

// Match the literal authority before URL parsing can normalize aliases or userinfo.
function localAuthority(value: string): boolean {
  const match = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([0-9]{1,5}))?$/i.exec(value);
  return match !== null && (match[1] === undefined || Number(match[1]) <= 65535);
}

function localHeaders(headers: Headers): boolean {
  if (!localAuthority(headers.get("host") ?? "")) return false;
  const origin = headers.get("origin");
  if (origin === null) return true;
  const match = /^https?:\/\/(.+)$/i.exec(origin);
  return match !== null && localAuthority(match[1]!);
}

function isApiPath(request: Request): boolean {
  try {
    return new URL(request.url).pathname.startsWith(HTTP_API_PREFIX);
  } catch {
    return false;
  }
}

/** Build the fetch handler serving all four daemon services, `/healthz`, and (with `opts.api`) `/v1/*`. */
export function createWorkerFetch(opts: WorkerOptions, version: string): WorkerFetch {
  const config = resolveDaemonConfig(opts.config);
  const quotaPool = createQuotaPoolObject(opts.exec);
  const session = createSessionObject(opts.exec, config);
  const runWorkflow = createRunWorkflow(opts.exec, opts.runWorkflow);
  const harnessService = createHarnessService(opts.exec, { ...config, ...opts.harness });
  const restate = createEndpointHandler({ services: [quotaPool, session, runWorkflow, harnessService] });
  const health: HealthzBody = { ok: true, version, services: [...DAEMON_SERVICE_NAMES] };
  const httpApi = opts.api ? createHttpApiHandler({ version, services: DAEMON_SERVICE_NAMES, ...opts.api }) : null;

  return async (request, peer) => {
    if (request.method === "GET" && new URL(request.url).pathname === "/healthz") {
      return Response.json(health);
    }
    if (httpApi && isApiPath(request)) {
      // Fail closed: an unknown peer (no socket address) is treated as remote.
      const address = peer.requestIP(request)?.address;
      if (address === undefined || !isLoopbackAddress(address) || !localHeaders(request.headers)) {
        return remoteClientRefused();
      }
      const apiResponse = await httpApi.handle(request, peer);
      if (apiResponse !== null) return apiResponse;
    }
    return restate(request);
  };
}

// ── Serving ─────────────────────────────────────────────────────────────────

export interface WorkerHandle {
  /** Base URL the worker is reachable at (actual bound port, so port 0 works). */
  readonly url: string;
  readonly hostname: string;
  readonly port: number;
  /** Stop accepting connections and close open ones. Idempotent. */
  stop(): Promise<void>;
}

/** Serve the worker. Binds `config.host` (default `127.0.0.1`) on `config.workerPort`. */
export async function startWorker(opts: WorkerOptions): Promise<WorkerHandle> {
  const config = resolveDaemonConfig(opts.config);
  const version = opts.version ?? readVersion();
  const handler = createWorkerFetch(opts, version);
  const listenPort = opts.port ?? config.workerPort;
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65_535) {
    throw new RangeError(`worker port must be an integer 0-65535, got ${listenPort}`);
  }
  // Bun supplies the server itself as RequestPeer, including server.timeout(request, sec).
  const server = Bun.serve({ hostname: config.host, port: listenPort, fetch: handler });
  const port = server.port ?? listenPort;
  let stopped: Promise<void> | null = null;
  return {
    url: hostUrl(config.host, port),
    hostname: config.host,
    port,
    stop: () => (stopped ??= server.stop(true)),
  };
}

// ── Restate admin / ingress helpers ─────────────────────────────────────────

export interface DeploymentRegistration {
  id?: string;
  services: string[];
  raw: unknown;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Register (or force-re-register) the worker with a Restate admin:
 * `POST <adminUrl>/deployments` with `{ uri, force: true }`. `use_http_11` is
 * sent too because `Bun.serve` speaks HTTP/1.1 only; without it Restate tries
 * h2c prior-knowledge and discovery fails. Throws on a non-2xx answer with the
 * admin's error body, never swallows it.
 */
export async function registerDeployment(
  adminUrl: string,
  workerUrl: string,
  opts: { timeoutMs?: number; fetch?: typeof globalThis.fetch } = {},
): Promise<DeploymentRegistration> {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const res = await doFetch(`${trimBase(adminUrl)}/deployments`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ uri: workerUrl, force: true, use_http_11: true }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`restate deployment registration failed (${res.status} ${res.statusText}): ${text.trim() || "(empty body)"}`);
  }
  let raw: unknown = null;
  try {
    raw = text === "" ? null : JSON.parse(text);
  } catch {
    throw new Error(`restate deployment registration returned non-JSON body: ${text.slice(0, 200)}`);
  }
  const services: string[] = [];
  let id: string | undefined;
  if (isRecord(raw)) {
    if (typeof raw.id === "string") id = raw.id;
    if (Array.isArray(raw.services)) {
      for (const s of raw.services) if (isRecord(s) && typeof s.name === "string") services.push(s.name);
    }
  }
  return { ...(id !== undefined ? { id } : {}), services, raw };
}

export interface QuotaPollingBootstrapResult {
  adapter: string;
  ok: boolean;
  error?: string;
}

/**
 * Start each adapter's QuotaPool poll loop through the ingress (one-way sends,
 * so a slow first probe never blocks worker startup). `startPolling` is a no-op
 * on an already-running loop at the same cadence, so this is safe on restart.
 * Per-adapter failures are reported, not thrown.
 */
export async function bootstrapQuotaPolling(
  ingressUrl: string,
  adapters: readonly string[],
  opts: { accountsConfigPath?: string; intervalMs?: number; fetch?: typeof globalThis.fetch } = {},
): Promise<QuotaPollingBootstrapResult[]> {
  const client = createDaemonClient(ingressUrl, opts.fetch ? { fetch: opts.fetch } : {});
  const req = opts.intervalMs !== undefined ? { intervalMs: opts.intervalMs } : {};
  const config = loadOptionalAccounts(opts.accountsConfigPath);
  const keys = [...new Set(adapters.flatMap(name => routingAccounts(config, name).map(pool => pool.poolKey)))];
  const settled = await Promise.allSettled(keys.map((a) => client.quotaPoolSend(a).startPolling(req)));
  return settled.map((s, i) => {
    const adapter = keys[i] ?? "";
    if (s.status === "fulfilled") return { adapter, ok: true };
    return { adapter, ok: false, error: s.reason instanceof Error ? s.reason.message : String(s.reason) };
  });
}

// ── Entry point ─────────────────────────────────────────────────────────────

const SHUTDOWN_DEADLINE_MS = 5_000;

async function main(): Promise<void> {
  const cfg = defaultDaemonConfig();
  const cooldownPath = defaultCooldownPath();
  const runtime = createRuntime({
    accountsConfigPath: defaultAccountsConfigPath(),
    pluginDirs: defaultPluginDirs(),
    governorDir: governorDir(),
    cooldownPath,
    quotaSamplesPath: defaultQuotaSamplesPath(),
    routeHistoryPath: defaultRouteHistoryPath(),
    routerConfigPath: defaultRouterConfigPath(),
    jobStoreOptions: {
      ledger: (entry) => appendLedger(entry),
      pidRegistryPath: defaultPidRegistryPath(),
      historyPath: defaultJobHistoryPath(),
      cooldownPath,
    },
  });
  const exec = createRuntimeExecutor(runtime);
  const worker = await startWorker({ exec, config: cfg, api: { runtime, daemon: createDaemonClient(cfg.ingressUrl) } });
  log(`sdd daemon worker listening on ${worker.url} (services: ${DAEMON_SERVICE_NAMES.join(", ")})`);
  log(describeApiReach(worker.hostname, worker.port));

  let shuttingDown = false;
  const shutdown = (reason: string, exitCode = 0): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${reason}, shutting down worker`);
    const force = setTimeout(() => {
      log(`worker shutdown exceeded ${SHUTDOWN_DEADLINE_MS}ms, forcing exit`);
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS);
    force.unref?.();
    void worker
      .stop()
      .catch((e: unknown) => log("error stopping worker:", e instanceof Error ? e.message : String(e)))
      .then(() => runtime.jobStore.shutdown())
      .catch((e: unknown) => log("error reaping jobs:", e instanceof Error ? e.message : String(e)))
      .finally(() => {
        clearTimeout(force);
        process.exit(exitCode);
      });
  };
  process.on("SIGINT", () => shutdown("received SIGINT"));
  process.on("SIGTERM", () => shutdown("received SIGTERM"));

  try {
    const reg = await registerDeployment(cfg.adminUrl, worker.url);
    log(`registered with restate admin ${cfg.adminUrl}${reg.id ? ` as ${reg.id}` : ""}`);
  } catch (e) {
    // An unregistered worker would still pass /healthz while Restate can never
    // call it, so fail loudly instead of idling as a "healthy" dead end.
    shutdown(`deployment registration failed: ${e instanceof Error ? e.message : String(e)}`, 1);
    return;
  }

  const adapters = (await exec.listAdapters()).filter((a) => a.supportsLimits).map((a) => a.name);
  const results = await bootstrapQuotaPolling(cfg.ingressUrl, adapters, { accountsConfigPath: runtime.accountsConfigPath });
  for (const r of results) {
    if (!r.ok) log(`quota polling bootstrap failed for ${r.adapter}: ${r.error ?? "unknown error"}`);
  }
  log(`quota polling started for ${results.filter((r) => r.ok).length}/${results.length} adapter(s)`);
}

if (import.meta.main) {
  main().catch((e: unknown) => {
    log("worker failed to start:", e instanceof Error ? e.stack ?? e.message : String(e));
    process.exit(1);
  });
}
