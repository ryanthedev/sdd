#!/usr/bin/env bun
/**
 * `sdd` CLI entrypoint — non-MCP parity for scripts, CI, Omni Floor, Codex, AGY, and humans.
 *
 * Usage:
 *   sdd list-adapters
 *   sdd list-models [adapter]
 *   sdd account add <adapter> <name> [--login] [--plan <tier>] [--capacity <n|win=n>] [--reserve <pct>] ...
 *   sdd account set <adapter> <name> [--plan <tier|auto>] [--capacity <n|win=n|auto>] [--reserve <pct|auto>] [--priority <n|auto>] [--explicit-only <true|false>] [--label <text>] [--json]
 *   sdd account status [adapter] [name] [--view concise|capacity|windows|pace|routing] [--profile <p>] [--model <m>] [--refresh] [--json]
 *   sdd usage [adapter] [--account <name>] [--refresh] [--json]
 *   sdd profiles [--json]
 *   sdd gate [adapter] [--account <name>] [--profile <name>] [--task default|review|code|spec] [--exclude a,b] [--panel [N]] [--candidates a,b] [--model <name>] [--kind <kind>] [--allow-metered] [--refresh] [--json]
 *   sdd route [--account <name>] [--profile <name>] [--task default|review|code|spec] [--exclude a,b] [--panel [N]] [--commit] [--candidates a,b] [--model <name>] [--kind <kind>] [--allow-metered] [--refresh] [--json]
 *   sdd preflight
 *   sdd daemon start|stop|status|install|uninstall [--json]
 *   sdd session turn <sessionId> <prompt> [--account <name>] [--adapter auto|claude|codex|agy] [--profile <name>] [--cwd <dir>] [--model <m>] [--effort <e>] [--read-only] [--on-quota fail|wait|fallback] [--handoff] [--json]
 *   sdd session status <sessionId> [--json]
 *   sdd session close <sessionId> [--json]
 *   sdd workflow status <runId> [--json]
 *   sdd signal <runId> <signalName> [jsonPayload] [--json]
 *   sdd wait [--any] [--timeout-ms N] [--json] [--url <url>] <jobId...>
 */
import { resolve } from "node:path";
import {
  createDaemonClient,
  defaultDaemonConfig,
  probeDaemonHealth,
  type DaemonClient,
  type DaemonClientConfig,
} from "../daemon/client.ts";
import {
  daemonStatus,
  installLaunchAgents,
  startDaemon,
  stopDaemon,
  uninstallLaunchAgents,
  type DaemonManagerStatus,
  type DaemonProcessState,
  type LaunchAgentInstallResult,
  type LaunchAgentUninstallEntry,
  type StartDaemonResult,
  type StopDaemonResult,
} from "../daemon/manager.ts";
import type { RunWorkflowStatus } from "../daemon/run-workflow.ts";
import {
  QUOTA_POLICIES,
  type DaemonEffort,
  type QuotaPolicy,
  type SessionState,
  type SessionTurnRequest,
  type SessionTurnResult,
} from "../daemon/types.ts";
import {
  defaultRouterConfigPath,
  loadRouterConfig,
  type RouterConfig,
  type TaskKind,
} from "../lib/credit-policy.ts";
import { preflight } from "../lib/preflight.ts";
import {
  EFFORT_LEVELS,
  effectiveWeight,
  type EffortLevel,
  type ResolvedTargetOptions,
  type RoutingMode,
  targetKey,
} from "../lib/task-profiles.ts";
import { parseArgs } from "node:util";
import { runAccount } from "./account.ts";
import { formatGateDecision, runGate } from "../tools/gate.ts";
import { createListAdaptersTool } from "../tools/list-adapters.ts";
import { createListModelsTool } from "../tools/list-models.ts";
import { defaultPluginDirs, discoverPlugins, pluginDefaults } from "../lib/plugins.ts";
import { createUsageTool } from "../tools/usage.ts";

import { runDecide, DECIDE_ARGS } from "./decide.ts";
import { createCliRuntime } from "./runtime.ts";
import { runStatus } from "./status.ts";
import { runPlugin } from "./plugin.ts";
import { runWait, WAIT_ARGS, type WaitCliDeps } from "./wait.ts";

const HELP = `Usage: sdd <command> [args]

Commands:
  decide ${DECIDE_ARGS}
                               Run a metered decision batch
  list-adapters                List discovered adapters and PATH presence
  list-models [adapter]        Show live/static model catalogs
  account list|add|set|login|use|status|remove|env [adapter] [name] [options]
  account add <adapter> <name> [--login] [--activate] [--ambient|--dir <d>|--env-file <f>] [--plan <tier>] [--capacity <n|win=n>] [--reserve <pct>] [--priority <n>] [--explicit-only] [--label <text>] [--json]
                               Register an account; --login runs isolated auth first and activates only on success
  account set <adapter> <name> [--plan <tier|auto>] [--capacity <n|win=n|auto>] [--reserve <pct|auto>] [--priority <n|auto>] [--explicit-only <true|false>] [--label <text>] [--json]
                               Update routing metadata atomically (never credentials or dirs)
  account status [adapter] [name] [--view concise|capacity|windows|pace|routing] [--profile <p>] [--model <m>] [--refresh] [--json]
                               Evaluate accounts with the gate evaluator; --view routing is a dry-run rank explanation
  usage [adapter] [--account <name>] [--refresh] [--json]
                               Show Claude/Codex account quota, active cooldowns, and spend ledger
  profiles [--json]            Show built-in and router.json merged task profiles with weights and shares
  gate [adapter] [--account <name>] [--profile <name>] [--task default|review|code|spec] [--exclude a,b] [--panel [N]] [--candidates a,b] [--model <name>] [--kind <kind>] [--allow-metered] [--refresh] [--json]
                               Check pacing/quota gate and shift recommendation
  route [--account <name>] [--profile <name>] [--task default|review|code|spec] [--exclude a,b] [--panel [N]] [--commit] [--candidates a,b] [--model <name>] [--kind <kind>] [--allow-metered] [--refresh] [--json]
                               Pick the healthiest prepaid adapter/target for a task profile
  preflight                    Check video-pipeline binaries (yt-dlp, mlx_whisper, ffmpeg, uv)
  daemon start|stop|status|install|uninstall [--json]
                               Manage the Restate-backed sdd daemon and LaunchAgents (Admin UI: http://127.0.0.1:9070)
  session turn <sessionId> <prompt> [--account <name>] [--adapter auto|claude|codex|agy] [--profile <name>] [--cwd <dir>] [--model <m>] [--effort <e>] [--read-only] [--on-quota fail|wait|fallback] [--handoff] [--json]
                               Run a durable session turn through the running sdd daemon
  session status <sessionId> [--json]
                               Show durable session state from the running sdd daemon
  session close <sessionId> [--json]
                               Close a durable session in the running sdd daemon
  workflow status <runId> [--json]
                               Show durable RunWorkflow status from the running sdd daemon
  signal <runId> <signalName> [jsonPayload] [--json]
                               Send a signal to a waiting RunWorkflow in the running sdd daemon
  status [--json] [--refresh] [--url <url>]
                               Show quota, jobs, spend and plugin health
  plugin list | doctor | inspect <name> | init <name> [--dir <path>]  [--json]
  wait ${WAIT_ARGS}
                               Block on daemon jobs via /v1/jobs/wait (exit 0 done, 1 failed, 2 usage/unknown/daemon down, 124 timeout)
  --help, -h                   Show this help
`;

