#!/usr/bin/env bun
/**
 * `sdd` CLI entrypoint — non-MCP parity for scripts, CI, Omni Floor, Codex, AGY, and humans.
 *
 * Usage:
 *   sdd list-adapters
 *   sdd list-models [adapter]
 *   sdd usage [adapter] [--refresh] [--json]
 *   sdd gate [adapter] [--task default|review|code|spec] [--candidates a,b] [--allow-metered] [--refresh] [--json]
 *   sdd route [--task default|review|code|spec] [--candidates a,b] [--allow-metered] [--refresh] [--json]
 *   sdd preflight
 *   sdd decide <request.json> [results.json] [--model <id>] [--timeout-ms <ms>]
 */
import { fileURLToPath } from "node:url";
import { defaultCooldownPath } from "../lib/cooldown.ts";
import { defaultQuotaSamplesPath, defaultRouterConfigPath, type TaskKind } from "../lib/credit-policy.ts";
import { governorDir } from "../lib/governor.ts";
import { appendLedger } from "../lib/ledger.ts";
import { preflight } from "../lib/preflight.ts";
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
                               Show Claude/Codex account quota, active cooldowns, and Gemini spend
  gate [adapter] [--task default|review|code|spec] [--candidates a,b] [--allow-metered] [--refresh] [--json]
                               Check pacing/quota gate and shift recommendation (Floor-compatible JSON)
  route [--task default|review|code|spec] [--candidates a,b] [--allow-metered] [--refresh] [--json]
                               Pick the healthiest prepaid adapter for a task
  preflight                    Check video-pipeline binaries (yt-dlp, mlx_whisper, ffmpeg, uv)
  decide <args...>             Run Gemini Decisions batch (delegates to src/cli/decide.ts)
  --help, -h                   Show this help
`;

const VALID_TASKS = new Set<TaskKind>(["default", "review", "code", "spec"]);

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
  return res.content.map((c) => c.text ?? "").join("\n");
}

function parseFlagValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (cur === flag && i + 1 < args.length) return args[i + 1];
    if (cur.startsWith(`${flag}=`)) return cur.slice(flag.length + 1);
  }
  return undefined;
}

function positionalArgs(args: string[], valueFlags: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (cur.startsWith("-")) {
      if (valueFlags.has(cur)) i++;
      continue;
    }
    out.push(cur);
  }
  return out;
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h") {
    process.stdout.write(HELP);
    process.exit(0);
  }

  if (cmd === "decide") {
    const decidePath = fileURLToPath(new URL("./decide.ts", import.meta.url));
    const proc = Bun.spawn([process.execPath, "run", decidePath, ...rest], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    process.exit(await proc.exited);
  }

  if (cmd === "preflight") {
    const report = await preflight();
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.ok ? 0 : 1);
  }

  const cooldownPath = defaultCooldownPath();
  const rt = createRuntime({
    governorDir: governorDir(),
    cooldownPath,
    quotaSamplesPath: defaultQuotaSamplesPath(),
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
      const valueFlags = new Set(["--task", "--candidates", "--model", "--kind"]);
      const pos = positionalArgs(rest, valueFlags);
      const rawTask = parseFlagValue(rest, "--task");
      if (rawTask !== undefined && !VALID_TASKS.has(rawTask as TaskKind)) {
        process.stderr.write(`sdd ${cmd}: invalid --task "${rawTask}" (expected default|review|code|spec)\n`);
        process.exit(2);
      }
      const rawCandidates = parseFlagValue(rest, "--candidates");
      const candidates = rawCandidates
        ? rawCandidates.split(",").map((s) => s.trim()).filter((s) => s.length > 0)
        : undefined;
      const model = parseFlagValue(rest, "--model");
      const kind = parseFlagValue(rest, "--kind");
      const allowMetered = rest.includes("--allow-metered");
      const refresh = rest.includes("--refresh");
      const json = rest.includes("--json");
      const adapter = cmd === "route" ? "auto" : pos[0];

      const decision = await runGate(rt, {
        adapter,
        task: (rawTask as TaskKind | undefined) ?? "default",
        model,
        kind,
        candidates,
        allowMetered,
        refresh,
      });

      if (json) {
        process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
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
