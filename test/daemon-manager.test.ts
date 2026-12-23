import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultDaemonConfig, type DaemonClientConfig } from "../src/daemon/client.ts";
import * as daemon from "../src/daemon/index.ts";
import {
  buildRestateLaunchAgentPlist,
  buildWorkerLaunchAgentPlist,
  daemonPaths,
  daemonStatus,
  defaultDaemonStateDir,
  installLaunchAgents,
  parseDaemonPidFile,
  renderRestateConfigToml,
  RESTATE_LAUNCH_AGENT_LABEL,
  startDaemon,
  stopDaemon,
  uninstallLaunchAgents,
  WORKER_LAUNCH_AGENT_LABEL,
  type CommandResult,
  type DaemonManagerDeps,
  type DaemonSpawnRequest,
} from "../src/daemon/manager.ts";

// ── Pure helpers ────────────────────────────────────────────────────────────

describe("defaultDaemonStateDir", () => {
  test("defaults to ~/.local/state/sdd", () => {
    expect(defaultDaemonStateDir({}, "/Users/me")).toBe("/Users/me/.local/state/sdd");
  });
  test("honours XDG_STATE_HOME", () => {
    expect(defaultDaemonStateDir({ XDG_STATE_HOME: "/x/state" }, "/Users/me")).toBe("/x/state/sdd");
  });
});

describe("renderRestateConfigToml", () => {
  test("binds ingress and admin to 127.0.0.1 by default", () => {
    const toml = renderRestateConfigToml();
    expect(toml).toContain('[ingress]\nbind-address = "127.0.0.1:8080"');
    expect(toml).toContain('[admin]\nbind-address = "127.0.0.1:9070"');
    expect(toml).not.toContain("0.0.0.0");
  });
  test("binds strictly to config.host and ports", () => {
    const toml = renderRestateConfigToml({ host: "10.1.2.3", restateIngressPort: 18080, restateAdminPort: 19070 });
    expect(toml).toContain('[ingress]\nbind-address = "10.1.2.3:18080"');
    expect(toml).toContain('[admin]\nbind-address = "10.1.2.3:19070"');
    expect(toml).not.toContain("127.0.0.1");
  });
  test("brackets IPv6", () => {
    expect(renderRestateConfigToml({ host: "::1" })).toContain('bind-address = "[::1]:8080"');
    expect(renderRestateConfigToml({ host: "[::1]" })).toContain('bind-address = "[::1]:9070"');
  });
  test("rejects a host that would break out of the TOML string", () => {
    expect(() => renderRestateConfigToml({ host: '127.0.0.1"\n[x]' })).toThrow(TypeError);
    expect(() => renderRestateConfigToml({ host: "" })).toThrow();
  });
});

describe("LaunchAgent plists", () => {
  test("restate plist: label, argv order, loopback", () => {
    const xml = buildRestateLaunchAgentPlist({ restateBin: "/opt/bin/restate-server", baseDir: "/s/restate", configPath: "/s/restate.toml", logPath: "/s/logs/restate.log" });
    expect(xml).toContain(`<string>${RESTATE_LAUNCH_AGENT_LABEL}</string>`);
    expect(RESTATE_LAUNCH_AGENT_LABEL).toBe("dev.ryanthedev.sdd.restate");
    const args = [...xml.matchAll(/^ {4}<string>(.*)<\/string>$/gm)].map((m) => m[1]);
    expect(args).toEqual(["/opt/bin/restate-server", "--no-logo", "--bind-ip", "127.0.0.1", "--base-dir", "/s/restate", "--config-file", "/s/restate.toml"]);
    expect(xml).toContain("<key>KeepAlive</key>");
    expect(xml).toContain("<string>/s/logs/restate.log</string>");
  });

  test("worker plist: label, bun run <entry>, four daemon env vars with loopback defaults", () => {
    const xml = buildWorkerLaunchAgentPlist({ bunBin: "/opt/bin/bun", workerEntryPath: "/p/src/daemon/worker.ts", logPath: "/s/logs/worker.log" });
    expect(WORKER_LAUNCH_AGENT_LABEL).toBe("dev.ryanthedev.sdd.worker");
    expect(xml).toContain(`<string>${WORKER_LAUNCH_AGENT_LABEL}</string>`);
    expect(xml).toContain("<array>\n    <string>/opt/bin/bun</string>\n    <string>run</string>\n    <string>/p/src/daemon/worker.ts</string>\n  </array>");
    expect(xml).toContain("<key>SDD_DAEMON_HOST</key>\n    <string>127.0.0.1</string>");
    expect(xml).toContain("<key>SDD_WORKER_PORT</key>\n    <string>9080</string>");
    expect(xml).toContain("<key>SDD_RESTATE_URL</key>\n    <string>http://127.0.0.1:8080</string>");
    expect(xml).toContain("<key>SDD_RESTATE_ADMIN_URL</key>\n    <string>http://127.0.0.1:9070</string>");
    expect(xml).not.toContain("0.0.0.0");
  });

  test("worker plist: custom values and PATH; XML-escapes", () => {
    const xml = buildWorkerLaunchAgentPlist({
      workerEntryPath: "/p/a&b<c>/worker.ts",
      host: "10.0.0.5",
      workerPort: 9999,
      restateUrl: "http://10.0.0.5:1/",
      restateAdminUrl: "http://10.0.0.5:2",
      logPath: "/l",
      path: "/usr/bin:/opt/bin",
    });
    expect(xml).toContain("<string>bun</string>");
    expect(xml).toContain("<string>/p/a&amp;b&lt;c&gt;/worker.ts</string>");
    expect(xml).toContain("<key>SDD_WORKER_PORT</key>\n    <string>9999</string>");
    expect(xml).toContain("<key>SDD_RESTATE_URL</key>\n    <string>http://10.0.0.5:1</string>");
    expect(xml).toContain("<key>PATH</key>\n    <string>/usr/bin:/opt/bin</string>");
  });
});

