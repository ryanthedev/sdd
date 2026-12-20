#!/usr/bin/env bun
/**
 * `sdd` CLI entrypoint — non-MCP parity for scripts, CI, Omni Floor, Codex, AGY, and humans.
 *
 * Usage:
 *   sdd list-adapters
 *   sdd list-models [adapter]
 *   sdd usage [adapter] [--refresh] [--json]
 *   sdd profiles [--json]
 *   sdd gate [adapter] [--profile <name>] [--task default|review|code|spec] [--exclude a,b] [--panel [N]] [--candidates a,b] [--model <name>] [--kind <kind>] [--allow-metered] [--refresh] [--json]
 *   sdd route [--profile <name>] [--task default|review|code|spec] [--exclude a,b] [--panel [N]] [--commit] [--candidates a,b] [--model <name>] [--kind <kind>] [--allow-metered] [--refresh] [--json]
 *   sdd preflight
 */
import { defaultCooldownPath } from "../lib/cooldown.ts";
import {
  defaultQuotaSamplesPath,
  defaultRouteHistoryPath,
  defaultRouterConfigPath,
  loadRouterConfig,
  type RouterConfig,
  type TaskKind,
} from "../lib/credit-policy.ts";
import { governorDir } from "../lib/governor.ts";
import { appendLedger } from "../lib/ledger.ts";
import { preflight } from "../lib/preflight.ts";
import {
  effectiveWeight,
  type EffortLevel,
  type ResolvedTargetOptions,
  type RoutingMode,
  targetKey,
} from "../lib/task-profiles.ts";
import { formatGateDecision, runGate } from "../tools/gate.ts";
import { createListAdaptersTool } from "../tools/list-adapters.ts";
import { createListModelsTool } from "../tools/list-models.ts";
import { createRuntime } from "../tools/runtime.ts";
import { createUsageTool } from "../tools/usage.ts";

const HELP = `Usage: sdd <command> [args]

Commands:
  list-adapters                List discovered adapters and PATH presence
  list-models [adapter]        Show live/static model catalogs
  usage [adapter] [--refresh] [--json]
                               Show Claude/Codex account quota, active cooldowns, and spend ledger
  profiles [--json]            Show built-in and router.json merged task profiles with weights and shares
  gate [adapter] [--profile <name>] [--task default|review|code|spec] [--exclude a,b] [--panel [N]] [--candidates a,b] [--model <name>] [--kind <kind>] [--allow-metered] [--refresh] [--json]
                               Check pacing/quota gate and shift recommendation
  route [--profile <name>] [--task default|review|code|spec] [--exclude a,b] [--panel [N]] [--commit] [--candidates a,b] [--model <name>] [--kind <kind>] [--allow-metered] [--refresh] [--json]
                               Pick the healthiest prepaid adapter/target for a task profile
  preflight                    Check video-pipeline binaries (yt-dlp, mlx_whisper, ffmpeg, uv)
  --help, -h                   Show this help
`;

const VALID_TASKS = new Set<TaskKind>(["default", "review", "code", "spec"]);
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

      if (flag === "--profile") {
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

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h") {
    process.stdout.write(HELP);
    process.exit(0);
  }

  if (cmd === "preflight") {
    const report = await preflight();
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.ok ? 0 : 1);
  }

  if (cmd === "profiles") {
    let json = false;
    for (const arg of rest) {
      if (arg === "--json") {
        json = true;
      } else {
        process.stderr.write(`sdd profiles: unknown argument "${arg}"\n`);
        process.exit(2);
      }
    }
    const configPath = defaultRouterConfigPath();
    const config = loadRouterConfig(configPath);
    const output = buildProfilesOutput(config, configPath);
    if (json) {
      process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatProfilesOutput(output)}\n`);
    }
    process.exit(0);
  }

  const cooldownPath = defaultCooldownPath();
  const rt = createRuntime({
    governorDir: governorDir(),
    cooldownPath,
    quotaSamplesPath: defaultQuotaSamplesPath(),
    routeHistoryPath: defaultRouteHistoryPath(),
    routerConfigPath: defaultRouterConfigPath(),
    jobStoreOptions: {
      ledger: (entry) => appendLedger(entry),
      cooldownPath,
    },
  });

  try {
    if (cmd === "list-adapters") {
      const res = await createListAdaptersTool(rt).handler({});
      process.stdout.write(`${textOf(res)}\n`);
      process.exit(res.isError ? 1 : 0);
    }

    if (cmd === "list-models") {
      const adapter = rest.find((a) => !a.startsWith("-"));
      const refresh = rest.includes("--refresh");
      const res = await createListModelsTool(rt).handler({ adapter, refresh });
      process.stdout.write(`${textOf(res)}\n`);
      process.exit(res.isError ? 1 : 0);
    }

    if (cmd === "usage") {
      const adapter = rest.find((a) => !a.startsWith("-"));
      const refresh = rest.includes("--refresh");
      const json = rest.includes("--json");
      const res = await createUsageTool(rt).handler({ adapter, refresh });
      if (json && res.structuredContent) {
        process.stdout.write(`${JSON.stringify(res.structuredContent, null, 2)}\n`);
      } else {
        process.stdout.write(`${textOf(res)}\n`);
      }
      process.exit(res.isError ? 1 : 0);
    }

    if (cmd === "gate" || cmd === "route") {
      const parsed = parseGateRouteArgs(cmd, rest);
      if (!parsed.ok) {
        process.stderr.write(`sdd ${cmd}: ${parsed.error}\n`);
        process.exit(2);
      }
      const opts = parsed.value;
      const decision = await runGate(rt, {
        adapter: opts.adapter,
        profile: opts.profile,
        task: opts.task ?? "default",
        exclude: opts.exclude,
        panel: opts.panel,
        model: opts.model,
        kind: opts.kind,
        candidates: opts.candidates,
        allowMetered: opts.allowMetered,
        refresh: opts.refresh,
        // Never pass commit: true on 'sdd gate' (only 'sdd route --commit').
        commit: cmd === "route" && opts.commit,
      });

      if (opts.json) {
        process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
      } else if (cmd === "route" && opts.panel !== undefined && decision.allow && decision.panel && decision.panel.length > 0) {
        process.stdout.write(`${decision.panel.map(formatPanelTargetLine).join("\n")}\n`);
      } else if (cmd === "route" && decision.allow && decision.recommendedAdapter) {
        process.stdout.write(`${decision.recommendedAdapter}\n`);
      } else {
        process.stdout.write(`${formatGateDecision(decision)}\n`);
      }
      process.exit(decision.allow ? 0 : 1);
    }

    process.stderr.write(`sdd: unknown command "${cmd}"\n\n${HELP}`);
    process.exit(2);
  } finally {
    await rt.jobStore.shutdown();
  }
}

void main();
