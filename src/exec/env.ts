/**
 * Explicit worker environment hygiene for `sdd/exec`.
 *
 * Filters child process environments to safe base keys + harness allowlist +
 * allowlisted worker keys (`FLOOR_WORKER`, `FLOOR_RUN_ID`, `DEVICEPOOL_OWNER`,
 * `FLOOR_SCRATCH`, plus optional Claude Code hygiene toggles). Rejects any
 * non-allowlisted override key loudly with `TypeError`.
 */
import { WORKER_ENV_ALLOWLIST, type HarnessName, type WorkerEnvKey, type WorkerEnvOptions } from "./types.ts";

const WORKER_ENV_SET: ReadonlySet<string> = new Set(WORKER_ENV_ALLOWLIST);

const BASE_ENV_PATTERNS: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "COLORTERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_*",
  "TZ",
  "XDG_*",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "SSH_AUTH_SOCK",
  "DBUS_SESSION_BUS_ADDRESS",
  "GH_TOKEN",
  "SDD_LEDGER_PATH",
  "SDD_EXTRA_ENV",
  "BUN_INSTALL",
  "CI",
];

export const HARNESS_ENV_ALLOWLISTS: Readonly<Record<HarnessName, readonly string[]>> = {
  claude: [
    "ANTHROPIC_*",
    "CLAUDE_*",
    "AWS_*",
    "CLOUD_ML_REGION",
    "VERTEX_REGION_*",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "API_TIMEOUT_MS",
    "MAX_THINKING_TOKENS",
    "DISABLE_TELEMETRY",
    "FORCE_PROMPT_CACHING_5M",
  ],
  codex: [
    "OPENAI_*",
    "CODEX_*",
    "AZURE_OPENAI_*",
    "ENGRAM_*",
  ],
  agy: [
    "AGY_*",
    "ANTIGRAVITY_*",
    "GEMINI_*",
    "GOOGLE_*",
  ],
};

const ACCOUNT_ISOLATION_KEYS: ReadonlySet<string> = new Set([
  "HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
]);

function envKeyMatches(key: string, patterns: readonly string[]): boolean {
  for (const pat of patterns) {
    if (pat.endsWith("*")) {
      if (key.startsWith(pat.slice(0, -1))) return true;
    } else if (key === pat) {
      return true;
    }
  }
  return false;
}

function assertValidEnvValue(key: string, value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError(`sdd/exec env: override "${key}" must be a string, got ${typeof value}`);
  }
  if (value.includes("\0")) {
    throw new TypeError(`sdd/exec env: override "${key}" must not contain NUL bytes`);
  }
  return value;
}

function parseDepth(raw: string | undefined): number {
  if (!raw) return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Build a clean child environment for a harness run.
 *
 * - Keeps safe base keys, harness-specific allowlist keys, any `SDD_EXTRA_ENV`
 *   keys, and ambient allowlisted worker keys (`FLOOR_WORKER`, `FLOOR_RUN_ID`,
 *   `DEVICEPOOL_OWNER`, `FLOOR_SCRATCH`, etc.).
 * - Applies explicit `opts.overrides` strictly validated against
 *   `WORKER_ENV_ALLOWLIST` (unknown keys throw `TypeError`).
 * - Applies optional Claude hygiene flags (`disableBackgroundTasks`,
 *   `disableAdvisorTool`, `forcePromptCaching5m`).
 */
export function buildExecEnv(
  harness: HarnessName,
  opts: WorkerEnvOptions = {},
): NodeJS.ProcessEnv {
  const sourceEnv = opts.sourceEnv ?? process.env;
  const harnessAllowlist = HARNESS_ENV_ALLOWLISTS[harness];
  const extraAllowlist = opts.allowlist ?? [];
  const sddExtra = (sourceEnv.SDD_EXTRA_ENV ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (
      envKeyMatches(k, BASE_ENV_PATTERNS) ||
      envKeyMatches(k, harnessAllowlist) ||
      WORKER_ENV_SET.has(k) ||
      (extraAllowlist.length > 0 && envKeyMatches(k, extraAllowlist)) ||
      (sddExtra.length > 0 && envKeyMatches(k, sddExtra))
    ) {
      out[k] = v;
    }
  }

  // Account isolation overrides (only known isolation keys or harness allowlist).
  if (opts.accountEnv) {
    for (const [k, v] of Object.entries(opts.accountEnv)) {
      if (ACCOUNT_ISOLATION_KEYS.has(k) || envKeyMatches(k, harnessAllowlist)) {
        out[k] = assertValidEnvValue(k, v);
      }
    }
  }

  // Explicit per-job worker env overrides — strictly allowlisted.
  if (opts.overrides) {
    for (const [k, v] of Object.entries(opts.overrides)) {
      if (v === undefined) continue;
      if (!WORKER_ENV_SET.has(k)) {
        throw new TypeError(
          `sdd/exec env: override "${k}" is not in WORKER_ENV_ALLOWLIST (${WORKER_ENV_ALLOWLIST.join(", ")})`,
        );
      }
      out[k as WorkerEnvKey] = assertValidEnvValue(k, v);
    }
  }

  // Optional Claude hygiene toggles (explicit booleans win over ambient).
  if (opts.disableBackgroundTasks === true) {
    out.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
  } else if (opts.disableBackgroundTasks === false) {
    delete out.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS;
  }

  if (opts.disableAdvisorTool === true) {
    out.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = "1";
  } else if (opts.disableAdvisorTool === false) {
    delete out.CLAUDE_CODE_DISABLE_ADVISOR_TOOL;
  }

  if (opts.forcePromptCaching5m === true) {
    out.FORCE_PROMPT_CACHING_5M = "1";
  } else if (opts.forcePromptCaching5m === false) {
    delete out.FORCE_PROMPT_CACHING_5M;
  }

  out.SDD_DEPTH = String(parseDepth(sourceEnv.SDD_DEPTH) + 1);
  return out;
}
