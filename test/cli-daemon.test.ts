import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCliCommand, type DaemonCliDeps } from "../src/cli/sdd.ts";
import { createRuntimeExecutor } from "../src/daemon/executor.ts";
import type { McpCheckResult } from "../src/daemon/http-api.ts";
import type {
  DaemonManagerStatus,
  LaunchAgentInstallResult,
  LaunchAgentUninstallEntry,
  StartDaemonResult,
  StopDaemonResult,
} from "../src/daemon/manager.ts";
import type { SessionState, SessionTurnResult } from "../src/daemon/types.ts";
import { startStandaloneWorker } from "../src/daemon/worker.ts";
import { createRuntime } from "../src/tools/runtime.ts";

const BUN = process.execPath;
const CLI_PATH = fileURLToPath(new URL("../src/cli/sdd.ts", import.meta.url));
const tmpDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

function freshDir(prefix = "sdd-cli-daemon-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function serveLocal(fetch: (req: Request) => Response | Promise<Response>): ReturnType<typeof Bun.serve> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  servers.push(server);
  return server;
}

afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop(true);
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeSubprocessEnv(extra: Record<string, string> = {}): Record<string, string> {
  const root = freshDir();
  const configHome = join(root, "config");
  const stateHome = join(root, "state");
  mkdirSync(join(configHome, "sdd"), { recursive: true });
  mkdirSync(join(stateHome, "sdd"), { recursive: true });
  return {
    HOME: root,
    XDG_CONFIG_HOME: configHome,
    XDG_STATE_HOME: stateHome,
    PATH: dirname(BUN),
    ...extra,
  };
}

