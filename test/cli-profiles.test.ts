import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BUN = process.execPath;
const CLI_PATH = fileURLToPath(new URL("../src/cli/sdd.ts", import.meta.url));
const tmpDirs: string[] = [];

function freshDir(prefix = "sdd-cli-prof-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface CliEnv {
  configHome: string;
  stateHome: string;
  binDir: string;
  env: Record<string, string>;
}

/**
 * Create an isolated XDG config/state/PATH environment so CLI tests are
 * deterministic, never touch user files, and never spawn live quota probes.
 */
function makeCliEnv(opts: { binaries?: string[]; routerConfig?: Record<string, unknown> } = {}): CliEnv {
  const root = freshDir();
  const configHome = join(root, "config");
  const stateHome = join(root, "state");
  const binDir = join(root, "bin");
  mkdirSync(join(configHome, "sdd"), { recursive: true });
  mkdirSync(join(stateHome, "sdd"), { recursive: true });
  mkdirSync(binDir, { recursive: true });

  for (const bin of opts.binaries ?? ["agy", "grok", "kimi"]) {
    const p = join(binDir, bin);
    writeFileSync(p, "#!/bin/sh\nexit 0\n");
    chmodSync(p, 0o755);
  }

  if (opts.routerConfig !== undefined) {
    writeFileSync(join(configHome, "sdd", "router.json"), JSON.stringify(opts.routerConfig, null, 2));
  }

  const env: Record<string, string> = {
    HOME: root,
    XDG_CONFIG_HOME: configHome,
    XDG_STATE_HOME: stateHome,
    PATH: `${binDir}:${dirname(BUN)}`,
  };
  return { configHome, stateHome, binDir, env };
}

