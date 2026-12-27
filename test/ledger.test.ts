/**
 * Ledger, spend windows, usage-marker parsing, JobStore usage capture, and the
 * usage / wait tools' spend + results output. Every ledger path is a temp file
 * or an injected sink: nothing here touches the real ~/.local/state.
 */
import { afterEach, expect, test } from "bun:test";
import { appendFileSync, symlinkSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseUsageMarker } from "../src/adapters/_usage-marker.ts";
import { discoverAdapters } from "../src/adapters/discover.ts";
import type { WorkUnit } from "../src/adapters/types.ts";
import { JobStore } from "../src/lib/jobs.ts";
import {
  appendLedger,
  type LedgerEntry,
  type LedgerInput,
  ledgerSummary,
  loadBudget,
  readLedger,
  readLedgerChecked,
  readLedgerStrict,
  summarizeSpend,
  UNKNOWN_COST_CHARGE_USD,
} from "../src/lib/ledger.ts";
import { createRuntime } from "../src/tools/runtime.ts";
import { createUsageTool } from "../src/tools/usage.ts";
import { createWaitTool } from "../src/tools/wait.ts";
import type { UsageRecord } from "../src/types.ts";

const BUN = process.execPath;
const tmpDirs: string[] = [];
const stores: JobStore[] = [];
const fresh = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sdd-ledger-"));
  tmpDirs.push(d);
  return d;
};
afterEach(async () => {
  for (const s of stores.splice(0)) await s.shutdown();
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const usage = (over: Partial<UsageRecord> = {}): UsageRecord => ({
  model: "gemini-decision-1",
  calls: 1,
  items: null,
  ok: null,
  failed: null,
  inputTokens: 100,
  outputTokens: 10,
  costUsd: 0.5,
  costIsEstimate: true,
  ...over,
});

const input = (over: Partial<LedgerInput> = {}): LedgerInput => ({
  ts: Date.now(),
  jobId: "j1",
  adapter: "gemini",
  kind: "default",
  cwd: "/x",
  state: "done",
  exitCode: 0,
  signal: null,
  durationMs: 5,
  summary: "ok",
  usage: usage(),
  ...over,
});

const entry = (over: Partial<LedgerInput> = {}): LedgerEntry => ({ v: 1, host: "h", ...input(over) });

// ── ledger ──────────────────────────────────────────────────────────────────

test("appendLedger writes one line, truncates summary, stamps v and host; readLedger round-trips", () => {
  const path = join(fresh(), "deep", "dir", "ledger.jsonl"); // mkdir -p
  appendLedger(input({ summary: "x".repeat(1000), adapter: "codex" }), path);
  appendLedger(input({ jobId: "j2" }), path);
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  expect(lines.length).toBe(2);
  const first = JSON.parse(lines[0]!);
  expect(first.v).toBe(1);
  expect(first.summary.length).toBe(160);
  expect(typeof first.host).toBe("string");
  expect(readLedger({ path }).map((e) => e.jobId)).toEqual(["j1", "j2"]);
});

test("appendLedger honours SDD_LEDGER_PATH and never throws on an unwritable path", () => {
  const dir = fresh();
  const prev = process.env.SDD_LEDGER_PATH;
  try {
    process.env.SDD_LEDGER_PATH = join(dir, "env.jsonl");
    appendLedger(input());
    expect(existsSync(join(dir, "env.jsonl"))).toBe(true);
  } finally {
    if (prev === undefined) delete process.env.SDD_LEDGER_PATH;
    else process.env.SDD_LEDGER_PATH = prev;
  }
  writeFileSync(join(dir, "file"), "");
  expect(() => appendLedger(input(), join(dir, "file", "sub", "l.jsonl"))).not.toThrow(); // parent is a file
});

test("readLedger tolerates torn and invalid lines and a missing file", () => {
  const path = join(fresh(), "l.jsonl");
  expect(readLedger({ path })).toEqual([]);
  appendLedger(input({ jobId: "good1" }), path);
  appendFileSync(path, '{"v":1,"ts":12,"adapter":"gem\n'); // torn
  appendFileSync(path, "not json\n[1,2]\n{}\n");
  appendLedger(input({ jobId: "good2" }), path);
  expect(readLedger({ path }).map((e) => e.jobId)).toEqual(["good1", "good2"]);
});

// ── spend windows ───────────────────────────────────────────────────────────

const NOW = new Date(2026, 5, 15, 12, 0, 0).getTime(); // local 15 Jun 2026 noon
const H = 3_600_000;

test("summarizeSpend: rolling 24h boundary is exclusive at exactly 24h", () => {
  const s = summarizeSpend(
    [
      entry({ ts: NOW - 24 * H, usage: usage({ costUsd: 1 }) }), // exactly 24h old: out
      entry({ ts: NOW - 24 * H + 1, usage: usage({ costUsd: 2 }) }), // in
      entry({ ts: NOW - 1, usage: usage({ costUsd: 4 }), state: "failed" }),
    ],
    { now: NOW, adapter: "gemini" },
  );
  expect(s.last24h.costUsd).toBe(6);
  expect(s.last24h.jobs).toBe(2);
  expect(s.last24h.failedJobs).toBe(1);
  expect(s.month.costUsd).toBe(7);
  expect(s.month.jobs).toBe(3);
});

test("summarizeSpend: calendar month uses LOCAL month start", () => {
  const monthStart = new Date(2026, 5, 1, 0, 0, 0, 0).getTime();
  const s = summarizeSpend(
    [
      entry({ ts: monthStart - 1, usage: usage({ costUsd: 10 }) }), // last month
      entry({ ts: monthStart, usage: usage({ costUsd: 3 }) }),
    ],
    { now: NOW, adapter: "gemini" },
  );
  expect(s.month.costUsd).toBe(3);
  expect(s.month.jobs).toBe(1);
  expect(s.last24h.jobs).toBe(0); // 14 days old
});

test("summarizeSpend: unknown cost is charged $0.25 (fail closed), never $0; other adapters ignored; tokens/calls summed", () => {
  const s = summarizeSpend(
    [
      entry({ ts: NOW - H, usage: usage({ costUsd: 0.25, calls: 2, inputTokens: 10, outputTokens: 1 }) }),
      entry({ ts: NOW - H, usage: usage({ costUsd: null, inputTokens: null }) }),
      entry({ ts: NOW - H, usage: null, state: "failed" }), // killed before any marker
      entry({ ts: NOW - H, adapter: "codex", usage: null }),
    ],
    { now: NOW, adapter: "gemini", budget: { gemini: { dailyUsd: 5 } } },
  );
  expect(s.last24h.costUsd).toBe(0.25 + 2 * UNKNOWN_COST_CHARGE_USD); // two unknown-cost jobs, charged
  expect(s.last24h.jobs).toBe(3);
  expect(s.last24h.unknownCostJobs).toBe(2);
  expect(s.last24h.calls).toBe(3);
  expect(s.last24h.inputTokens).toBe(10);
  expect(s.budget).toEqual({ dailyUsd: 5 });
});

test("loadBudget: defaults when missing or garbage, file values otherwise", () => {
  const dir = fresh();
  expect(loadBudget(join(dir, "none.json"))).toEqual({ gemini: { dailyUsd: 5, monthlyUsd: 50, vision: { dailyUsd: 15, monthlyUsd: 150 } } });
  writeFileSync(join(dir, "bad.json"), "{nope");
  expect(loadBudget(join(dir, "bad.json")).gemini?.dailyUsd).toBe(5);
  writeFileSync(join(dir, "b.json"), JSON.stringify({ gemini: { dailyUsd: 1, monthlyUsd: "x" } }));
  // Per-field merge over the defaults, like the scripts: a bad field falls back to $50, not to "unset".
  expect(loadBudget(join(dir, "b.json"))).toEqual({ gemini: { dailyUsd: 1, monthlyUsd: 50, vision: { dailyUsd: 15, monthlyUsd: 150 } } });
});

test("loadBudget merges defaults per field: no gemini block, an empty one, negative or non-finite values", () => {
  const dir = fresh();
  const load = (name: string, body: string) => {
    writeFileSync(join(dir, name), body);
    return loadBudget(join(dir, name));
  };
  expect(load("a.json", "{}")).toEqual({ gemini: { dailyUsd: 5, monthlyUsd: 50, vision: { dailyUsd: 15, monthlyUsd: 150 } } });
  expect(load("b.json", '{"gemini":{}}')).toEqual({ gemini: { dailyUsd: 5, monthlyUsd: 50, vision: { dailyUsd: 15, monthlyUsd: 150 } } });
  expect(load("c.json", '{"gemini":{"dailyUsd":-3,"monthlyUsd":2}}').gemini).toEqual({ dailyUsd: 5, monthlyUsd: 2, vision: { dailyUsd: 15, monthlyUsd: 150 } });
  expect(load("d.json", '{"gemini":{"dailyUsd":1e999,"monthlyUsd":null}}').gemini).toEqual({ dailyUsd: 5, monthlyUsd: 50, vision: { dailyUsd: 15, monthlyUsd: 150 } });
  expect(load("e.json", '{"gemini":{"dailyUsd":0}}').gemini).toEqual({ dailyUsd: 0, monthlyUsd: 50, vision: { dailyUsd: 15, monthlyUsd: 150 } }); // zero is a real limit
  expect(load("f.json", '{"codex":{"dailyUsd":2},"gemini":[1]}')).toEqual({ gemini: { dailyUsd: 5, monthlyUsd: 50, vision: { dailyUsd: 15, monthlyUsd: 150 } }, codex: { dailyUsd: 2 } });
});

test("loadBudget: the nested vision block merges per field over $15/$150, independent of the decision limits", () => {
  const dir = fresh();
  const load = (name: string, body: string) => {
    writeFileSync(join(dir, name), body);
    return loadBudget(join(dir, name)).gemini!;
  };
  // Overriding only the decision pool leaves vision at its own defaults.
  expect(load("a.json", '{"gemini":{"dailyUsd":8}}')).toEqual({ dailyUsd: 8, monthlyUsd: 50, vision: { dailyUsd: 15, monthlyUsd: 150 } });
  // Overriding only vision leaves the decision pool at $5/$50.
  expect(load("b.json", '{"gemini":{"vision":{"monthlyUsd":99}}}')).toEqual({ dailyUsd: 5, monthlyUsd: 50, vision: { dailyUsd: 15, monthlyUsd: 99 } });
  // Invalid vision fields fall back per field; zero is a real limit; a non-object block is ignored.
  expect(load("c.json", '{"gemini":{"vision":{"dailyUsd":-1,"monthlyUsd":"x"}}}').vision).toEqual({ dailyUsd: 15, monthlyUsd: 150 });
  expect(load("d.json", '{"gemini":{"vision":{"dailyUsd":0}}}').vision).toEqual({ dailyUsd: 0, monthlyUsd: 150 });
  expect(load("e.json", '{"gemini":{"vision":7}}').vision).toEqual({ dailyUsd: 15, monthlyUsd: 150 });
});

test("summarizeSpend with a pool: vision lines never count against decision and vice versa; a missing kind is decision", () => {
  const entries = [
    entry({ kind: "vision", usage: usage({ costUsd: 4 }) }),
    entry({ kind: "default", usage: usage({ costUsd: 1 }) }),
    entry({ kind: "", usage: usage({ costUsd: 2 }) }),
    entry({ kind: "vision", state: "failed", usage: usage({ costUsd: null }) }), // unknown: charged $0.25 to VISION only
  ].map((e) => ({ ...e, ts: NOW - H }));
  const budget = loadBudget(join(fresh(), "none.json"));
  const dec = summarizeSpend(entries, { now: NOW, adapter: "gemini", budget, pool: "decision" });
  const vis = summarizeSpend(entries, { now: NOW, adapter: "gemini", budget, pool: "vision" });
  expect(dec.last24h.costUsd).toBe(3);
  expect(dec.last24h.jobs).toBe(2);
  expect(dec.budget).toEqual({ dailyUsd: 5, monthlyUsd: 50 });
  expect(vis.last24h.costUsd).toBeCloseTo(4 + UNKNOWN_COST_CHARGE_USD);
  expect(vis.last24h.unknownCostJobs).toBe(1);
  expect(vis.budget).toEqual({ dailyUsd: 15, monthlyUsd: 150 });
  // No pool = the whole adapter, as before.
  expect(summarizeSpend(entries, { now: NOW, adapter: "gemini" }).last24h.jobs).toBe(4);
});

test("a ledger line whose usage has no `calls` (and no cost) is unknown and charged, not free", () => {
  const dir = fresh();
  const path = join(dir, "l.jsonl");
  const row = (usage: unknown) => `${JSON.stringify({ v: 1, ts: NOW - H, adapter: "gemini", usage })}\n`;
  writeFileSync(path, row({ model: "m" }) + row({ calls: 0 }) + row({ costUsd: 0.4 }));
  const s = summarizeSpend(readLedger({ path }), { now: NOW, adapter: "gemini" });
  expect(s.last24h.unknownCostJobs).toBe(1);
  expect(s.last24h.costUsd).toBeCloseTo(UNKNOWN_COST_CHARGE_USD + 0.4); // calls:0 is free; a known cost is kept
});

test("the 24h window is ts > now-24h exactly, and a future timestamp counts nowhere", () => {
  const DAY = 86_400_000;
  const s = summarizeSpend(
    [
      entry({ ts: NOW - DAY, usage: usage({ costUsd: 1 }) }), // exactly 24h old: out
      entry({ ts: NOW - DAY + 1, usage: usage({ costUsd: 2 }) }), // in
      entry({ ts: NOW + 1000, usage: usage({ costUsd: 4 }) }), // future: ignored
    ],
    { now: NOW, adapter: "gemini" },
  );
  expect(s.last24h.costUsd).toBe(2);
  expect(s.month.costUsd).toBeLessThanOrEqual(3);
  expect(s.month.jobs).toBeLessThanOrEqual(2);
});

test("ledgerSummary: a failed grok image or video drops the provider's text; grok's text kind is stored as is", () => {
  const text = "grok: HTTP 400: secret";
  for (const kind of ["image", "video"]) {
    const stored = ledgerSummary("grok", text, "failed", kind);
    expect(stored).toBe("grok: failed (the reason is only in the job result)");
    expect(ledgerSummary("grok", stored, "failed", kind)).toBe(stored);
    expect(ledgerSummary("grok", "grok: saved to /p", "done", kind)).toBe("grok: saved to /p");
  }
  expect(ledgerSummary("grok", text, "failed", "default")).toBe(text);
  expect(ledgerSummary("codex", text, "failed", "image")).toBe(text);
});

test("ledgerSummary: every adapter capped at 160; gemini keeps only status tokens", () => {
  expect(ledgerSummary("codex", "y".repeat(500))).toHaveLength(160);
  const done =
    'gemini: items=3 ok=2 failed=1 input_tokens=900 cost_usd=0.000090 stopped=budget failed_ids=a,b first_error=HTTP 400: secret prompt text (results: /tmp/r.json) answers={"a":{"q":0.9}}';
  const out = ledgerSummary("gemini", done);
  expect(out).toBe("gemini: items=3 ok=2 failed=1 input_tokens=900 cost_usd=0.000090 stopped=budget failed_ids=2");
  expect(out).not.toContain("secret");
  expect(out).not.toContain("answers");
  const failed = ledgerSummary("gemini", "gemini: exited with code 1: my private question quoted [items=1 ok=0 failed=1 cost_usd=0.000010 first_error=leaky] (results: /x)");
  expect(failed).toBe("gemini: exited with code 1 items=1 ok=0 failed=1 cost_usd=0.000010");
  expect(ledgerSummary("gemini", "gemini vision: saved fused understanding to /p (model=m frames=3 input_tokens=5 output_tokens=2 cost_usd=0.1)")).toBe(
    "gemini vision: model=m frames=3 input_tokens=5 output_tokens=2 cost_usd=0.1",
  );
});

test("appendLedger stores the sanitized gemini summary", () => {
  const path = join(fresh(), "l.jsonl");
  appendLedger(input({ summary: "gemini: items=1 ok=1 failed=0 answers={\"a\":1}" }), path);
  expect(readLedger({ path })[0]!.summary).toBe("gemini: items=1 ok=1 failed=0");
});

// ── usage marker ────────────────────────────────────────────────────────────

const M = "SDD_GEMINI_USAGE";
const line = (o: object): string => `${M}:${JSON.stringify(o)}`;

test("parseUsageMarker: the LAST marker wins", () => {
  const out = [line({ calls: 1, costUsd: 0.1 }), "noise", line({ model: "m", calls: 3, costUsd: 0.3, inputTokens: 5 })].join("\n");
  const u = parseUsageMarker(out, M)!;
  expect(u.calls).toBe(3);
  expect(u.costUsd).toBe(0.3);
  expect(u.model).toBe("m");
  expect(u.costIsEstimate).toBe(true);
});

test("parseUsageMarker: missing numbers are null, not 0; malformed or absent is null; never throws", () => {
  const u = parseUsageMarker(line({ calls: 2 }), M)!;
  expect(u.inputTokens).toBeNull();
  expect(u.outputTokens).toBeNull();
  expect(u.costUsd).toBeNull();
  expect(u.items).toBeNull();
  expect(parseUsageMarker(`${M}:{not json`, M)).toBeNull();
  expect(parseUsageMarker(`${M}:[1]`, M)).toBeNull();
  expect(parseUsageMarker(line({ model: "m" }), M)).toBeNull(); // no calls
  expect(parseUsageMarker("nothing here", M)).toBeNull();
  expect(parseUsageMarker(line({ calls: 1 }) + `\n${M}:{broken`, M)).toBeNull(); // last line is the verdict
  expect(parseUsageMarker(line({ calls: "x", costUsd: "1" }), M)).toBeNull();
});

// ── discovery ───────────────────────────────────────────────────────────────

test("discovery accepts parseUsage flat and per-capability, and skips a non-function parseUsage", () => {
  const dir = fresh();
  const base = `export const name = "NAME"; export function buildArgs(){return ["true"]}
export function injectContract(p){return p}
export function parseResult(){return {status:"done",summary:"",artifacts:[],raw:""}}\n`;
  writeFileSync(join(dir, "withusage.ts"), `${base.replace("NAME", "withusage")}export function parseUsage(){return null}\n`);
  writeFileSync(join(dir, "plain.ts"), base.replace("NAME", "plain"));
  writeFileSync(join(dir, "badusage.ts"), `${base.replace("NAME", "badusage")}export const parseUsage = 3;\n`);
  writeFileSync(
    join(dir, "multi.ts"),
    `export const name="multi"; const c = (u) => ({buildArgs(){return ["true"]}, injectContract(p){return p}, parseResult(){return {status:"done",summary:"",artifacts:[],raw:""}}, ...(u?{parseUsage(){return null}}:{})});
export const capabilities = { default: c(true), other: c(false) };\n`,
  );
  writeFileSync(
    join(dir, "multibad.ts"),
    `export const name="multibad"; export const capabilities = { default: {buildArgs(){return ["true"]}, injectContract(p){return p}, parseResult(){}, parseUsage: "no"} };\n`,
  );
  const found = Object.fromEntries(discoverAdapters(dir).map((a) => [a.name, a]));
  expect(Object.keys(found).sort()).toEqual(["multi", "plain", "withusage"]);
  expect(typeof found.withusage!.capabilities.default!.parseUsage).toBe("function");
  expect(found.plain!.capabilities.default!.parseUsage).toBeUndefined();
  expect(typeof found.multi!.capabilities.default!.parseUsage).toBe("function");
  expect(found.multi!.capabilities.other!.parseUsage).toBeUndefined();
});

// ── JobStore ────────────────────────────────────────────────────────────────

function store(sink: LedgerInput[], killGraceMs?: number): JobStore {
  const s = new JobStore({ logDir: fresh(), ledger: (e) => sink.push(e), killGraceMs });
  stores.push(s);
  return s;
}

const unit = (over: Partial<WorkUnit> & Pick<WorkUnit, "buildArgs">): WorkUnit => ({
  name: "gemini",
  kind: "vision",
  injectContract: (p) => p,
  parseResult: (stdout) => ({ status: "done", summary: stdout.trim(), artifacts: [], raw: stdout }),
  ...over,
});

test("JobStore: a signal-killed job still has parseUsage called and a ledger line, and stays failed", async () => {
  const sink: LedgerInput[] = [];
  const s = store(sink);
  let seen = "";
  const id = s.dispatch(
    unit({
      // prints the marker, then kills itself with SIGKILL (no handler can run)
      buildArgs: () => [BUN, "-e", `console.log(${JSON.stringify(line({ calls: 2, costUsd: 0.2 }))}); process.kill(process.pid, "SIGKILL")`],
      parseUsage: (stdout) => {
        seen = stdout;
        return parseUsageMarker(stdout, M);
      },
    }),
    "p",
  );
  await s.wait([id], 10_000);
  const job = s.get(id)!;
  expect(job.state).toBe("failed");
  expect(job.kind).toBe("vision");
  expect(job.finishedAt).toBeGreaterThan(0);
  expect(seen).toContain(M);
  expect(sink.length).toBe(1);
  expect(sink[0]!.state).toBe("failed");
  expect(sink[0]!.signal).toBe("SIGKILL");
  expect(sink[0]!.kind).toBe("vision");
  expect(sink[0]!.usage?.costUsd).toBe(0.2);
});

test("JobStore: ledger line on done, on parseResult throwing, and a throwing parseUsage means null usage", async () => {
  const sink: LedgerInput[] = [];
  const s = store(sink);
  const ok = s.dispatch(unit({ buildArgs: () => [BUN, "-e", "console.log('fine')"], parseUsage: () => usage() }), "p");
  const threw = s.dispatch(
    unit({
      buildArgs: () => [BUN, "-e", "console.log('x')"],
      parseResult: () => {
        throw new Error("boom");
      },
      parseUsage: () => usage({ costUsd: 0.9 }),
    }),
    "p",
  );
  const badUsage = s.dispatch(
    unit({
      buildArgs: () => [BUN, "-e", "console.log('x')"],
      parseUsage: () => {
        throw new Error("nope");
      },
    }),
    "p",
  );
  await s.wait([ok, threw, badUsage], 10_000);
  expect(s.get(ok)!.state).toBe("done");
  expect(s.get(threw)!.state).toBe("failed");
  expect(s.get(badUsage)!.state).toBe("done");
  const by = Object.fromEntries(sink.map((e) => [e.jobId, e]));
  expect(by[ok]!.state).toBe("done");
  expect(by[ok]!.usage?.costUsd).toBe(0.5);
  expect(by[threw]!.state).toBe("failed");
  expect(by[threw]!.usage?.costUsd).toBe(0.9);
  expect(by[badUsage]!.usage).toBeNull();
});

test("JobStore.cancel sends SIGTERM first so a script can flush its usage, then reports failed", async () => {
  const sink: LedgerInput[] = [];
  const s = store(sink, 5000);
  const script = `process.on("SIGTERM", () => { console.log(${JSON.stringify(line({ calls: 1, costUsd: 0.07 }))}); process.exit(143); });
console.log("ready"); setInterval(() => {}, 1000);`;
  const id = s.dispatch(
    unit({ buildArgs: () => [BUN, "-e", script], parseUsage: (o) => parseUsageMarker(o, M) }),
    "p",
  );
  const start = Date.now();
  while (!readFileSync(s.get(id)!.logPath, "utf8").includes("ready")) {
    if (Date.now() - start > 5000) throw new Error("child never became ready");
    await new Promise((r) => setTimeout(r, 20));
  }
  expect(await s.cancel(id)).toBe(true);
  expect(s.get(id)!.state).toBe("failed"); // a cancelled job is failed even though it exited 143 on its own
  expect(sink[0]!.usage?.costUsd).toBe(0.07);
});

test("JobStore.cancel escalates to SIGKILL after the grace when SIGTERM is ignored", async () => {
  const sink: LedgerInput[] = [];
  const s = store(sink, 150);
  const id = s.dispatch(
    unit({ buildArgs: () => [BUN, "-e", `process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000);`] }),
    "p",
  );
  const start = Date.now();
  while (!readFileSync(s.get(id)!.logPath, "utf8").includes("ready")) {
    if (Date.now() - start > 5000) throw new Error("child never became ready");
    await new Promise((r) => setTimeout(r, 20));
  }
  await s.cancel(id);
  expect(s.get(id)!.state).toBe("failed");
  expect(sink[0]!.signal).toBe("SIGKILL");
});

// ── usage tool ──────────────────────────────────────────────────────────────

function toolRuntime(adaptersDir: string, ledgerPath: string, budgetPath?: string) {
  const rt = createRuntime({ adaptersDir, ledgerPath, budgetPath: budgetPath ?? join(fresh(), "nobudget.json") });
  return { rt, tool: createUsageTool(rt) };
}

const PLAIN = (name: string): string => `
export const name = ${JSON.stringify(name)};
export function buildArgs() { return ["true"]; }
export function injectContract(p) { return p; }
export function parseResult() { return { status: "done", summary: "", artifacts: [], raw: "" }; }
`;

test("usage({adapter:'gemini'}) returns the spend report with the documented rendering", async () => {
  const dir = fresh();
  writeFileSync(join(dir, "gemini.ts"), PLAIN("gemini"));
  const ledger = join(fresh(), "l.jsonl");
  const now = Date.now();
  appendLedger(input({ ts: now - H, usage: usage({ costUsd: 0.42 }) }), ledger);
  appendLedger(input({ ts: now - 2 * H, state: "failed", usage: usage({ costUsd: null }) }), ledger);
  const { tool } = toolRuntime(dir, ledger);

  const r = await tool.handler({ adapter: "gemini" });
  expect(r.isError).toBeUndefined();
  const text = r.content[0]!.text;
  expect(text).toContain("gemini decision spend: $0.67 in 24h of $5.00 daily"); // $0.42 known + $0.25 charged for the unknown job
  expect(text).toContain("of $50.00");
  expect(text).toContain("gemini vision spend: $0.00 in 24h of $15.00 daily · $0.00 this month of $150.00 · 0 jobs");
  expect(text).toContain("2 jobs (1 failed)");
  expect(text).toContain("1 unknown-cost");
  expect(text).not.toContain("does not report account limits");
  const reports = r.structuredContent!.reports as { adapter: string; spend: Record<string, unknown> }[];
  const spend = reports[0]!.spend as { costUsd: number; unknownCostJobs: number; jobs: number; budget: { dailyUsd: number } };
  expect(reports[0]!.adapter).toBe("gemini");
  expect(spend.costUsd).toBeCloseTo(0.42 + UNKNOWN_COST_CHARGE_USD, 10);
  expect(spend.unknownCostJobs).toBe(1);
  expect(spend.jobs).toBe(2);
  expect(spend.budget.dailyUsd).toBe(5);
  expect(spend).toHaveProperty("last24h");
  expect(spend).toHaveProperty("month");
  const vision = (reports[0] as unknown as { vision: { costUsd: number; jobs: number; budget: { dailyUsd: number; monthlyUsd: number } } }).vision;
  expect(vision.jobs).toBe(0);
  expect(vision.costUsd).toBe(0);
  expect(vision.budget).toEqual({ dailyUsd: 15, monthlyUsd: 150 });
});

test("usage reports the two gemini pools separately, each against its own limits", async () => {
  const dir = fresh();
  writeFileSync(join(dir, "gemini.ts"), PLAIN("gemini"));
  const ledger = join(fresh(), "l.jsonl");
  const now = Date.now();
  appendLedger(input({ ts: now - H, kind: "vision", usage: usage({ costUsd: 7 }) }), ledger);
  appendLedger(input({ ts: now - H, kind: "default", usage: usage({ costUsd: 1.5 }) }), ledger);
  const budgetFile = join(fresh(), "b.json");
  writeFileSync(budgetFile, JSON.stringify({ gemini: { dailyUsd: 2, vision: { dailyUsd: 20 } } }));
  const { tool } = toolRuntime(dir, ledger, budgetFile);
  const r = await tool.handler({ adapter: "gemini" });
  const lines = r.content[0]!.text.split("\n");
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain("gemini decision spend: $1.50 in 24h of $2.00 daily");
  expect(lines[0]).toContain("1 jobs");
  expect(lines[1]).toContain("gemini vision spend: $7.00 in 24h of $20.00 daily");
  expect(lines[1]).toContain("of $150.00");
  const e = (r.structuredContent!.reports as { spend: { costUsd: number }; vision: { costUsd: number } }[])[0]!;
  expect(e.spend.costUsd).toBe(1.5); // flat fields stay the decision pool
  expect(e.vision.costUsd).toBe(7);
});

test("usage spend never renders an unknown cost as $0, and an empty ledger is a $0.00 known-nothing report", async () => {
  const dir = fresh();
  writeFileSync(join(dir, "gemini.ts"), PLAIN("gemini"));
  const ledger = join(fresh(), "l.jsonl");
  appendLedger(input({ usage: null, state: "failed" }), ledger);
  const { tool } = toolRuntime(dir, ledger);
  const text = (await tool.handler({ adapter: "gemini" })).content[0]!.text;
  expect(text).toContain("1 unknown-cost");
  expect(text).toContain("charged $0.25");
  expect(text).toContain("$0.25 in 24h");

  const empty = toolRuntime(dir, join(fresh(), "missing.jsonl"));
  expect((await empty.tool.handler({ adapter: "gemini" })).content[0]!.text).toContain("0 jobs");
});

test("usage with no adapter includes spend alongside the unsupported list; a plain adapter stays unsupported", async () => {
  const dir = fresh();
  writeFileSync(join(dir, "gemini.ts"), PLAIN("gemini"));
  writeFileSync(join(dir, "plain.ts"), PLAIN("plain"));
  const { tool } = toolRuntime(dir, join(fresh(), "l.jsonl"));
  const r = await tool.handler({});
  expect(r.content[0]!.text).toContain("gemini decision spend:");
  expect(r.content[0]!.text).toContain("gemini vision spend:");
  expect(r.content[0]!.text).toContain("no limits reporting: plain");
});

test("usage({recent}) returns the last N ledger rows newest first, optionally per adapter", async () => {
  const dir = fresh();
  writeFileSync(join(dir, "plain.ts"), PLAIN("plain"));
  const ledger = join(fresh(), "l.jsonl");
  for (let i = 0; i < 5; i++) appendLedger(input({ jobId: `j${i}`, ts: 1000 + i, summary: `s${i}` }), ledger);
  appendLedger(input({ jobId: "other", adapter: "codex", ts: 2000, usage: null }), ledger);
  const { tool } = toolRuntime(dir, ledger);

  const r = await tool.handler({ recent: 3 });
  const rows = r.structuredContent!.rows as { jobId: string; costUsd: number | null }[];
  expect(rows.map((x) => x.jobId)).toEqual(["other", "j4", "j3"]);
  expect(rows[0]!.costUsd).toBeNull();
  expect(r.content[0]!.text).toContain("cost unknown");

  const g = await tool.handler({ recent: 2, adapter: "gemini" });
  expect((g.structuredContent!.rows as unknown[]).length).toBe(2);
  expect((await tool.handler({ recent: 1, adapter: "nobody" })).content[0]!.text).toContain("no ledger rows");
});

test("usage({recent}) re-sanitizes old rows: a gemini row written with answers/errors never shows them", async () => {
  const dir = fresh();
  writeFileSync(join(dir, "plain.ts"), PLAIN("plain"));
  const ledger = join(fresh(), "l.jsonl");
  const old = { v: 1, ts: 1000, jobId: "old", adapter: "gemini", kind: "default", state: "done", durationMs: 1, usage: null,
    summary: 'gemini: items=1 ok=0 failed=1 first_error=HTTP 400: my secret question (results: /x) answers={"a":1}' };
  writeFileSync(ledger, `${JSON.stringify(old)}\n`);
  const { tool } = toolRuntime(dir, ledger);
  const r = await tool.handler({ recent: 1 });
  const text = r.content[0]!.text;
  expect(text).toContain("gemini: items=1 ok=0 failed=1");
  expect(text).not.toContain("secret");
  expect(JSON.stringify(r.structuredContent)).not.toContain("secret");
});

// ── wait results ────────────────────────────────────────────────────────────

test("wait includes results for terminal jobs (no raw) in structured content and text", async () => {
  const dir = fresh();
  writeFileSync(
    join(dir, "echo.ts"),
    `export const name = "echo";
export function buildArgs() { return [${JSON.stringify(BUN)}, "-e", "console.log('hello result')"]; }
export function injectContract(p) { return p; }
export function parseResult(o) { return { status: "done", summary: o.trim(), artifacts: ["/a.png"], raw: o }; }
`,
  );
  const rt = createRuntime({ adaptersDir: dir, jobStoreOptions: { logDir: fresh() } });
  stores.push(rt.jobStore);
  const adapter = discoverAdapters(dir)[0]!;
  const { resolveWorkUnit } = await import("../src/adapters/types.ts");
  const u = resolveWorkUnit(adapter) as WorkUnit;
  const id = rt.jobStore.dispatch(u, "p");
  const r = await createWaitTool(rt).handler({ jobIds: [id], timeoutMs: 10_000 });
  const results = r.structuredContent!.results as Record<string, unknown>[];
  expect(results).toMatchObject([
    { jobId: id, adapter: "echo", kind: "default", status: "done", summary: "hello result", artifacts: ["/a.png"] },
  ]);
  expect(typeof results[0]!.logPath).toBe("string");
  expect(results[0]).not.toHaveProperty("raw");
  expect(r.content[0]!.text).toContain("hello result");
  expect(r.content[0]!.text).toContain("echo/default");
});

// ── review fixes ────────────────────────────────────────────────────────────

test("readLedgerChecked: missing file is no error; an unreadable path reports the error", () => {
  const d = fresh();
  expect(readLedgerChecked({ path: join(d, "none.jsonl") })).toEqual({ entries: [], error: null });
  const r = readLedgerChecked({ path: d }); // a directory: EISDIR
  expect(r.entries).toEqual([]);
  expect(r.error).not.toBeNull();
});

test("a usage record with unknownCalls keeps its (already-charged) cost and counts as an unknown-cost job once", () => {
  const path = join(fresh(), "l.jsonl");
  appendLedger(input({ usage: usage({ costUsd: 0.35, unknownCalls: 1 }) }), path);
  const s = summarizeSpend(readLedger({ path }), { now: Date.now() + 1000, adapter: "gemini" });
  expect(s.last24h.costUsd).toBeCloseTo(0.35, 10); // not 0.60: the charge is not added twice
  expect(s.last24h.unknownCostJobs).toBe(1);
});

test("parseUsageMarker passes unknownCalls through only when positive", () => {
  const line = (u: object) => `SDD_X:${JSON.stringify({ calls: 1, costUsd: 0.5, ...u })}\n`;
  expect(parseUsageMarker(line({ unknownCalls: 2 }), "SDD_X")?.unknownCalls).toBe(2);
  expect(parseUsageMarker(line({ unknownCalls: 0 }), "SDD_X")).not.toHaveProperty("unknownCalls");
  expect(parseUsageMarker(line({}), "SDD_X")).not.toHaveProperty("unknownCalls");
});

test("usage tool reports spend and history as UNAVAILABLE (not $0) when the ledger cannot be read", async () => {
  const d = fresh();
  writeFileSync(join(d, "gemini.ts"), PLAIN("gemini"));
  const { tool } = toolRuntime(d, fresh()); // ledger path is a directory
  const spend = await tool.handler({ adapter: "gemini" });
  expect(spend.content[0]!.text).toContain("UNAVAILABLE");
  expect(spend.content[0]!.text).not.toContain("$0.00 in 24h");
  const recent = await tool.handler({ recent: 5 });
  expect(recent.isError).toBe(true);
  expect(recent.content[0]!.text).toContain("job history unavailable");
});

test("strict admission distinguishes missing, dangling and corrupt ledgers from reports", () => {
  const path = join(fresh(), "ledger");
  expect(readLedgerStrict({ path })).toEqual({ entries: [], error: null });
  symlinkSync(path + ".missing", path);
  expect(readLedgerStrict({ path }).error).toBeTruthy();
  expect(appendLedger(input(), path)).toBe(true);
  appendFileSync(path, "{torn\n");
  expect(readLedgerStrict({ path }).error).toBeTruthy();
  expect(readLedger({ path })).toHaveLength(1);
  expect(appendLedger(input(), fresh())).toBe(false);
  expect(readLedgerStrict({ path: fresh() }).error).toBeTruthy();
  for (const invalid of ["{}", "null", '{"adapter":"fixture","ts":1,"usage":{"costUsd":-1}}']) {
    writeFileSync(path, invalid);
    expect(readLedgerStrict({ path }).error).toBeTruthy();
  }
  const parent = join(fresh(), "missing-parent");
  symlinkSync(parent + ".missing", parent);
  expect(readLedgerStrict({ path: join(parent, "ledger") }).error).toBeTruthy();
});

test("paid null usage costs use the greater of the estimate and flat charge, except zero calls", async () => {
  const dir = fresh();
  const path = join(dir, "ledger");
  const budgetPath = join(dir, "budget");
  writeFileSync(budgetPath, JSON.stringify({ paid: { dailyUsd: 3, monthlyUsd: 5 } }));
  const store = createRuntime({ ledgerPath: path, budgetPath, jobStoreOptions: { logDir: dir } }).jobStore;
  stores.push(store);
  const unit: WorkUnit = {
    name: "paid",
    buildArgs: () => [BUN, "-e", ""],
    injectContract: (prompt) => prompt,
    parseResult: (raw) => ({ status: "done", summary: "ok", artifacts: [], raw }),
  };
  for (const costUsd of [0.1, 0.8, 1]) {
    const id = store.dispatch({
      ...unit,
      estimateCost: () => ({ costUsd }),
      parseUsage: () => usage({ costUsd: null, calls: costUsd === 1 ? 0 : 1 }),
    }, "test");
    await store.wait([id], 5000);
  }
  expect(readLedgerStrict({ path }).entries.map(e => e.usage?.costUsd)).toEqual([UNKNOWN_COST_CHARGE_USD, 0.8, null]);
});

test("WAL ledger imports existing lines once, indexes the append and preserves the original export bytes", async () => {
  const { Database } = await import("bun:sqlite");
  const dir = fresh();
  const path = join(dir, "ledger.jsonl");
  const legacy = JSON.stringify(entry({ ts: 100, jobId: "legacy" })) + "\n";
  writeFileSync(path, legacy);
  expect(readLedgerStrict({ path }).entries).toHaveLength(1);
  expect(appendLedger(input({ ts: 200, jobId: "new" }), path)).toBe(true);
  const exported = readFileSync(path, "utf8");
  expect(exported.startsWith(legacy)).toBe(true);
  expect(JSON.parse(exported.slice(legacy.length))).toMatchObject({ v: 1, ts: 200, jobId: "new" });
  expect(readLedger({ path, since: 101, adapter: "gemini" }).map(e => e.jobId)).toEqual(["new"]);
  const db = new Database(join(dir, "sdd.db"), { readonly: true });
  try {
    expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.query("SELECT ts,adapter FROM ledger ORDER BY ts").all()).toEqual([
      { ts: 100, adapter: "gemini" }, { ts: 200, adapter: "gemini" },
    ]);
  } finally {
    db.close();
  }
});