async function runCliSubprocess(
  args: string[],
  env: Record<string, string>,
  cwd?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([BUN, "run", CLI_PATH, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env,
    ...(cwd !== undefined ? { cwd } : {}),
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

async function runCliInProcess(
  argv: string[],
  daemon: Partial<DaemonCliDeps> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCliCommand(argv, {
    io: {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
    daemon,
  });
  return { code, stdout, stderr };
}

function makeHealthyStatus(overrides: Partial<DaemonManagerStatus> = {}): DaemonManagerStatus {
  return {
    healthy: true,
    health: {
      healthy: true,
      worker: true,
      version: "1.2.3",
      services: ["Session"],
    },
    worker: { pid: 1002, alive: true, stale: false },
    pidFile: "/tmp/sdd/daemon-pids.json",
    workerUrl: "http://127.0.0.1:9080",
    ...overrides,
  };
}

describe("sdd daemon CLI", () => {
  test("daemon status prints human summary with worker URL and exits 0 when healthy, 1 when unhealthy", async () => {
    const healthy = makeHealthyStatus();
    const okHuman = await runCliInProcess(["daemon", "status"], {
      daemonStatus: async () => healthy,
    });
    expect(okHuman.code).toBe(0);
    expect(okHuman.stderr).toBe("");
    expect(okHuman.stdout).toContain("sdd daemon: healthy");
    expect(okHuman.stdout).toContain("http://127.0.0.1:9080");
    expect(okHuman.stdout).toContain("pid 1002");
    expect(okHuman.stdout).toContain("Session");

    const okJson = await runCliInProcess(["daemon", "status", "--json"], {
      daemonStatus: async () => healthy,
    });
    expect(okJson.code).toBe(0);
    expect(JSON.parse(okJson.stdout)).toEqual(healthy);

    const unhealthy = makeHealthyStatus({
      healthy: false,
      health: { healthy: false, worker: false },
      worker: { pid: 2001, alive: false, stale: true },
    });
    const badHuman = await runCliInProcess(["daemon", "status"], {
      daemonStatus: async () => unhealthy,
    });
    expect(badHuman.code).toBe(1);
    expect(badHuman.stdout).toContain("sdd daemon: unhealthy");
    expect(badHuman.stdout).toContain("stale pid 2001");
    expect(badHuman.stdout).toContain("http://127.0.0.1:9080");

    const badJson = await runCliInProcess(["daemon", "status", "--json"], {
      daemonStatus: async () => unhealthy,
    });
    expect(badJson.code).toBe(1);
    expect(JSON.parse(badJson.stdout)).toEqual(unhealthy);
  });

  test("daemon start delegates to startDaemon, prints worker URL, supports --json, and exits 1 on failure", async () => {
    const startResult: StartDaemonResult = {
      started: true,
      workerPid: 3002,
      status: makeHealthyStatus({
        worker: { pid: 3002, alive: true, stale: false },
      }),
    };

    const human = await runCliInProcess(["daemon", "start"], {
      startDaemon: async () => startResult,
    });
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("sdd daemon: started");
    expect(human.stdout).toContain("http://127.0.0.1:9080");

    const already = await runCliInProcess(["daemon", "start"], {
      startDaemon: async () => ({ ...startResult, started: false }),
    });
    expect(already.code).toBe(0);
    expect(already.stdout).toContain("sdd daemon: already running");

    const json = await runCliInProcess(["daemon", "start", "--json"], {
      startDaemon: async () => startResult,
    });
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual(startResult);

    const err = await runCliInProcess(["daemon", "start"], {
      startDaemon: async () => {
        throw new Error("worker exited early");
      },
    });
    expect(err.code).toBe(1);
    expect(err.stderr).toContain("sdd daemon start: worker exited early");

  });

  test("daemon stop delegates to stopDaemon for stopped, not-running, --json, and error paths", async () => {
    const stopped: StopDaemonResult = {
      pidFileFound: true,
      worker: { pid: 4002, outcome: "terminated" },
    };
    const human = await runCliInProcess(["daemon", "stop"], {
      stopDaemon: async () => stopped,
    });
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("sdd daemon: stopped");
    expect(human.stdout).toContain("terminated (pid 4002)");

    const noPid: StopDaemonResult = {
      pidFileFound: false,
      worker: { pid: null, outcome: "not-running" },
    };
    const notRunning = await runCliInProcess(["daemon", "stop"], {
      stopDaemon: async () => noPid,
    });
    expect(notRunning.code).toBe(0);
    expect(notRunning.stdout).toContain("not running (no pid file)");

    const json = await runCliInProcess(["daemon", "stop", "--json"], {
      stopDaemon: async () => stopped,
    });
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual(stopped);

    const err = await runCliInProcess(["daemon", "stop"], {
      stopDaemon: async () => {
        throw new Error("pid 4001 survived SIGKILL");
      },
    });
    expect(err.code).toBe(1);
    expect(err.stderr).toContain("pid 4001 survived SIGKILL");
  });

  test("daemon install and uninstall delegate to LaunchAgent helpers and support --json", async () => {
    const installRes: LaunchAgentInstallResult = {
      domain: "gui/501",
      workerPlist: "/Users/test/Library/LaunchAgents/dev.ryanthedev.sdd.worker.plist",
      replaced: ["dev.ryanthedev.sdd.worker"],
    };
    const instHuman = await runCliInProcess(["daemon", "install"], {
      installLaunchAgents: async () => installRes,
    });
    expect(instHuman.code).toBe(0);
    expect(instHuman.stdout).toContain("installed LaunchAgents (gui/501)");
    expect(instHuman.stdout).toContain(installRes.workerPlist);
    expect(instHuman.stdout).toContain("http://127.0.0.1:9080");
    expect(instHuman.stdout).toContain("dev.ryanthedev.sdd.worker");

    const instJson = await runCliInProcess(["daemon", "install", "--json"], {
      installLaunchAgents: async () => installRes,
    });
    expect(instJson.code).toBe(0);
    expect(JSON.parse(instJson.stdout)).toEqual(installRes);

    const uninstallRes: LaunchAgentUninstallEntry[] = [
      { label: "dev.ryanthedev.sdd.worker", plist: installRes.workerPlist, bootedOut: true, removedPlist: true },
    ];
    const uninstHuman = await runCliInProcess(["daemon", "uninstall"], {
      uninstallLaunchAgents: async () => uninstallRes,
    });
    expect(uninstHuman.code).toBe(0);
    expect(uninstHuman.stdout).toContain("dev.ryanthedev.sdd.worker: booted out, plist removed");

    const uninstJson = await runCliInProcess(["daemon", "uninstall", "--json"], {
      uninstallLaunchAgents: async () => uninstallRes,
    });
    expect(uninstJson.code).toBe(0);
    expect(JSON.parse(uninstJson.stdout)).toEqual(uninstallRes);
  });

  test("daemon status subprocess checks real HTTP endpoints and exits 0/1 accordingly", async () => {
    const server = serveLocal((req) => {
      const path = new URL(req.url).pathname;
      if (path === "/healthz") {
        return Response.json({
          ok: true,
          version: "2.0.0",
          services: ["Session"],
        });
      }
      return new Response("not found", { status: 404 });
    });

    const env = makeSubprocessEnv({
      SDD_DAEMON_HOST: "127.0.0.1",
      SDD_WORKER_PORT: String(server.port),
    });

    const okRes = await runCliSubprocess(["daemon", "status"], env);
    expect(okRes.code).toBe(0);
    expect(okRes.stdout).toContain("sdd daemon: healthy");
    expect(okRes.stdout).toContain(server.url.origin);

    const jsonRes = await runCliSubprocess(["daemon", "status", "--json"], env);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as DaemonManagerStatus;
    expect(parsed.healthy).toBe(true);
    expect(parsed.workerUrl).toBe(server.url.origin);
    expect(parsed.health.version).toBe("2.0.0");

    // Stop server so daemon is offline -> exits 1
    await server.stop(true);
    const downRes = await runCliSubprocess(["daemon", "status"], env);
    expect(downRes.code).toBe(1);
    expect(downRes.stdout).toContain("sdd daemon: unhealthy");
  });

  test("daemon check-mcp prints human + JSON health and exits 0 on healthy, 1 on failure", async () => {
    const okResult: McpCheckResult = {
      ok: true,
      endpoint: "http://127.0.0.1:9080/mcp",
      tokenSource: "env",
      stateless: true,
      initialize: { ok: true, status: 200, serverName: "sdd", serverVersion: "0.18.0", protocolVersion: "2025-06-18", sessionIdHeader: false },
      toolsList: { ok: true, status: 200, toolCount: 17, tools: ["dispatch", "list_adapters"], sessionIdHeader: false },
    };

    const okHuman = await runCliInProcess(["daemon", "check-mcp"], {
      checkMcpEndpoint: async () => okResult,
    });
    expect(okHuman.code).toBe(0);
    expect(okHuman.stderr).toBe("");
    expect(okHuman.stdout).toContain("sdd daemon mcp: ok (stateless)");
    expect(okHuman.stdout).toContain("http://127.0.0.1:9080/mcp");
    expect(okHuman.stdout).toContain("17 tools");

    const okJson = await runCliInProcess(["daemon", "check-mcp", "--json"], {
      checkMcpEndpoint: async () => okResult,
    });
    expect(okJson.code).toBe(0);
    expect(JSON.parse(okJson.stdout)).toEqual(okResult);

    const failResult: McpCheckResult = {
      ok: false,
      endpoint: "http://127.0.0.1:9080/mcp",
      tokenSource: "missing",
      stateless: false,
      initialize: { ok: false, sessionIdHeader: false, error: "SDD_MCP_TOKEN not found" },
      toolsList: { ok: false, sessionIdHeader: false, error: "skipped" },
      error: "SDD_MCP_TOKEN not found",
    };

    const badHuman = await runCliInProcess(["daemon", "check-mcp"], {
      checkMcpEndpoint: async () => failResult,
    });
    expect(badHuman.code).toBe(1);
    expect(badHuman.stdout).toContain("sdd daemon mcp: failed");
    expect(badHuman.stdout).toContain("SDD_MCP_TOKEN not found");

    const badJson = await runCliInProcess(["daemon", "check-mcp", "--json"], {
      checkMcpEndpoint: async () => failResult,
    });
    expect(badJson.code).toBe(1);
    expect(JSON.parse(badJson.stdout)).toEqual(failResult);
  });

  test("daemon check-mcp subprocess verifies live stateless /mcp endpoint and never leaks the token", async () => {
    const dir = freshDir("sdd-check-mcp-live-");
    const adaptersDir = join(dir, "adapters");
    mkdirSync(adaptersDir);
    const runtime = createRuntime({
      adaptersDir,
      ledgerPath: join(dir, "ledger.jsonl"),
      budgetPath: join(dir, "budget.json"),
      cooldownPath: join(dir, "cooldowns.json"),
      quotaSamplesPath: join(dir, "quota-samples.jsonl"),
      routerConfigPath: join(dir, "router.json"),
      routeHistoryPath: join(dir, "route-history.jsonl"),
      jobStoreOptions: { logDir: join(dir, "logs") },
    });
    const token = "super-secret-live-mcp-token-42";
    const worker = await startStandaloneWorker({
      exec: createRuntimeExecutor(runtime),
      port: 0,
      api: { runtime, mcpToken: token },
    });

    try {
      const env = makeSubprocessEnv({
        SDD_DAEMON_HOST: "127.0.0.1",
        SDD_WORKER_PORT: String(worker.port),
      });
      // Write token into ~/.config/sdd/.env (0600) so check-mcp discovers it locally.
      const envFile = join(env.XDG_CONFIG_HOME!, "sdd", ".env");
      writeFileSync(envFile, `SDD_MCP_TOKEN=${token}\n`, "utf8");
      chmodSync(envFile, 0o600);

      const okRes = await runCliSubprocess(["daemon", "check-mcp", "--json"], env);
      expect(okRes.code).toBe(0);
      expect(okRes.stderr).toBe("");
      expect(okRes.stdout).not.toContain(token);
      const parsed = JSON.parse(okRes.stdout) as McpCheckResult;
      expect(parsed).toMatchObject({
        ok: true,
        endpoint: `${worker.url}/mcp`,
        tokenSource: "env_file",
        stateless: true,
        initialize: { ok: true, serverName: "sdd", sessionIdHeader: false },
        toolsList: { ok: true, sessionIdHeader: false },
      });
      expect(parsed.toolsList.toolCount).toBeGreaterThan(0);

      // Wrong token in env overrides .env and fails with 401 -> exit 1.
      const badRes = await runCliSubprocess(["daemon", "check-mcp", "--json"], { ...env, SDD_MCP_TOKEN: "wrong-token" });
      expect(badRes.code).toBe(1);
      expect(badRes.stdout).not.toContain("wrong-token");
      expect(JSON.parse(badRes.stdout)).toMatchObject({ ok: false, initialize: { ok: false, status: 401 } });
    } finally {
      await worker.stop();
      await runtime.jobStore.shutdown();
    }
  });

  test("daemon invalid CLI usage exits 2", async () => {
    const cases: string[][] = [
      ["daemon"],
      ["daemon", "restart"],
      ["daemon", "status", "--bogus"],
      ["daemon", "start", "extra"],
      ["daemon", "status", "--json=true"],
    ];
    for (const argv of cases) {
      const res = await runCliInProcess(argv);
      expect(res.code).toBe(2);
      expect(res.stderr.length).toBeGreaterThan(0);
    }
  });
});

describe("sdd session, workflow, and signal CLI (end-to-end subprocess)", () => {
  function startFakeDaemon() {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    let sessionState: SessionState | null = {
      sessionId: "sess-1",
      status: "active",
      currentAdapter: "claude",
      profile: "code",
      cwd: "/tmp/repo",
      vendorSessionId: "vs-123",
      turns: [
        {
          index: 1,
          adapter: "claude",
          model: "sonnet",
          prompt: "hello",
          status: "done",
          summary: "Implemented the change",
          jobId: "job-1",
          startedAtMs: 1000,
          finishedAtMs: 2000,
        },
      ],
      createdAtMs: 1000,
      updatedAtMs: 2000,
    };
    let turnStatus: "done" | "failed" = "done";
    const server = serveLocal(async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/healthz") {
        return Response.json({ ok: true, version: "1.0.0", services: ["Session"] });
      }

      const rawBody = await req.text();
      let parsedBody: unknown = undefined;
      if (rawBody.length > 0) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = rawBody;
        }
      }
      calls.push({ method: req.method, path, body: parsedBody });

      if (path === "/v1/sessions/sess-1/turn") {
        const result: SessionTurnResult = {
          sessionId: "sess-1",
          turn: {
            index: 2,
            adapter: "codex",
            model: "gpt-6.3-astra",
            prompt: "review diff",
            status: turnStatus,
            summary: turnStatus === "done" ? "Looks good" : "Quota exhausted",
            jobId: "job-2",
            ...(turnStatus === "failed" ? { errorCode: "quota" } : {}),
            startedAtMs: 3000,
            finishedAtMs: 4000,
            handedOffFrom: "claude",
          },
          handoff: true,
          quotaShifts: ["claude"],
          quotaWaitedMs: 0,
        };
        return Response.json({ ...result, ok: true, mode: "durable" });
      }

      if (path === "/v1/sessions/sess-1" && req.method === "GET") {
        return Response.json({ ok: true, state: sessionState });
      }

      if (path === "/v1/sessions/missing") {
        return Response.json({ code: "unknown_session", error: "missing" }, { status: 404 });
      }

      if (path === "/v1/sessions/sess-1" && req.method === "DELETE") {
        if (sessionState) sessionState = { ...sessionState, status: "closed" };
        return Response.json({ ok: true, closed: true });
      }

      return new Response("not found", { status: 404 });
    });

    const env = makeSubprocessEnv({
      SDD_DAEMON_HOST: "127.0.0.1",
      SDD_WORKER_PORT: String(server.port),
    });

    return {
      server,
      env,
      calls,
      setTurnStatus(status: "done" | "failed") {
        turnStatus = status;
      },
    };
  }

  test("sdd session turn forwards all flags to the running daemon and supports human + --json output", async () => {
    const fake = startFakeDaemon();

    const jsonRes = await runCliSubprocess(
      [
        "session",
        "turn",
        "sess-1",
        "review diff",
        "--account",
        "work",
        "--adapter",
        "codex",
        "--profile",
        "review",
        "--cwd",
        "/tmp/repo",
        "--model",
        "gpt-6.3-astra",
        "--effort",
        "high",
        "--on-quota",
        "fallback",
        "--handoff",
        "--json",
      ],
      fake.env,
    );
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.stderr).toBe("");

    const parsed = JSON.parse(jsonRes.stdout) as SessionTurnResult;
    expect(parsed.sessionId).toBe("sess-1");
    expect(parsed.handoff).toBe(true);
    expect(parsed.turn.summary).toBe("Looks good");

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.path).toBe("/v1/sessions/sess-1/turn");
    expect(fake.calls[0]?.body).toEqual({
      prompt: "review diff",
      account: "work",
      adapter: "codex",
      profile: "review",
      cwd: "/tmp/repo",
      model: "gpt-6.3-astra",
      effort: "high",
      onQuota: "fallback",
      allowHandoff: true,
    });

    const humanRes = await runCliSubprocess(["session", "turn", "sess-1", "review diff", "--adapter=auto"], fake.env);
    expect(humanRes.code).toBe(0);
    expect(humanRes.stdout).toContain("session sess-1 turn #2 [done] (codex:gpt-6.3-astra)");
    expect(humanRes.stdout).toContain("Handoff:   from claude");
    expect(humanRes.stdout).toContain("Shifted:   claude");
    expect(humanRes.stdout).toContain("Looks good");

    // Failed turn returns exit 1
    fake.setTurnStatus("failed");
    const failedRes = await runCliSubprocess(["session", "turn", "sess-1", "review diff"], fake.env);
    expect(failedRes.code).toBe(1);
    expect(failedRes.stdout).toContain("turn #2 [failed]");
    expect(failedRes.stdout).toContain("Error:     quota");
  });

  test("sdd session turn resolves relative --cwd against the CLI working directory before dispatch", async () => {
    const fake = startFakeDaemon();
    const callerRepo = freshDir("sdd-caller-repo-");
    const nestedDir = join(callerRepo, "packages", "app");
    mkdirSync(nestedDir, { recursive: true });
    const expectedCallerRepo = realpathSync(callerRepo);
    const expectedNestedDir = realpathSync(nestedDir);

    const dotRes = await runCliSubprocess(
      ["session", "turn", "sess-1", "inspect repo", "--cwd", ".", "--json"],
      fake.env,
      callerRepo,
    );
    expect(dotRes.code).toBe(0);
    expect(fake.calls).toHaveLength(1);
    expect((fake.calls[0]?.body as { cwd?: string }).cwd).toBe(expectedCallerRepo);

    const relRes = await runCliSubprocess(
      ["session", "turn", "sess-1", "inspect nested", "--cwd", "./packages/app", "--json"],
      fake.env,
      callerRepo,
    );
    expect(relRes.code).toBe(0);
    expect(fake.calls).toHaveLength(2);
    expect((fake.calls[1]?.body as { cwd?: string }).cwd).toBe(expectedNestedDir);
  });

  test("sdd session status and close route through the running daemon", async () => {
    const fake = startFakeDaemon();

    const statusHuman = await runCliSubprocess(["session", "status", "sess-1"], fake.env);
    expect(statusHuman.code).toBe(0);
    expect(statusHuman.stdout).toContain("session sess-1: active");
    expect(statusHuman.stdout).toContain("Adapter:   claude");
    expect(statusHuman.stdout).toContain("Profile:   code");
    expect(statusHuman.stdout).toContain("Turns:     1");

    const statusJson = await runCliSubprocess(["session", "status", "sess-1", "--json"], fake.env);
    expect(statusJson.code).toBe(0);
    expect((JSON.parse(statusJson.stdout) as SessionState).sessionId).toBe("sess-1");

    const missingHuman = await runCliSubprocess(["session", "status", "missing"], fake.env);
    expect(missingHuman.code).toBe(1);
    expect(missingHuman.stderr).toContain('session "missing" not found');

    const missingJson = await runCliSubprocess(["session", "status", "missing", "--json"], fake.env);
    expect(missingJson.code).toBe(1);
    expect(JSON.parse(missingJson.stdout)).toBeNull();

    const closeHuman = await runCliSubprocess(["session", "close", "sess-1"], fake.env);
    expect(closeHuman.code).toBe(0);
    expect(closeHuman.stdout.trim()).toBe("session sess-1 closed");

    const closeJson = await runCliSubprocess(["session", "close", "sess-1", "--json"], fake.env);
    expect(closeJson.code).toBe(0);
    expect(JSON.parse(closeJson.stdout)).toEqual({ sessionId: "sess-1", status: "closed" });
  });

  test("session, workflow, and signal report a clear error and exit 1 when daemon is offline", async () => {
    // Bind and immediately stop a server to guarantee an unused local port.
    const dead = serveLocal(() => new Response(""));
    const port = dead.port;
    await dead.stop(true);

    const env = makeSubprocessEnv({
      SDD_DAEMON_HOST: "127.0.0.1",
      SDD_WORKER_PORT: String(port),
    });

    const cmds: string[][] = [
      ["session", "turn", "sess-1", "hello"],
      ["session", "status", "sess-1"],
      ["session", "close", "sess-1"],
    ];

    for (const argv of cmds) {
      const res = await runCliSubprocess(argv, env);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("sdd daemon is offline");
      expect(res.stderr).toContain("sdd daemon start");
    }
  });

  test("invalid CLI usage exits 2 for session, workflow, and signal", async () => {
    const cases: string[][] = [
      ["session"],
      ["session", "bogus"],
      ["session", "turn"],
      ["session", "turn", "sess-1"],
      ["session", "turn", "sess-1", "prompt", "extra"],
      ["session", "turn", "sess-1", "prompt", "--adapter", "grok"],
      ["session", "turn", "sess-1", "prompt", "--effort", "turbo"],
      ["session", "turn", "sess-1", "prompt", "--on-quota", "ignore"],
      ["session", "turn", "sess-1", "prompt", "--unknown"],
      ["session", "turn", "sess-1", "prompt", "--handoff=true"],
      ["session", "turn", "sess-1", "prompt", "--read-only=true"],
      ["session", "turn", "sess-1", "prompt", "--profile"],
      ["session", "status"],
      ["session", "status", "sess-1", "extra"],
      ["session", "status", "sess-1", "--bogus"],
      ["session", "close"],
      ["session", "close", "sess-1", "--bogus"],
      ["workflow"],
      ["workflow", "cancel", "run-1"],
      ["workflow", "status"],
      ["workflow", "status", "run-1", "extra"],
      ["workflow", "status", "run-1", "--bogus"],
      ["signal"],
      ["signal", "run-1"],
      ["signal", "run-1", "approve", "{not-json"],
      ["signal", "run-1", "approve", "{}", "extra"],
      ["signal", "run-1", "approve", "--bogus"],
    ];

    for (const argv of cases) {
      const res = await runCliInProcess(argv);
      expect(res.code).toBe(2);
      expect(res.stderr.length).toBeGreaterThan(0);
    }
  });

  test("sdd --help documents daemon, session, workflow, and signal commands cleanly", async () => {
    const res = await runCliSubprocess(["--help"], makeSubprocessEnv());
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("daemon start|stop|status|install|uninstall|check-mcp [--json]");
    expect(res.stdout).toContain("session turn <sessionId> <prompt>");
    expect(res.stdout).toContain("--on-quota fail|wait|fallback");
    expect(res.stdout).toContain("--handoff");
    expect(res.stdout).toContain("session status <sessionId> [--json]");
    expect(res.stdout).toContain("session close <sessionId> [--json]");
    expect(res.stdout).toContain("workflow status <runId> [--json]");
    expect(res.stdout).toContain("signal <runId> <signalName> [jsonPayload] [--json]");
  });
});

