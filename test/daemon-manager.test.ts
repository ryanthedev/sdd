import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultDaemonConfig, type DaemonClientConfig } from "../src/daemon/client.ts";
import * as daemon from "../src/daemon/index.ts";
import {
  buildWorkerLaunchAgentPlist,
  daemonPaths,
  daemonStatus,
  defaultDaemonStateDir,
  installLaunchAgents,
  installPlanner,
  parseDaemonPidFile,
  PLANNER_LAUNCH_AGENT_LABEL,
  plannerStateDir,
  plannerStatus,
  startDaemon,
  stopDaemon,
  uninstallLaunchAgents,
  uninstallPlanner,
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

describe("LaunchAgent plists", () => {
  test("worker plist: label, bun run <entry>, two daemon env vars with loopback defaults", () => {
    const xml = buildWorkerLaunchAgentPlist({ bunBin: "/opt/bin/bun", workerEntryPath: "/p/src/daemon/worker.ts", logPath: "/s/logs/worker.log" });
    expect(WORKER_LAUNCH_AGENT_LABEL).toBe("dev.ryanthedev.sdd.worker");
    expect(xml).toContain(`<string>${WORKER_LAUNCH_AGENT_LABEL}</string>`);
    expect(xml).toContain("<array>\n    <string>/opt/bin/bun</string>\n    <string>run</string>\n    <string>/p/src/daemon/worker.ts</string>\n  </array>");
    expect(xml).toContain("<key>SDD_DAEMON_HOST</key>\n    <string>127.0.0.1</string>");
    expect(xml).toContain("<key>SDD_WORKER_PORT</key>\n    <string>9080</string>");
    expect(xml).not.toContain("0.0.0.0");
  });

  test("worker plist: custom values and PATH; XML-escapes", () => {
    const xml = buildWorkerLaunchAgentPlist({
      workerEntryPath: "/p/a&b<c>/worker.ts",
      host: "10.0.0.5",
      workerPort: 9999,
      logPath: "/l",
      path: "/usr/bin:/opt/bin",
    });
    expect(xml).toContain("<string>bun</string>");
    expect(xml).toContain("<string>/p/a&amp;b&lt;c&gt;/worker.ts</string>");
    expect(xml).toContain("<key>SDD_WORKER_PORT</key>\n    <string>9999</string>");
    expect(xml).toContain("<key>PATH</key>\n    <string>/usr/bin:/opt/bin</string>");
  });
});

describe("parseDaemonPidFile", () => {
  test("rejects corrupt files and pid <= 1", () => {
    expect(() => parseDaemonPidFile("nope")).toThrow();
    expect(() => parseDaemonPidFile("{}")).toThrow();
    const f = parseDaemonPidFile(JSON.stringify({ version: 1, host: "127.0.0.1", worker: { pid: 1, argv: ["b"], startedAt: "t" } }));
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
  expect(daemon.defaultDaemonStateDir).toBe(defaultDaemonStateDir);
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
  workerHealthy = true;
  ignoreTerm = false;
  /** Health served without any spawned process (an external daemon). */
  externalHealthy = false;
  /** `ps` exits nonzero with this stderr even for live pids. */
  psFailure: string | null = null;
  /** `launchctl print` exits with this code (e.g. a launchd/permission failure). */
  printExit: number | null = null;
  /** What the loaded planner service answers on its own port. */
  plannerHealth: object = { ok: true, version: "t", services: [], protocol: 2, serviceId: "svc-1", commit: "abc" };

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
      const workerUp = this.externalHealthy || (this.workerHealthy && this.aliveByBin("bun") !== undefined);
      const { workerUrl } = this.config;
      if (url === `${workerUrl}/healthz`) {
        return workerUp ? Response.json({ ok: true, version: "t", services: ["Session"] }) : new Response("down", { status: 503 });
      }
      if (url === "http://127.0.0.1:9081/healthz") {
        if (!this.loaded.has(PLANNER_LAUNCH_AGENT_LABEL)) throw new Error("connection refused");
        return Response.json(this.plannerHealth);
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

describe("startDaemon", () => {
  test("spawns only the worker, writes 0600 pid file", async () => {
    const res = await startDaemon(opts());
    expect(res.started).toBe(true);
    const paths = daemonPaths(stateDir);

    expect(world.spawns).toHaveLength(1);
    const [wk] = world.spawns;
    expect(wk?.argv).toEqual(["bun", "run", "/repo/src/daemon/worker.ts"]);
    expect(wk?.env).toMatchObject({
      SDD_DAEMON_HOST: "127.0.0.1",
      SDD_WORKER_PORT: "9080",
      PATH: "/usr/bin:/fake/bin",
    });

    expect(statSync(paths.pidFile).mode & 0o777).toBe(0o600);
    const pidFile = parseDaemonPidFile(readFileSync(paths.pidFile, "utf8"));
    expect(pidFile.worker?.pid).toBe(res.workerPid ?? -1);
    expect(pidFile.host).toBe("127.0.0.1");

    expect(world.fetches.every(f => f.url === config.workerUrl + "/healthz")).toBe(true);
    expect(res.status.healthy).toBe(true);
    expect(world.commands.every((c) => c[0] !== "launchctl")).toBe(true);
  });

  test("waits for worker readiness", async () => {
    world.workerHealthy = false;
    const o = opts();
    let polls = 0;
    const baseSleep = o.deps.sleep;
    o.deps.sleep = async (ms) => {
      polls++;
      expect(world.spawns).toHaveLength(1);
      if (polls === 3) world.workerHealthy = true;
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

  test("worker never healthy: kills what it spawned, removes pid file, throws", async () => {
    world.workerHealthy = false;
    await expect(startDaemon(opts())).rejects.toThrow(/sdd worker .* not healthy within 2000ms/);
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

  test("worker child crashing during startup is an error, not success", async () => {
    world.workerHealthy = false;
    const o = opts();
    const baseSleep = o.deps.sleep;
    o.deps.sleep = async (ms) => {
      const p = world.procs.get(1000);
      if (p) p.alive = false;
      await baseSleep(ms);
    };
    await expect(startDaemon(o)).rejects.toThrow(/sdd worker \(pid 1000\) exited before becoming healthy/);
    expect(world.spawns).toHaveLength(1);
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
  test("SIGTERMs worker and removes the pid file", async () => {
    await startDaemon(opts());
    world.signals = [];
    const res = await stopDaemon(opts());
    expect(res.pidFileFound).toBe(true);
    expect(res.worker).toEqual({ pid: 1000, outcome: "terminated" });
    expect(world.signals).toEqual([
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
    expect(world.signals).toEqual([
      { pid: 1000, signal: "SIGTERM" },
      { pid: 1000, signal: "SIGKILL" },
    ]);
    expect(world.clock - t0).toBeGreaterThanOrEqual(opts().stopGraceMs);
  });

  test("never signals a reused pid whose command no longer matches", async () => {
    await startDaemon(opts());
    const wk = world.procs.get(1000);
    if (wk) wk.argv = ["/usr/bin/some-other-app"];
    world.signals = [];
    const res = await stopDaemon(opts());
    expect(res.worker.outcome).toBe("stale");
    expect(world.signals).toEqual([]);
  });

  test("never signals a reused pid whose command merely contains the recorded path", async () => {
    await startDaemon(opts());
    const wk = world.procs.get(1000);
    if (wk) wk.argv = ["vim", "/repo/src/daemon/worker.ts"];
    world.signals = [];
    const res = await stopDaemon(opts());
    expect(res.worker.outcome).toBe("stale");
    expect(world.signals).toEqual([]);
  });

  test("never signals a pid whose executable differs even if the command line matches", async () => {
    await startDaemon(opts());
    const wk = world.procs.get(1000);
    if (wk) wk.comm = "/usr/bin/python3";
    world.signals = [];
    const res = await stopDaemon(opts());
    expect(res.worker.outcome).toBe("stale");
    expect(world.signals.map((x) => x.pid)).toEqual([]);
  });

  test("malformed pid records are never signalled", async () => {
    await startDaemon(opts());
    const pidFile = daemonPaths(stateDir).pidFile;
    const parsed: unknown = JSON.parse(readFileSync(pidFile, "utf8"));
    if (typeof parsed !== "object" || parsed === null) throw new Error("bad pid file");
    writeFileSync(pidFile, JSON.stringify({ ...parsed, worker: { pid: 1000, argv: [] } }));
    world.signals = [];
    const res = await stopDaemon(opts());
    expect(res.worker.outcome).toBe("not-running");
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
    expect([f.worker?.pid].filter((x): x is number => x !== undefined).sort()).toEqual(alive);
  }

  test("overlapping starts spawn one daemon and keep its pid file", async () => {
    const results = await Promise.all([startDaemon(opts()), startDaemon(opts()), startDaemon(opts())]);
    expect(world.spawns).toHaveLength(1);
    expect(results.filter((x) => x.started)).toHaveLength(1);
    expect(results.every((x) => x.workerPid === 1000)).toBe(true);
    assertPidFileMatchesLiveProcs();
  });

  test("overlapping start and stop never strand a process without a pid file", async () => {
    const [start, stop] = await Promise.all([startDaemon(opts()), stopDaemon(opts())]);
    expect(start.started).toBe(true);
    assertPidFileMatchesLiveProcs();
    // Whichever ran second sees the other's completed state: stop either found nothing or reaped both.
    if (stop.pidFileFound) expect([stop.worker.outcome]).toEqual(["terminated"]);
    await stopDaemon(opts());
    assertPidFileMatchesLiveProcs();
    expect([...world.procs.values()].some((p) => p.alive)).toBe(false);
  });

  test("a failing start overlapping a successful one leaves the winner's pid file intact", async () => {
    await startDaemon(opts());
    world.workerHealthy = false;
    const outcomes = await Promise.allSettled([startDaemon(opts()), startDaemon(opts())]);
    expect(outcomes.every((x) => x.status === "rejected")).toBe(true);
    expect(world.spawns).toHaveLength(1);
    assertPidFileMatchesLiveProcs();
  });

  test("a held lock blocks the lifecycle op until timeout, spawning nothing", async () => {
    const o = { ...opts(), lockTimeoutMs: 500, deps: { ...world.deps(), tryLock: () => null } };
    await expect(startDaemon(o)).rejects.toThrow(/holds .*daemon\.lock/);
    await expect(stopDaemon(o)).rejects.toThrow(/daemon\.lock/);
    expect(world.spawns).toHaveLength(0);
  });

  test("the lock is released after a failed op", async () => {
    world.workerHealthy = false;
    await expect(startDaemon(opts())).rejects.toThrow();
    world.workerHealthy = true;
    expect((await startDaemon(opts())).started).toBe(true);
  });
});

describe("daemonStatus", () => {
  test("reports stopped then running with loopback URLs", async () => {
    const before = await daemonStatus(opts());
    expect(before.healthy).toBe(false);
    expect(before.workerUrl).toBe("http://127.0.0.1:9080");
    await startDaemon(opts());
    const after = await daemonStatus(opts());
    expect(after.healthy).toBe(true);
    expect(after.worker).toEqual({ pid: 1000, alive: true, stale: false });
    expect(world.signals).toHaveLength(0);
  });
});

// ── launchd ─────────────────────────────────────────────────────────────────

describe("installLaunchAgents / uninstallLaunchAgents", () => {
  test("writes the worker plist into the injected dir and bootstraps into gui/<uid>", async () => {
    const res = await installLaunchAgents(opts());
    const wp = join(agentsDir, `${WORKER_LAUNCH_AGENT_LABEL}.plist`);
    expect(res).toEqual({ domain: "gui/501", workerPlist: wp, replaced: [] });
    const worker = readFileSync(wp, "utf8");
    expect(worker).toContain("<string>/fake/bin/bun</string>\n    <string>run</string>\n    <string>/repo/src/daemon/worker.ts</string>");
    expect(worker).toContain("<key>SDD_DAEMON_HOST</key>\n    <string>127.0.0.1</string>");
    expect(worker).toContain("<key>PATH</key>\n    <string>/usr/bin:/fake/bin</string>");
    expect(world.commands.filter((c) => c[1] === "bootstrap")).toEqual([
      ["launchctl", "bootstrap", "gui/501", wp],
    ]);
    expect(world.spawns).toHaveLength(0);
  });

  test("install keeps the MCP token in a private plist and reinstall clears it when unset", async () => {
    const options = opts();
    await installLaunchAgents(options);
    const env = { ...options.env, SDD_MCP_TOKEN: "private&token", UNRELATED_SECRET: "other" };
    const result = await installLaunchAgents({ ...options, env });
    const plist = readFileSync(result.workerPlist, "utf8");
    expect(statSync(result.workerPlist).mode & 0o777).toBe(0o600);
    expect(plist).toContain("<key>SDD_MCP_TOKEN</key>\n    <string>private&amp;token</string>");
    expect(plist).not.toContain("UNRELATED_SECRET");
    expect(JSON.stringify([result, world.commands])).not.toContain(env.SDD_MCP_TOKEN);

    await installLaunchAgents(options);
    expect(readFileSync(result.workerPlist, "utf8")).not.toContain("SDD_MCP_TOKEN");
  });

  test("reinstall boots out loaded labels first", async () => {
    world.loaded.add(WORKER_LAUNCH_AGENT_LABEL);
    const res = await installLaunchAgents(opts());
    expect(res.replaced).toEqual([WORKER_LAUNCH_AGENT_LABEL]);
    expect(world.commands.filter((c) => c[1] === "bootout").map((c) => c[2])).toEqual([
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
    world.loaded.add(WORKER_LAUNCH_AGENT_LABEL);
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
    await expect(installLaunchAgents(o)).rejects.toThrow(/cannot find bun on PATH/);
    expect(existsSync(agentsDir)).toBe(false);
  });

  test("uninstall boots out loaded labels and removes plists", async () => {
    await installLaunchAgents(opts());
    world.commands = [];
    const res = await uninstallLaunchAgents(opts());
    expect(res).toEqual([
      { label: WORKER_LAUNCH_AGENT_LABEL, plist: join(agentsDir, `${WORKER_LAUNCH_AGENT_LABEL}.plist`), bootedOut: true, removedPlist: true },
    ]);
    expect(world.commands.filter((c) => c[1] === "bootout").map((c) => c[2])).toEqual([
      `gui/501/${WORKER_LAUNCH_AGENT_LABEL}`,
    ]);
    expect(existsSync(join(agentsDir, `${WORKER_LAUNCH_AGENT_LABEL}.plist`))).toBe(false);
  });

  test("uninstall keeps plists when launchctl inspection fails", async () => {
    await installLaunchAgents(opts());
    world.printExit = 5;
    world.commands = [];
    await expect(uninstallLaunchAgents(opts())).rejects.toThrow(/launchctl print .*exit 5.*Unprivileged caller/);
    expect(world.commands.some((c) => c[1] === "bootout")).toBe(false);
    expect(existsSync(join(agentsDir, `${WORKER_LAUNCH_AGENT_LABEL}.plist`))).toBe(true);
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
  expect(world.spawns[0]?.env.SDD_ADAPTER_DIRS).toBe(expected);
});

// ── Planner service ─────────────────────────────────────────────────────────

describe("planner service", () => {
  const plist = () => join(agentsDir, `${PLANNER_LAUNCH_AGENT_LABEL}.plist`);
  const planners = () => join(root, "planners");
  /** No config: the planner must find its own address, also when the caller's shell names one. */
  function plannerOpts() {
    const { config: _ordinary, ...rest } = opts();
    return { ...rest, stateDir: join(root, "planner-state"), env: {
      ...rest.env, SDD_WORKER_PORT: "9080", SDD_DAEMON_HOST: "0.0.0.0", SDD_MCP_TOKEN: "secret", GH_TOKEN: "secret",
      ANTHROPIC_API_KEY: "secret", OPENAI_API_KEY: "secret", SDD_EXTRA_ENV: "GH_TOKEN", XDG_STATE_HOME: "/x/state",
    } };
  }
  beforeEach(() => {
    mkdirSync(planners());
    writeFileSync(join(planners(), "sample.ts"), [
      'export const name = "sample", binary = "sh", effortLevels = ["high"];',
      "export function injectContract(p) { return p; }",
      'export function buildArgs(p) { return ["sh", p]; }',
      'export function parseResult(raw) { return { status: "done", summary: raw, raw, artifacts: [] }; }',
    ].join("\n"));
  });

  test("its data folder is beside the ordinary one", () => {
    expect(plannerStateDir({}, "/Users/me")).toBe("/Users/me/.local/state/sdd-planner");
    expect(plannerStateDir({ XDG_STATE_HOME: "/x/state" }, "/Users/me")).toBe("/x/state/sdd-planner");
  });

  test("one install writes a job of its own that starts at login and after a crash, and waits for the service", async () => {
    const o = plannerOpts();
    const result = await installPlanner(planners(), o);
    expect(result).toEqual({
      healthy: true, url: "http://127.0.0.1:9081", serviceId: "svc-1", protocol: 2, commit: "abc",
      plist: plist(), agents: ["sample"], stateDir: o.stateDir, replaced: false,
    });
    expect(PLANNER_LAUNCH_AGENT_LABEL).toBe("dev.ryanthedev.sdd.planner");
    expect(statSync(plist()).mode & 0o777).toBe(0o600);
    expect(statSync(o.stateDir).mode & 0o777).toBe(0o700);
    const xml = readFileSync(plist(), "utf8");
    expect(xml).toContain(`<key>Label</key>\n  <string>${PLANNER_LAUNCH_AGENT_LABEL}</string>`);
    expect(xml).toContain(["/fake/bin/bun", "run", "/repo/src/daemon/worker.ts", "--planner", o.stateDir]
      .map(a => `<string>${a}</string>`).join("\n    "));
    expect(xml).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(xml).toContain("<key>KeepAlive</key>\n  <true/>");
    // The whole environment: no token or key of the installing shell.
    const env = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(xml)?.[1] ?? "";
    expect([...env.matchAll(/<key>(.*?)<\/key>\s*<string>(.*?)<\/string>/g)].map(m => [m[1], m[2]])).toEqual([
      ["SDD_DAEMON_HOST", "127.0.0.1"], ["SDD_WORKER_PORT", "9081"], ["SDD_ADAPTER_DIRS", planners()], ["PATH", "/usr/bin:/fake/bin"],
    ]);
    expect(xml).not.toContain("secret");
  });

  test("install, update and removal never touch the ordinary worker, and the data stays", async () => {
    await installLaunchAgents(opts());
    const ordinary = join(agentsDir, `${WORKER_LAUNCH_AGENT_LABEL}.plist`);
    const before = readFileSync(ordinary, "utf8");
    world.commands = [];
    const o = plannerOpts();
    await installPlanner(planners(), o);
    writeFileSync(join(o.stateDir, "planner.db"), "data");
    expect((await installPlanner(planners(), o)).replaced).toBe(true);
    expect(await uninstallPlanner(o)).toEqual({ label: PLANNER_LAUNCH_AGENT_LABEL, plist: plist(), bootedOut: true, removedPlist: true });
    expect(await plannerStatus(o)).toEqual({ healthy: false, url: "http://127.0.0.1:9081" });

    expect(world.commands.length).toBeGreaterThan(0);
    expect(world.commands.every(c => c[0] === "launchctl" && c.join(" ").includes(PLANNER_LAUNCH_AGENT_LABEL))).toBe(true);
    expect(world.signals).toEqual([]);
    expect(world.loaded).toEqual(new Set([WORKER_LAUNCH_AGENT_LABEL]));
    expect(readFileSync(ordinary, "utf8")).toBe(before);
    expect(existsSync(plist())).toBe(false);
    expect(readFileSync(join(o.stateDir, "planner.db"), "utf8")).toBe("data");

    // And the other way round.
    await installPlanner(planners(), o);
    await uninstallLaunchAgents(opts());
    expect(world.loaded).toEqual(new Set([PLANNER_LAUNCH_AGENT_LABEL]));
  });

  test("a folder without agents that can run is refused before anything changes", async () => {
    await installPlanner(planners(), plannerOpts());
    world.commands = [];
    const before = readFileSync(plist(), "utf8");
    mkdirSync(join(root, "empty"));
    for (const folder of ["empty", "missing"]) {
      await expect(installPlanner(join(root, folder), plannerOpts())).rejects.toThrow(`no planner agents in ${join(root, folder)}`);
    }
    const o = plannerOpts();
    o.deps.which = bin => bin === "sh" ? null : `/fake/bin/${bin}`;
    await expect(installPlanner(planners(), o)).rejects.toThrow("with their program on PATH");
    expect(world.commands).toEqual([]);
    expect(readFileSync(plist(), "utf8")).toBe(before);
  });

  test("an answer without a service id is no planner service", async () => {
    world.plannerHealth = { ok: true, version: "t", services: ["Session"] };
    await expect(installPlanner(planners(), plannerOpts())).rejects.toThrow(/no planner service answers at http:\/\/127.0.0.1:9081 .*worker\.log/);
    expect((await plannerStatus(plannerOpts())).healthy).toBe(false);
  });
});
