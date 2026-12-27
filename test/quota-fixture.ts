import { DEFAULT_DAEMON_CONFIG, type QuotaProbeRecord } from "../src/daemon/types.ts";
export function emptyQuotaProbeRecord(adapter: string): QuotaProbeRecord {
  return {
    adapter,
    snapshot: null,
    limitsError: null,
    lastRefreshedAt: null,
    pollIntervalMs: DEFAULT_DAEMON_CONFIG.pollIntervalMs,
    cooldown: null,
  };
}
