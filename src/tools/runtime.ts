/**
 * Runtime — the shared state the six MCP tools operate on: one `JobStore`
 * instance (spawn/lifecycle/reaping, owned by Phase 2) plus the directory the
 * adapters are discovered from. Kept as a plain data holder (no methods, no
 * hidden behavior) so each tool factory can depend on exactly the two things
 * it needs and tests can construct an isolated `Runtime` pointing at a
 * throwaway adapters dir + a throwaway JobStore log dir.
 *
 * `listAdapters`/`findAdapter` are free functions rather than Runtime methods:
 * they call `discoverAdapters` fresh on every invocation (directory-scan
 * discovery is designed to pick up a newly dropped adapter file without a
 * restart — see Phase 1), so there is no cache to keep in sync with Runtime.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAdapters, discoverAdaptersFromDirs, extraAdapterDirs } from "../adapters/discover.ts";
import type { Adapter } from "../adapters/types.ts";
import { discoverPlugins } from "../lib/plugins.ts";
import { guardedStoreOptions } from "../lib/spend-guard.ts";
import { JobStore, type JobStoreOptions } from "../lib/jobs.ts";
import type { DaemonAccess } from "./daemon-access.ts";
import { LocalJobBackend, type JobBackend } from "./job-backend.ts";

/** `src/adapters` resolved relative to this module — the production adapters dir. */
const DEFAULT_ADAPTERS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "adapters");

export interface Runtime {
  jobStore: JobStore;
  adaptersDir: string;
  pluginDirs?: readonly string[];
  /** Ledger / budget file overrides (tests). Undefined = the standard resolution in lib/ledger.ts. */
  ledgerPath?: string;
  budgetPath?: string;
  /** Claude usage-governor state dir. Undefined = governor not reported (tests); the server passes the real dir. */
  governorDir?: string;
  /** Cross-process quota cooldown store path. Undefined = in-memory only (tests). */
  cooldownPath?: string;
  /** Accounts config (`~/.config/sdd/accounts.json`). Undefined = no named accounts (tests); the server passes the real path. */
  accountsConfigPath?: string;
  /** Rolling quota sample log path for 24h pacing. Undefined = in-memory only (tests). */
  quotaSamplesPath?: string;
  /** Router / credit-policy config path (`~/.config/sdd/router.json`). Undefined = defaults (tests). */
  routerConfigPath?: string;
  /** Committed route-selection history (weighted routing). Undefined = none (tests). */
  routeHistoryPath?: string;
  /** Durable-daemon access for the session/workflow tools. Undefined = the env-resolved default (`defaultDaemonAccess`). */
  daemon?: DaemonAccess;
  /**
   * Where the job tools (dispatch/status/result/wait/cancel/list_jobs) run jobs. `createRuntime` always
   * sets the in-process `LocalJobBackend` over `jobStore`; only `register.ts` swaps in the daemon plane
   * (`SDD_JOB_PLANE=daemon`). Undefined (a hand-built Runtime) = local.
   */
  jobBackend?: JobBackend;
}

export interface RuntimeOptions {
  ledgerPath?: string;
  budgetPath?: string;
  governorDir?: string;
  cooldownPath?: string;
  accountsConfigPath?: string;
  quotaSamplesPath?: string;
  routerConfigPath?: string;
  routeHistoryPath?: string;
  /** Inject daemon health + client (tests run hermetically without a live daemon). */
  daemon?: DaemonAccess;
  /** Override for tests — a temp dir with fixture adapter files. */
  adaptersDir?: string;
  pluginDirs?: readonly string[];
  jobStoreOptions?: JobStoreOptions;
}

export function createRuntime(opts: RuntimeOptions = {}): Runtime {
  const accountsConfigPath = opts.accountsConfigPath ?? opts.jobStoreOptions?.accountsConfigPath;
  const jobStore = new JobStore(guardedStoreOptions(opts, { ...opts.jobStoreOptions, accountsConfigPath }));
  return {
    jobStore,
    accountsConfigPath,
    jobBackend: new LocalJobBackend(jobStore),
    pluginDirs: opts.pluginDirs ?? [],
    adaptersDir: opts.adaptersDir ?? DEFAULT_ADAPTERS_DIR,
    ledgerPath: opts.ledgerPath,
    budgetPath: opts.budgetPath,
    governorDir: opts.governorDir,
    cooldownPath: opts.cooldownPath,
    quotaSamplesPath: opts.quotaSamplesPath,
    routerConfigPath: opts.routerConfigPath,
    routeHistoryPath: opts.routeHistoryPath,
    ...(opts.daemon !== undefined ? { daemon: opts.daemon } : {}),
  };
}

export function listAdapters(rt: Runtime, pluginAdapters = discoverPlugins(rt.pluginDirs).adapters): Adapter[] {
  const extras = rt.adaptersDir === DEFAULT_ADAPTERS_DIR ? extraAdapterDirs() : [];
  const base = extras.length ? discoverAdaptersFromDirs([rt.adaptersDir, ...extras]) : discoverAdapters(rt.adaptersDir);
  const adapters = new Map(base.map(a => [a.name, a]));
  for (const adapter of pluginAdapters) adapters.set(adapter.name, adapter);
  return [...adapters.values()];
}

export function findAdapter(rt: Runtime, name: string): Adapter | undefined {
  return listAdapters(rt).find((a) => a.name === name);
}
