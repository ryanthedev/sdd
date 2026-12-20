import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildHandoffPrompt,
  createRuntimeExecutor,
  DaemonExecutorError,
  parseQuotaWaitMs,
  snapshotToPoolState,
  type DaemonExecutor,
} from "../src/daemon/executor.ts";
import {
  DEFAULT_DAEMON_CONFIG,
  resolveDaemonConfig,
  type HarnessDispatchOutput,
  type QuotaPoolState,
  type RunWorkflowInput,
  type SessionState,
  type SessionTurn,
} from "../src/daemon/types.ts";
import { activeCooldown, clearCooldowns } from "../src/lib/cooldown.ts";
import { clearLimitsCache } from "../src/lib/limits.ts";
import { createRuntime, type Runtime } from "../src/tools/runtime.ts";
import type { UsageSnapshot } from "../src/types.ts";

const BUN = process.execPath;
const tmpDirs: string[] = [];
const runtimes: Runtime[] = [];

function freshDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

function newRuntime(files: Record<string, string>, extra: { cooldownPath?: string; routeHistoryPath?: string } = {}): Runtime {
  const dir = freshDir("sdd-daemon-adapters-");
  for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), body, "utf8");
  const rt = createRuntime({ adaptersDir: dir, jobStoreOptions: { logDir: freshDir("sdd-daemon-logs-") }, ...extra });
  runtimes.push(rt);
  return rt;
}

afterEach(async () => {
  for (const rt of runtimes.splice(0)) await rt.jobStore.shutdown();
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  clearCooldowns();
  clearLimitsCache();
});

const OK_ADAPTER = `
export const name = "dx-ok";
export const binary = ${JSON.stringify(BUN)};
export const supportsSessions = true;
export const supportsReadOnly = true;
export const effortLevels = ["low", "high"];
export function injectContract(prompt) { return prompt; }
export function buildArgs(prompt, opts) {
  const resume = opts.resumeSessionId ?? (opts.sessionId ? "new:" + opts.sessionId : "none");
  return [${JSON.stringify(BUN)}, "-e", "process.stdout.write('DONE ' + process.argv[1] + ' resume=' + process.argv[2])", prompt, String(resume)];
}
export function parseResult(stdout) {
  return stdout.includes("DONE")
    ? { status: "done", summary: stdout, artifacts: ["a.txt"], raw: stdout, vendorSessionId: "vs-123" }
    : { status: "failed", summary: "marker missing", artifacts: [], raw: stdout, errorCode: "contract_missing" };
}
`;

const QUOTA_ADAPTER = `
export const name = "dx-quota";
export function injectContract(prompt) { return prompt; }
export function buildArgs() {
  return [${JSON.stringify(BUN)}, "-e", "process.stdout.write('QUOTA_EXHAUSTED resets_in=2h'); process.exit(1)"];
}
export function parseResult(stdout) {
  return { status: "failed", summary: stdout, artifacts: [], raw: stdout, errorCode: "quota" };
}
`;

const MULTI_ADAPTER = `
const cap = {
  injectContract(p) { return p; },
  buildArgs() { return [${JSON.stringify(BUN)}, "-e", "process.stdout.write('IMG')"]; },
  parseResult(stdout) { return { status: "done", summary: stdout, artifacts: [], raw: stdout }; },
};
export const name = "dx-multi";
export const capabilities = {
  default: {
    ...cap,
    modalities: { image: true, audio: true, video: true },
    buildArgs(prompt, { images, audio, video, outputPath, outputDir }) {
      return [${JSON.stringify(BUN)}, "-e", "process.stdout.write(process.argv[1])",
        JSON.stringify({ images, audio, video, outputPath, outputDir })];
    },
  },
  image: cap,
};
export const defaultKind = "default";
`;

function limitsAdapter(name: string, payload: unknown): string {
  return `
export const name = ${JSON.stringify(name)};
export const binary = ${JSON.stringify(BUN)};
export const readLimits = { transport: "cli-stdout", binary: ${JSON.stringify(BUN)}, args: ["-e", ${JSON.stringify(`process.stdout.write(${JSON.stringify(JSON.stringify(payload))})`)}] };
export function parseLimits(raw) {
  const p = JSON.parse(String(raw));
  return { plan: "plus", windows: p.windows, credits: null, limitReached: p.limitReached ?? null, individualLimit: null, spendControlReached: null, resetCredits: null };
}
export function injectContract(p) { return p; }
export function buildArgs() { return [${JSON.stringify(BUN)}, "-e", "0"]; }
export function parseResult(s) { return { status: "done", summary: s, artifacts: [], raw: s }; }
`;
}

