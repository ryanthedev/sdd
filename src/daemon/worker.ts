import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { openStateDb, stateDbPath } from "../lib/state-db.ts";
import { createSessionStore, startQuotaPoller } from "./local-state.ts";
import { defaultAccountsConfigPath } from "../lib/accounts.ts";
import { defaultCooldownPath } from "../lib/cooldown.ts";
import { defaultQuotaSamplesPath, defaultRouteHistoryPath, defaultRouterConfigPath } from "../lib/credit-policy.ts";
import { defaultJobHistoryPath } from "../lib/job-history.ts";
import { appendLedger, ledgerPath } from "../lib/ledger.ts";
import { log } from "../lib/log.ts";
import { defaultPidRegistryPath } from "../lib/pid-registry.ts";
import { readVersion } from "../register.ts";
import { defaultPluginDirs } from "../lib/plugins.ts";
import { createRuntime } from "../tools/runtime.ts";
import { DAEMON_SERVICE_NAMES, defaultDaemonConfig, hostUrl } from "./client.ts";
import { defaultTryLock } from "./manager.ts";
import { createRuntimeExecutor, type DaemonExecutor } from "./executor.ts";
import { WakeOutbox } from "./wakes.ts";
import { localHeaders, createHttpApiHandler, HTTP_API_PREFIX, remoteClientRefused, type HttpApiDeps } from "./http-api.ts";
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
  api?: HttpApiDeps;
}

export interface HealthzBody {
  ok: true;
  version: string;
  services: string[];
  /** Only a worker with durable dispatch names these. */
  protocol?: number;
  serviceId?: string;
  /** The commit this process started from. Null when its source is no Git checkout. */
  commit?: string | null;
}

/** Same number as `GET /v1/dispatches` gives. A test holds the two together. */
export const DURABLE_PROTOCOL = 2;

function sourceCommit(): string | null {
  const git = Bun.spawnSync(["git", "-C", import.meta.dir, "rev-parse", "HEAD"], { stderr: "ignore" });
  return git.success ? git.stdout.toString().trim() : null;
}

/** Where the worker learns a request's peer address. `Bun.Server` satisfies it as-is. */
export interface RequestPeer {
  timeout?(request: Request, sec: number): void;
  requestIP(request: Request): { address: string } | null;
}

/**
 * The worker's request handler: `/healthz` first, then `/v1/*` (when mounted,
 * loopback peers only), otherwise 404.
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

function isApiPath(request: Request): boolean {
  try {
    const path = new URL(request.url).pathname;
    return path === "/mcp" || path.startsWith(HTTP_API_PREFIX);
  } catch {
    return false;
  }
}

/** Build the fetch handler serving `/healthz`, and (with `opts.api`) `/v1/*` and `/mcp`. */
export function createWorkerFetch(opts: WorkerOptions, version: string): WorkerFetch {
  const services = DAEMON_SERVICE_NAMES;
  const durable = opts.api?.runtime.jobStore.durable;
  const health: HealthzBody = {
    ok: true, version, services: [...services],
    ...(durable && {
      // A planner service has no session database behind it.
      services: opts.api?.daemon ? [...services] : [],
      protocol: DURABLE_PROTOCOL, serviceId: durable.serviceId, commit: sourceCommit(),
    }),
  };
  const httpApi = opts.api ? createHttpApiHandler({ version, services: health.services, ...opts.api }) : null;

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
    return new Response("Not found", { status: 404 });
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

// ── Entry point ─────────────────────────────────────────────────────────────

const SHUTDOWN_DEADLINE_MS = 5_000;

export async function startStandaloneWorker(opts: WorkerOptions & { api: HttpApiDeps }): Promise<WorkerHandle> {
  const { runtime } = opts.api;
  const config = resolveDaemonConfig(opts.config);
  const db = openStateDb(stateDbPath(runtime.quotaSamplesPath ?? defaultQuotaSamplesPath()));
  const session = createSessionStore(db, opts.exec, config);
  const daemon = {
    sessionTurn: async (id, req) => await session(id).turn(req),
    getSessionState: async id => await session(id).getState(),
    closeSession: async id => await session(id).close(),
  } satisfies NonNullable<HttpApiDeps["daemon"]>;
  runtime.daemon = {
    probe: async () => ({ healthy: true, worker: true }),
    client: () => ({ session }),
  };
  try {
    const wakes = new WakeOutbox(db, runtime.jobStore);
    const worker = await startWorker({ ...opts, api: { ...opts.api, daemon, wakes } });
    try {
      wakes.start();
    } catch (error) {
      await worker.stop();
      throw error;
    }
    const poller = startQuotaPoller(db, opts.exec, config.pollIntervalMs, runtime.accountsConfigPath);
    let stopped: Promise<void> | undefined;
    return {
      ...worker,
      stop: () => stopped ??= Promise.all([worker.stop(), poller.stop(), wakes.stop()]).then(() => db.close()),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** The ordinary worker, or with `plannerDir` the planner service, which keeps all its state in that folder. */
export async function runWorker(plannerDir?: string): Promise<void> {
  const cfg = defaultDaemonConfig();
  // Held until this process ends, however it ends. Two services on one database would each miss the other's jobs.
  if (plannerDir !== undefined && !defaultTryLock(join(plannerDir, "service.lock"))) {
    throw new Error(`another planner service uses ${plannerDir}`);
  }
  const own = (path: string) => plannerDir === undefined ? path : join(plannerDir, basename(path));
  const ledger = own(ledgerPath());
  const cooldownPath = own(defaultCooldownPath());
  const runtime = createRuntime({
    accountsConfigPath: defaultAccountsConfigPath(),
    pluginDirs: defaultPluginDirs(),
    cooldownPath,
    ledgerPath: ledger,
    quotaSamplesPath: own(defaultQuotaSamplesPath()),
    routeHistoryPath: own(defaultRouteHistoryPath()),
    routerConfigPath: defaultRouterConfigPath(),
    jobStoreOptions: {
      ...(plannerDir !== undefined ? { durablePath: join(plannerDir, "planner.db") } : {}),
      ledger: (entry) => appendLedger(entry, ledger),
      pidRegistryPath: own(defaultPidRegistryPath()),
      historyPath: own(defaultJobHistoryPath()),
      cooldownPath,
    },
  });
  const exec = createRuntimeExecutor(runtime);
  // Sessions, wakes and quota polls stay with the ordinary worker.
  const start = plannerDir === undefined ? startStandaloneWorker : startWorker;
  const worker = await start({ exec, config: cfg, api: { runtime } });
  log(`sdd daemon worker listening on ${worker.url}`);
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


}

if (import.meta.main) {
  // Strict, so a planner without its folder can't start as a second ordinary worker.
  const { planner } = parseArgs({ options: { planner: { type: "string" } } }).values;
  runWorker(planner).catch((e: unknown) => {
    log("worker failed to start:", e instanceof Error ? e.stack ?? e.message : String(e));
    process.exit(1);
  });
}
