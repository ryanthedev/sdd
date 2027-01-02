#!/usr/bin/env bun
import { z } from "zod";
import { createDispatchTool } from "../tools/dispatch.ts";
import { createWaitTool } from "../tools/wait.ts";
import { createResultTool } from "../tools/result.ts";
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
 *   sdd daemon start|stop|status|install|uninstall|check-mcp [--json]
 *   sdd planner install <agents folder> | status | uninstall [--json]
 *   sdd session turn <sessionId> <prompt> [--account <name>] [--adapter auto|claude|codex|agy] [--profile <name>] [--cwd <dir>] [--model <m>] [--effort <e>] [--on-quota fail|wait|fallback] [--handoff] [--json]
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
import { checkMcpEndpoint, type McpCheckResult } from "../daemon/http-api.ts";
import {
  daemonStatus,
  installLaunchAgents,
  installPlanner,
  plannerStatus,
  startDaemon,
  stopDaemon,
  uninstallLaunchAgents,
  uninstallPlanner,
  type DaemonManagerStatus,
  type DaemonProcessState,
  type LaunchAgentInstallResult,
  type LaunchAgentUninstallEntry,
  type PlannerStatus,
  type StartDaemonResult,
  type StopDaemonResult,
} from "../daemon/manager.ts";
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
import { READ_ONLY_REMOVED_MESSAGE } from "../lib/read-only-removed.ts";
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
  dispatch <adapter> <prompt> [--account NAME] [--model ID] [--cwd DIR] [--add-dir DIR] [--effort LEVEL]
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
  daemon start|stop|status|install|uninstall|check-mcp [--json]
                               Manage the standalone sdd daemon, LaunchAgents, and HTTP /mcp health
  planner install <agents folder> | status | uninstall [--json]
                               Manage the planner service of o3b, a second worker; install again to update or restart it
  session turn <sessionId> <prompt> [--account <name>] [--adapter auto|claude|codex|agy] [--profile <name>] [--cwd <dir>] [--model <m>] [--effort <e>] [--on-quota fail|wait|fallback] [--handoff] [--json]
                               Run a durable session turn through the running sdd daemon
  session status <sessionId> [--json]
                               Show durable session state from the running sdd daemon
  session close <sessionId> [--json]
                               Close a durable session in the running sdd daemon
  workflow status <runId> [--json]
                               Unsupported in standalone sdd
  signal <runId> <signalName> [jsonPayload] [--json]
                               Unsupported in standalone sdd
  status [--json] [--refresh] [--url <url>]
                               Show quota, jobs, spend and plugin health
  plugin list | doctor | inspect <name> | init <name> [--dir <path>]  [--json]
  wake add <jobId...> | wake list [--json] | wake retry <notificationId>
  wait ${WAIT_ARGS}
                               Block on daemon jobs via /v1/jobs/wait (exit 0 done, 1 failed, 2 usage/unknown/daemon down, 124 timeout)
  --help, -h                   Show this help