const VALID_TASKS = new Set<TaskKind>(["default", "review", "code", "spec"]);
const DAEMON_SUBCOMMANDS = ["start", "stop", "status", "install", "uninstall"] as const;
type DaemonSubcommand = (typeof DAEMON_SUBCOMMANDS)[number];
const SESSION_ADAPTERS = ["auto", "claude", "codex", "agy"] as const;
type SessionAdapter = (typeof SESSION_ADAPTERS)[number];
const DEFAULT_PANEL_SIZE = 10;
const MIN_PANEL_SIZE = 1;
const MAX_PANEL_SIZE = 10;

interface ProfileTargetReport {
  adapter: string;
  model?: string;
  effort?: EffortLevel;
  kind?: string;
  readOnly?: boolean;
  serviceTier?: string;
  key: string;
  effectiveWeight: number;
  targetShare: number;
}

interface ProfileReport {
  name: string;
  description?: string;
  readOnly?: boolean;
  kind?: string;
  targets: ProfileTargetReport[];
}

interface ProfilesOutput {
  routingMode: RoutingMode;
  configPath: string;
  weights: Record<string, number>;
  profiles: ProfileReport[];
}

interface ParsedGateRouteArgs {
  account?: string;
  adapter?: string;
  profile?: string;
  task?: TaskKind;
  exclude?: string[];
  panel?: number;
  commit: boolean;
  candidates?: string[];
  model?: string;
  kind?: string;
  allowMetered: boolean;
  refresh: boolean;
  json: boolean;
}

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
  return res.content.map((c) => c.text ?? "").join("\n");
}

function buildProfilesOutput(config: RouterConfig, configPath: string): ProfilesOutput {
  const profiles: ProfileReport[] = Object.values(config.profiles).map((p) => {
    const weights = p.targets.map((t) => effectiveWeight(t, config.weights));
    const totalWeight = weights.reduce((sum, w) => sum + (w > 0 ? w : 0), 0);
    const targets: ProfileTargetReport[] = p.targets.map((t, i) => {
      const w = weights[i]!;
      const share = w > 0 && totalWeight > 0 ? w / totalWeight : 0;
      const entry: ProfileTargetReport = {
        adapter: t.adapter,
        key: targetKey(t),
        effectiveWeight: w,
        targetShare: share,
      };
      if (t.model !== undefined) entry.model = t.model;
      if (t.effort !== undefined) entry.effort = t.effort;
      if (t.kind !== undefined) entry.kind = t.kind;
      if (t.readOnly !== undefined) entry.readOnly = t.readOnly;
      if (t.serviceTier !== undefined) entry.serviceTier = t.serviceTier;
      return entry;
    });
    const report: ProfileReport = { name: p.name, targets };
    if (p.description !== undefined) report.description = p.description;
    if (p.readOnly !== undefined) report.readOnly = p.readOnly;
    if (p.kind !== undefined) report.kind = p.kind;
    return report;
  });

  return {
    routingMode: config.routingMode,
    configPath,
    weights: { ...config.weights },
    profiles,
  };
}

function formatProfilesOutput(out: ProfilesOutput): string {
  const lines: string[] = [`routingMode: ${out.routingMode}`];
  for (const p of out.profiles) {
    const tags: string[] = [];
    if (p.readOnly) tags.push("readOnly");
    if (p.kind) tags.push(`kind=${p.kind}`);
    const tagStr = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
    const descStr = p.description ? ` — ${p.description}` : "";
    lines.push(`${p.name}${tagStr}${descStr}`);
    for (const t of p.targets) {
      const label = t.model ? `${t.adapter}:${t.model}` : t.adapter;
      const opts: string[] = [];
      if (t.effort) opts.push(`effort=${t.effort}`);
      if (t.kind) opts.push(`kind=${t.kind}`);
      if (t.readOnly) opts.push("readOnly");
      if (t.serviceTier) opts.push(`tier=${t.serviceTier}`);
      const optStr = opts.length > 0 ? ` ${opts.join(" ")}` : "";
      const pct = `${Math.round(t.targetShare * 100)}%`;
      const disabled = t.effectiveWeight === 0 ? " (disabled)" : "";
      lines.push(`  ${label}${optStr}  weight=${t.effectiveWeight}  share=${pct}${disabled}`);
    }
  }
  return lines.join("\n");
}

