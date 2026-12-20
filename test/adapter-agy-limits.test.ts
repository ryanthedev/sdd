/**
 * agy account-limits capability — pure-function tests for `readLimits` and
 * `parseLimits`. No spawn, no real `agy`.
 *
 * Fixtures are verbatim captures of `agy usage` from agy 1.6.1 (2026-12-19):
 *   - `agy-usage-1.6.1-piped.stdout`: stdout over a pipe, which is how
 *     `runCliStdout` runs the probe (tab-separated, ISO-8601 UTC resets).
 *   - `agy-usage-1.6.1-tty.stdout`: stdout on a terminal (`\r` spinner
 *     frames, `ESC[K`, a `Quota:` header, space-padded columns, local-time
 *     resets such as `2026-12-26 18:44 CST`).
 * Both were captured minutes apart from the same account: the reset instants
 * agree to the minute, which pins CST as UTC-6.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { discoverAdapters } from "../src/adapters/discover.ts";
import * as agy from "../src/adapters/agy.ts";

const fixture = (f: string): string => readFileSync(join(import.meta.dir, "fixtures", "agy", f), "utf8");
const PIPED = fixture("agy-usage-1.6.1-piped.stdout");
const TTY = fixture("agy-usage-1.6.1-tty.stdout");

const EMPTY = {
  plan: null,
  windows: [],
  credits: null,
  limitReached: null,
  individualLimit: null,
  spendControlReached: null,
  resetCredits: null,
};

test("readLimits declares the verified cli-stdout probe", () => {
  expect(agy.readLimits).toEqual({ transport: "cli-stdout", binary: "agy", args: ["usage"] });
});

test("discovery threads readLimits/parseLimits onto the agy adapter", () => {
  const found = discoverAdapters(join(import.meta.dir, "..", "src", "adapters")).find((a) => a.name === "agy");
  expect(found?.readLimits).toEqual(agy.readLimits);
  expect(typeof found?.parseLimits).toBe("function");
});

test("parseLimits maps the real piped capture (tabs, ISO-8601 UTC)", () => {
  expect(PIPED).toContain("\t");
  expect(agy.parseLimits(PIPED)).toEqual({
    ...EMPTY,
    windows: [
      { name: "gemini-weekly", usedPercent: 4, windowMinutes: 10080, resetsAt: Date.UTC(2026, 11, 27, 0, 44, 47) / 1000 },
      { name: "gemini-5h", usedPercent: 8, windowMinutes: 300, resetsAt: Date.UTC(2026, 11, 20, 9, 26, 7) / 1000 },
      { name: "third-party-weekly", usedPercent: 0, windowMinutes: 10080, resetsAt: null },
      { name: "third-party-5h", usedPercent: 0, windowMinutes: 300, resetsAt: null },
    ],
  });
});

test("parseLimits maps the real TTY capture (spinner \\r frames, ANSI, padded columns, CST)", () => {
  expect(TTY).toContain("\r");
  expect(TTY).toContain("\u001b[K");
  expect(agy.parseLimits(TTY)).toEqual({
    ...EMPTY,
    windows: [
      { name: "gemini-weekly", usedPercent: 5, windowMinutes: 10080, resetsAt: Date.UTC(2026, 11, 27, 0, 44) / 1000 },
      { name: "gemini-5h", usedPercent: 7, windowMinutes: 300, resetsAt: Date.UTC(2026, 11, 20, 9, 26) / 1000 },
      { name: "third-party-weekly", usedPercent: 0, windowMinutes: 10080, resetsAt: null },
      { name: "third-party-5h", usedPercent: 0, windowMinutes: 300, resetsAt: null },
    ],
  });
});

test("piped and TTY resets for the same window agree to the minute", () => {
  const piped = agy.parseLimits(PIPED).windows;
  const tty = agy.parseLimits(TTY).windows;
  for (const n of ["gemini-weekly", "gemini-5h"]) {
    const a = piped.find((w) => w.name === n)?.resetsAt ?? 0;
    const b = tty.find((w) => w.name === n)?.resetsAt ?? 0;
    expect(Math.abs(a - b)).toBeLessThan(60);
  }
});

test("parseLimits handles the charter's quoted rows", () => {
  const raw = [
    "Gemini Models  Weekly Limit Remaining  96%  2026-12-26 18:44 CST",
    "Gemini Models  Five Hour Limit Remaining  95%  2026-12-20 03:26 CST",
    "Claude and GPT models  Weekly Limit Remaining  100%",
    "Claude and GPT models  Five Hour Limit Remaining  100%",
  ].join("\n");
  const s = agy.parseLimits(raw);
  expect(s.windows).toEqual([
    { name: "gemini-weekly", usedPercent: 4, windowMinutes: 10080, resetsAt: Date.UTC(2026, 11, 27, 0, 44) / 1000 },
    { name: "gemini-5h", usedPercent: 5, windowMinutes: 300, resetsAt: Date.UTC(2026, 11, 20, 9, 26) / 1000 },
    { name: "third-party-weekly", usedPercent: 0, windowMinutes: 10080, resetsAt: null },
    { name: "third-party-5h", usedPercent: 0, windowMinutes: 300, resetsAt: null },
  ]);
  expect(s.limitReached).toBeNull();
});

test("parseLimits handles CRLF line endings", () => {
  expect(agy.parseLimits(PIPED.replace(/\n/g, "\r\n")).windows).toEqual(agy.parseLimits(PIPED).windows);
});

test("an exhausted window (0% remaining) reports 100% used and sets limitReached", () => {
  const s = agy.parseLimits("Claude and GPT models\tFive Hour Limit Remaining\t0%\t2026-12-20T09:26:07Z\n");
  expect(s.windows).toEqual([
    { name: "third-party-5h", usedPercent: 100, windowMinutes: 300, resetsAt: Date.UTC(2026, 11, 20, 9, 26, 7) / 1000 },
  ]);
  expect(s.limitReached).toBe("third-party-5h");
});

test("fractional remaining percentages invert cleanly", () => {
  const s = agy.parseLimits("Gemini Models\tWeekly Limit Remaining\t87.5%\t\n");
  expect(s.windows[0]?.usedPercent).toBe(12.5);
});

test("non-string, empty and unrecognized input degrade to no windows and never throw", () => {
  for (const raw of [undefined, null, 42, {}, [], "", "   ", "Fetching usage...", "error: not signed in\n"]) {
    expect(agy.parseLimits(raw)).toEqual(EMPTY);
  }
});

test("rows with a missing, malformed or out-of-range percent are dropped, never read as 0% used", () => {
  const raw = [
    "Gemini Models\tWeekly Limit Remaining\t\t2026-12-27T00:44:47Z",
    "Gemini Models\tFive Hour Limit Remaining\t?%\t",
    "Claude and GPT models\tWeekly Limit Remaining\t140%\t",
    "Claude and GPT models\tFive Hour Limit Remaining\t-5%\t",
  ].join("\n");
  expect(agy.parseLimits(raw).windows).toEqual([]);
});

test("unknown pools or periods are skipped; known rows in the same output still parse", () => {
  const raw = [
    "Some New Pool\tWeekly Limit Remaining\t50%\t",
    "Gemini Models\tMonthly Limit Remaining\t50%\t",
    "Gemini Models\tWeekly Limit Remaining\t60%\t",
  ].join("\n");
  expect(agy.parseLimits(raw).windows).toEqual([
    { name: "gemini-weekly", usedPercent: 40, windowMinutes: 10080, resetsAt: null },
  ]);
});

test("a partial (truncated) capture keeps the rows it has", () => {
  const cut = PIPED.slice(0, PIPED.indexOf("Claude"));
  expect(agy.parseLimits(cut).windows.map((w) => w.name)).toEqual(["gemini-weekly", "gemini-5h"]);
});

test("a duplicated row keeps the first occurrence", () => {
  const raw = "Gemini Models\tWeekly Limit Remaining\t90%\t\nGemini Models\tWeekly Limit Remaining\t10%\t\n";
  expect(agy.parseLimits(raw).windows).toEqual([
    { name: "gemini-weekly", usedPercent: 10, windowMinutes: 10080, resetsAt: null },
  ]);
});

test("an unparseable reset cell leaves resetsAt null but keeps the window", () => {
  for (const cell of ["soon", "2026-12-26 18:44 XYZT", "2026-02-31 10:00 UTC", "2026-13-01T00:00:00Z", "2026-12-26 25:00 UTC"]) {
    const s = agy.parseLimits(`Gemini Models\tWeekly Limit Remaining\t50%\t${cell}\n`);
    expect(s.windows).toEqual([{ name: "gemini-weekly", usedPercent: 50, windowMinutes: 10080, resetsAt: null }]);
  }
});

test("parseAgyResetEpoch: ISO, numeric offsets and fixed US abbreviations", () => {
  const at = Date.UTC(2026, 11, 27, 0, 44) / 1000;
  expect(agy.parseAgyResetEpoch("2026-12-27T00:44:00Z")).toBe(at);
  expect(agy.parseAgyResetEpoch("2026-12-27T00:44:00.123Z")).toBe(at);
  expect(agy.parseAgyResetEpoch("2026-12-26T18:44:00-06:00")).toBe(at);
  expect(agy.parseAgyResetEpoch("2026-12-27 08:44 +0800")).toBe(at);
  expect(agy.parseAgyResetEpoch("2026-12-26 18:44 CST")).toBe(at);
  expect(agy.parseAgyResetEpoch("2026-12-26 19:44 EST")).toBe(at);
  expect(agy.parseAgyResetEpoch("2026-12-26 16:44 PST")).toBe(at);
  expect(agy.parseAgyResetEpoch("2026-12-27 00:44 UTC")).toBe(at);
  expect(agy.parseAgyResetEpoch(undefined)).toBeNull();
  expect(agy.parseAgyResetEpoch("")).toBeNull();
  expect(agy.parseAgyResetEpoch("2026-12-27")).toBeNull();
});

test("parseLimits does not depend on the machine's local timezone", () => {
  const original = process.env.TZ;
  try {
    const results = ["UTC", "Asia/Tokyo", "America/Los_Angeles"].map((tz) => {
      process.env.TZ = tz;
      return agy.parseLimits(TTY);
    });
    expect(results[1]).toEqual(results[0]!);
    expect(results[2]).toEqual(results[0]!);
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});
