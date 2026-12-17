#!/usr/bin/env bun
/**
 * `sdd` CLI entrypoint — non-MCP parity for scripts, CI, Codex, AGY, and humans.
 *
 * Usage:
 *   sdd list-adapters
 *   sdd list-models [adapter]
 *   sdd usage [adapter] [--refresh]
 *   sdd preflight
 *   sdd decide <request.json> [results.json] [--model <id>] [--timeout-ms <ms>]
 */
import { fileURLToPath } from "node:url";
import { governorDir } from "../lib/governor.ts";
import { appendLedger } from "../lib/ledger.ts";
import { preflight } from "../lib/preflight.ts";
import { createListAdaptersTool } from "../tools/list-adapters.ts";
import { createListModelsTool } from "../tools/list-models.ts";
import { createRuntime } from "../tools/runtime.ts";
import { createUsageTool } from "../tools/usage.ts";

const HELP = `Usage: sdd <command> [args]

Commands:
  list-adapters             List discovered adapters and PATH presence
  list-models [adapter]     Show live/static model catalogs
  usage [adapter] [--refresh]  Show account quota and Gemini spend ledger
  preflight                 Check video-pipeline binaries (yt-dlp, mlx_whisper, ffmpeg, uv)
  decide <args...>          Run Gemini Decisions batch (delegates to src/cli/decide.ts)
  --help, -h                Show this help
`;

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
  return res.content.map((c) => c.text ?? "").join("\n");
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

  const rt = createRuntime({
    governorDir: governorDir(),
    jobStoreOptions: { ledger: (entry) => appendLedger(entry) },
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
      const res = await createUsageTool(rt).handler({ adapter, refresh });
      process.stdout.write(`${textOf(res)}\n`);
      process.exit(res.isError ? 1 : 0);
    }

    process.stderr.write(`sdd: unknown command "${cmd}"\n\n${HELP}`);
    process.exit(2);
  } finally {
    await rt.jobStore.shutdown();
  }
}

void main();