function formatPanelTargetLine(t: ResolvedTargetOptions): string {
  const parts = [t.model ? `${t.adapter}:${t.model}` : t.adapter];
  if (t.effort) parts.push(`effort=${t.effort}`);
  if (t.kind) parts.push(`kind=${t.kind}`);
  if (t.readOnly) parts.push("readOnly");
  if (t.serviceTier) parts.push(`tier=${t.serviceTier}`);
  return parts.join(" ");
}

function parsePanelCount(raw: string): ParseResult<number> {
  if (!/^-?\d+$/.test(raw)) {
    return { ok: false, error: `invalid --panel "${raw}" (expected integer ${MIN_PANEL_SIZE}..${MAX_PANEL_SIZE})` };
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < MIN_PANEL_SIZE || n > MAX_PANEL_SIZE) {
    return { ok: false, error: `invalid --panel "${raw}" (expected integer ${MIN_PANEL_SIZE}..${MAX_PANEL_SIZE})` };
  }
  return { ok: true, value: n };
}

function parseCsvList(flag: string, raw: string): ParseResult<string[]> {
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (items.length === 0) {
    return { ok: false, error: `invalid ${flag} "${raw}" (expected comma-separated list)` };
  }
  return { ok: true, value: items };
}

function parseGateRouteArgs(cmd: "gate" | "route", args: readonly string[]): ParseResult<ParsedGateRouteArgs> {
  const out: ParsedGateRouteArgs = {
    commit: false,
    allowMetered: false,
    refresh: false,
    json: false,
  };
  const positionals: string[] = [];

  const takeValue = (flag: string, inlineVal: string | undefined, idx: number): ParseResult<{ val: string; nextIdx: number }> => {
    if (inlineVal !== undefined) {
      const trimmed = inlineVal.trim();
      if (trimmed.length === 0) return { ok: false, error: `missing value for ${flag}` };
      return { ok: true, value: { val: trimmed, nextIdx: idx } };
    }
    const next = args[idx + 1];
    if (next === undefined || next.startsWith("-")) {
      return { ok: false, error: `missing value for ${flag}` };
    }
    const trimmed = next.trim();
    if (trimmed.length === 0) return { ok: false, error: `missing value for ${flag}` };
    return { ok: true, value: { val: trimmed, nextIdx: idx + 1 } };
  };

  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (!cur.startsWith("-")) {
      positionals.push(cur);
      continue;
    }

    const eqIdx = cur.indexOf("=");
    const flag = eqIdx >= 0 ? cur.slice(0, eqIdx) : cur;
    const inlineVal = eqIdx >= 0 ? cur.slice(eqIdx + 1) : undefined;

    if (flag === "--allow-metered" || flag === "--refresh" || flag === "--json" || flag === "--commit") {
      if (inlineVal !== undefined) {
        return { ok: false, error: `${flag} does not take a value` };
      }
      if (flag === "--commit") {
        if (cmd !== "route") {
          return { ok: false, error: `--commit is only supported on 'sdd route'` };
        }
        out.commit = true;
      } else if (flag === "--allow-metered") {
        out.allowMetered = true;
      } else if (flag === "--refresh") {
        out.refresh = true;
      } else {
        out.json = true;
      }
      continue;
    }

    if (flag === "--panel") {
      if (inlineVal !== undefined) {
        const parsed = parsePanelCount(inlineVal);
        if (!parsed.ok) return parsed;
        out.panel = parsed.value;
        continue;
      }
      const next = args[i + 1];
      const shouldConsumeNext =
        next !== undefined &&
        (cmd === "route"
          ? !next.startsWith("-") || /^-\d+(\.\d+)?$/.test(next)
          : /^-?\d+(\.\d+)?$/.test(next));
      if (shouldConsumeNext) {
        const parsed = parsePanelCount(next!);
        if (!parsed.ok) return parsed;
        out.panel = parsed.value;
        i++;
      } else {
        out.panel = DEFAULT_PANEL_SIZE;
      }
      continue;
    }

    if (
      flag === "--account" ||
      flag === "--profile" ||
      flag === "--task" ||
      flag === "--exclude" ||
      flag === "--candidates" ||
      flag === "--model" ||
      flag === "--kind"
    ) {
      const taken = takeValue(flag, inlineVal, i);
      if (!taken.ok) return taken;
      const { val, nextIdx } = taken.value;
      i = nextIdx;

      if (flag === "--account") {
        out.account = val;
      } else if (flag === "--profile") {
        out.profile = val;
      } else if (flag === "--task") {
        if (!VALID_TASKS.has(val as TaskKind)) {
          return { ok: false, error: `invalid --task "${val}" (expected default|review|code|spec)` };
        }
        out.task = val as TaskKind;
      } else if (flag === "--exclude") {
        const list = parseCsvList("--exclude", val);
        if (!list.ok) return list;
        out.exclude = [...(out.exclude ?? []), ...list.value];
      } else if (flag === "--candidates") {
        const list = parseCsvList("--candidates", val);
        if (!list.ok) return list;
        out.candidates = [...(out.candidates ?? []), ...list.value];
      } else if (flag === "--model") {
        out.model = val;
      } else {
        out.kind = val;
      }
      continue;
    }

    return { ok: false, error: `unknown flag "${cur}"` };
  }

  if (cmd === "route" && positionals.length > 0) {
    return { ok: false, error: `unexpected argument "${positionals[0]}"` };
  }
  if (cmd === "gate" && positionals.length > 1) {
    return { ok: false, error: `unexpected argument "${positionals[1]}"` };
  }
  out.adapter = cmd === "route" ? "auto" : positionals[0];
  return { ok: true, value: out };
}

