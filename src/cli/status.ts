import { parseArgs } from "node:util";
import type { SddHttpClientOptions } from "../daemon/http-client.ts";
import { buildOverview, type SddOverview } from "../lib/overview.ts";
import { createCliRuntime } from "./runtime.ts";
import type { CliIo } from "./sdd.ts";

export interface StatusDeps extends Partial<CliIo> {
  fetch?: SddHttpClientOptions["fetch"];
  local?: (refresh: boolean) => Promise<SddOverview>;
}

async function localOverview(refresh: boolean) {
  const rt = createCliRuntime();
  try {
    return await buildOverview(rt, { refresh });
  } finally {
    await rt.jobStore.shutdown();
  }
}

function headroom(pct: number | null) {
  if (pct === null) return "[??????????] n/a";
  const n = Math.min(10, Math.max(0, Math.round(pct / 10)));
  return "[" + "#".repeat(n) + "-".repeat(10 - n) + "] " + Math.round(pct) + "%";
}

function usd(value: number | null) {
  return value === null ? "unavailable" : "$" + value.toFixed(2);
}

function dashboard({ version, pools, jobs, spend, plugins }: SddOverview, source: string) {
  const prepaid = pools.filter(p => p.tier === "prepaid");
  const labels = prepaid.map(p => p.account ? p.adapter + "@" + p.account : p.adapter);
  const width = Math.max(14, ...labels.map(label => label.length));
  return [
    `sdd v${version}  (${source})`,
    "Prepaid headroom",
    ...prepaid.map((p, i) => `  ${labels[i]!.padEnd(width)} ${headroom(p.headroomPct)}  ${p.status}${p.limitsUnavailable ? " (limits unavailable)" : ""}`),
    ...(!prepaid.length ? ["  none"] : []),
    `Jobs  ${jobs.running} running / ${jobs.total} total`,
    ...jobs.recent.map(j => `  ${j.jobId}  ${j.adapter}/${j.kind}  ${j.state} ${j.errorCode ?? ""}`.trimEnd()),
    "Metered spend (USD) and active reservations",
    ...(!spend.ledgerAvailable ? ["  ledger unavailable"] : []),
    ...(!spend.reservationsAvailable ? ["  reservations unavailable"] : []),
    ...spend.providers.map(p => `  ${p.adapter}  24h ${usd(p.last24hUsd)}  month ${usd(p.monthUsd)}  reserved ${usd(p.reservedUsd)}`),
    ...(!spend.providers.length && spend.ledgerAvailable && spend.reservationsAvailable ? ["  none"] : []),
    `Plugins  ${plugins.loaded} loaded / ${plugins.skipped} skipped`,
  ].join("\n");
}

export async function runStatus(argv: readonly string[], deps: StatusDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? (s => process.stdout.write(s));
  const stderr = deps.stderr ?? (s => process.stderr.write(s));
  let exit = 2;
  try {
    const { values } = parseArgs({ args: [...argv], options: {
      json: { type: "boolean" }, refresh: { type: "boolean" }, url: { type: "string" },
    } });
    const refresh = values.refresh === true;
    const { createSddHttpClient } = await import("../daemon/http-client.ts");
    const client = createSddHttpClient({ baseUrl: values.url, fetch: deps.fetch, timeoutMs: 30_000 });
    exit = 1;
    let source = "daemon";
    try {
      await client.health({ signal: AbortSignal.timeout(3000) });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ECONNREFUSED")) throw error;
      source = "local";
    }
    if (source === "daemon" && refresh) {
      // The overview endpoint is cached-only. Warm the same worker's limits cache.
      const { adapters } = await client.adapters();
      await client.gate({ refresh: true, candidates: adapters.map(a => a.name) });
    }
    const data = source === "daemon" ? await client.overview() : await (deps.local ?? localOverview)(refresh);
    stdout((values.json ? JSON.stringify({ ok: true, ...data, source }, null, 2) : dashboard(data, source)) + "\n");
    return 0;
  } catch (error) {
    stderr(`sdd status: ${String(error)}\n`);
    return exit;
  }
}
