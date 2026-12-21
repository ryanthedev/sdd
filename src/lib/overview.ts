import { readVersion } from "./version.ts";
import { gateContext, runGate } from "../tools/gate.ts";
import type { Runtime } from "../tools/runtime.ts";
import { ERROR_CODES, type ErrorCode, type Job } from "../types.ts";
import type { CandidateEvaluation } from "./credit-policy.ts";
import { ledgerPath, loadBudget, readLedgerChecked, summarizeSpend, type AdapterBudget } from "./ledger.ts";
import { discoverPluginsWithCounts } from "./plugins.ts";
import { readActiveReservations, reservationPath } from "./spend-reservations.ts";

export interface OverviewOptions {
  refresh?: boolean;
  recentLimit?: number;
  nowMs?: number;
  version?: string;
}

interface OverviewJob {
  account?: string;
  jobId: string;
  adapter: string;
  kind: string;
  state: Job["state"];
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  errorCode: ErrorCode | null;
}

interface ProviderSpend {
  adapter: string;
  last24hUsd: number | null;
  monthUsd: number | null;
  reservedUsd: number | null;
  budget: AdapterBudget | null;
}

export interface SddOverview {
  version: string;
  instanceId: string;
  pools: Pick<CandidateEvaluation, "account" | "adapter" | "tier" | "status" | "healthy" | "tight" |
    "headroomPct" | "used24hPct" | "limitsUnavailable">[];
  jobs: { running: number; total: number; recent: OverviewJob[] };
  spend: { ledgerAvailable: boolean; reservationsAvailable: boolean; providers: ProviderSpend[] };
  plugins: { loaded: number; skipped: number };
  profiles: number;
}

// History and adapter results cross a runtime boundary. Never forward free-form fields.
function identifier(value: string): string {
  return /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/.test(value) ? value : "unknown";
}

function jobMetadata(job: Job, now: number): OverviewJob {
  const end = job.finishedAt ?? (job.state === "running" ? now : null);
  return {
    jobId: identifier(job.id), adapter: identifier(job.adapter), kind: identifier(job.kind),
    ...(job.account && { account: identifier(job.account) }),
    state: job.state, startedAt: job.createdAt, finishedAt: job.finishedAt ?? null,
    durationMs: end === null ? null : Math.max(0, end - job.createdAt),
    errorCode: ERROR_CODES.find(code => code === job.result?.errorCode) ?? null,
  };
}

function spendMetadata(rt: Runtime, now: number): SddOverview["spend"] {
  const path = rt.ledgerPath ?? ledgerPath();
  const { entries, error } = readLedgerChecked({ path });
  let holds: Map<string, number> | null;
  try {
    holds = readActiveReservations(reservationPath(path), now);
  } catch {
    // Report unavailability explicitly without exposing SQLite errors or paths.
    holds = null;
  }
  const byProvider = new Map<string, typeof entries>();
  for (const entry of entries) {
    const group = byProvider.get(entry.adapter);
    if (group) group.push(entry);
    else byProvider.set(entry.adapter, [entry]);
  }
  const names = new Set(byProvider.keys());
  for (const adapter of holds?.keys() ?? []) names.add(adapter);
  const budget = loadBudget(rt.budgetPath, { include: [...names] });
  for (const adapter of Object.keys(budget)) names.add(adapter);
  const providers = [...names].sort().map(adapter => {
    const { last24h, month } = summarizeSpend(byProvider.get(adapter) ?? [], { adapter, now });
    return {
      adapter: identifier(adapter),
      last24hUsd: error === null ? last24h.costUsd : null,
      monthUsd: error === null ? month.costUsd : null,
      reservedUsd: holds ? holds.get(adapter) ?? 0 : null,
      budget: Object.hasOwn(budget, adapter) ? budget[adapter] ?? null : null,
    };
  });
  return { ledgerAvailable: error === null, reservationsAvailable: holds !== null, providers };
}

export async function buildOverview(rt: Runtime, opts: OverviewOptions = {}): Promise<SddOverview> {
  const { plugins, counts } = discoverPluginsWithCounts(rt.pluginDirs ?? []);
  const context = gateContext(rt, plugins);
  const refresh = opts.refresh === true;
  const gate = await runGate(rt, {
    candidates: context.all.map(adapter => adapter.name), cachedOnly: !refresh, warmDaemon: true, refresh,
  }, context);
  const now = opts.nowMs ?? Date.now();
  const jobs = rt.jobStore.list();
  return {
    version: opts.version ?? readVersion(),
    instanceId: rt.jobStore.instanceId,
    pools: gate.candidates.map(({ adapter, account, tier, status, healthy, tight, headroomPct, used24hPct, limitsUnavailable }) => ({
      adapter: identifier(adapter), ...(account && { account: identifier(account) }), tier, status, healthy, tight, headroomPct, used24hPct, limitsUnavailable,
    })),
    jobs: {
      running: jobs.filter(job => job.state === "running").length,
      total: jobs.length,
      recent: jobs.slice(0, Math.max(0, opts.recentLimit ?? 10)).map(job => jobMetadata(job, now)),
    },
    spend: spendMetadata(rt, now),
    plugins: counts,
    profiles: Object.keys(context.config.profiles).length,
  };
}
