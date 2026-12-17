/**
 * Tests for Phase B/C completion:
 * - Consolidated path barricade across all media/vision/gemini adapters
 * - Stale-file protection in whisper & ffmpeg-frames via RunContext
 * - Cross-process Gemini budget reservations
 * - Persistent job history across JobStore restarts
 * - External adapter discovery (`discoverAdaptersFromDirs`)
 * - Structured JSON `outputSchema` enforcement
 * - `ensemble` and `preflight` MCP tools
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { activeReservationsUsd, reserveBudget } from "../assets/gemini-common.ts";
import { buildArgs as agyVisionBuildArgs } from "../src/adapters/_agy-vision.ts";
import { validatePath as geminiValidatePath } from "../src/adapters/_gemini-shared.ts";
import { discoverAdaptersFromDirs } from "../src/adapters/discover.ts";
import { parseResult as ffmpegParseResult } from "../src/adapters/ffmpeg-frames.ts";
import { buildArgs as shazamBuildArgs } from "../src/adapters/shazam.ts";
import { parseResult as whisperParseResult } from "../src/adapters/whisper.ts";
import { buildArgs as ytdlpBuildArgs } from "../src/adapters/yt-dlp.ts";
import type { WorkUnit } from "../src/adapters/types.ts";
import { JobStore } from "../src/lib/jobs.ts";
import { createEnsembleTool } from "../src/tools/ensemble.ts";
import { createPreflightTool } from "../src/tools/preflight.ts";
import { createRuntime } from "../src/tools/runtime.ts";

const BUN = process.execPath;
const tmpDirs: string[] = [];
const stores: JobStore[] = [];

function freshDir(prefix = "sdd-p2-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.shutdown();
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("consolidated path barricade rejects protected credential dirs across all adapters", () => {
  const ssh = join(homedir(), ".ssh");
  const cwd = freshDir();
  expect(() => agyVisionBuildArgs("p", { cwd, addDir: ssh, outputPath: join(cwd, "o.json") })).toThrow(
    /protected credential/i,
  );
  expect(() => geminiValidatePath(ssh, { cwd }, "input", "gemini")).toThrow(/protected credential/i);
  expect(() => ytdlpBuildArgs("https://example.com/v", { cwd, outputDir: ssh })).toThrow(/protected credential/i);
  expect(() => shazamBuildArgs("/tmp/a.wav", { cwd, outputPath: join(ssh, "out.json") })).toThrow(
    /protected credential/i,
  );
});

test("whisper and ffmpeg-frames reject stale files predating the job via RunContext", () => {
  const dir = freshDir();
  const srt = join(dir, "transcript.srt");
  const txt = join(dir, "transcript.txt");
  writeFileSync(srt, "1\n00:00:00,000 --> 00:00:01,000\nhi\n");
  writeFileSync(txt, "hi\n");
  const old = new Date(Date.now() - 60_000);
  utimesSync(srt, old, old);
  utimesSync(txt, old, old);

  const wRes = whisperParseResult(`Args: {'output_dir': '${dir}'}\n`, "", 0, {
    cwd: dir,
    opts: {},
    startedAtMs: Date.now(),
  });
  expect(wRes.status).toBe("failed");
  expect(wRes.summary).toContain("stale");

  // Stale frame_0.jpg is ignored when startedAtMs is newer
  const frame0 = join(dir, "frame_0.jpg");
  writeFileSync(frame0, "old");
  utimesSync(frame0, old, old);
  const fRes = ffmpegParseResult("", `Output #0, image2, to '${dir}/frame_%d.jpg':\npts_time:0.5\n`, 0, {
    cwd: dir,
    opts: {},
    startedAtMs: Date.now(),
  });
  expect(fRes.status).toBe("failed");
  expect(fRes.summary).toContain("no frame files found");
});

test("cross-process Gemini budget reservations track active peer spend and release cleanly", () => {
  const dir = freshDir();
  const prev = process.env.SDD_LEDGER_PATH;
  process.env.SDD_LEDGER_PATH = join(dir, "ledger.jsonl");
  try {
    const release = reserveBudget("decision", 1.25);
    // Own PID is excluded from activeReservationsUsd to avoid double-counting;
    // simulate a peer alive PID file (e.g. parent PID) to verify aggregation.
    const peerFile = join(dir, "sdd-reservations", `sdd-res-${process.ppid}-decision.json`);
    writeFileSync(
      peerFile,
      JSON.stringify({ kind: "sdd-budget-reservation", pid: process.ppid, pool: "decision", usd: 2.5, ts: Date.now() }),
    );
    expect(activeReservationsUsd("decision")).toBeCloseTo(2.5, 4);
    expect(activeReservationsUsd("vision")).toBe(0);
    release();
    rmSync(peerFile, { force: true });
    expect(activeReservationsUsd("decision")).toBe(0);
  } finally {
    if (prev === undefined) delete process.env.SDD_LEDGER_PATH;
    else process.env.SDD_LEDGER_PATH = prev;
  }
});

test("persistent job history reloads settled jobs into a fresh JobStore after restart", async () => {
  const dir = freshDir();
  const historyPath = join(dir, "jobs.jsonl");
  const store1 = new JobStore({ logDir: freshDir(), historyPath });
  stores.push(store1);

  const unit: WorkUnit = {
    name: "stub",
    buildArgs: () => [BUN, "-e", "process.stdout.write('hello world')"],
    injectContract: (p) => p,
    parseResult: (stdout) => ({ status: "done", summary: stdout.trim(), artifacts: [], raw: stdout }),
  };

  const id = store1.dispatch(unit, "go");
  await store1.wait([id], 5000);

  // Fresh JobStore simulating a server restart
  const store2 = new JobStore({ logDir: freshDir(), historyPath });
  stores.push(store2);
  const reloaded = store2.get(id);
  expect(reloaded).toBeDefined();
  expect(reloaded!.state).toBe("done");
  expect(reloaded!.result!.summary).toBe("hello world");
  expect(store2.list().some((j) => j.id === id)).toBe(true);
});

test("discoverAdaptersFromDirs loads extra adapters and lets later dirs override earlier ones", () => {
  const dir1 = freshDir("sdd-d1-");
  const dir2 = freshDir("sdd-d2-");
  writeFileSync(
    join(dir1, "alpha.ts"),
    `export const name = "alpha";
export const binary = "first-bin";
export function buildArgs(p) { return ["first-bin", p]; }
export function injectContract(p) { return p; }
export function parseResult(s) { return { status: "done", summary: s, artifacts: [], raw: s }; }`,
  );
  writeFileSync(
    join(dir2, "alpha.ts"),
    `export const name = "alpha";
export const binary = "override-bin";
export function buildArgs(p) { return ["override-bin", p]; }
export function injectContract(p) { return p; }
export function parseResult(s) { return { status: "done", summary: s, artifacts: [], raw: s }; }`,
  );
  writeFileSync(
    join(dir2, "beta.ts"),
    `export const name = "beta";
export function buildArgs(p) { return ["beta", p]; }
export function injectContract(p) { return p; }
export function parseResult(s) { return { status: "done", summary: s, artifacts: [], raw: s }; }`,
  );

  const adapters = discoverAdaptersFromDirs([dir1, dir2]);
  expect(adapters.map((a) => a.name).sort()).toEqual(["alpha", "beta"]);
  expect(adapters.find((a) => a.name === "alpha")!.binary).toBe("override-bin");
});

test("outputSchema validates JSON output and rejects missing required fields", async () => {
  const store = new JobStore({ logDir: freshDir() });
  stores.push(store);

  const okUnit: WorkUnit = {
    name: "json-ok",
    buildArgs: () => [BUN, "-e", 'process.stdout.write("SDD_JSON_BEGIN\\n{\\"verdict\\":\\"ok\\",\\"score\\":9}\\nSDD_JSON_END\\n")'],
    injectContract: (p) => p,
    parseResult: (s) => ({ status: "done", summary: s, artifacts: [], raw: s }),
  };
  const badUnit: WorkUnit = {
    name: "json-bad",
    buildArgs: () => [BUN, "-e", 'process.stdout.write("SDD_JSON_BEGIN\\n{\\"verdict\\":\\"ok\\"}\\nSDD_JSON_END\\n")'],
    injectContract: (p) => p,
    parseResult: (s) => ({ status: "done", summary: s, artifacts: [], raw: s }),
  };

  const schema = {
    type: "object",
    required: ["verdict", "score"],
    properties: { verdict: { type: "string" }, score: { type: "integer", minimum: 1, maximum: 10 } },
  };
  const badTypeUnit: WorkUnit = {
    name: "json-bad-type",
    buildArgs: () => [BUN, "-e", 'process.stdout.write("SDD_JSON_BEGIN\\n{\\"verdict\\":\\"ok\\",\\"score\\":\\"not-an-int\\"}\\nSDD_JSON_END\\n")'],
    injectContract: (p) => p,
    parseResult: (s) => ({ status: "done", summary: s, artifacts: [], raw: s }),
  };
  const idOk = store.dispatch(okUnit, "check", { outputSchema: schema });
  const idBad = store.dispatch(badUnit, "check", { outputSchema: schema });
  const idBadType = store.dispatch(badTypeUnit, "check", { outputSchema: schema });
  await store.wait([idOk, idBad, idBadType], 5000);

  expect(store.get(idOk)!.state).toBe("done");
  expect(store.get(idOk)!.result!.structuredOutput).toEqual({ verdict: "ok", score: 9 });

  expect(store.get(idBad)!.state).toBe("failed");
  expect(store.get(idBad)!.result!.errorCode).toBe("contract_missing");
  expect(store.get(idBad)!.result!.summary).toContain("missing required field(s): score");

  expect(store.get(idBadType)!.state).toBe("failed");
  expect(store.get(idBadType)!.result!.summary).toContain("expected type integer");
});

test("ensemble tool fans out across adapters and extracts VERDICT lines", async () => {
  const adaptersDir = freshDir("sdd-ens-");
  for (const [n, verdict] of [
    ["rev1", "APPROVE — clean"],
    ["rev2", "CHANGES REQUIRED — fix null check"],
  ] as const) {
    writeFileSync(
      join(adaptersDir, `${n}.ts`),
      `export const name = ${JSON.stringify(n)};
export const binary = ${JSON.stringify(BUN)};
export function buildArgs() { return [${JSON.stringify(BUN)}, "-e", ${JSON.stringify(`process.stdout.write("VERDICT: ${verdict}\\n## Findings\\nNone.\\n")`)}]; }
export function injectContract(p) { return p; }
export function parseResult(s) { return { status: "done", summary: s.trim(), artifacts: [], raw: s }; }`,
    );
  }
  const rt = createRuntime({ adaptersDir, jobStoreOptions: { logDir: freshDir() } });
  stores.push(rt.jobStore);

  const res = await createEnsembleTool(rt).handler({
    adapters: ["rev1", "rev2"],
    prompt: "review this",
    timeoutMs: 10_000,
  });
  expect(res.isError).toBeUndefined();
  const body = res.structuredContent as { results: Array<{ adapter: string; status: string; verdict?: string }> };
  expect(body.results).toHaveLength(2);
  expect(body.results.find((r) => r.adapter === "rev1")?.verdict).toBe("APPROVE — clean");
  expect(body.results.find((r) => r.adapter === "rev2")?.verdict).toBe("CHANGES REQUIRED — fix null check");
});

test("preflight MCP tool returns structured tool availability report", async () => {
  const res = await createPreflightTool().handler({ tools: ["ffmpeg"] });
  expect(res.isError).toBeUndefined();
  const body = res.structuredContent as { tools: Array<{ name: string }> };
  expect(body.tools.map((t) => t.name)).toEqual(["ffmpeg"]);
});