function turn(over: Partial<SessionTurn> = {}): SessionTurn {
  return {
    index: 1,
    adapter: "claude",
    prompt: "add a test",
    status: "done",
    summary: "added test/foo.test.ts",
    jobId: "job-1",
    startedAtMs: 1,
    finishedAtMs: 2,
    ...over,
  };
}

// ── types.ts ────────────────────────────────────────────────────────────────

describe("daemon config", () => {
  test("defaults bind loopback with the documented ports and intervals", () => {
    expect(DEFAULT_DAEMON_CONFIG).toEqual({
      host: "127.0.0.1",
      workerPort: 9080,
      restateIngressPort: 8080,
      restateAdminPort: 9070,
      pollIntervalMs: 180_000,
      maxQuotaWaitMs: 21_600_000,
    });
    expect(Object.isFrozen(DEFAULT_DAEMON_CONFIG)).toBe(true);
    expect(resolveDaemonConfig().host).toBe("127.0.0.1");
    expect(resolveDaemonConfig({}).host).not.toBe("0.0.0.0");
  });

  test("resolveDaemonConfig overrides only provided fields and rejects bad values", () => {
    const cfg = resolveDaemonConfig({ workerPort: 9999, pollIntervalMs: 1000 });
    expect(cfg.workerPort).toBe(9999);
    expect(cfg.pollIntervalMs).toBe(1000);
    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.restateIngressPort).toBe(8080);
    expect(() => resolveDaemonConfig({ workerPort: 0 })).toThrow(/workerPort/);
    expect(() => resolveDaemonConfig({ restateAdminPort: 70_000 })).toThrow(/restateAdminPort/);
    expect(() => resolveDaemonConfig({ maxQuotaWaitMs: -1 })).toThrow(/maxQuotaWaitMs/);
    expect(() => resolveDaemonConfig({ host: " " })).toThrow(/host/);
  });

  test("domain values survive a JSON round trip unchanged", () => {
    const session: SessionState = { sessionId: "s1", turns: [turn()], currentAdapter: "claude", createdAtMs: 1, updatedAtMs: 2 };
    const wf: RunWorkflowInput = {
      steps: [
        { type: "dispatch", prompt: "p", profile: "code", quotaPolicy: "fallback", fallback: ["codex"] },
        { type: "session_turn", sessionId: "s1", request: { prompt: "next", quotaPolicy: "wait" } },
        { type: "sleep", ms: 1000 },
        { type: "wait_signal", signal: "approve", timeoutMs: 5000 },
      ],
      quotaPolicy: "fail",
    };
    expect(JSON.parse(JSON.stringify(session))).toEqual(session);
    expect(JSON.parse(JSON.stringify(wf))).toEqual(wf);
  });
});

// ── pure helpers ────────────────────────────────────────────────────────────

describe("parseQuotaWaitMs", () => {
  const now = 1_000_000;
  test("parses reset durations from harness summaries", () => {
    expect(parseQuotaWaitMs("QUOTA_EXHAUSTED resets_in=1h24m41s", null, now)).toBe((3600 + 24 * 60 + 41) * 1000);
    expect(parseQuotaWaitMs("limit hit, resets in 15m", undefined, now)).toBe(15 * 60_000);
  });
  test("uses the remaining cooldown when the summary has no duration", () => {
    expect(parseQuotaWaitMs("rate limited", now + 90_000, now)).toBe(90_000);
  });
  test("takes the longer of parsed duration and cooldown", () => {
    expect(parseQuotaWaitMs("resets in 1m", now + 300_000, now)).toBe(300_000);
    expect(parseQuotaWaitMs("resets in 10m", now + 60_000, now)).toBe(600_000);
  });
  test("returns null when nothing says how long to wait", () => {
    expect(parseQuotaWaitMs("something broke", null, now)).toBeNull();
    expect(parseQuotaWaitMs("something broke", now - 5, now)).toBeNull();
  });
});

