/**
 * `sdd/exec` — embeddable harness execution library.
 *
 * Zero dependency on Restate, MCP, or the HTTP daemon so both `sdd` adapters
 * and external detached round supervisors (Mac + Linux `floor-round`) can
 * import and bundle it directly.
 */
import { readVersion } from "../lib/version.ts";

export const EXEC_VERSION: string = readVersion();

export {
  CLAUDE_HAIKU_SAFE_READ_ONLY_FLAGS,
  STDIN_AUTO_THRESHOLD_BYTES,
  buildExecArgv,
} from "./argv.ts";

export {
  HARNESS_ENV_ALLOWLISTS,
  buildExecEnv,
} from "./env.ts";

export {
  auditAndReapDescendants,
  execHarness,
} from "./process.ts";

export {
  createStreamDecoder,
  type StreamDecoder,
  type StreamDecoderState,
} from "./stream.ts";

export {
  WORKER_ENV_ALLOWLIST,
  type BuiltExecCommand,
  type ContractMode,
  type DescendantAudit,
  type ExecOptions,
  type ExecResult,
  type HarnessName,
  type KillReason,
  type OutputChunk,
  type StreamEvent,
  type TokenUsage,
  type UsageBaseline,
  type WatchdogConfig,
  type WorkerEnvKey,
  type WorkerEnvOptions,
} from "./types.ts";

export {
  estimateCostUsd,
  parseAgyUsage,
  parseClaudeUsage,
  parseCodexUsage,
  parseHarnessUsage,
  subtractUsageBaseline,
  toUsageRecord,
  type ParseUsageOptions,
} from "./usage.ts";

export { WatchdogController } from "./watchdog.ts";