// ── Daemon / Session / Workflow / Signal CLI helpers ────────────────────────

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface DaemonCliDeps {
  startDaemon: typeof startDaemon;
  stopDaemon: typeof stopDaemon;
  daemonStatus: typeof daemonStatus;
  installLaunchAgents: typeof installLaunchAgents;
  uninstallLaunchAgents: typeof uninstallLaunchAgents;
  defaultDaemonConfig: typeof defaultDaemonConfig;
  probeDaemonHealth: typeof probeDaemonHealth;
  createDaemonClient: typeof createDaemonClient;
}

const DEFAULT_CLI_IO: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

const DEFAULT_DAEMON_CLI_DEPS: DaemonCliDeps = {
  startDaemon,
  stopDaemon,
  daemonStatus,
  installLaunchAgents,
  uninstallLaunchAgents,
  defaultDaemonConfig,
  probeDaemonHealth,
  createDaemonClient,
};

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isDaemonSubcommand(v: string): v is DaemonSubcommand {
  return (DAEMON_SUBCOMMANDS as readonly string[]).includes(v);
}

function isSessionAdapter(v: string): v is SessionAdapter {
  return (SESSION_ADAPTERS as readonly string[]).includes(v);
}

function isDaemonEffort(v: string): v is DaemonEffort {
  return (EFFORT_LEVELS as readonly string[]).includes(v);
}

function isQuotaPolicy(v: string): v is QuotaPolicy {
  return (QUOTA_POLICIES as readonly string[]).includes(v);
}

interface ParsedDaemonArgs {
  subcommand: DaemonSubcommand;
  json: boolean;
}

function parseDaemonArgs(args: readonly string[]): ParseResult<ParsedDaemonArgs> {
  const sub = args[0];
  if (!sub) {
    return { ok: false, error: `missing subcommand (expected ${DAEMON_SUBCOMMANDS.join("|")})` };
  }
  if (!isDaemonSubcommand(sub)) {
    return { ok: false, error: `unknown subcommand "${sub}" (expected ${DAEMON_SUBCOMMANDS.join("|")})` };
  }
  let json = false;
  for (const arg of args.slice(1)) {
    if (arg === "--json") {
      json = true;
    } else {
      return { ok: false, error: `unknown argument "${arg}"` };
    }
  }
  return { ok: true, value: { subcommand: sub, json } };
}

interface ParsedSessionTurnArgs {
  account?: string;
  sessionId: string;
  prompt: string;
  adapter?: SessionAdapter;
  profile?: string;
  cwd?: string;
  model?: string;
  effort?: DaemonEffort;
  readOnly: boolean;
  onQuota?: QuotaPolicy;
  handoff: boolean;
  json: boolean;
}

function parseSessionTurnArgs(args: readonly string[]): ParseResult<ParsedSessionTurnArgs> {
  const positionals: string[] = [];
  let account: string | undefined;
  let adapter: SessionAdapter | undefined;
  let profile: string | undefined;
  let cwd: string | undefined;
  let model: string | undefined;
  let effort: DaemonEffort | undefined;
  let readOnly = false;
  let onQuota: QuotaPolicy | undefined;
  let handoff = false;
  let json = false;
  let endOfFlags = false;

  const takeValue = (
    flag: string,
    inlineVal: string | undefined,
    idx: number,
  ): ParseResult<{ val: string; nextIdx: number }> => {
    if (inlineVal !== undefined) {
      const trimmed = inlineVal.trim();
      if (trimmed.length === 0) return { ok: false, error: `missing value for ${flag}` };
      return { ok: true, value: { val: trimmed, nextIdx: idx } };
    }
    const next = args[idx + 1];
    if (next === undefined || next.startsWith("-")) {
      return { ok: false, error: `missing value for ${flag}` };
    }
    const trimmed = next.trim();
    if (trimmed.length === 0) return { ok: false, error: `missing value for ${flag}` };
    return { ok: true, value: { val: trimmed, nextIdx: idx + 1 } };
  };

  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (!endOfFlags && cur === "--") {
      endOfFlags = true;
      continue;
    }
    if (endOfFlags || !cur.startsWith("-")) {
      positionals.push(cur);
      continue;
    }

    const eqIdx = cur.indexOf("=");
    const flag = eqIdx >= 0 ? cur.slice(0, eqIdx) : cur;
    const inlineVal = eqIdx >= 0 ? cur.slice(eqIdx + 1) : undefined;

    if (flag === "--read-only" || flag === "--handoff" || flag === "--json") {
      if (inlineVal !== undefined) {
        return { ok: false, error: `${flag} does not take a value` };
      }
      if (flag === "--read-only") readOnly = true;
      else if (flag === "--handoff") handoff = true;
      else json = true;
      continue;
    }

    if (
      flag === "--adapter" ||
      flag === "--account" ||
      flag === "--profile" ||
      flag === "--cwd" ||
      flag === "--model" ||
      flag === "--effort" ||
      flag === "--on-quota"
    ) {
      const taken = takeValue(flag, inlineVal, i);
      if (!taken.ok) return taken;
      const { val, nextIdx } = taken.value;
      i = nextIdx;

      if (flag === "--adapter") {
        if (!isSessionAdapter(val)) {
          return { ok: false, error: `invalid --adapter "${val}" (expected ${SESSION_ADAPTERS.join("|")})` };
        }
        adapter = val;
      } else if (flag === "--account") {
        account = val;
      } else if (flag === "--profile") {
        profile = val;
      } else if (flag === "--cwd") {
        cwd = val;
      } else if (flag === "--model") {
        model = val;
      } else if (flag === "--effort") {
        if (!isDaemonEffort(val)) {
          return { ok: false, error: `invalid --effort "${val}" (expected ${EFFORT_LEVELS.join("|")})` };
        }
        effort = val;
      } else {
        if (!isQuotaPolicy(val)) {
          return { ok: false, error: `invalid --on-quota "${val}" (expected ${QUOTA_POLICIES.join("|")})` };
        }
        onQuota = val;
      }
      continue;
    }

    return { ok: false, error: `unknown flag "${cur}"` };
  }

  if (positionals.length < 2) {
    return { ok: false, error: "missing required arguments <sessionId> <prompt>" };
  }
  if (positionals.length > 2) {
    return { ok: false, error: `unexpected argument "${positionals[2]}"` };
  }
  const sessionId = positionals[0]!.trim();
  const prompt = positionals[1]!;
  if (sessionId.length === 0) {
    return { ok: false, error: "<sessionId> must not be empty" };
  }
  if (prompt.trim().length === 0) {
    return { ok: false, error: "<prompt> must not be empty" };
  }

  return {
    ok: true,
    value: {
      sessionId,
      prompt,
      ...(account !== undefined ? { account } : {}),
      ...(adapter !== undefined ? { adapter } : {}),
      ...(profile !== undefined ? { profile } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      readOnly,
      ...(onQuota !== undefined ? { onQuota } : {}),
      handoff,
      json,
    },
  };
}

