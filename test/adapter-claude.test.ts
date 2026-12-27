/**
 * claude adapter unit tests — pure argv/contract/discovery verification, no
 * live `claude` CLI spawned.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import * as claude from "../src/adapters/claude.ts";
import { discoverAdapters } from "../src/adapters/discover.ts";

test("claude default buildArgs emits --dangerously-skip-permissions, --no-session-persistence, --output-format json, and -p last", () => {
  const argv = claude.buildArgs("review this diff", {});
  expect(argv).toEqual([
    "claude",
    "--dangerously-skip-permissions",
    "--no-session-persistence",
    "--output-format",
    "json",
    "-p",
    "review this diff",
  ]);
  expect(argv.at(-2)).toBe("-p");
  expect(argv.at(-1)).toBe("review this diff");
});

test("claude readOnly:true emits --permission-mode plan and omits --dangerously-skip-permissions", () => {
  const argv = claude.buildArgs("review this diff", { readOnly: true });
  expect(argv).toEqual([
    "claude",
    "--permission-mode",
    "plan",
    "--no-session-persistence",
    "--output-format",
    "json",
    "-p",
    "review this diff",
  ]);
  expect(argv).not.toContain("--dangerously-skip-permissions");
});

test("claude threads model, effort (low..max), and addDir before -p", () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    const argv = claude.buildArgs("do it", { model: "opus", effort, addDir: "/abs/extra" });
    expect(argv).toEqual([
      "claude",
      "--dangerously-skip-permissions",
      "--no-session-persistence",
      "--output-format",
      "json",
      "--model",
      "opus",
      "--effort",
      effort,
      "--add-dir",
      "/abs/extra",
      "-p",
      "do it",
    ]);
  }
});

test("claude rejects unsupported effort (including ultra), bad model, bad readOnly, and escaping addDir", () => {
  expect(() => claude.buildArgs("p", { effort: "ultra" })).toThrow(TypeError);
  expect(() => claude.buildArgs("p", { effort: "bogus" })).toThrow(TypeError);
  expect(() => claude.buildArgs("p", { model: "" })).toThrow(TypeError);
  expect(() => claude.buildArgs("p", { model: 42 })).toThrow(TypeError);
  expect(() => claude.buildArgs("p", { readOnly: "yes" as unknown as boolean })).toThrow(TypeError);
  expect(() => claude.buildArgs("p", { addDir: "../escape", cwd: "/tmp/work" })).toThrow(TypeError);
});

test("claude uses the shared VERDICT:/## Findings review contract", () => {
  const contracted = claude.injectContract("check auth");
  expect(contracted).toContain("VERDICT:");
  expect(contracted).toContain("## Findings");

  expect(claude.parseResult("no markers", "", 0).status).toBe("failed");
  expect(claude.parseResult("VERDICT: ok\n## Findings\nNone.", "", 1).status).toBe("failed");
  expect(claude.parseResult("VERDICT: ok\n## Findings\nNone.", "", 0).status).toBe("done");
});

test("claude is discovered via directory scan with effortLevels, supportsReadOnly, static models, and cli-stdout readLimits", () => {
  const found = discoverAdapters(join(import.meta.dir, "..", "src", "adapters")).find((a) => a.name === "claude");
  expect(found).toBeDefined();
  expect(found!.effortLevels).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(found!.supportsReadOnly).toBe(true);
  expect(found!.supportsSessions).toBe(true);
  expect(found!.modalities).toEqual({ image: true, pdf: true });
  expect(found!.models?.map((m) => m.id)).toEqual(["opus", "sonnet", "fable", "haiku"]);
  expect(found!.readLimits).toEqual({
    transport: "cli-stdout",
    binary: "claude",
    args: ["-p", "/usage", "--no-session-persistence", "--output-format", "text"],
  });
  expect(typeof found!.parseLimits).toBe("function");
});

test("claude grants each image directory once and lists absolute paths in the final prompt", () => {
  const argv = claude.buildArgs("compare", {
    cwd: "/tmp/work",
    addDir: "refs",
    images: ["refs/a.png", "/tmp/screens/b c.png", "/tmp/screens/d.jpg"],
  });
  expect(argv.slice(5)).toEqual([
    "--add-dir",
    "/tmp/work/refs",
    "--add-dir",
    "/tmp/screens",
    "-p",
    "compare\n\nAttached image file(s) to inspect:\n- /tmp/work/refs/a.png\n- /tmp/screens/b c.png\n- /tmp/screens/d.jpg",
  ]);
});

test("claude validates every image path", () => {
  expect(() => claude.buildArgs("p", { cwd: "/tmp/work", images: ["ok.png", "../escape.png"] }))
    .toThrow(/opts\.images\[1\]/);
});

test("claude leaves argv unchanged for empty media lists", () => {
  expect(claude.buildArgs("p", { images: [], audio: [], video: [] })).toEqual(claude.buildArgs("p", {}));
});

test("claude rejects audio and video with guidance", () => {
  for (const opts of [{ audio: ["clip.wav"] }, { video: ["clip.mp4"] }]) {
    const build = () => claude.buildArgs("p", opts);
    expect(build).toThrow(TypeError);
    expect(build).toThrow(/Claude Code has no native audio\/video ingestion.*agy or whisper/);
  }
});

test("claude persists new, resumed, and forked sessions with JSON output before -p", () => {
  for (const [opts, flags] of [
    [{ stateful: true }, []],
    [{ sessionId: "new" }, ["--session-id", "new"]],
    [{ resumeSessionId: "old" }, ["--resume", "old"]],
    [{ resumeSessionId: "old", forkSession: true }, ["--resume", "old", "--fork-session"]],
    [{ resumeSessionId: "old", forkSession: true, sessionId: "new" },
      ["--resume", "old", "--fork-session", "--session-id", "new"]],
  ] as const) {
    expect(claude.buildArgs("review", opts)).toEqual([
      "claude", "--dangerously-skip-permissions", ...flags, "--output-format", "json", "-p", "review",
    ]);
  }
  expect(claude.buildArgs("p", { stateful: false })).toEqual(claude.buildArgs("p", {}));
});

test("claude rejects invalid IDs and conflicting sessions", () => {
  for (const key of ["sessionId", "resumeSessionId"]) {
    for (const value of ["", "  ", "--help", "a\nb", "x\0", "x\x7f", "x\x85", 42, null]) {
      expect(() => claude.buildArgs("p", { [key]: value })).toThrow(TypeError);
    }
  }
  expect(() => claude.buildArgs("p", { sessionId: "new", resumeSessionId: "old" })).toThrow(TypeError);
});

test("claude checks the inner review and keeps the session ID even on failure", () => {
  const review = "VERDICT: ok\n## Findings\nNone.";
  const parse = (result: string, is_error = false, code = 0) =>
    claude.parseResult(JSON.stringify({ session_id: "abc", result, is_error }), "", code);
  expect(parse(review)).toMatchObject({ status: "done", summary: review, vendorSessionId: "abc" });
  for (const failure of [parse(review, true), parse(review, false, 1), parse("VERDICT: ok"), parse("## Findings")]) {
    expect(failure).toMatchObject({ status: "failed", vendorSessionId: "abc" });
  }
});

test("claude preserves plain reviews starting with braces and ignores unrelated JSON", () => {
  const raw = "{example}\nVERDICT: ok\n## Findings\nNone.\n";
  expect(claude.parseResult(raw, "", 0)).toEqual({ status: "done", summary: raw.trim(), raw, artifacts: [] });
  expect(claude.parseResult(JSON.stringify({ result: raw }), "", 0).status).toBe("failed");
});

test("claude parseLimits reads a 5h session meter alongside weekly windows", () => {
  const raw = [
    "You are currently using your subscription to power your Claude Code usage",
    "",
    "Current session: 42% used · resets Dec 23 at 3pm (UTC)",
    "Current week (all models): 26% used · day 5 of 7 · resets Dec 23 at 8am (America/Chicago)",
    "Current week (Fable): 4% used · resets Dec 23 at 8am (America/Chicago)",
    "",
    "Last 24h · 3230 requests · 105 sessions",
  ].join("\n");
  const parsed = claude.parseLimits(raw);
  expect(parsed.plan).toBe("subscription");
  expect(parsed.windows.map((w) => [w.name, w.usedPercent, w.windowMinutes])).toEqual([
    ["weekly", 26, 10080],
    ["weekly-fable", 4, 10080],
    ["5h", 42, 300],
  ]);
  expect(parsed.windows[2]?.resetsAt).toEqual(expect.any(Number));
  expect(parsed.limitReached).toBeNull();
});

test("claude parseLimits keeps the live weekly-only shape and ignores `sessions` chips", () => {
  const raw = [
    "You are currently using your subscription to power your Claude Code usage",
    "Current week (all models): 26% used · day 5 of 7 · resets Dec 23 at 8am (America/Chicago)",
    "Last 24h · 3230 requests · 105 sessions",
    "Approximate · sessions on this machine only · shares overlap",
  ].join("\n");
  const parsed = claude.parseLimits(raw);
  expect(parsed.windows.map((w) => w.name)).toEqual(["weekly"]);
  expect(parsed.plan).toBe("subscription");
});

test("claude parseLimits session variants: time-only reset is null, 100% marks 5h reached", () => {
  const timeOnly = claude.parseLimits("Current session (5h): 12.5% used · resets 3pm (America/Chicago)");
  expect(timeOnly.windows).toEqual([{ name: "5h", usedPercent: 12.5, windowMinutes: 300, resetsAt: null }]);
  expect(timeOnly.plan).toBeNull();
  const full = claude.parseLimits("Current 5h session: 100% used\nCurrent week (all models): 50% used");
  expect(full.limitReached).toBe("5h");
  const both = claude.parseLimits("Current session: 100% used\nCurrent week (all models): 100% used");
  expect(both.limitReached).toBe("weekly");
  // Only the first session meter counts.
  expect(claude.parseLimits("Current session: 10% used\nCurrent session: 90% used").windows).toHaveLength(1);
});
