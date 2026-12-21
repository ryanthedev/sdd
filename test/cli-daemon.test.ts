import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCliCommand, type DaemonCliDeps } from "../src/cli/sdd.ts";
import type {
  DaemonManagerStatus,
  LaunchAgentInstallResult,
  LaunchAgentUninstallEntry,
  StartDaemonResult,
  StopDaemonResult,
} from "../src/daemon/manager.ts";
import type { RunWorkflowStatus } from "../src/daemon/run-workflow.ts";
import type { SessionState, SessionTurnResult } from "../src/daemon/types.ts";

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
      restate: true,
      worker: true,
      version: "1.2.3",
      services: ["QuotaPool", "Session", "RunWorkflow", "HarnessService"],
    },
    restate: { pid: 1001, alive: true, stale: false },
    worker: { pid: 1002, alive: true, stale: false },
    pidFile: "/tmp/sdd/daemon-pids.json",
    ingressUrl: "http://127.0.0.1:8080",
    adminUrl: "http://127.0.0.1:9070",
    workerUrl: "http://127.0.0.1:9080",
    ...overrides,
  };
}

describe("sdd daemon CLI", () => {
  test("daemon status prints human summary with Restate Admin UI URL and exits 0 when healthy, 1 when unhealthy", async () => {
    const healthy = makeHealthyStatus();
    const okHuman = await runCliInProcess(["daemon", "status"], {
      daemonStatus: async () => healthy,
    });
    expect(okHuman.code).toBe(0);
    expect(okHuman.stderr).toBe("");
    expect(okHuman.stdout).toContain("sdd daemon: healthy");
    expect(okHuman.stdout).toContain("http://127.0.0.1:9070");
    expect(okHuman.stdout).toContain("pid 1001");
    expect(okHuman.stdout).toContain("pid 1002");
    expect(okHuman.stdout).toContain("QuotaPool, Session, RunWorkflow, HarnessService");

    const okJson = await runCliInProcess(["daemon", "status", "--json"], {
      daemonStatus: async () => healthy,
    });
    expect(okJson.code).toBe(0);
    expect(JSON.parse(okJson.stdout)).toEqual(healthy);

    const unhealthy = makeHealthyStatus({
      healthy: false,
      health: { healthy: false, restate: false, worker: false },
      restate: { pid: 2001, alive: false, stale: true },
      worker: { pid: null, alive: false, stale: false },
    });
    const badHuman = await runCliInProcess(["daemon", "status"], {
      daemonStatus: async () => unhealthy,
    });
    expect(badHuman.code).toBe(1);
    expect(badHuman.stdout).toContain("sdd daemon: unhealthy");
    expect(badHuman.stdout).toContain("stale pid 2001");
    expect(badHuman.stdout).toContain("http://127.0.0.1:9070");

    const badJson = await runCliInProcess(["daemon", "status", "--json"], {
      daemonStatus: async () => unhealthy,
    });
    expect(badJson.code).toBe(1);
    expect(JSON.parse(badJson.stdout)).toEqual(unhealthy);
  });

  test("daemon start delegates to startDaemon, prints Admin UI URL, supports --json, and exits 1 on failure", async () => {
    const startResult: StartDaemonResult = {
      started: true,
      restatePid: 3001,
      workerPid: 3002,
      registration: { id: "dp_1", services: ["QuotaPool", "Session", "RunWorkflow", "HarnessService"], raw: { id: "dp_1" } },
      quotaPolling: [
        { adapter: "claude", ok: true },
        { adapter: "codex", ok: true },
        { adapter: "agy", ok: true },
      ],
      status: makeHealthyStatus({
        restate: { pid: 3001, alive: true, stale: false },
        worker: { pid: 3002, alive: true, stale: false },
      }),
    };

    const human = await runCliInProcess(["daemon", "start"], {
      startDaemon: async () => startResult,
    });
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("sdd daemon: started");
    expect(human.stdout).toContain("http://127.0.0.1:9070");
    expect(human.stdout).toContain("dp_1");
    expect(human.stdout).toContain("claude, codex, agy");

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
        throw new Error("restate-server exited early");
      },
    });
    expect(err.code).toBe(1);
    expect(err.stderr).toContain("sdd daemon start: restate-server exited early");

    const partialPollingResult: StartDaemonResult = {
      ...startResult,
      quotaPolling: [
        { adapter: "claude", ok: true },
        { adapter: "codex", ok: false, error: "ingress 503" },
        { adapter: "agy", ok: true },
      ],
    };
    const partialHuman = await runCliInProcess(["daemon", "start"], {
      startDaemon: async () => partialPollingResult,
    });
    expect(partialHuman.code).toBe(1);
    expect(partialHuman.stdout).toContain("codex (failed: ingress 503)");

    const partialJson = await runCliInProcess(["daemon", "start", "--json"], {
      startDaemon: async () => partialPollingResult,
    });
    expect(partialJson.code).toBe(1);
    expect(JSON.parse(partialJson.stdout)).toEqual(partialPollingResult);
  });

  test("daemon stop delegates to stopDaemon for stopped, not-running, --json, and error paths", async () => {
    const stopped: StopDaemonResult = {
      pidFileFound: true,
      worker: { pid: 4002, outcome: "terminated" },
      restate: { pid: 4001, outcome: "killed" },
    };
    const human = await runCliInProcess(["daemon", "stop"], {
      stopDaemon: async () => stopped,
    });
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("sdd daemon: stopped");
    expect(human.stdout).toContain("terminated (pid 4002)");
    expect(human.stdout).toContain("killed (pid 4001)");

    const noPid: StopDaemonResult = {
      pidFileFound: false,
      worker: { pid: null, outcome: "not-running" },
      restate: { pid: null, outcome: "not-running" },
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
      restatePlist: "/Users/test/Library/LaunchAgents/dev.ryanthedev.sdd.restate.plist",
      workerPlist: "/Users/test/Library/LaunchAgents/dev.ryanthedev.sdd.worker.plist",
      replaced: ["dev.ryanthedev.sdd.worker"],
    };
    const instHuman = await runCliInProcess(["daemon", "install"], {
      installLaunchAgents: async () => installRes,
    });
    expect(instHuman.code).toBe(0);
    expect(instHuman.stdout).toContain("installed LaunchAgents (gui/501)");
    expect(instHuman.stdout).toContain(installRes.restatePlist);
    expect(instHuman.stdout).toContain(installRes.workerPlist);
    expect(instHuman.stdout).toContain("http://127.0.0.1:9070");
    expect(instHuman.stdout).toContain("dev.ryanthedev.sdd.worker");

    const instJson = await runCliInProcess(["daemon", "install", "--json"], {
      installLaunchAgents: async () => installRes,
    });
    expect(instJson.code).toBe(0);
    expect(JSON.parse(instJson.stdout)).toEqual(installRes);

    const uninstallRes: LaunchAgentUninstallEntry[] = [
      { label: "dev.ryanthedev.sdd.worker", plist: installRes.workerPlist, bootedOut: true, removedPlist: true },
      { label: "dev.ryanthedev.sdd.restate", plist: installRes.restatePlist, bootedOut: false, removedPlist: false },
    ];
    const uninstHuman = await runCliInProcess(["daemon", "uninstall"], {
      uninstallLaunchAgents: async () => uninstallRes,
    });
    expect(uninstHuman.code).toBe(0);
    expect(uninstHuman.stdout).toContain("dev.ryanthedev.sdd.worker: booted out, plist removed");
    expect(uninstHuman.stdout).toContain("dev.ryanthedev.sdd.restate: not loaded, no plist");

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
          services: ["QuotaPool", "Session", "RunWorkflow", "HarnessService"],
        });
      }
      if (path === "/restate/health") return new Response("ok", { status: 200 });
      return new Response("not found", { status: 404 });
    });

    const env = makeSubprocessEnv({
      SDD_DAEMON_HOST: "127.0.0.1",
      SDD_WORKER_PORT: String(server.port),
      SDD_RESTATE_URL: `http://127.0.0.1:${server.port}`,
      SDD_RESTATE_ADMIN_URL: "http://127.0.0.1:9070",
    });

    const okRes = await runCliSubprocess(["daemon", "status"], env);
    expect(okRes.code).toBe(0);
    expect(okRes.stdout).toContain("sdd daemon: healthy");
    expect(okRes.stdout).toContain("http://127.0.0.1:9070");

    const jsonRes = await runCliSubprocess(["daemon", "status", "--json"], env);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as DaemonManagerStatus;
    expect(parsed.healthy).toBe(true);
    expect(parsed.adminUrl).toBe("http://127.0.0.1:9070");
    expect(parsed.health.version).toBe("2.0.0");

    // Stop server so daemon is offline -> exits 1
    await server.stop(true);
    const downRes = await runCliSubprocess(["daemon", "status"], env);
    expect(downRes.code).toBe(1);
    expect(downRes.stdout).toContain("sdd daemon: unhealthy");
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
    const workflowStatus: RunWorkflowStatus = {
      status: "waiting_signal",
      currentStep: "approval",
      totalCostUsd: 0,
      completedSteps: ["plan", "build"],
      waitingFor: "signal:approve",
      outputs: {},
      error: null,
    };

    const server = serveLocal(async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/healthz") {
        return Response.json({ ok: true, version: "1.0.0", services: ["QuotaPool", "Session", "RunWorkflow", "HarnessService"] });
      }
      if (path === "/restate/health") return new Response("ok", { status: 200 });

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

      if (path === "/Session/sess-1/turn") {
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
        return Response.json(result);
      }

      if (path === "/Session/sess-1/getState") {
        return Response.json(sessionState);
      }

      if (path === "/Session/missing/getState") {
        return Response.json(null);
      }

      if (path === "/Session/sess-1/close") {
        if (sessionState) sessionState = { ...sessionState, status: "closed" };
        return new Response("", { status: 200 });
      }

      if (path === "/RunWorkflow/run-42/status") {
        return Response.json(workflowStatus);
      }

      if (path === "/RunWorkflow/run-42/signal") {
        const body = parsedBody as { name: string };
        return Response.json({ ok: true, name: body.name });
      }

      return new Response("not found", { status: 404 });
    });

    const env = makeSubprocessEnv({
      SDD_DAEMON_HOST: "127.0.0.1",
      SDD_WORKER_PORT: String(server.port),
      SDD_RESTATE_URL: `http://127.0.0.1:${server.port}`,
      SDD_RESTATE_ADMIN_URL: "http://127.0.0.1:9070",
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
        "--read-only",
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
    expect(fake.calls[0]?.path).toBe("/Session/sess-1/turn");
    expect(fake.calls[0]?.body).toEqual({
      prompt: "review diff",
      account: "work",
      adapter: "codex",
      profile: "review",
      cwd: "/tmp/repo",
      model: "gpt-6.3-astra",
      effort: "high",
      readOnly: true,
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

  test("sdd workflow status and sdd signal route through the running daemon", async () => {
    const fake = startFakeDaemon();

    const wfHuman = await runCliSubprocess(["workflow", "status", "run-42"], fake.env);
    expect(wfHuman.code).toBe(0);
    expect(wfHuman.stdout).toContain("workflow run-42: waiting_signal");
    expect(wfHuman.stdout).toContain("Current step: approval");
    expect(wfHuman.stdout).toContain("Completed:    plan, build");
    expect(wfHuman.stdout).toContain("Waiting for:  signal:approve");

    const wfJson = await runCliSubprocess(["workflow", "status", "run-42", "--json"], fake.env);
    expect(wfJson.code).toBe(0);
    expect((JSON.parse(wfJson.stdout) as RunWorkflowStatus).status).toBe("waiting_signal");

    const sigWithPayload = await runCliSubprocess(
      ["signal", "run-42", "approve", '{"approved":true,"by":"ryan"}', "--json"],
      fake.env,
    );
    expect(sigWithPayload.code).toBe(0);
    expect(JSON.parse(sigWithPayload.stdout)).toEqual({ ok: true, name: "approve", runId: "run-42" });

    const sigCall1 = fake.calls.find((c) => c.path === "/RunWorkflow/run-42/signal");
    expect(sigCall1?.body).toEqual({ name: "approve", payload: { approved: true, by: "ryan" } });

    const sigNoPayload = await runCliSubprocess(["signal", "run-42", "continue"], fake.env);
    expect(sigNoPayload.code).toBe(0);
    expect(sigNoPayload.stdout.trim()).toBe('signal "continue" sent to workflow run-42');

    const sigNegativeNum = await runCliSubprocess(["signal", "run-42", "delta", "-5", "--json"], fake.env);
    expect(sigNegativeNum.code).toBe(0);
    const sigCallLast = fake.calls[fake.calls.length - 1];
    expect(sigCallLast?.body).toEqual({ name: "delta", payload: -5 });
  });

  test("session, workflow, and signal report a clear error and exit 1 when daemon is offline", async () => {
    // Bind and immediately stop a server to guarantee an unused local port.
    const dead = serveLocal(() => new Response(""));
    const port = dead.port;
    await dead.stop(true);

    const env = makeSubprocessEnv({
      SDD_DAEMON_HOST: "127.0.0.1",
      SDD_WORKER_PORT: String(port),
      SDD_RESTATE_URL: `http://127.0.0.1:${port}`,
      SDD_RESTATE_ADMIN_URL: "http://127.0.0.1:9070",
    });

    const cmds: string[][] = [
      ["session", "turn", "sess-1", "hello"],
      ["session", "status", "sess-1"],
      ["session", "close", "sess-1"],
      ["workflow", "status", "run-42"],
      ["signal", "run-42", "approve", '{"ok":true}'],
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
    expect(res.stdout).toContain("daemon start|stop|status|install|uninstall [--json]");
    expect(res.stdout).toContain("http://127.0.0.1:9070");
    expect(res.stdout).toContain("session turn <sessionId> <prompt>");
    expect(res.stdout).toContain("--on-quota fail|wait|fallback");
    expect(res.stdout).toContain("--handoff");
    expect(res.stdout).toContain("session status <sessionId> [--json]");
    expect(res.stdout).toContain("session close <sessionId> [--json]");
    expect(res.stdout).toContain("workflow status <runId> [--json]");
    expect(res.stdout).toContain("signal <runId> <signalName> [jsonPayload] [--json]");
  });
});