async function runCli(
  args: string[],
  env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([BUN, "run", CLI_PATH, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

describe("sdd profiles CLI", () => {
  test("sdd profiles --json lists all built-in profiles with effectiveWeight and targetShare", async () => {
    const ctx = makeCliEnv();
    const res = await runCli(["profiles", "--json"], ctx.env);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");

    const parsed = JSON.parse(res.stdout) as {
      routingMode: string;
      configPath: string;
      weights: Record<string, number>;
      profiles: Array<{
        name: string;
        description?: string;
        readOnly?: boolean;
        kind?: string;
        targets: Array<{
          adapter: string;
          model?: string;
          effort?: string;
          key: string;
          effectiveWeight: number;
          targetShare: number;
        }>;
      }>;
    };

    expect(parsed.routingMode).toBe("auto");
    expect(parsed.configPath).toBe(join(ctx.configHome, "sdd", "router.json"));
    const names = parsed.profiles.map((p) => p.name);
    expect(names).toEqual(["default", "fast", "spec", "code", "review", "deep", "vision", "image", "visual", "audio", "video", "transcribe"]);

    const review = parsed.profiles.find((p) => p.name === "review")!;
    expect(review.readOnly).toBe(true);
    expect(review.targets.map((t) => t.adapter)).toEqual(["codex", "claude", "agy"]);
    for (const t of review.targets) {
      expect(t.effectiveWeight).toBe(1);
      expect(t.targetShare).toBeCloseTo(1 / 3, 6);
    }

    const vision = parsed.profiles.find((p) => p.name === "vision")!;
    expect(vision.kind).toBe("vision");
    expect(vision.targets[0]?.targetShare).toBe(1);
  });

  test("sdd profiles merges ~/.config/sdd/router.json custom profiles, weights, and weight-0 disabled targets", async () => {
    const ctx = makeCliEnv({
      routerConfig: {
        routingMode: "weighted",
        weights: { agy: 3, grok: 1 },
        profiles: {
          custom: {
            description: "Custom weighted panel",
            readOnly: true,
            targets: [
              { adapter: "agy", model: "gemini-4-neon-high" },
              { adapter: "grok", model: "grok-4", effort: "high" },
              { adapter: "kimi", weight: 0 },
            ],
          },
        },
      },
    });

    const jsonRes = await runCli(["profiles", "--json"], ctx.env);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as {
      routingMode: string;
      weights: Record<string, number>;
      profiles: Array<{
        name: string;
        targets: Array<{ adapter: string; effectiveWeight: number; targetShare: number }>;
      }>;
    };

    expect(parsed.routingMode).toBe("weighted");
    expect(parsed.weights).toEqual({ agy: 3, grok: 1 });
    const custom = parsed.profiles.find((p) => p.name === "custom")!;
    expect(custom).toBeDefined();
    expect(custom.targets).toEqual([
      expect.objectContaining({ adapter: "agy", effectiveWeight: 3, targetShare: 0.75 }),
      expect.objectContaining({ adapter: "grok", effectiveWeight: 1, targetShare: 0.25 }),
      expect.objectContaining({ adapter: "kimi", effectiveWeight: 0, targetShare: 0 }),
    ]);

    const humanRes = await runCli(["profiles"], ctx.env);
    expect(humanRes.code).toBe(0);
    expect(humanRes.stdout).toContain("routingMode: weighted");
    expect(humanRes.stdout).toContain("custom [readOnly] — Custom weighted panel");
    expect(humanRes.stdout).toContain("agy:gemini-4-neon-high  weight=3  share=75%");
    expect(humanRes.stdout).toContain("grok:grok-4 effort=high  weight=1  share=25%");
    expect(humanRes.stdout).toContain("kimi  weight=0  share=0% (disabled)");
  });

  test("sdd profiles exits 2 on invalid arguments", async () => {
    const ctx = makeCliEnv();
    const res1 = await runCli(["profiles", "--bogus"], ctx.env);
    expect(res1.code).toBe(2);
    expect(res1.stderr).toContain("unknown argument");

    const res2 = await runCli(["profiles", "extra"], ctx.env);
    expect(res2.code).toBe(2);
    expect(res2.stderr).toContain("unknown argument");
  });
});

describe("sdd gate and sdd route flags (--profile, --task, --exclude, --panel, --commit)", () => {
  test("legacy sdd gate and sdd route --task --json preserve exact exit codes and Floor-compatible JSON shape", async () => {
    const ctx = makeCliEnv({ binaries: ["agy"] });

    const gateRes = await runCli(["gate", "agy", "--candidates", "agy", "--json"], ctx.env);
    expect(gateRes.code).toBe(0);
    const gateJson = JSON.parse(gateRes.stdout) as Record<string, unknown>;
    expect(gateJson.allow).toBe(true);
    expect(gateJson.decision).toBe("RUN");
    expect(gateJson.adapter).toBe("agy");
    expect(gateJson.task).toBe("default");
    expect(typeof gateJson.reason).toBe("string");
    expect(Array.isArray(gateJson.candidates)).toBe(true);
    expect(gateJson.shift).toBeUndefined();

    const routeRes = await runCli(["route", "--task", "review", "--json"], ctx.env);
    expect(routeRes.code).toBe(0);
    const routeJson = JSON.parse(routeRes.stdout) as Record<string, unknown>;
    expect(routeJson.allow).toBe(true);
    expect(routeJson.decision).toBe("RUN");
    expect(routeJson.adapter).toBe("agy");
    expect(routeJson.recommendedAdapter).toBe("agy");
    expect(routeJson.task).toBe("review");
    expect(routeJson.profile).toBe("review");
    expect(routeJson.shift).toBeUndefined();

    // Non-JSON legacy route prints just the adapter name.
    const routeText = await runCli(["route", "--task", "review"], ctx.env);
    expect(routeText.code).toBe(0);
    expect(routeText.stdout.trim()).toBe("agy");
  });

  test("--profile selects built-in and custom profiles, wins over --task, and exits 1 on unknown profile", async () => {
    const ctx = makeCliEnv({
      binaries: ["agy", "grok"],
      routerConfig: {
        billingTier: { agy: "prepaid", grok: "prepaid" },
        profiles: {
          audit: {
            readOnly: true,
            targets: [
              { adapter: "grok", model: "grok-4", effort: "high" },
              { adapter: "agy", model: "gemini-4-neon-high" },
            ],
          },
        },
      },
    });

    const customRes = await runCli(["route", "--profile", "audit", "--task", "code", "--json"], ctx.env);
    expect(customRes.code).toBe(0);
    const customJson = JSON.parse(customRes.stdout) as {
      allow: boolean;
      profile: string;
      recommendedAdapter: string;
      target: { adapter: string; model?: string; effort?: string; readOnly?: boolean };
    };
    expect(customJson.allow).toBe(true);
    expect(customJson.profile).toBe("audit");
    expect(customJson.recommendedAdapter).toBe("grok");
    expect(customJson.target).toEqual({ adapter: "grok", model: "grok-4", effort: "high", readOnly: true });

    const unknownJsonRes = await runCli(["route", "--profile", "does-not-exist", "--json"], ctx.env);
    expect(unknownJsonRes.code).toBe(1);
    const unknownJson = JSON.parse(unknownJsonRes.stdout) as { allow: boolean; decision: string; reason: string };
    expect(unknownJson.allow).toBe(false);
    expect(unknownJson.decision).toBe("STOP");
    expect(unknownJson.reason).toContain('unknown profile "does-not-exist"');

    const unknownGateRes = await runCli(["gate", "agy", "--profile", "does-not-exist"], ctx.env);
    expect(unknownGateRes.code).toBe(1);
    expect(unknownGateRes.stdout).toContain("STOP");
    expect(unknownGateRes.stdout).toContain("does-not-exist");
  });

  test("--exclude filters targets by adapter or adapter:model and exits 1 when none remain", async () => {
    const ctx = makeCliEnv({
      binaries: ["agy", "grok", "kimi"],
      routerConfig: {
        billingTier: { agy: "prepaid", grok: "prepaid", kimi: "prepaid" },
        profiles: {
          trio: {
            targets: [
              { adapter: "agy", model: "gemini-4-neon-high" },
              { adapter: "grok", model: "grok-4" },
              { adapter: "kimi", model: "kimi-k2" },
            ],
          },
        },
      },
    });

    const res1 = await runCli(["route", "--profile", "trio", "--exclude", "agy:gemini-4-neon-high,grok", "--json"], ctx.env);
    expect(res1.code).toBe(0);
    const j1 = JSON.parse(res1.stdout) as { allow: boolean; recommendedAdapter: string };
    expect(j1.allow).toBe(true);
    expect(j1.recommendedAdapter).toBe("kimi");

    const res2 = await runCli(["route", "--profile", "trio", "--exclude", "agy,grok,kimi", "--json"], ctx.env);
    expect(res2.code).toBe(1);
    const j2 = JSON.parse(res2.stdout) as { allow: boolean; decision: string };
    expect(j2.allow).toBe(false);
    expect(j2.decision).toBe("STOP");
  });

  test("sdd route --panel without --json prints one resolved target per line cleanly, and --panel N caps count", async () => {
    const ctx = makeCliEnv({
      binaries: ["agy", "grok", "kimi"],
      routerConfig: {
        billingTier: { agy: "prepaid", grok: "prepaid", kimi: "prepaid" },
        profiles: {
          reviewers: {
            readOnly: true,
            targets: [
              { adapter: "grok", model: "grok-4", effort: "high" },
              { adapter: "agy", model: "gemini-4-neon-high" },
              { adapter: "kimi", model: "kimi-k2" },
            ],
          },
        },
      },
    });

    const fullPanel = await runCli(["route", "--profile", "reviewers", "--panel"], ctx.env);
    expect(fullPanel.code).toBe(0);
    expect(fullPanel.stdout.trim().split("\n")).toEqual([
      "grok:grok-4 effort=high readOnly",
      "agy:gemini-4-neon-high readOnly",
      "kimi:kimi-k2 readOnly",
    ]);

    const cappedPanel = await runCli(["route", "--profile", "reviewers", "--panel", "2"], ctx.env);
    expect(cappedPanel.code).toBe(0);
    expect(cappedPanel.stdout.trim().split("\n")).toEqual([
      "grok:grok-4 effort=high readOnly",
      "agy:gemini-4-neon-high readOnly",
    ]);

    const jsonPanel = await runCli(["route", "--profile", "reviewers", "--panel=2", "--json"], ctx.env);
    expect(jsonPanel.code).toBe(0);
    const parsed = JSON.parse(jsonPanel.stdout) as {
      allow: boolean;
      panel: Array<{ adapter: string; model?: string; effort?: string; readOnly?: boolean }>;
    };
    expect(parsed.allow).toBe(true);
    expect(parsed.panel).toEqual([
      { adapter: "grok", model: "grok-4", effort: "high", readOnly: true },
      { adapter: "agy", model: "gemini-4-neon-high", readOnly: true },
    ]);

    const gatePanel = await runCli(["gate", "grok", "--profile", "reviewers", "--panel", "2", "--json"], ctx.env);
    expect(gatePanel.code).toBe(0);
    const gateParsed = JSON.parse(gatePanel.stdout) as { panel: Array<{ adapter: string }> };
    expect(gateParsed.panel.map((p) => p.adapter)).toEqual(["grok", "agy"]);
  });

  test("--commit records route history only on sdd route --commit and is rejected on sdd gate", async () => {
    const ctx = makeCliEnv({
      binaries: ["agy", "grok"],
      routerConfig: {
        routingMode: "weighted",
        billingTier: { agy: "prepaid", grok: "prepaid" },
        profiles: {
          balanced: {
            targets: [
              { adapter: "agy", model: "gemini-4-neon-medium", weight: 1 },
              { adapter: "grok", model: "grok-4", weight: 1 },
            ],
          },
        },
      },
    });
    const historyPath = join(ctx.stateHome, "sdd", "route-history.jsonl");

    // Read-only route must NOT write route-history.jsonl.
    const dryRun = await runCli(["route", "--profile", "balanced", "--json"], ctx.env);
    expect(dryRun.code).toBe(0);
    expect(existsSync(historyPath)).toBe(false);
    expect((JSON.parse(dryRun.stdout) as { recommendedAdapter: string }).recommendedAdapter).toBe("agy");

    // sdd gate --commit is rejected with exit 2 and never writes history.
    const gateCommit = await runCli(["gate", "agy", "--profile", "balanced", "--commit"], ctx.env);
    expect(gateCommit.code).toBe(2);
    expect(gateCommit.stderr).toContain("--commit");
    expect(existsSync(historyPath)).toBe(false);

    // sdd route --commit writes route-history.jsonl and shifts weighted deficit on next call.
    const committed1 = await runCli(["route", "--profile", "balanced", "--commit", "--json"], ctx.env);
    expect(committed1.code).toBe(0);
    expect((JSON.parse(committed1.stdout) as { recommendedAdapter: string }).recommendedAdapter).toBe("agy");
    expect(existsSync(historyPath)).toBe(true);
    const lines = readFileSync(historyPath, "utf8").trim().split("\n");
    expect(lines.length).toBe(1);
    expect((JSON.parse(lines[0]!) as { adapter: string; profile: string }).adapter).toBe("agy");

    const nextPick = await runCli(["route", "--profile", "balanced", "--json"], ctx.env);
    expect(nextPick.code).toBe(0);
    expect((JSON.parse(nextPick.stdout) as { recommendedAdapter: string }).recommendedAdapter).toBe("grok");

    // Unknown profile with --commit exits 1 and does not append to history.
    const badCommit = await runCli(["route", "--profile", "nonexistent", "--commit"], ctx.env);
    expect(badCommit.code).toBe(1);
    expect(readFileSync(historyPath, "utf8").trim().split("\n").length).toBe(1);
  });

  test("invalid CLI usage exits 2 on gate and route", async () => {
    const ctx = makeCliEnv({ binaries: ["agy"] });

    const cases: string[][] = [
      ["route", "--unknown-flag"],
      ["gate", "agy", "--unknown-flag"],
      ["route", "--task", "bogus"],
      ["route", "--profile"],
      ["route", "--profile="],
      ["route", "--exclude"],
      ["route", "--exclude", ","],
      ["route", "--panel", "0"],
      ["route", "--panel", "11"],
      ["route", "--panel=-1"],
      ["route", "--panel=abc"],
      ["gate", "agy", "--panel=0"],
      ["route", "unexpected-positional"],
      ["gate", "agy", "extra-positional"],
      ["gate", "--commit"],
    ];

    for (const argv of cases) {
      const res = await runCli(argv, ctx.env);
      expect(res.code).toBe(2);
      expect(res.stderr.length).toBeGreaterThan(0);
    }
  });

  test("sdd --help documents profiles and new gate/route flags", async () => {
    const ctx = makeCliEnv();
    const res = await runCli(["--help"], ctx.env);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("profiles [--json]");
    expect(res.stdout).toContain("--profile <name>");
    expect(res.stdout).toContain("--exclude a,b");
    expect(res.stdout).toContain("--panel");
    expect(res.stdout).toContain("--commit");
  });
});