interface ParsedSingleIdArgs {
  id: string;
  json: boolean;
}

function parseSingleIdArgs(idLabel: string, args: readonly string[]): ParseResult<ParsedSingleIdArgs> {
  const positionals: string[] = [];
  let json = false;
  let endOfFlags = false;

  for (const arg of args) {
    if (!endOfFlags && arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && arg === "--json") {
      json = true;
      continue;
    }
    if (!endOfFlags && arg.startsWith("-")) {
      return { ok: false, error: `unknown flag "${arg}"` };
    }
    positionals.push(arg);
  }

  if (positionals.length === 0) {
    return { ok: false, error: `missing required argument <${idLabel}>` };
  }
  if (positionals.length > 1) {
    return { ok: false, error: `unexpected argument "${positionals[1]}"` };
  }
  const id = positionals[0]!.trim();
  if (id.length === 0) {
    return { ok: false, error: `<${idLabel}> must not be empty` };
  }
  return { ok: true, value: { id, json } };
}

interface ParsedSignalArgs {
  runId: string;
  signalName: string;
  hasPayload: boolean;
  payload?: unknown;
  json: boolean;
}

function parseSignalArgs(args: readonly string[]): ParseResult<ParsedSignalArgs> {
  const positionals: string[] = [];
  let json = false;
  let endOfFlags = false;

  for (const arg of args) {
    if (!endOfFlags && arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && arg === "--json") {
      json = true;
      continue;
    }
    if (!endOfFlags && arg.startsWith("-") && !(positionals.length === 2 && /^-\d/.test(arg))) {
      return { ok: false, error: `unknown flag "${arg}"` };
    }
    positionals.push(arg);
  }

  if (positionals.length < 2) {
    return { ok: false, error: "missing required arguments <runId> <signalName>" };
  }
  if (positionals.length > 3) {
    return { ok: false, error: `unexpected argument "${positionals[3]}"` };
  }

  const runId = positionals[0]!.trim();
  const signalName = positionals[1]!.trim();
  if (runId.length === 0) {
    return { ok: false, error: "<runId> must not be empty" };
  }
  if (signalName.length === 0) {
    return { ok: false, error: "<signalName> must not be empty" };
  }

  if (positionals.length === 3) {
    const rawPayload = positionals[2]!;
    let payload: unknown;
    try {
      payload = JSON.parse(rawPayload);
    } catch (err) {
      return { ok: false, error: `invalid JSON payload: ${errorMessage(err)}` };
    }
    return { ok: true, value: { runId, signalName, hasPayload: true, payload, json } };
  }

  return { ok: true, value: { runId, signalName, hasPayload: false, json } };
}

function formatProcessSuffix(proc: DaemonProcessState): string {
  if (proc.pid === null) return "";
  if (proc.alive) return ` (pid ${proc.pid})`;
  if (proc.stale) return ` (stale pid ${proc.pid})`;
  return ` (last pid ${proc.pid})`;
}

function formatDaemonStatus(status: DaemonManagerStatus): string {
  const lines: string[] = [
    `sdd daemon: ${status.healthy ? "healthy" : "unhealthy"}`,
    `  Restate:   ${status.health.restate ? "up" : "down"}${formatProcessSuffix(status.restate)}`,
    `  Worker:    ${status.health.worker ? "up" : "down"}${formatProcessSuffix(status.worker)}${status.health.version ? ` v${status.health.version}` : ""}`,
    `  Ingress:   ${status.ingressUrl}`,
    `  Admin UI:  ${status.adminUrl}`,
    `  Worker:    ${status.workerUrl}`,
  ];
  if (status.health.services && status.health.services.length > 0) {
    lines.push(`  Services:  ${status.health.services.join(", ")}`);
  }
  return lines.join("\n");
}

function formatDaemonStart(result: StartDaemonResult): string {
  const lines: string[] = [
    result.started ? "sdd daemon: started" : "sdd daemon: already running",
    `  Restate:   pid ${result.restatePid ?? "-"} (${result.status.health.restate ? "up" : "down"})`,
    `  Worker:    pid ${result.workerPid ?? "-"} (${result.status.health.worker ? "up" : "down"})`,
    `  Ingress:   ${result.status.ingressUrl}`,
    `  Admin UI:  ${result.status.adminUrl}`,
    `  Worker:    ${result.status.workerUrl}`,
  ];
  if (result.registration) {
    const idSuffix = result.registration.id ? ` (id ${result.registration.id})` : "";
    lines.push(`  Deployed:  ${result.registration.services.join(", ")}${idSuffix}`);
  }
  if (result.quotaPolling && result.quotaPolling.length > 0) {
    lines.push(
      `  Polling:   ${result.quotaPolling
        .map((q) => (q.ok ? q.adapter : q.error ? `${q.adapter} (failed: ${q.error})` : `${q.adapter} (failed)`))
        .join(", ")}`,
    );
  }
  return lines.join("\n");
}

