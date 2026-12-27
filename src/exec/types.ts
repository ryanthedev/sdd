/**
 * Public types for `sdd/exec` — the embeddable harness execution library.
 *
 * Zero dependency on Restate, MCP, or the HTTP daemon so both `sdd` adapters
 * and external detached round supervisors (Mac + Linux `floor-round`) can
 * import and bundle it directly.
 */
import type { UsageRecord } from "../types.ts";

export type HarnessName = "claude" | "codex" | "agy";

/**
 * Output contract mode:
 *   - `"none"` (raw): prompt is delivered verbatim; builders and JSON reviewers
 *     are not forced into `VERDICT:` / `## Findings` or `AGY_RESULT:`.
 *   - `"review"`: appends and validates the harness's review contract markers.
 */
export type ContractMode = "none" | "review";

/**
 * 3-limit watchdog configuration plus post-turn grace reaping.
 *
 * - `wallMs`: hard wall-clock ceiling for the entire process.
 * - `idleMs`: max silence without stdout/stderr output or stream events.
 * - `toolStallMs`: max time an active tool call may run without a `tool_progress`
 *   heartbeat (distinct from idle: `tool_progress` resets both `toolStallMs` and
 *   `idleMs` without ending the tool).
 * - `turnEndGraceMs`: grace period after a `turn_end` event to reap hanging
 *   background tasks / open pipes while preserving the completed turn result.
 * - `killGraceMs`: SIGTERM -> SIGKILL escalation delay (default 1500 ms).
 */
export interface WatchdogConfig {
  wallMs?: number;
  idleMs?: number;
  toolStallMs?: number;
  turnEndGraceMs?: number;
  killGraceMs?: number;
}

export type KillReason = "wall" | "idle" | "tool_stall" | "turn_end_grace" | "abort";

/** Per-turn token counts and USD estimate normalized across claude, codex, and agy. */
export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  thinking: number;
  totalTokens: number;
  costUsd: number | null;
  costIsEstimate: boolean;
  model: string | null;
  turns: number;
}

/** Previous cumulative totals for resumed-session delta subtraction. */
export interface UsageBaseline {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  thinking?: number;
  costUsd?: number | null;
  turns?: number;
}

/** Normalized live stream events emitted by `createStreamDecoder` and `execHarness`. */
export type StreamEvent =
  | { type: "init"; harness: HarnessName; sessionId?: string; model?: string; raw?: unknown }
  | { type: "text"; text: string; delta?: boolean; raw?: unknown }
  | { type: "thinking"; text: string; delta?: boolean; raw?: unknown }
  | { type: "tool_start"; toolId?: string; toolName: string; input?: unknown; raw?: unknown }
  | { type: "tool_progress"; toolId?: string; toolName?: string; elapsedMs?: number; detail?: string; raw?: unknown }
  | { type: "tool_end"; toolId?: string; toolName?: string; isError?: boolean; output?: string; raw?: unknown }
  | { type: "usage"; usage: TokenUsage; raw?: unknown }
  | { type: "turn_end"; sessionId?: string; resultText?: string; isError?: boolean; usage?: TokenUsage; raw?: unknown }
  | { type: "error"; message: string; code?: string; raw?: unknown }
  | { type: "raw"; stream: "stdout" | "stderr"; line: string };

/** Allowlisted per-job worker environment variable names. */
export const WORKER_ENV_ALLOWLIST = [
  "FLOOR_WORKER",
  "FLOOR_RUN_ID",
  "DEVICEPOOL_OWNER",
  "FLOOR_SCRATCH",
  "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS",
  "CLAUDE_CODE_DISABLE_ADVISOR_TOOL",
  "FORCE_PROMPT_CACHING_5M",
] as const;

export type WorkerEnvKey = (typeof WORKER_ENV_ALLOWLIST)[number];

/** Explicit worker environment hygiene options. */
export interface WorkerEnvOptions {
  /** Allowlisted per-job env overrides (throws TypeError on non-allowlisted keys). */
  overrides?: Partial<Record<WorkerEnvKey, string>>;
  /** Sets `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` when true. */
  disableBackgroundTasks?: boolean;
  /** Sets `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` when true. */
  disableAdvisorTool?: boolean;
  /** Sets `FORCE_PROMPT_CACHING_5M=1` when true. */
  forcePromptCaching5m?: boolean;
  /** Optional extra allowlist patterns (exact names or trailing `*` prefixes). */
  allowlist?: readonly string[];
  /** Base environment to filter from; defaults to `process.env`. */
  sourceEnv?: NodeJS.ProcessEnv;
  /** Optional account isolation overrides (e.g. `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `HOME`). */
  accountEnv?: Readonly<Record<string, string>>;
}

export interface OutputChunk {
  stream: "stdout" | "stderr";
  text: string;
}

export interface ExecOptions {
  harness: HarnessName;
  prompt: string;
  cwd: string;
  /** Override the executable path (defaults to `harness`). */
  binary?: string;
  model?: string;
  effort?: string;
  readOnly?: boolean;
  /**
   * For `claude` with `readOnly: true`, defaults to `true`, emitting
   * `--permission-mode default --tools Read,Grep,Glob --allowedTools Read,Grep,Glob --strict-mcp-config --mcp-config '{"mcpServers":{}}'`
   * so Haiku is not silently swapped to Sonnet by `--permission-mode plan`.
   */
  haikuSafeReadOnly?: boolean;
  /** Defaults to `"none"` (raw mode). Pass `"review"` to inject & validate review markers. */
  contract?: ContractMode;
  /**
   * Stdin prompt delivery mode:
   *   - `"auto"` (default): deliver via stdin when prompt UTF-8 byte length exceeds
   *     `STDIN_AUTO_THRESHOLD_BYTES` (64 KiB, well under Linux 128 KiB `MAX_ARG_STRLEN`).
   *   - `true`: always deliver prompt via stdin.
   *   - `false`: always pass prompt as an argv element.
   */
  stdinPrompt?: boolean | "auto";
  /** Enable structured live streaming flags (default `true`). */
  stream?: boolean;
  addDir?: string;
  images?: string[];
  audio?: string[];
  video?: string[];
  serviceTier?: string;
  skipGitRepoCheck?: boolean;
  noServer?: boolean;
  stateful?: boolean;
  sessionId?: string;
  resumeSessionId?: string;
  forkSession?: boolean;
  /** Previous cumulative usage for resumed-session delta subtraction. */
  usageBaseline?: UsageBaseline;
  watchdogs?: WatchdogConfig;
  env?: WorkerEnvOptions;
  signal?: AbortSignal;
  /** Audit and reap any surviving descendants in the detached process group after exit (default `true`). */
  auditDescendants?: boolean;
  /** Max retained characters per stream in memory (default 2 MiB). */
  maxOutputChars?: number;
  onEvent?: (event: StreamEvent) => void;
  onOutput?: (chunk: OutputChunk) => void;
}

export interface BuiltExecCommand {
  argv: string[];
  stdinText: string | null;
  finalPrompt: string;
}

export interface DescendantAudit {
  leakedPids: number[];
  reapedPids: number[];
}

export interface ExecResult {
  status: "done" | "failed";
  harness: HarnessName;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  killReason?: KillReason;
  /** Final extracted assistant text (or raw stdout when non-streaming). */
  text: string;
  stdout: string;
  stderr: string;
  durationMs: number;
  sessionId?: string;
  usage: TokenUsage | null;
  /** Ledger-compatible UsageRecord derived from `usage`. */
  usageRecord: UsageRecord | null;
  descendantAudit: DescendantAudit;
  eventsCount: number;
  summary: string;
}