describe("buildHandoffPrompt", () => {
  test("no prior turns returns the prompt unchanged", () => {
    expect(buildHandoffPrompt([], "do the thing")).toBe("do the thing");
  });

  test("includes every prior turn in order with harness, status and the new request last", () => {
    const out = buildHandoffPrompt(
      [turn(), turn({ index: 2, adapter: "codex", model: "gpt-5", status: "failed", prompt: "fix lint", summary: "quota" })],
      "now refactor",
    );
    expect(out).toContain('<turn index="1" harness="claude" status="done">');
    expect(out).toContain('<turn index="2" harness="codex/gpt-5" status="failed">');
    expect(out.indexOf("add a test")).toBeLessThan(out.indexOf("fix lint"));
    expect(out.trimEnd().endsWith("<current_request>\nnow refactor\n</current_request>")).toBe(true);
    expect(buildHandoffPrompt([turn()], "x")).toBe(buildHandoffPrompt([turn()], "x")); // deterministic
  });

  test("truncation is explicit, never silent", () => {
    const out = buildHandoffPrompt([turn({ summary: "z".repeat(50) })], "next", { maxFieldChars: 10 });
    expect(out).toContain(`${"z".repeat(10)}\n[… truncated 40 chars]`);
    expect(out).not.toContain("z".repeat(11));
  });
});

describe("snapshotToPoolState", () => {
  const base: UsageSnapshot = {
    adapter: "codex",
    plan: "plus",
    windows: [],
    credits: null,
    limitReached: null,
    individualLimit: null,
    spendControlReached: null,
    resetCredits: null,
    fetchedAt: 0,
  };

  test("headroom comes from the tightest window; no windows = null, not 100", () => {
    const s = snapshotToPoolState(
      { ...base, windows: [{ name: "5h", usedPercent: 30, windowMinutes: 300, resetsAt: 100 }, { name: "7d", usedPercent: 70, windowMinutes: null, resetsAt: null }] },
      undefined,
      5,
    );
    expect(s.healthy).toBe(true);
    expect(s.headroomPct).toBe(30);
    expect(s.windows[0]).toEqual({ name: "5h", usedPercent: 30, resetsAtMs: 100_000 });
    expect(snapshotToPoolState(base, undefined, 5).headroomPct).toBeNull();
  });

  test("an exhausted window is unhealthy and resumes at its reset", () => {
    const s = snapshotToPoolState({ ...base, windows: [{ name: "5h", usedPercent: 100, windowMinutes: 300, resetsAt: 50 }] }, undefined, 1000);
    expect(s.healthy).toBe(false);
    expect(s.headroomPct).toBe(0);
    expect(s.cooldownUntilMs).toBe(50_000);
  });

  test("an active cooldown wins over a healthy meter", () => {
    const s = snapshotToPoolState({ ...base, windows: [{ name: "5h", usedPercent: 10, windowMinutes: null, resetsAt: null }] }, { untilMs: 9, reason: "429" }, 1);
    expect(s.healthy).toBe(false);
    expect(s.cooldownUntilMs).toBe(9);
    expect(s.reason).toBe("429");
  });
});

// ── mockability ─────────────────────────────────────────────────────────────

test("DaemonExecutor is satisfiable by a plain object literal (no spawn, no server)", async () => {
  const calls: string[] = [];
  const pool: QuotaPoolState = { adapter: "m", healthy: true, headroomPct: 50, windows: [], limitReached: null, cooldownUntilMs: null, reason: "ok", probedAtMs: 0 };
  const out: HarnessDispatchOutput = { jobId: "j", adapter: "m", kind: "default", status: "done", summary: "s", artifacts: [], logPath: "/l", exitCode: 0, startedAtMs: 0, finishedAtMs: 1 };
  const mock: DaemonExecutor = {
    probeLimits: async (a) => (calls.push(`probe:${a}`), { ...pool, adapter: a }),
    executeHarness: async (i) => (calls.push(`exec:${i.adapter}`), { ...out, adapter: i.adapter }),
    route: async () => ({ allow: true, profile: "default", adapter: "m", reason: "ok", headroomPct: 50 }),
    recordCooldown: async (adapter, reason) => ({ adapter, reason, untilMs: 1 }),
    recordRouteCommit: async () => {},
    listAdapters: async () => [],
  };
  expect((await mock.probeLimits("x")).adapter).toBe("x");
  expect((await mock.executeHarness({ adapter: "y", prompt: "p" })).adapter).toBe("y");
  expect(calls).toEqual(["probe:x", "exec:y"]);
});

// ── runtime bridge ──────────────────────────────────────────────────────────