function formatDaemonStop(result: StopDaemonResult): string {
  if (!result.pidFileFound) {
    return "sdd daemon: not running (no pid file)";
  }
  const fmt = (entry: { pid: number | null; outcome: string }) =>
    entry.pid !== null ? `${entry.outcome} (pid ${entry.pid})` : entry.outcome;
  return [
    "sdd daemon: stopped",
    `  Worker:    ${fmt(result.worker)}`,
    `  Restate:   ${fmt(result.restate)}`,
  ].join("\n");
}

function formatDaemonInstall(result: LaunchAgentInstallResult, adminUrl: string): string {
  const lines: string[] = [
    `sdd daemon: installed LaunchAgents (${result.domain})`,
    `  Restate:   ${result.restatePlist}`,
    `  Worker:    ${result.workerPlist}`,
    `  Admin UI:  ${adminUrl}`,
  ];
  if (result.replaced.length > 0) {
    lines.push(`  Replaced:  ${result.replaced.join(", ")}`);
  }
  return lines.join("\n");
}

function formatDaemonUninstall(entries: LaunchAgentUninstallEntry[]): string {
  const lines: string[] = ["sdd daemon: uninstalled LaunchAgents"];
  for (const e of entries) {
    lines.push(`  ${e.label}: ${e.bootedOut ? "booted out" : "not loaded"}, ${e.removedPlist ? "plist removed" : "no plist"}`);
  }
  return lines.join("\n");
}

function formatSessionTurn(result: SessionTurnResult): string {
  const { turn } = result;
  const target = turn.model ? `${turn.adapter}:${turn.model}` : turn.adapter;
  const lines: string[] = [
    `session ${result.sessionId} turn #${turn.index} [${turn.status}] (${target})`,
  ];
  if (result.handoff) {
    lines.push(`  Handoff:   from ${turn.handedOffFrom ?? "previous adapter"}`);
  }
  if (result.quotaShifts.length > 0) {
    lines.push(`  Shifted:   ${result.quotaShifts.join(" -> ")}`);
  }
  if (result.quotaWaitedMs > 0) {
    lines.push(`  Waited:    ${result.quotaWaitedMs}ms`);
  }
  if (turn.errorCode) {
    lines.push(`  Error:     ${turn.errorCode}`);
  }
  if (turn.summary.length > 0) {
    lines.push("", turn.summary);
  }
  return lines.join("\n");
}

function formatSessionStatus(state: SessionState): string {
  const lines: string[] = [
    `session ${state.sessionId}: ${state.status ?? "active"}`,
    `  Adapter:   ${state.currentAdapter ?? "-"}`,
  ];
  if (state.profile) lines.push(`  Profile:   ${state.profile}`);
  if (state.cwd) lines.push(`  CWD:       ${state.cwd}`);
  if (state.vendorSessionId) lines.push(`  Vendor ID: ${state.vendorSessionId}`);
  lines.push(`  Turns:     ${state.turns.length}`);
  const last = state.turns[state.turns.length - 1];
  if (last) {
    lines.push(`  Last turn: #${last.index} [${last.status}] (${last.adapter}) ${last.summary.slice(0, 120)}`);
  }
  return lines.join("\n");
}

function formatWorkflowStatus(runId: string, status: RunWorkflowStatus): string {
  const lines: string[] = [
    `workflow ${runId}: ${status.status}`,
    `  Current step: ${status.currentStep ?? "-"}`,
    `  Completed:    ${status.completedSteps.length > 0 ? status.completedSteps.join(", ") : "-"}`,
  ];
  if (status.waitingFor !== null) {
    lines.push(`  Waiting for:  ${status.waitingFor}`);
  }
  if (status.error !== null) {
    lines.push(`  Error:        ${status.error}`);
  }
  return lines.join("\n");
}

async function requireDaemonClient(
  cmdLabel: string,
  deps: DaemonCliDeps,
  io: CliIo,
): Promise<{ client: DaemonClient; config: DaemonClientConfig } | null> {
  let config: DaemonClientConfig;
  try {
    config = deps.defaultDaemonConfig();
  } catch (err) {
    io.stderr(`${cmdLabel}: invalid daemon configuration: ${errorMessage(err)}\n`);
    return null;
  }
  const health = await deps.probeDaemonHealth(config.ingressUrl, config.workerUrl);
  if (!health.healthy) {
    const restateState = health.restate ? "up" : "down";
    const workerState = health.worker ? "up" : "down";
    io.stderr(
      `${cmdLabel}: sdd daemon is offline (restate: ${restateState}, worker: ${workerState}); run 'sdd daemon start'\n`,
    );
    return null;
  }
  return { client: deps.createDaemonClient(config.ingressUrl), config };
}

async function handleDaemonCommand(args: readonly string[], deps: DaemonCliDeps, io: CliIo): Promise<number> {
  const parsed = parseDaemonArgs(args);
  if (!parsed.ok) {
    io.stderr(`sdd daemon: ${parsed.error}\n`);
    return 2;
  }
  const { subcommand, json } = parsed.value;
  try {
    if (subcommand === "status") {
      const status = await deps.daemonStatus();
      io.stdout(json ? `${JSON.stringify(status, null, 2)}\n` : `${formatDaemonStatus(status)}\n`);
      return status.healthy ? 0 : 1;
    }
    if (subcommand === "start") {
      const result = await deps.startDaemon();
      io.stdout(json ? `${JSON.stringify(result, null, 2)}\n` : `${formatDaemonStart(result)}\n`);
      const pollingFailed = result.quotaPolling?.some((q) => !q.ok) ?? false;
      return result.status.healthy && !pollingFailed ? 0 : 1;
    }
    if (subcommand === "stop") {
      const result = await deps.stopDaemon();
      io.stdout(json ? `${JSON.stringify(result, null, 2)}\n` : `${formatDaemonStop(result)}\n`);
      return 0;
    }
    if (subcommand === "install") {
      const config = deps.defaultDaemonConfig();
      const result = await deps.installLaunchAgents();
      io.stdout(json ? `${JSON.stringify(result, null, 2)}\n` : `${formatDaemonInstall(result, config.adminUrl)}\n`);
      return 0;
    }
    const entries = await deps.uninstallLaunchAgents();
    io.stdout(json ? `${JSON.stringify(entries, null, 2)}\n` : `${formatDaemonUninstall(entries)}\n`);
    return 0;
  } catch (err) {
    io.stderr(`sdd daemon ${subcommand}: ${errorMessage(err)}\n`);
    return 1;
  }
}