`;

const VALID_TASKS = new Set<TaskKind>(["default", "review", "code", "spec"]);
const DAEMON_SUBCOMMANDS = ["start", "stop", "status", "install", "uninstall", "check-mcp"] as const;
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
  serviceTier?: string;
  key: string;
  effectiveWeight: number;
  targetShare: number;
}

interface ProfileReport {
  name: string;
  description?: string;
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
      if (t.serviceTier !== undefined) entry.serviceTier = t.serviceTier;
      return entry;
    });
    const report: ProfileReport = { name: p.name, targets };
    if (p.description !== undefined) report.description = p.description;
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
    if (p.kind) tags.push(`kind=${p.kind}`);
    const tagStr = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
    const descStr = p.description ? ` — ${p.description}` : "";
    lines.push(`${p.name}${tagStr}${descStr}`);
    for (const t of p.targets) {
      const label = t.model ? `${t.adapter}:${t.model}` : t.adapter;
      const opts: string[] = [];
      if (t.effort) opts.push(`effort=${t.effort}`);
      if (t.kind) opts.push(`kind=${t.kind}`);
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
  installPlanner: typeof installPlanner;
  plannerStatus: typeof plannerStatus;
  uninstallPlanner: typeof uninstallPlanner;
  defaultDaemonConfig: typeof defaultDaemonConfig;
  probeDaemonHealth: typeof probeDaemonHealth;
  createDaemonClient: typeof createDaemonClient;
  checkMcpEndpoint: typeof checkMcpEndpoint;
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
  installPlanner,
  plannerStatus,
  uninstallPlanner,
  defaultDaemonConfig,
  probeDaemonHealth,
  createDaemonClient,
  checkMcpEndpoint,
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

    if (flag === "--read-only") {
      return { ok: false, error: `--read-only is no longer supported: ${READ_ONLY_REMOVED_MESSAGE}` };
    }
    if (flag === "--handoff" || flag === "--json") {
      if (inlineVal !== undefined) {
        return { ok: false, error: `${flag} does not take a value` };
      }
      if (flag === "--handoff") handoff = true;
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

function formatProcessSuffix(proc: DaemonProcessState): string {
  if (proc.pid === null) return "";
  if (proc.alive) return ` (pid ${proc.pid})`;
  if (proc.stale) return ` (stale pid ${proc.pid})`;
  return ` (last pid ${proc.pid})`;
}

function formatDaemonStatus(status: DaemonManagerStatus): string {
  const lines: string[] = [
    `sdd daemon: ${status.healthy ? "healthy" : "unhealthy"}`,
    `  Worker:    ${status.health.worker ? "up" : "down"}${formatProcessSuffix(status.worker)}${status.health.version ? ` v${status.health.version}` : ""}`,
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
    `  Worker:    pid ${result.workerPid ?? "-"} (${result.status.health.worker ? "up" : "down"})`,
    `  Worker:    ${result.status.workerUrl}`,
  ];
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
  ].join("\n");
}

function formatDaemonInstall(result: LaunchAgentInstallResult, workerUrl: string): string {
  const lines: string[] = [
    `sdd daemon: installed LaunchAgents (${result.domain})`,
    `  Worker:    ${result.workerPlist}`,
    `  Worker:    ${workerUrl}`,
  ];
  if (result.replaced.length > 0) {
    lines.push(`  Replaced:  ${result.replaced.join(", ")}`);
  }
  return lines.join("\n");
}

function formatDaemonUninstall(entries: LaunchAgentUninstallEntry[]): string {
  return ["sdd daemon: uninstalled LaunchAgents", ...entries.map(formatRemovedAgent)].join("\n");
}

function formatRemovedAgent(e: LaunchAgentUninstallEntry): string {
  return `  ${e.label}: ${e.bootedOut ? "booted out" : "not loaded"}, ${e.removedPlist ? "plist removed" : "no plist"}`;
}

function formatPlannerStatus(status: PlannerStatus): string {
  if (!status.healthy) return `sdd planner: no planner service answers at ${status.url}`;
  return [
    "sdd planner: healthy",
    `  URL:       ${status.url}`,
    `  Protocol:  ${status.protocol ?? "-"}`,
    `  Service:   ${status.serviceId ?? "-"}`,
    `  Commit:    ${status.commit ?? "unknown"}`,
  ].join("\n");
}

function formatDaemonCheckMcp(result: McpCheckResult): string {
  const initMeta: string[] = [];
  if (result.initialize.serverName) {
    initMeta.push(result.initialize.serverVersion ? `${result.initialize.serverName} v${result.initialize.serverVersion}` : result.initialize.serverName);
  }
  if (result.initialize.protocolVersion) initMeta.push(`protocol ${result.initialize.protocolVersion}`);
  initMeta.push(result.initialize.sessionIdHeader ? "returned Mcp-Session-Id" : "no Mcp-Session-Id");

  const initLine = result.initialize.ok
    ? `ok (${initMeta.join(", ")})`
    : `failed (${result.initialize.error ?? "unknown error"})`;
  const toolsLine = result.toolsList.ok
    ? `ok (${result.toolsList.toolCount ?? 0} tools${result.toolsList.sessionIdHeader ? ", returned Mcp-Session-Id" : ""})`
    : result.toolsList.error === "skipped"
      ? "skipped"
      : `failed (${result.toolsList.error ?? "unknown error"})`;

  const lines: string[] = [
    `sdd daemon mcp: ${result.ok ? "ok (stateless)" : "failed"}`,
    `  Endpoint:   ${result.endpoint}`,
    `  Token:      ${result.tokenSource}`,
    `  Initialize: ${initLine}`,
    `  Tools:      ${toolsLine}`,
  ];
  if (!result.ok && result.error) {
    lines.push(`  Error:      ${result.error}`);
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
  const health = await deps.probeDaemonHealth(config.workerUrl);
  if (!health.healthy) {
    const workerState = health.worker ? "up" : "down";
    io.stderr(
      `${cmdLabel}: sdd daemon is offline (worker: ${workerState}); run 'sdd daemon start'\n`,
    );
    return null;
  }
  return { client: deps.createDaemonClient(config.workerUrl), config };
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
      return result.status.healthy ? 0 : 1;
    }
    if (subcommand === "stop") {
      const result = await deps.stopDaemon();
      io.stdout(json ? `${JSON.stringify(result, null, 2)}\n` : `${formatDaemonStop(result)}\n`);
      return 0;
    }
    if (subcommand === "install") {
      const config = deps.defaultDaemonConfig();
      const result = await deps.installLaunchAgents();
      io.stdout(json ? `${JSON.stringify(result, null, 2)}\n` : `${formatDaemonInstall(result, config.workerUrl)}\n`);
      return 0;
    }
    if (subcommand === "check-mcp") {
      const config = deps.defaultDaemonConfig();
      const result = await deps.checkMcpEndpoint({ workerUrl: config.workerUrl });
      io.stdout(json ? `${JSON.stringify(result, null, 2)}\n` : `${formatDaemonCheckMcp(result)}\n`);
      return result.ok ? 0 : 1;
    }
    const entries = await deps.uninstallLaunchAgents();
    io.stdout(json ? `${JSON.stringify(entries, null, 2)}\n` : `${formatDaemonUninstall(entries)}\n`);
    return 0;
  } catch (err) {
    io.stderr(`sdd daemon ${subcommand}: ${errorMessage(err)}\n`);
    return 1;
  }
}

async function handlePlannerCommand(args: readonly string[], deps: DaemonCliDeps, io: CliIo): Promise<number> {
  const json = args.includes("--json");
  const [sub, ...rest] = args.filter(a => a !== "--json");
  const folder = sub === "install" ? rest.shift() : undefined;
  if (!["install", "status", "uninstall"].includes(sub ?? "") || rest.length > 0
    || (sub === "install" && (!folder || folder.startsWith("-")))) {
    io.stderr("sdd planner: expected install <agents folder> | status | uninstall [--json]\n");
    return 2;
  }
  const print = (value: unknown, text: string) => io.stdout(`${json ? JSON.stringify(value, null, 2) : text}\n`);
  try {
    if (folder) {
      const result = await deps.installPlanner(folder);
      print(result, [
        formatPlannerStatus(result),
        `  Agents:    ${result.agents.join(", ")}`,
        `  Data:      ${result.stateDir}`,
        `  Job file:  ${result.plist}${result.replaced ? " (replaced)" : ""}`,
      ].join("\n"));
      return 0;
    }
    if (sub === "status") {
      const status = await deps.plannerStatus();
      print(status, formatPlannerStatus(status));
      return status.healthy ? 0 : 1;
    }
    const entry = await deps.uninstallPlanner();
    print(entry, `sdd planner: uninstalled, its data stays\n${formatRemovedAgent(entry)}`);
    return 0;
  } catch (err) {
    io.stderr(`sdd planner ${sub}: ${errorMessage(err)}\n`);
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
  if (cmd === "wake") return (await import("./wake.ts")).runWake(rest, io);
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

  if (cmd === "planner") {
    return handlePlannerCommand(rest, daemonDeps, io);
  }

  if (cmd === "session") {
    return handleSessionCommand(rest, daemonDeps, io);
  }

  if (cmd === "workflow" || cmd === "signal") {
    io.stderr("sdd: unsupported — workflow and signal execution has been retired\n");
    return 2;
  }

  const rt = createCliRuntime();

  try {
    if (cmd === "dispatch") {
      const dispatch = createDispatchTool(rt);
      const { positionals, values } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          account: { type: "string" },
          model: { type: "string" },
          cwd: { type: "string" },
          "add-dir": { type: "string" },
          effort: { type: "string" },
        },
      });
      const { "add-dir": addDir, ...opts } = values;
      const input = z.object(dispatch.inputShape).safeParse({ ...opts, addDir, adapter: positionals[0], prompt: positionals[1] });
      if (positionals.length !== 2 || !input.success) {
        io.stderr("Expected dispatch <adapter> <prompt> with valid options\n");
        return 2;
      }
      const started = await dispatch.handler(input.data);
      const jobId = started.structuredContent?.jobId;
      if (typeof jobId !== "string") {
        io.stderr(textOf(started) + "\n");
        return 1;
      }
      const wait = createWaitTool(rt);
      const result = createResultTool(rt);
      while (true) {
        const waited = await wait.handler({ jobIds: [jobId] });
        const response = waited.isError ? waited : await result.handler({ jobId });
        if (response.structuredContent?.status === "running") continue;
        io.stdout(textOf(response) + "\n");
        return response.structuredContent?.status === "done" ? 0 : 1;
      }
    }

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