describe("createRuntimeExecutor", () => {
  test("checks the target schema and reuses a paid job on replay", async () => {
    const paid = OK_ADAPTER.replace("dx-ok", "paid").replace("String(resume)", "opts.params.model") +
      'export const paramSchema = { required: ["model"] };';
    const rt = newRuntime({ "paid.ts": paid, "dx-ok.ts": OK_ADAPTER });
    const ex = createRuntimeExecutor(rt);
    const input = { adapter: "paid", prompt: "go", params: { model: "nested" }, idempotencyKey: "step" };
    await expect(ex.executeHarness({ ...input, adapter: "dx-ok" })).rejects.toMatchObject({ code: "invalid_params" });
    await expect(ex.executeHarness({ ...input, params: {} })).rejects.toMatchObject({ code: "invalid_params" });
    expect(rt.jobStore.list()).toHaveLength(0);
    const first = await ex.executeHarness(input);
    expect(first.summary).toBe("DONE go resume=nested");
    expect((await ex.executeHarness(input)).jobId).toBe(first.jobId);
    expect(rt.jobStore.list()).toHaveLength(1);
  });

  test("executeHarness forwards the initial vendor session id", async () => {
    const ex = createRuntimeExecutor(newRuntime({ "dx-ok.ts": OK_ADAPTER }));
    const out = await ex.executeHarness({ adapter: "dx-ok", prompt: "start", stateful: true, sessionId: "initial" });
    expect(out.summary).toBe("DONE start resume=new:initial");
  });

  test("executeHarness runs to terminal and returns a JSON-safe outcome", async () => {
    const rt = newRuntime({ "dx-ok.ts": OK_ADAPTER });
    const ex = createRuntimeExecutor(rt);
    const out = await ex.executeHarness({ adapter: "dx-ok", prompt: "hello; rm -rf /", stateful: true, resumeSessionId: "prev-1" });
    expect(out.status).toBe("done");
    expect(out.kind).toBe("default");
    expect(out.summary).toBe("DONE hello; rm -rf / resume=prev-1");
    expect(out.artifacts).toEqual(["a.txt"]);
    expect(out.vendorSessionId).toBe("vs-123");
    expect(out.exitCode).toBe(0);
    expect(existsSync(out.logPath)).toBe(true);
    expect(out.finishedAtMs).toBeGreaterThanOrEqual(out.startedAtMs);
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
  });

  test("a quota failure is reported with errorCode and leaves a cooldown", async () => {
    const rt = newRuntime({ "dx-quota.ts": QUOTA_ADAPTER });
    const out = await createRuntimeExecutor(rt).executeHarness({ adapter: "dx-quota", prompt: "p" });
    expect(out.status).toBe("failed");
    expect(out.errorCode).toBe("quota");
    expect(parseQuotaWaitMs(out.summary, null, 0)).toBe(2 * 3_600_000);
    expect(activeCooldown("dx-quota")).toBeDefined();
  });

  test("executeHarness forwards media and destinations to the compatible capability", async () => {
    const ex = createRuntimeExecutor(newRuntime({ "dx-multi.ts": MULTI_ADAPTER }));
    const media = { images: ["i.png"], audio: ["a.wav"], video: ["v.mp4"], outputPath: "out.png", outputDir: "frames" };
    const out = await ex.executeHarness({ adapter: "dx-multi", prompt: "p", ...media });
    expect(out.status).toBe("done");
    expect(JSON.parse(out.summary)).toEqual(media);
  });

  test("bad input throws a typed non-retryable DaemonExecutorError", async () => {
    const rt = newRuntime({ "dx-multi.ts": MULTI_ADAPTER, "dx-quota.ts": QUOTA_ADAPTER });
    const ex = createRuntimeExecutor(rt);
    const codeOf = async (p: Promise<unknown>): Promise<string> => {
      try {
        await p;
        return "resolved";
      } catch (e) {
        return e instanceof DaemonExecutorError ? e.code : `other:${String(e)}`;
      }
    };
    expect(await codeOf(ex.executeHarness({ adapter: "nope", prompt: "p" }))).toBe("unknown_adapter");
    expect(await codeOf(ex.executeHarness({ adapter: "dx-multi", prompt: "p", kind: "video" }))).toBe("unknown_kind");
    expect(await codeOf(ex.executeHarness({ adapter: "dx-quota", prompt: "p", resumeSessionId: "x" }))).toBe("unsupported_session");
    expect(await codeOf(ex.executeHarness({ adapter: "dx-quota", prompt: "p", readOnly: true }))).toBe("unsupported_read_only");
    expect(await codeOf(ex.executeHarness({ adapter: "dx-multi", prompt: "p", kind: "image", audio: ["a.wav"] }))).toBe("unsupported_modality");
    const img = await ex.executeHarness({ adapter: "dx-multi", prompt: "p", kind: "image" });
    expect(img.kind).toBe("image");
  });

  test("effort outside the adapter's declared levels is refused, never dropped", async () => {
    const rt = newRuntime({ "dx-ok.ts": OK_ADAPTER });
    const ex = createRuntimeExecutor(rt);
    await expect(ex.executeHarness({ adapter: "dx-ok", prompt: "p", effort: "max" })).rejects.toMatchObject({ code: "unsupported_effort" });
    expect((await ex.executeHarness({ adapter: "dx-ok", prompt: "p", effort: "high", readOnly: true })).status).toBe("done");
  });

  test("explicit effort on a tier-pinned agy model is refused before any spawn", async () => {
    const rt = createRuntime({ jobStoreOptions: { logDir: freshDir("sdd-daemon-logs-") } }); // real src/adapters
    runtimes.push(rt);
    await expect(
      createRuntimeExecutor(rt).executeHarness({ adapter: "agy", prompt: "p", model: "gemini-helium-low", effort: "high" }),
    ).rejects.toMatchObject({ code: "unsupported_effort" });
    expect(rt.jobStore.list()).toHaveLength(0);
  });

  test("probeLimits normalizes a live snapshot, and reports unknown / meterless / cooled-down pools honestly", async () => {
    const samples = join(freshDir("sdd-daemon-samples-"), "samples.jsonl");
    const dir = freshDir("sdd-daemon-adapters-");
    writeFileSync(join(dir, "dx-lim.ts"), limitsAdapter("dx-lim", { windows: [{ name: "5h", usedPercent: 40, windowMinutes: 300, resetsAt: 2_000_000_000 }] }));
    writeFileSync(join(dir, "dx-ok.ts"), OK_ADAPTER);
    const rt = createRuntime({ adaptersDir: dir, quotaSamplesPath: samples, jobStoreOptions: { logDir: freshDir("sdd-daemon-logs-") } });
    runtimes.push(rt);
    const ex = createRuntimeExecutor(rt, { now: () => 1_700_000_000_000 });

    const live = await ex.probeLimits("dx-lim", { refresh: true });
    expect(live.error).toBeUndefined();
    expect(live.healthy).toBe(true);
    expect(live.headroomPct).toBe(60);
    expect(live.windows).toEqual([{ name: "5h", usedPercent: 40, resetsAtMs: 2_000_000_000_000 }]);
    expect(live.probedAtMs).toBe(1_700_000_000_000);
    expect(existsSync(samples)).toBe(true);

    const unknown = await ex.probeLimits("ghost");
    expect(unknown.healthy).toBe(false);
    expect(unknown.error).toContain("unknown adapter");

    const meterless = await ex.probeLimits("dx-ok");
    expect(meterless.healthy).toBe(true);
    expect(meterless.headroomPct).toBeNull();
  });

  test("recordCooldown persists and returns the longest active deadline", async () => {
    const cooldownPath = join(freshDir("sdd-daemon-cd-"), "cooldowns.json");
    const rt = newRuntime({ "dx-ok.ts": OK_ADAPTER }, { cooldownPath });
    const t = 1_000_000;
    const ex = createRuntimeExecutor(rt, { now: () => t });
    const first = await ex.recordCooldown("dx-ok", "resets in 10m");
    expect(first).toEqual({ adapter: "dx-ok", untilMs: t + 600_000, reason: "resets in 10m" });
    const shorter = await ex.recordCooldown("dx-ok", "blip", 60_000);
    expect(shorter.untilMs).toBe(first.untilMs);
    expect(JSON.parse(readFileSync(cooldownPath, "utf8"))["dx-ok"].untilMs).toBe(first.untilMs);
    const pool = await ex.probeLimits("dx-ok");
    expect(pool.healthy).toBe(false);
    expect(pool.cooldownUntilMs).toBe(first.untilMs);
  });

  test("clearCooldown drops only that adapter's cooldown; a later probe sees it cleared", async () => {
    const cooldownPath = join(freshDir("sdd-daemon-cd-"), "cooldowns.json");
    const rt = newRuntime({ "dx-ok.ts": OK_ADAPTER }, { cooldownPath });
    const t = 1_000_000;
    const ex = createRuntimeExecutor(rt, { now: () => t });
    await ex.recordCooldown("dx-ok", "resets in 10m");
    await ex.recordCooldown("dx-other", "resets in 10m");
    expect((await ex.probeLimits("dx-ok")).healthy).toBe(false);
    if (!ex.clearCooldown) throw new Error("runtime executor must implement clearCooldown");
    await ex.clearCooldown("dx-ok");
    const pool = await ex.probeLimits("dx-ok");
    expect(pool.healthy).toBe(true);
    expect(pool.cooldownUntilMs).toBeNull();
    const disk = JSON.parse(readFileSync(cooldownPath, "utf8"));
    expect(disk["dx-ok"]).toBeUndefined();
    expect(disk["dx-other"].untilMs).toBe(t + 600_000);
    expect(activeCooldown("dx-other", cooldownPath, t)?.untilMs).toBe(t + 600_000);
  });

  test("recordRouteCommit uses commit.atMs when given", async () => {
    const routeHistoryPath = join(freshDir("sdd-daemon-rh-"), "route-history.jsonl");
    const rt = newRuntime({ "dx-ok.ts": OK_ADAPTER }, { routeHistoryPath });
    const ex = createRuntimeExecutor(rt, { now: () => 9_000_000 });
    await ex.recordRouteCommit({ profile: "code", target: { adapter: "dx-ok" }, atMs: 7_000_000 });
    const entry = JSON.parse(readFileSync(routeHistoryPath, "utf8").trim());
    expect(entry.t).toBe(7000);
  });

  test("recordRouteCommit appends exactly the committed target", async () => {
    const routeHistoryPath = join(freshDir("sdd-daemon-rh-"), "route-history.jsonl");
    const rt = newRuntime({ "dx-ok.ts": OK_ADAPTER }, { routeHistoryPath });
    const ex = createRuntimeExecutor(rt, { now: () => 5_000_000 });
    await ex.recordRouteCommit({ profile: "code", target: { adapter: "dx-ok", model: "m1", effort: "high", readOnly: true } });
    const lines = readFileSync(routeHistoryPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0] ?? "{}");
    expect(entry).toMatchObject({ t: 5000, profile: "code", adapter: "dx-ok", model: "m1" });
  });

  test("route is read-only and returns a JSON-safe decision", async () => {
    const routeHistoryPath = join(freshDir("sdd-daemon-rh-"), "route-history.jsonl");
    const rt = newRuntime({ "dx-ok.ts": OK_ADAPTER }, { routeHistoryPath });
    const ex = createRuntimeExecutor(rt);
    const d = await ex.route({ adapter: "dx-ok", candidates: ["dx-ok"], allowMetered: true, panel: 1 });
    expect(d.adapter).toBe("dx-ok");
    expect(d.profile).toBe("default");
    expect(d.allow).toBe(true);
    expect(d.target?.adapter).toBe("dx-ok");
    expect(d.panel?.map((t) => t.adapter)).toEqual(["dx-ok"]);
    expect(JSON.parse(JSON.stringify(d))).toEqual(d);
    expect(existsSync(routeHistoryPath)).toBe(false);

    const unknown = await ex.route({ profile: "no-such-profile" });
    expect(unknown.allow).toBe(false);
    expect(unknown.reason).toContain("unknown profile");
  });

  test("listAdapters summarizes discovered harnesses", async () => {
    const rt = newRuntime({ "dx-ok.ts": OK_ADAPTER, "dx-multi.ts": MULTI_ADAPTER });
    const list = await createRuntimeExecutor(rt, { binaryPresent: () => true }).listAdapters();
    const byName = new Map(list.map((a) => [a.name, a]));
    expect(byName.get("dx-ok")).toEqual({
      name: "dx-ok",
      kinds: ["default"],
      binaryPresent: true,
      supportsLimits: false,
      supportsReadOnly: true,
      supportsSessions: true,
      effortLevels: ["low", "high"],
    });
    expect(byName.get("dx-multi")?.kinds).toEqual(["default", "image"]);
    expect(byName.get("dx-multi")?.defaultKind).toBe("default");
  });
});