async function handleSessionCommand(args: readonly string[], deps: DaemonCliDeps, io: CliIo): Promise<number> {
  const [sub, ...rest] = args;
  if (!sub) {
    io.stderr("sdd session: missing subcommand (expected turn|status|close)\n");
    return 2;
  }

  if (sub === "turn") {
    const parsed = parseSessionTurnArgs(rest);
    if (!parsed.ok) {
      io.stderr(`sdd session turn: ${parsed.error}\n`);
      return 2;
    }
    const conn = await requireDaemonClient("sdd session turn", deps, io);
    if (!conn) return 1;
    const v = parsed.value;
    const req: SessionTurnRequest = {
      prompt: v.prompt,
      ...(v.account !== undefined ? { account: v.account } : {}),
      ...(v.adapter !== undefined ? { adapter: v.adapter } : {}),
      ...(v.profile !== undefined ? { profile: v.profile } : {}),
      ...(v.cwd !== undefined ? { cwd: resolve(v.cwd) } : {}),
      ...(v.model !== undefined ? { model: v.model } : {}),
      ...(v.effort !== undefined ? { effort: v.effort } : {}),
      ...(v.readOnly ? { readOnly: true } : {}),
      ...(v.onQuota !== undefined ? { onQuota: v.onQuota } : {}),
      ...(v.handoff ? { allowHandoff: true } : {}),
    };
    try {
      const result = await conn.client.sessionTurn(v.sessionId, req);
      io.stdout(v.json ? `${JSON.stringify(result, null, 2)}\n` : `${formatSessionTurn(result)}\n`);
      return result.turn.status === "done" ? 0 : 1;
    } catch (err) {
      io.stderr(`sdd session turn: ${errorMessage(err)}\n`);
      return 1;
    }
  }

  if (sub === "status") {
    const parsed = parseSingleIdArgs("sessionId", rest);
    if (!parsed.ok) {
      io.stderr(`sdd session status: ${parsed.error}\n`);
      return 2;
    }
    const conn = await requireDaemonClient("sdd session status", deps, io);
    if (!conn) return 1;
    try {
      const state = await conn.client.getSessionState(parsed.value.id);
      if (state === null) {
        if (parsed.value.json) {
          io.stdout("null\n");
        } else {
          io.stderr(`sdd session status: session "${parsed.value.id}" not found\n`);
        }
        return 1;
      }
      io.stdout(parsed.value.json ? `${JSON.stringify(state, null, 2)}\n` : `${formatSessionStatus(state)}\n`);
      return 0;
    } catch (err) {
      io.stderr(`sdd session status: ${errorMessage(err)}\n`);
      return 1;
    }
  }

  if (sub === "close") {
    const parsed = parseSingleIdArgs("sessionId", rest);
    if (!parsed.ok) {
      io.stderr(`sdd session close: ${parsed.error}\n`);
      return 2;
    }
    const conn = await requireDaemonClient("sdd session close", deps, io);
    if (!conn) return 1;
    try {
      await conn.client.closeSession(parsed.value.id);
      if (parsed.value.json) {
        io.stdout(`${JSON.stringify({ sessionId: parsed.value.id, status: "closed" }, null, 2)}\n`);
      } else {
        io.stdout(`session ${parsed.value.id} closed\n`);
      }
      return 0;
    } catch (err) {
      io.stderr(`sdd session close: ${errorMessage(err)}\n`);
      return 1;
    }
  }

  io.stderr(`sdd session: unknown subcommand "${sub}" (expected turn|status|close)\n`);
  return 2;
}

async function handleWorkflowCommand(args: readonly string[], deps: DaemonCliDeps, io: CliIo): Promise<number> {
  const [sub, ...rest] = args;
  if (!sub) {
    io.stderr("sdd workflow: missing subcommand (expected status)\n");
    return 2;
  }
  if (sub !== "status") {
    io.stderr(`sdd workflow: unknown subcommand "${sub}" (expected status)\n`);
    return 2;
  }
  const parsed = parseSingleIdArgs("runId", rest);
  if (!parsed.ok) {
    io.stderr(`sdd workflow status: ${parsed.error}\n`);
    return 2;
  }
  const conn = await requireDaemonClient("sdd workflow status", deps, io);
  if (!conn) return 1;
  try {
    const status = await conn.client.runStatus(parsed.value.id);
    io.stdout(parsed.value.json ? `${JSON.stringify(status, null, 2)}\n` : `${formatWorkflowStatus(parsed.value.id, status)}\n`);
    return 0;
  } catch (err) {
    io.stderr(`sdd workflow status: ${errorMessage(err)}\n`);
    return 1;
  }
}

async function handleSignalCommand(args: readonly string[], deps: DaemonCliDeps, io: CliIo): Promise<number> {
  const parsed = parseSignalArgs(args);
  if (!parsed.ok) {
    io.stderr(`sdd signal: ${parsed.error}\n`);
    return 2;
  }
  const conn = await requireDaemonClient("sdd signal", deps, io);
  if (!conn) return 1;
  const { runId, signalName, hasPayload, payload, json } = parsed.value;
  try {
    const res = await conn.client.signalRun(runId, hasPayload ? { name: signalName, payload } : { name: signalName });
    if (json) {
      io.stdout(`${JSON.stringify({ ...res, runId }, null, 2)}\n`);
    } else {
      io.stdout(`signal "${res.name}" sent to workflow ${runId}\n`);
    }
    return 0;
  } catch (err) {
    io.stderr(`sdd signal: ${errorMessage(err)}\n`);
    return 1;
  }
}