describe("parseDaemonPidFile", () => {
  test("rejects corrupt files and pid <= 1", () => {
    expect(() => parseDaemonPidFile("nope")).toThrow();
    expect(() => parseDaemonPidFile("{}")).toThrow();
    const f = parseDaemonPidFile(JSON.stringify({ version: 1, host: "127.0.0.1", restate: { pid: 1, argv: ["x"] }, worker: { pid: 42, argv: ["b"], startedAt: "t" } }));
    expect(f.restate).toBeUndefined();
    expect(f.worker).toBeUndefined();
    const g = parseDaemonPidFile(JSON.stringify({ version: 1, host: "h", worker: { pid: 42, argv: ["bun", "run", "/w.ts"], startedAt: "t" } }));
    expect(g.worker).toEqual({ pid: 42, argv: ["bun", "run", "/w.ts"], startedAt: "t" });
  });
  test("rejects records whose argv cannot prove ownership", () => {
    for (const argv of [[], ["bun"], ["bun", "run", ""], ["", "run", "/w.ts"]]) {
      expect(parseDaemonPidFile(JSON.stringify({ version: 1, host: "h", worker: { pid: 42, argv } })).worker).toBeUndefined();
    }
  });
});

test("barrel re-exports the manager", () => {
  expect(daemon.startDaemon).toBe(startDaemon);
  expect(daemon.stopDaemon).toBe(stopDaemon);
  expect(daemon.daemonStatus).toBe(daemonStatus);
  expect(daemon.installLaunchAgents).toBe(installLaunchAgents);
  expect(daemon.uninstallLaunchAgents).toBe(uninstallLaunchAgents);
  expect(daemon.renderRestateConfigToml).toBe(renderRestateConfigToml);
  expect(daemon.defaultDaemonStateDir).toBe(defaultDaemonStateDir);
  expect(daemon.buildRestateLaunchAgentPlist).toBe(buildRestateLaunchAgentPlist);
  expect(daemon.buildWorkerLaunchAgentPlist).toBe(buildWorkerLaunchAgentPlist);
});

// ── Hermetic fake world ─────────────────────────────────────────────────────

interface FakeProc {
  argv: string[];
  env: Record<string, string>;
  alive: boolean;
  ignoreTerm: boolean;
  logPath: string;
  /** What `ps -o comm=` reports; default argv[0]. */
  comm?: string;
}

interface FetchCall {
  url: string;
  method: string;
  body: string;
}

class FakeWorld {
  clock = 1_700_000_000_000;
  nextPid = 1000;
  procs = new Map<number, FakeProc>();
  spawns: DaemonSpawnRequest[] = [];
  signals: Array<{ pid: number; signal: string }> = [];
  commands: string[][] = [];
  fetches: FetchCall[] = [];
  /** Labels launchctl reports as loaded. */
  loaded = new Set<string>();
  bootstrapExit = 0;
  /** `launchctl print` keeps reporting a booted-out label as loaded this many times. */
  bootoutLinger = 0;
  linger = new Map<string, number>();
  restateHealthy = true;
  workerHealthy = true;
  ignoreTerm = false;
  /** Health served without any spawned process (an external daemon). */
  externalHealthy = false;
  /** `ps` exits nonzero with this stderr even for live pids. */
  psFailure: string | null = null;
  /** `launchctl print` exits with this code (e.g. a launchd/permission failure). */
  printExit: number | null = null;