test("retired commands fail explicitly without contacting a daemon", async () => {
  for (const args of [["workflow", "start"], ["workflow", "status", "id"], ["signal", "id", "go"]]) {
    const result = await runCliInProcess(args, { probeDaemonHealth: async () => { throw Error("unexpected probe"); } });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unsupported");
  }
});

describe("sdd planner CLI", () => {
  const status = { healthy: true, url: "http://127.0.0.1:9081", serviceId: "svc-1", protocol: 2, commit: "abc" };

  test("install passes the agents folder on and shows what runs", async () => {
    const folders: string[] = [];
    const result = { ...status, plist: "/la/planner.plist", agents: ["one", "two"], stateDir: "/s/sdd-planner", replaced: true };
    const daemon: Partial<DaemonCliDeps> = { installPlanner: async folder => { folders.push(folder); return result; } };
    const human = await runCliInProcess(["planner", "install", "/repo/planner-agents"], daemon);
    expect(human.code).toBe(0);
    for (const part of ["healthy", "9081", "svc-1", "abc", "one, two", "/s/sdd-planner", "(replaced)"]) expect(human.stdout).toContain(part);
    const json = await runCliInProcess(["planner", "install", "/repo/planner-agents", "--json"], daemon);
    expect(JSON.parse(json.stdout)).toEqual(result);
    expect(folders).toEqual(["/repo/planner-agents", "/repo/planner-agents"]);
  });

  test("status exits 1 when no planner service answers, and a failed install says why", async () => {
    const up = await runCliInProcess(["planner", "status", "--json"], { plannerStatus: async () => status });
    expect(up.code).toBe(0);
    expect(JSON.parse(up.stdout)).toEqual(status);
    const down = await runCliInProcess(["planner", "status"], { plannerStatus: async () => ({ healthy: false, url: status.url }) });
    expect(down.code).toBe(1);
    expect(down.stdout).toContain(`no planner service answers at ${status.url}`);
    const failed = await runCliInProcess(["planner", "install", "/x"], { installPlanner: async () => { throw new Error("no planner agents in /x"); } });
    expect(failed).toMatchObject({ code: 1, stderr: "sdd planner install: no planner agents in /x\n" });
  });

  test("uninstall removes the planner only", async () => {
    const entry = { label: "dev.ryanthedev.sdd.planner", plist: "/la/planner.plist", bootedOut: true, removedPlist: true };
    const res = await runCliInProcess(["planner", "uninstall"], {
      uninstallPlanner: async () => entry,
      uninstallLaunchAgents: async () => { throw new Error("the ordinary worker"); },
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("dev.ryanthedev.sdd.planner: booted out, plist removed");
  });

  test("anything else is a usage error that calls nothing", async () => {
    const fail = async (): Promise<never> => { throw new Error("must not be called"); };
    const daemon = { installPlanner: fail, plannerStatus: fail, uninstallPlanner: fail };
    for (const args of [[], ["install"], ["install", "--force"], ["install", "/a", "/b"], ["status", "x"], ["stop"]]) {
      expect(await runCliInProcess(["planner", ...args], daemon)).toMatchObject({ code: 2, stdout: "" });
    }
  });
});