export async function runCliCommand(
  argv: readonly string[],
  opts: { io?: CliIo; daemon?: Partial<DaemonCliDeps>; wait?: WaitCliDeps } = {},
): Promise<number> {
  const io = opts.io ?? DEFAULT_CLI_IO;
  const daemonDeps: DaemonCliDeps = { ...DEFAULT_DAEMON_CLI_DEPS, ...opts.daemon };
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    io.stdout(HELP);
    return 0;
  }

  if (cmd === "decide") return runDecide(rest, io);

  if (cmd === "account") return runAccount(rest, io);
  if (cmd === "status") return runStatus(rest, io);
  if (cmd === "plugin") return runPlugin(rest, io);
  if (cmd === "wait") return runWait(rest, io, opts.wait);

  if (cmd === "preflight") {
    const report = await preflight(undefined, { pluginSpecs: discoverPlugins(defaultPluginDirs()).preflight });
    io.stdout(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }

  if (cmd === "profiles") {
    let json = false;
    for (const arg of rest) {
      if (arg === "--json") {
        json = true;
      } else {
        io.stderr(`sdd profiles: unknown argument "${arg}"\n`);
        return 2;
      }
    }
    const configPath = defaultRouterConfigPath();
    const config = loadRouterConfig(configPath, pluginDefaults(discoverPlugins(defaultPluginDirs())));
    const output = buildProfilesOutput(config, configPath);
    if (json) {
      io.stdout(`${JSON.stringify(output, null, 2)}\n`);
    } else {
      io.stdout(`${formatProfilesOutput(output)}\n`);
    }
    return 0;
  }

  if (cmd === "daemon") {
    return handleDaemonCommand(rest, daemonDeps, io);
  }

  if (cmd === "session") {
    return handleSessionCommand(rest, daemonDeps, io);
  }

  if (cmd === "workflow") {
    return handleWorkflowCommand(rest, daemonDeps, io);
  }

  if (cmd === "signal") {
    return handleSignalCommand(rest, daemonDeps, io);
  }

  const rt = createCliRuntime();

  try {
    if (cmd === "list-adapters") {
      const res = await createListAdaptersTool(rt).handler({});
      io.stdout(`${textOf(res)}\n`);
      return res.isError ? 1 : 0;
    }

    if (cmd === "list-models") {
      const adapter = rest.find((a) => !a.startsWith("-"));
      const refresh = rest.includes("--refresh");
      const res = await createListModelsTool(rt).handler({ adapter, refresh });
      io.stdout(`${textOf(res)}\n`);
      return res.isError ? 1 : 0;
    }

    if (cmd === "usage") {
      let parsed: ReturnType<typeof parseArgs>;
      try {
        parsed = parseArgs({ args: rest, allowPositionals: true, options: {
          account: { type: "string" }, refresh: { type: "boolean" }, json: { type: "boolean" },
        } });
      } catch (error) {
        io.stderr(`sdd usage: ${error instanceof Error ? error.message : String(error)}\n`);
        return 2;
      }
      const account = typeof parsed.values.account === "string" ? parsed.values.account : undefined;
      const refresh = parsed.values.refresh === true;
      const json = parsed.values.json === true;
      const [adapter] = parsed.positionals;
      if (parsed.positionals.length > 1 || account === "") {
        io.stderr("Expected usage [adapter] [--account <name>] [--refresh] [--json]\n");
        return 2;
      }
      const res = await createUsageTool(rt).handler({ adapter, account, refresh });
      if (json && res.structuredContent) {
        io.stdout(`${JSON.stringify(res.structuredContent, null, 2)}\n`);
      } else {
        io.stdout(`${textOf(res)}\n`);
      }
      return res.isError ? 1 : 0;
    }

    if (cmd === "gate" || cmd === "route") {
      const parsed = parseGateRouteArgs(cmd, rest);
      if (!parsed.ok) {
        io.stderr(`sdd ${cmd}: ${parsed.error}\n`);
        return 2;
      }
      const gateOpts = parsed.value;
      const decision = await runGate(rt, {
        adapter: gateOpts.adapter,
        account: gateOpts.account,
        profile: gateOpts.profile,
        task: gateOpts.task ?? "default",
        exclude: gateOpts.exclude,
        panel: gateOpts.panel,
        model: gateOpts.model,
        kind: gateOpts.kind,
        candidates: gateOpts.candidates,
        allowMetered: gateOpts.allowMetered,
        refresh: gateOpts.refresh,
        // Never pass commit: true on 'sdd gate' (only 'sdd route --commit').
        commit: cmd === "route" && gateOpts.commit,
      });

      if (gateOpts.json) {
        io.stdout(`${JSON.stringify(decision, null, 2)}\n`);
      } else if (cmd === "route" && gateOpts.panel !== undefined && decision.allow && decision.panel && decision.panel.length > 0) {
        io.stdout(`${decision.panel.map(formatPanelTargetLine).join("\n")}\n`);
      } else if (cmd === "route" && decision.allow && decision.recommendedAdapter) {
        io.stdout(`${decision.recommendedAdapter}\n`);
      } else {
        io.stdout(`${formatGateDecision(decision)}\n`);
      }
      return decision.allow ? 0 : 1;
    }

    io.stderr(`sdd: unknown command "${cmd}"\n\n${HELP}`);
    return 2;
  } finally {
    await rt.jobStore.shutdown();
  }
}

if (import.meta.main) {
  runCliCommand(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`sdd: ${errorMessage(err)}\n`);
      process.exit(1);
    },
  );
}