  constructor(readonly config: DaemonClientConfig) {}

  aliveByBin(bin: string): FakeProc | undefined {
    for (const p of this.procs.values()) if (p.alive && p.argv[0] === bin) return p;
    return undefined;
  }

  /**
   * Everything but fs and the lock: the default node fs and flock lock run for
   * real, only ever against per-test temp dirs.
   */
  deps(): Omit<DaemonManagerDeps, "fs" | "tryLock"> {
    const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      const body = typeof init?.body === "string" ? init.body : "";
      this.fetches.push({ url, method, body });
      const restateUp = this.externalHealthy || (this.restateHealthy && this.aliveByBin("restate-server") !== undefined);
      const workerUp = this.externalHealthy || (this.workerHealthy && this.aliveByBin("bun") !== undefined);
      const { ingressUrl, adminUrl, workerUrl } = this.config;
      if (url === `${ingressUrl}/restate/health` || url === `${adminUrl}/health`) {
        return new Response("ok", { status: restateUp ? 200 : 503 });
      }
      if (url === `${workerUrl}/healthz`) {
        return workerUp ? Response.json({ ok: true, version: "t", services: ["QuotaPool"] }) : new Response("down", { status: 503 });
      }
      if (url === `${adminUrl}/deployments` && method === "POST") {
        return Response.json({ id: "dp_1", services: [{ name: "QuotaPool" }, { name: "HarnessService" }] }, { status: 201 });
      }
      if (url.startsWith(`${ingressUrl}/`) && url.endsWith("/send")) {
        return Response.json({ invocationId: "inv_1", status: "Accepted" }, { status: 202 });
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    };
    return {
      spawn: (req) => {
        this.spawns.push(req);
        const pid = this.nextPid++;
        this.procs.set(pid, { argv: req.argv, env: req.env, alive: true, ignoreTerm: this.ignoreTerm, logPath: req.logPath });
        return { pid };
      },
      fetch: Object.assign(fakeFetch, { preconnect: () => undefined }),
      signal: (pid, signal) => {
        this.signals.push({ pid, signal });
        const p = this.procs.get(pid);
        if (!p || !p.alive) return false;
        if (signal === "SIGKILL" || !p.ignoreTerm) p.alive = false;
        return true;
      },
      isAlive: (pid) => this.procs.get(pid)?.alive ?? false,
      sleep: async (ms) => {
        // Yield a macrotask so a call waiting on the lifecycle lock lets the holder's real fs I/O progress.
        await new Promise((r) => setTimeout(r, 0));
        this.clock += ms;
      },
      now: () => this.clock,
      runCommand: async (argv): Promise<CommandResult> => {
        this.commands.push(argv);
        if (argv[0] === "ps") {
          const p = this.procs.get(Number(argv[3]));
          if (this.psFailure !== null) return { exitCode: 1, stdout: "", stderr: this.psFailure };
          if (!p?.alive) return { exitCode: 1, stdout: "", stderr: "" };
          const out = argv[5] === "comm=" ? (p.comm ?? p.argv[0] ?? "") : p.argv.join(" ");
          return { exitCode: 0, stdout: `${out}\n`, stderr: "" };
        }
        if (argv[0] === "launchctl") {
          const [, sub, target] = argv;
          const label = target?.split("/").at(-1)?.replace(/\.plist$/, "") ?? "";
          if (sub === "print") {
            if (this.printExit !== null) return { exitCode: this.printExit, stdout: "", stderr: "Unprivileged caller" };
            const left = this.linger.get(label) ?? 0;
            if (left > 0) {
              this.linger.set(label, left - 1);
              return { exitCode: 0, stdout: "", stderr: "" };
            }
            return { exitCode: this.loaded.has(label) ? 0 : 113, stdout: "", stderr: "" };
          }
          if (sub === "bootout") {
            this.loaded.delete(label);
            this.linger.set(label, this.bootoutLinger);
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (sub === "bootstrap") {
            const plist = argv[3] ?? "";
            const l = plist.split("/").at(-1)?.replace(/\.plist$/, "") ?? "";
            if (this.bootstrapExit !== 0) return { exitCode: this.bootstrapExit, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
            this.loaded.add(l);
            return { exitCode: 0, stdout: "", stderr: "" };
          }
        }
        throw new Error(`unexpected command ${argv.join(" ")}`);
      },
      uid: () => 501,
      which: (bin) => `/fake/bin/${bin}`,
    };
  }
}

let root = "";
let stateDir = "";
let agentsDir = "";
let world: FakeWorld;
const config = defaultDaemonConfig({});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sdd-manager-"));
  stateDir = join(root, "state");
  agentsDir = join(root, "LaunchAgents");
  world = new FakeWorld(config);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function opts() {
  return {
    config,
    stateDir,
    env: { PATH: "/usr/bin:/fake/bin", HOME: "/home/fake" },
    workerEntryPath: "/repo/src/daemon/worker.ts",
    launchAgentsDir: agentsDir,
    healthTimeoutMs: 2_000,
    healthPollMs: 100,
    stopGraceMs: 1_000,
    deps: world.deps(),
  };
}

describe("restate node name", () => {
  const written = async (stores: string[]) => {
    const paths = daemonPaths(stateDir);
    for (const s of stores) mkdirSync(join(paths.restateBaseDir, s), { recursive: true });
    await startDaemon(opts());
    return readFileSync(paths.restateConfig, "utf8");
  };
  test("keeps the name of an existing store, so a changed hostname cannot orphan it", async () => {
    expect(await written(["Old-Host.local"])).toContain('\n\nnode-name = "Old-Host.local"\n\n[ingress]');
  });
  test("leaves the choice to Restate when there are several stores", async () => {
    expect(await written(["a.local", "b.local"])).not.toContain("node-name");
  });
});

// ── startDaemon ─────────────────────────────────────────────────────────────

describe("startDaemon", () => {
  test("spawns restate then worker, waits, registers, bootstraps claude/codex/agy, writes 0600 pid file", async () => {
    const res = await startDaemon(opts());
    expect(res.started).toBe(true);
    const paths = daemonPaths(stateDir);

    expect(world.spawns).toHaveLength(2);
    const [rs, wk] = world.spawns;
    expect(rs?.argv).toEqual(["restate-server", "--no-logo", "--bind-ip", "127.0.0.1", "--base-dir", paths.restateBaseDir, "--config-file", paths.restateConfig]);
    expect(rs?.logPath).toBe(paths.restateLog);
    expect(wk?.argv).toEqual(["bun", "run", "/repo/src/daemon/worker.ts"]);
    expect(wk?.env).toMatchObject({
      SDD_DAEMON_HOST: "127.0.0.1",
      SDD_WORKER_PORT: "9080",
      SDD_RESTATE_URL: "http://127.0.0.1:8080",
      SDD_RESTATE_ADMIN_URL: "http://127.0.0.1:9070",
      PATH: "/usr/bin:/fake/bin",
    });

    expect(readFileSync(paths.restateConfig, "utf8")).toBe(renderRestateConfigToml({ ...config, nodeName: "sdd" }));
    expect(statSync(paths.pidFile).mode & 0o777).toBe(0o600);
    const pidFile = parseDaemonPidFile(readFileSync(paths.pidFile, "utf8"));
    expect(pidFile.restate?.pid).toBe(res.restatePid ?? -1);
    expect(pidFile.worker?.pid).toBe(res.workerPid ?? -1);
    expect(pidFile.host).toBe("127.0.0.1");

    const reg = world.fetches.find((f) => f.url === "http://127.0.0.1:9070/deployments");
    expect(reg?.method).toBe("POST");
    expect(JSON.parse(reg?.body ?? "{}")).toMatchObject({ uri: "http://127.0.0.1:9080", force: true });
    expect(res.registration?.id).toBe("dp_1");

    const sends = world.fetches.filter((f) => f.url.endsWith("/startPolling/send")).map((f) => f.url);
    expect(sends.sort()).toEqual(
      ["agy", "claude", "codex"].map((a) => `http://127.0.0.1:8080/QuotaPool/${a}/startPolling/send`),
    );
    expect(res.quotaPolling?.map((q) => [q.adapter, q.ok])).toEqual([["claude", true], ["codex", true], ["agy", true]]);
    expect(res.status.healthy).toBe(true);
    expect(world.commands.every((c) => c[0] !== "launchctl")).toBe(true);
  });

  test("worker is only spawned after restate answers health", async () => {
    world.restateHealthy = false;
    const o = opts();
    let polls = 0;
    const baseSleep = o.deps.sleep;
    o.deps.sleep = async (ms) => {
      polls++;
      expect(world.spawns).toHaveLength(1);
      if (polls === 3) world.restateHealthy = true;
      await baseSleep(ms);
    };
    const res = await startDaemon(o);
    expect(res.started).toBe(true);
    expect(polls).toBeGreaterThanOrEqual(3);
  });

  test("already healthy and ours: spawns nothing", async () => {
    await startDaemon(opts());
    world.spawns = [];
    const again = await startDaemon(opts());
    expect(again.started).toBe(false);
    expect(world.spawns).toHaveLength(0);
  });

  test("restate never healthy: kills what it spawned, removes pid file, throws", async () => {
    world.restateHealthy = false;
    await expect(startDaemon(opts())).rejects.toThrow(/restate-server .* not healthy within 2000ms/);
    expect(world.spawns).toHaveLength(1);
    expect(world.signals).toEqual([{ pid: 1000, signal: "SIGTERM" }]);
    expect([...world.procs.values()].every((p) => !p.alive)).toBe(true);
    expect(existsSync(daemonPaths(stateDir).pidFile)).toBe(false);
  });

  test("endpoints already served by a daemon that is not ours: refuses, spawns nothing", async () => {
    world.externalHealthy = true;
    await expect(startDaemon(opts())).rejects.toThrow(/already served by another process .*LaunchAgents/);
    expect(world.spawns).toHaveLength(0);
    expect(existsSync(daemonPaths(stateDir).pidFile)).toBe(false);
  });

  test("restate child crashing during startup is an error, not success", async () => {
    world.restateHealthy = false;
    const o = opts();
    const baseSleep = o.deps.sleep;
    o.deps.sleep = async (ms) => {
      const p = world.procs.get(1000);
      if (p) p.alive = false;
      await baseSleep(ms);
    };
    await expect(startDaemon(o)).rejects.toThrow(/restate-server \(pid 1000\) exited before becoming healthy/);
    expect(world.spawns).toHaveLength(1);
  });

  test("worker never healthy: stops worker and restate", async () => {
    world.workerHealthy = false;
    await expect(startDaemon(opts())).rejects.toThrow(/sdd worker .* not healthy/);
    expect(world.signals.map((s) => s.pid)).toEqual([1001, 1000]);
    expect(existsSync(daemonPaths(stateDir).pidFile)).toBe(false);
  });

  test("live but unhealthy recorded processes: refuses to double-spawn", async () => {
    await startDaemon(opts());
    world.workerHealthy = false;
    world.spawns = [];
    await expect(startDaemon(opts())).rejects.toThrow(/running but unhealthy/);
    expect(world.spawns).toHaveLength(0);
  });
});

// ── stopDaemon / daemonStatus ───────────────────────────────────────────────

describe("stopDaemon", () => {
  test("SIGTERMs worker then restate and removes the pid file", async () => {
    await startDaemon(opts());
    world.signals = [];
    const res = await stopDaemon(opts());
    expect(res.pidFileFound).toBe(true);
    expect(res.worker).toEqual({ pid: 1001, outcome: "terminated" });
    expect(res.restate).toEqual({ pid: 1000, outcome: "terminated" });
    expect(world.signals).toEqual([
      { pid: 1001, signal: "SIGTERM" },
      { pid: 1000, signal: "SIGTERM" },
    ]);
    expect(existsSync(daemonPaths(stateDir).pidFile)).toBe(false);
  });

  test("escalates to SIGKILL after the grace period", async () => {
    world.ignoreTerm = true;
    await startDaemon(opts());
    world.signals = [];
    const t0 = world.clock;
    const res = await stopDaemon(opts());
    expect(res.worker.outcome).toBe("killed");
    expect(res.restate.outcome).toBe("killed");
    expect(world.signals).toEqual([
      { pid: 1001, signal: "SIGTERM" },
      { pid: 1001, signal: "SIGKILL" },
      { pid: 1000, signal: "SIGTERM" },
      { pid: 1000, signal: "SIGKILL" },
    ]);
    expect(world.clock - t0).toBeGreaterThanOrEqual(2_000);
  });

  test("never signals a reused pid whose command no longer matches", async () => {
    await startDaemon(opts());
    const wk = world.procs.get(1001);
    if (wk) wk.argv = ["/usr/bin/some-other-app"];
    world.signals = [];
    const res = await stopDaemon(opts());
    expect(res.worker.outcome).toBe("stale");
    expect(world.signals).toEqual([{ pid: 1000, signal: "SIGTERM" }]);
  });

  test("never signals a reused pid whose command merely contains the recorded path", async () => {
    await startDaemon(opts());
    const wk = world.procs.get(1001);
    if (wk) wk.argv = ["vim", "/repo/src/daemon/worker.ts"];
    world.signals = [];
    const res = await stopDaemon(opts());
    expect(res.worker.outcome).toBe("stale");
    expect(world.signals).toEqual([{ pid: 1000, signal: "SIGTERM" }]);
  });

  test("never signals a pid whose executable differs even if the command line matches", async () => {
    await startDaemon(opts());
    const wk = world.procs.get(1001);
    if (wk) wk.comm = "/usr/bin/python3";
    world.signals = [];
    const res = await stopDaemon(opts());
    expect(res.worker.outcome).toBe("stale");
    expect(world.signals.map((x) => x.pid)).toEqual([1000]);
  });

  test("malformed pid records are never signalled", async () => {
    await startDaemon(opts());
    const pidFile = daemonPaths(stateDir).pidFile;
    const parsed: unknown = JSON.parse(readFileSync(pidFile, "utf8"));
    if (typeof parsed !== "object" || parsed === null) throw new Error("bad pid file");
    writeFileSync(pidFile, JSON.stringify({ ...parsed, worker: { pid: 1001, argv: [] }, restate: { pid: 1000, argv: ["restate-server", ""] } }));
    world.signals = [];
    const res = await stopDaemon(opts());
    expect(res.worker.outcome).toBe("not-running");
    expect(res.restate.outcome).toBe("not-running");
    expect(world.signals).toHaveLength(0);
  });

  test("ps failing on a live pid propagates, signals nothing, keeps the pid file", async () => {
    await startDaemon(opts());
    world.psFailure = "ps: sysctl: Operation not permitted";
    world.signals = [];
    await expect(stopDaemon(opts())).rejects.toThrow(/cannot verify ownership.*Operation not permitted/);
    expect(world.signals).toHaveLength(0);
    expect(existsSync(daemonPaths(stateDir).pidFile)).toBe(true);
    await expect(daemonStatus(opts())).rejects.toThrow(/cannot verify ownership/);
  });

  test("ps failing because the pid just exited is not-running", async () => {
    await startDaemon(opts());
    world.psFailure = "";
    const baseRun = opts().deps.runCommand;
    const o = opts();
    o.deps.runCommand = async (argv) => {
      if (argv[0] === "ps") for (const p of world.procs.values()) p.alive = false;
      return baseRun(argv);
    };
    const res = await stopDaemon(o);
    expect(res.worker.outcome).toBe("not-running");
    expect(res.restate.outcome).toBe("not-running");
  });

  test("no pid file: nothing to do", async () => {
    const res = await stopDaemon(opts());
    expect(res.pidFileFound).toBe(false);
    expect(world.signals).toHaveLength(0);
  });

  test("dead pids are reported not-running and the file is cleaned", async () => {
    await startDaemon(opts());
    for (const p of world.procs.values()) p.alive = false;
    world.signals = [];
    const res = await stopDaemon(opts());
    expect(res.worker.outcome).toBe("not-running");
    expect(res.restate.outcome).toBe("not-running");
    expect(world.signals).toHaveLength(0);
    expect(existsSync(daemonPaths(stateDir).pidFile)).toBe(false);
  });
});

describe("lifecycle lock", () => {
  function assertPidFileMatchesLiveProcs(): void {
    const alive = [...world.procs.entries()].filter(([, p]) => p.alive).map(([pid]) => pid).sort();
    const pidFile = daemonPaths(stateDir).pidFile;
    if (!existsSync(pidFile)) {
      expect(alive).toEqual([]);
      return;
    }
    const f = parseDaemonPidFile(readFileSync(pidFile, "utf8"));
    expect([f.restate?.pid, f.worker?.pid].filter((x): x is number => x !== undefined).sort()).toEqual(alive);
  }

  test("overlapping starts spawn one daemon and keep its pid file", async () => {
    const results = await Promise.all([startDaemon(opts()), startDaemon(opts()), startDaemon(opts())]);
    expect(world.spawns).toHaveLength(2);
    expect(results.filter((x) => x.started)).toHaveLength(1);
    expect(results.every((x) => x.workerPid === 1001 && x.restatePid === 1000)).toBe(true);
    assertPidFileMatchesLiveProcs();
  });

  test("overlapping start and stop never strand a process without a pid file", async () => {
    const [start, stop] = await Promise.all([startDaemon(opts()), stopDaemon(opts())]);
    expect(start.started).toBe(true);
    assertPidFileMatchesLiveProcs();
    // Whichever ran second sees the other's completed state: stop either found nothing or reaped both.
    if (stop.pidFileFound) expect([stop.worker.outcome, stop.restate.outcome]).toEqual(["terminated", "terminated"]);
    await stopDaemon(opts());
    assertPidFileMatchesLiveProcs();
    expect([...world.procs.values()].some((p) => p.alive)).toBe(false);
  });

  test("a failing start overlapping a successful one leaves the winner's pid file intact", async () => {
    await startDaemon(opts());
    world.workerHealthy = false;
    const outcomes = await Promise.allSettled([startDaemon(opts()), startDaemon(opts())]);
    expect(outcomes.every((x) => x.status === "rejected")).toBe(true);
    expect(world.spawns).toHaveLength(2);
    assertPidFileMatchesLiveProcs();
  });

  test("a held lock blocks the lifecycle op until timeout, spawning nothing", async () => {
    const o = { ...opts(), lockTimeoutMs: 500, deps: { ...world.deps(), tryLock: () => null } };
    await expect(startDaemon(o)).rejects.toThrow(/holds .*daemon\.lock/);
    await expect(stopDaemon(o)).rejects.toThrow(/daemon\.lock/);
    expect(world.spawns).toHaveLength(0);
  });

  test("the lock is released after a failed op", async () => {
    world.restateHealthy = false;
    await expect(startDaemon(opts())).rejects.toThrow();
    world.restateHealthy = true;
    expect((await startDaemon(opts())).started).toBe(true);
  });
});

describe("daemonStatus", () => {
  test("reports stopped then running with loopback URLs", async () => {
    const before = await daemonStatus(opts());
    expect(before.healthy).toBe(false);
    expect(before.restate).toEqual({ pid: null, alive: false, stale: false });
    expect(before.ingressUrl).toBe("http://127.0.0.1:8080");
    expect(before.adminUrl).toBe("http://127.0.0.1:9070");
    expect(before.workerUrl).toBe("http://127.0.0.1:9080");
    await startDaemon(opts());
    const after = await daemonStatus(opts());
    expect(after.healthy).toBe(true);
    expect(after.restate).toEqual({ pid: 1000, alive: true, stale: false });
    expect(after.worker).toEqual({ pid: 1001, alive: true, stale: false });
    expect(world.signals).toHaveLength(0);
  });
});

// ── launchd ─────────────────────────────────────────────────────────────────

describe("installLaunchAgents / uninstallLaunchAgents", () => {
  test("writes both plists into the injected dir and bootstraps into gui/<uid>", async () => {
    const res = await installLaunchAgents(opts());
    const rp = join(agentsDir, `${RESTATE_LAUNCH_AGENT_LABEL}.plist`);
    const wp = join(agentsDir, `${WORKER_LAUNCH_AGENT_LABEL}.plist`);
    expect(res).toEqual({ domain: "gui/501", restatePlist: rp, workerPlist: wp, replaced: [] });
    const paths = daemonPaths(stateDir);
    expect(readFileSync(rp, "utf8")).toBe(
      buildRestateLaunchAgentPlist({ restateBin: "/fake/bin/restate-server", baseDir: paths.restateBaseDir, configPath: paths.restateConfig, logPath: paths.restateLog }),
    );
    const worker = readFileSync(wp, "utf8");
    expect(worker).toContain("<string>/fake/bin/bun</string>\n    <string>run</string>\n    <string>/repo/src/daemon/worker.ts</string>");
    expect(worker).toContain("<key>SDD_DAEMON_HOST</key>\n    <string>127.0.0.1</string>");
    expect(worker).toContain("<key>PATH</key>\n    <string>/usr/bin:/fake/bin</string>");
    expect(readFileSync(paths.restateConfig, "utf8")).toContain('bind-address = "127.0.0.1:8080"');
    expect(world.commands.filter((c) => c[1] === "bootstrap")).toEqual([
      ["launchctl", "bootstrap", "gui/501", rp],
      ["launchctl", "bootstrap", "gui/501", wp],
    ]);
    expect(world.spawns).toHaveLength(0);
  });

  test("reinstall boots out loaded labels first", async () => {
    world.loaded.add(RESTATE_LAUNCH_AGENT_LABEL);
    world.loaded.add(WORKER_LAUNCH_AGENT_LABEL);
    const res = await installLaunchAgents(opts());
    expect(res.replaced).toEqual([RESTATE_LAUNCH_AGENT_LABEL, WORKER_LAUNCH_AGENT_LABEL]);
    expect(world.commands.filter((c) => c[1] === "bootout").map((c) => c[2])).toEqual([
      `gui/501/${RESTATE_LAUNCH_AGENT_LABEL}`,
      `gui/501/${WORKER_LAUNCH_AGENT_LABEL}`,
    ]);
  });

  test("reinstall waits for bootout to finish before bootstrapping", async () => {
    world.loaded.add(WORKER_LAUNCH_AGENT_LABEL);
    world.bootoutLinger = 2;
    await installLaunchAgents(opts());
    const subs = world.commands.filter((c) => c[2]?.includes(WORKER_LAUNCH_AGENT_LABEL) || c[3]?.includes(WORKER_LAUNCH_AGENT_LABEL)).map((c) => c[1]);
    expect(subs).toEqual(["print", "bootout", "print", "print", "print", "bootstrap"]);
  });

  test("bootout that never completes throws instead of bootstrapping", async () => {
    world.loaded.add(RESTATE_LAUNCH_AGENT_LABEL);
    world.bootoutLinger = Number.POSITIVE_INFINITY;
    await expect(installLaunchAgents(opts())).rejects.toThrow(/still loaded after 10000ms/);
    expect(world.commands.some((c) => c[1] === "bootstrap")).toBe(false);
  });

  test("bootstrap failure throws with launchctl stderr", async () => {
    world.bootstrapExit = 5;
    await expect(installLaunchAgents(opts())).rejects.toThrow(/launchctl bootstrap gui\/501 .* failed \(exit 5\): Bootstrap failed/);
  });

  test("missing binary on PATH is an error, not a relative plist", async () => {
    const o = opts();
    o.deps.which = () => null;
    await expect(installLaunchAgents(o)).rejects.toThrow(/cannot find restate-server on PATH/);
    expect(existsSync(agentsDir)).toBe(false);
  });

  test("uninstall boots out loaded labels and removes plists", async () => {
    await installLaunchAgents(opts());
    world.commands = [];
    const res = await uninstallLaunchAgents(opts());
    expect(res).toEqual([
      { label: WORKER_LAUNCH_AGENT_LABEL, plist: join(agentsDir, `${WORKER_LAUNCH_AGENT_LABEL}.plist`), bootedOut: true, removedPlist: true },
      { label: RESTATE_LAUNCH_AGENT_LABEL, plist: join(agentsDir, `${RESTATE_LAUNCH_AGENT_LABEL}.plist`), bootedOut: true, removedPlist: true },
    ]);
    expect(world.commands.filter((c) => c[1] === "bootout").map((c) => c[2])).toEqual([
      `gui/501/${WORKER_LAUNCH_AGENT_LABEL}`,
      `gui/501/${RESTATE_LAUNCH_AGENT_LABEL}`,
    ]);
    expect(existsSync(join(agentsDir, `${WORKER_LAUNCH_AGENT_LABEL}.plist`))).toBe(false);
    expect(existsSync(join(agentsDir, `${RESTATE_LAUNCH_AGENT_LABEL}.plist`))).toBe(false);
  });

  test("uninstall keeps plists when launchctl inspection fails", async () => {
    await installLaunchAgents(opts());
    world.printExit = 5;
    world.commands = [];
    await expect(uninstallLaunchAgents(opts())).rejects.toThrow(/launchctl print .*exit 5.*Unprivileged caller/);
    expect(world.commands.some((c) => c[1] === "bootout")).toBe(false);
    expect(existsSync(join(agentsDir, `${WORKER_LAUNCH_AGENT_LABEL}.plist`))).toBe(true);
    expect(existsSync(join(agentsDir, `${RESTATE_LAUNCH_AGENT_LABEL}.plist`))).toBe(true);
  });

  test("install refuses to bootstrap when launchctl inspection fails", async () => {
    world.printExit = 112;
    await expect(installLaunchAgents(opts())).rejects.toThrow(/exit 112/);
    expect(world.commands.some((c) => c[1] === "bootstrap")).toBe(false);
  });

  test("uninstall when nothing is installed is a clean no-op", async () => {
    const res = await uninstallLaunchAgents(opts());
    expect(res.every((e) => !e.bootedOut && !e.removedPlist)).toBe(true);
    expect(world.commands.filter((c) => c[1] === "bootout")).toHaveLength(0);
  });
});

test("worker resolves relative adapter directories before changing working directory", async () => {
  const options = opts();
  const env = { ...options.env, SDD_ADAPTER_DIRS: "adapters:/absolute:./more" };
  const expected = join(process.cwd(), "adapters") + ":/absolute:" + join(process.cwd(), "more");
  const { workerPlist } = await installLaunchAgents({ ...options, env });
  expect(readFileSync(workerPlist, "utf8")).toContain(`<string>${expected}</string>`);
  await startDaemon({ ...options, env });
  expect(world.spawns[1]?.env.SDD_ADAPTER_DIRS).toBe(expected);
});
