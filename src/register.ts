/**
 * MCP server construction. Builds an McpServer, registers the sixteen tools
 * (dispatch/ensemble/status/result/wait/cancel/list_adapters/list_jobs/list_models/check_adapter/usage/gate/
 * preflight, the daemon-backed session/workflow, and the in-process decide) over one shared Runtime
 * (JobStore + adapters dir), and connects the stdio transport. Imported
 * dynamically by server.ts so a missing node_modules yields a clear startup
 * error instead of a cryptic module-resolution stack.
 *
 * No console.log — stdout is the JSON-RPC transport. All human-facing output
 * (banner, shutdown) goes through the stderr logger.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { z } from "zod";
import { defaultCooldownPath } from "./lib/cooldown.ts";
import { defaultQuotaSamplesPath, defaultRouteHistoryPath, defaultRouterConfigPath } from "./lib/credit-policy.ts";
import { defaultJobHistoryPath } from "./lib/job-history.ts";
import { appendLedger } from "./lib/ledger.ts";
import { log } from "./lib/log.ts";
import { defaultPidRegistryPath } from "./lib/pid-registry.ts";
import { createCancelTool } from "./tools/cancel.ts";
import { createCheckTool } from "./tools/check.ts";
import { createDecideTool } from "./tools/decide.ts";
import { createDispatchTool } from "./tools/dispatch.ts";
import { createEnsembleTool } from "./tools/ensemble.ts";
import { createGateTool } from "./tools/gate.ts";
import { createListAdaptersTool } from "./tools/list-adapters.ts";
import { createListJobsTool } from "./tools/list-jobs.ts";
import { createListModelsTool } from "./tools/list-models.ts";
import { createPreflightTool } from "./tools/preflight.ts";
import { createResultTool } from "./tools/result.ts";
import { governorDir } from "./lib/governor.ts";
import { DaemonJobBackend, resolveJobPlane } from "./tools/job-backend.ts";
import { defaultPluginDirs } from "./lib/plugins.ts";
import { createRuntime, type Runtime } from "./tools/runtime.ts";
import { friendlyMessage, type ToolExtra, type ToolModule, type ToolResult } from "./tools/shared.ts";
import { createSessionTool } from "./tools/session.ts";
import { createStatusTool } from "./tools/status.ts";
import { createUsageTool } from "./tools/usage.ts";
import { createWaitTool } from "./tools/wait.ts";
import { createWorkflowTool } from "./tools/workflow.ts";

const INSTRUCTIONS =
  "Subagent-Driven Development: delegate scoped, fresh-context work units (code, review, " +
  "second-opinion, image-gen) to CLI agent harnesses that run in the same working tree, then " +
  "collect structured {status, summary, artifacts, raw} results. Claude stays the brain and owns the diff.";

/**
 * Server version comes from the plugin manifest — the single source of truth.
 * Prefer $CLAUDE_PLUGIN_ROOT when running inside Claude Code; fall back to a
 * path relative to this module for tests and manual `bun run`.
 */
export function readVersion(): string {
  const candidates: (string | URL)[] = [];
  if (process.env.CLAUDE_PLUGIN_ROOT) {
    candidates.push(join(process.env.CLAUDE_PLUGIN_ROOT, ".claude-plugin", "plugin.json"));
  }
  candidates.push(new URL("../.claude-plugin/plugin.json", import.meta.url));

  for (const candidate of candidates) {
    try {
      const manifest: unknown = JSON.parse(readFileSync(candidate, "utf8"));
      if (typeof manifest === "object" && manifest !== null) {
        const v = (manifest as Record<string, unknown>).version;
        if (typeof v === "string") return v;
      }
    } catch {
      // try the next candidate
    }
  }
  return "0.0.0";
}

/** Type-erased registration record — mirrors oberskills/mcp's register.ts `RegisteredTool`. */
type RegisteredTool = {
  name: string;
  title: string;
  description: string;
  inputShape: z.ZodRawShape;
  invoke: (args: unknown, extra?: ToolExtra) => Promise<ToolResult>;
};

/**
 * Compile-time bridge from a typed ToolModule to the registration list: the
 * one `as` cast here is the runtime trust boundary — the MCP SDK has already
 * validated `args` against this same `inputShape` before invoking `invoke`.
 */
function defineTool<Shape extends z.ZodRawShape>(mod: ToolModule<Shape>): RegisteredTool {
  return {
    name: mod.name,
    title: mod.title,
    description: mod.description,
    inputShape: mod.inputShape,
    invoke: (args: unknown, extra?: ToolExtra) => mod.handler(args as z.output<z.ZodObject<Shape>>, extra),
  };
}

/** Build the sixteen registration records over one shared Runtime. */
function buildTools(rt: Runtime): RegisteredTool[] {
  return [
    defineTool(createDispatchTool(rt)),
    defineTool(createEnsembleTool(rt)),
    defineTool(createStatusTool(rt)),
    defineTool(createResultTool(rt)),
    defineTool(createWaitTool(rt)),
    defineTool(createCancelTool(rt)),
    defineTool(createListAdaptersTool(rt)),
    defineTool(createListJobsTool(rt)),
    defineTool(createListModelsTool(rt)),
    defineTool(createCheckTool(rt)),
    defineTool(createUsageTool(rt)),
    defineTool(createGateTool(rt)),
    defineTool(createPreflightTool(rt)),
    defineTool(createSessionTool(rt)),
    defineTool(createWorkflowTool(rt)),
    defineTool(createDecideTool(rt)),
  ];
}

/**
 * Build the server, register the sixteen tools over a fresh Runtime, connect
 * stdio, and install clean-shutdown handlers. Resolves once the transport is
 * connected.
 */
export async function startServer(): Promise<void> {
  const version = readVersion();
  const server = new McpServer({ name: "sdd", version }, { instructions: INSTRUCTIONS });

  const cooldownPath = defaultCooldownPath();
  const runtime = createRuntime({
    pluginDirs: defaultPluginDirs(),
    governorDir: governorDir(),
    cooldownPath,
    quotaSamplesPath: defaultQuotaSamplesPath(),
    routeHistoryPath: defaultRouteHistoryPath(),
    routerConfigPath: defaultRouterConfigPath(),
    jobStoreOptions: {
      ledger: (entry) => appendLedger(entry),
      pidRegistryPath: defaultPidRegistryPath(),
      historyPath: defaultJobHistoryPath(),
      cooldownPath,
    },
  });
  // Job plane opt-in: only an explicit SDD_JOB_PLANE=daemon forwards the job tools to the
  // daemon's /v1 API. Nothing probes for a daemon; an unknown value refuses to start.
  const plane = resolveJobPlane(process.env.SDD_JOB_PLANE);
  if (plane === "daemon") {
    const { createSddHttpClient } = await import("./daemon/http-client.ts");
    runtime.jobBackend = new DaemonJobBackend(createSddHttpClient());
  }
  const tools = buildTools(runtime);

  for (const tool of tools) {
    server.registerTool(
      tool.name,
      { title: tool.title, description: tool.description, inputSchema: tool.inputShape },
      async (args: unknown, extra?: unknown) => {
        try {
          return await tool.invoke(args, extra as ToolExtra | undefined);
        } catch (e) {
          log(`${tool.name} failed:`, friendlyMessage(e));
          return { isError: true, content: [{ type: "text" as const, text: `${tool.name} failed: ${friendlyMessage(e)}` }] };
        }
      },
    );
  }

  const transport = new StdioServerTransport();
  installShutdownHandlers(server, runtime, transport);
  await server.connect(transport);
  log(`sdd ${version} connected (${tools.length} tools)${plane === "daemon" ? " [job plane: daemon]" : ""}`);
}

/** Hard ceiling for shutdown reaping before forcing process exit. */
const SHUTDOWN_DEADLINE_MS = 5_000;

/**
 * Exit cleanly on SIGINT/SIGTERM/SIGHUP, transport/stdin EOF, or fatal error:
 * reap every tracked child (JobStore.shutdown), THEN close the transport and
 * exit — guarded by a hard deadline so a wedged child can never leave the
 * server alive as a zombie.
 */
function installShutdownHandlers(
  server: McpServer,
  runtime: Runtime,
  transport: StdioServerTransport,
): void {
  let shuttingDown = false;
  const shutdown = (reason: string, exitCode = 0): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${reason}, shutting down`);
    const forceExit = setTimeout(() => {
      log(`shutdown exceeded ${SHUTDOWN_DEADLINE_MS}ms deadline, forcing exit`);
      process.exit(exitCode);
    }, SHUTDOWN_DEADLINE_MS);
    forceExit.unref?.();

    void runtime.jobStore
      .shutdown()
      .catch((e: unknown) => log("error reaping jobs:", e instanceof Error ? e.message : String(e)))
      .then(() => server.close())
      .catch((e: unknown) => log("error during shutdown:", e instanceof Error ? e.message : String(e)))
      .finally(() => {
        clearTimeout(forceExit);
        process.exit(exitCode);
      });
  };
  process.on("SIGINT", () => shutdown("received SIGINT", 0));
  process.on("SIGTERM", () => shutdown("received SIGTERM", 0));
  process.on("SIGHUP", () => shutdown("received SIGHUP", 0));
  transport.onclose = () => shutdown("stdio transport closed", 0);
  process.stdin.once("end", () => shutdown("stdin EOF", 0));
  process.on("uncaughtException", (err) => {
    log("uncaughtException:", err instanceof Error ? err.stack ?? err.message : String(err));
    shutdown("uncaughtException", 1);
  });
  process.on("unhandledRejection", (reason) => {
    log("unhandledRejection:", reason instanceof Error ? reason.stack ?? reason.message : String(reason));
    shutdown("unhandledRejection", 1);
  });
}
