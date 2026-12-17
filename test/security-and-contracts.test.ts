/**
 * Regression tests for Phase A security barricades, image artifact validation,
 * review stderr surfacing, and codex multi-bucket spend-control parsing.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseLimits as codexParseLimits } from "../src/adapters/codex.ts";
import { markerFor, parseImageResult, resolveImageOutputPath } from "../src/lib/image-contract.ts";
import { resolveContainedPath, resolveOptionalAddDir } from "../src/lib/path-barricade.ts";
import { parseReviewResult } from "../src/lib/review-contract.ts";

const tmpDirs: string[] = [];
function freshDir(prefix = "sdd-sec-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("path barricade rejects symlink escapes out of cwd (including dangling symlinks)", () => {
  const cwd = freshDir("sdd-cwd-");
  const outside = freshDir("sdd-outside-");
  const link = join(cwd, "escape-link");
  symlinkSync(outside, link);

  expect(() => resolveOptionalAddDir("test", { cwd, addDir: "escape-link" })).toThrow(/escapes/i);
  expect(() => resolveImageOutputPath("test", { cwd, outputPath: "escape-link/out.png" })).toThrow(/escapes/i);

  // Dangling symlink to a not-yet-existing file outside cwd
  const dangling = join(cwd, "dangling.png");
  symlinkSync(join(outside, "future.png"), dangling);
  expect(() => resolveImageOutputPath("test", { cwd, outputPath: "dangling.png" })).toThrow(/escapes/i);
});

test("image marker regex has no catastrophic backtracking on repeated hyphens", () => {
  const re = markerFor("IMAGE_SAVED");
  const t0 = performance.now();
  const res = parseImageResult("codex", re, `${"-".repeat(64)}\nno marker here`, 0);
  expect(performance.now() - t0).toBeLessThan(50);
  expect(res.status).toBe("failed");
});

test("parseReviewResult redacts secrets in stderr tail on non-zero exit", () => {
  const res = parseReviewResult("claude", "", 1, "Authorization: Bearer sk-ant-secret1234567890 failed\n");
  expect(res.status).toBe("failed");
  expect(res.summary).not.toContain("sk-ant-secret1234567890");
  expect(res.summary).toContain("[REDACTED]");
});

test("path barricade rejects leading-dash, control chars, and sensitive credential dirs", () => {
  const cwd = freshDir();
  expect(() => resolveContainedPath("test", "--flag", cwd, "opts.addDir")).toThrow(/option-injection/i);
  expect(() => resolveContainedPath("test", "a\nb", cwd, "opts.addDir")).toThrow(/control characters/i);
  expect(() => resolveContainedPath("test", join(homedir(), ".ssh", "id_rsa"), cwd, "opts.addDir")).toThrow(
    /protected credential/i,
  );
  expect(() => resolveContainedPath("test", join(homedir(), ".config", "sdd", ".env"), cwd, "opts.addDir")).toThrow(
    /protected credential/i,
  );
});

test("parseImageResult rejects non-PNG files, spoofed paths, and stale pre-existing PNGs", () => {
  const dir = freshDir();
  const requested = join(dir, "out.png");
  const other = join(dir, "other.png");
  const re = markerFor("IMAGE_SAVED");

  // 1. Non-PNG file (e.g. /etc/hosts or plain text)
  writeFileSync(requested, "not a png file");
  const nonPng = parseImageResult("codex", re, `IMAGE_SAVED: ${requested}\n`, 0);
  expect(nonPng.status).toBe("failed");
  expect(nonPng.summary).toContain("not a valid PNG");

  // 2. Spoofed path mismatch against ctx.opts.outputPath
  writeFileSync(other, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
  const mismatch = parseImageResult("codex", re, `IMAGE_SAVED: ${other}\n`, 0, "", {
    cwd: dir,
    opts: { cwd: dir, outputPath: requested },
    startedAtMs: Date.now() - 100,
  });
  expect(mismatch.status).toBe("failed");
  expect(mismatch.summary).toContain("does not match requested outputPath");

  // 3. Stale file predating the job
  writeFileSync(requested, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
  const oldTime = new Date(Date.now() - 60_000);
  utimesSync(requested, oldTime, oldTime);
  const stale = parseImageResult("codex", re, `IMAGE_SAVED: ${requested}\n`, 0, "", {
    cwd: dir,
    opts: { cwd: dir, outputPath: requested },
    startedAtMs: Date.now(),
  });
  expect(stale.status).toBe("failed");
  expect(stale.summary).toContain("stale file");

  // 4. Non-zero exit surfaces stderr instead of missing-marker
  const errRes = parseImageResult("codex", re, "", 1, "401 Unauthorized: invalid API key\n");
  expect(errRes.status).toBe("failed");
  expect(errRes.summary).toContain("exited with code 1");
  expect(errRes.summary).toContain("401 Unauthorized");
});

test("parseReviewResult surfaces stderr tail on non-zero exit", () => {
  const res = parseReviewResult("claude", "", 1, "Error: MISTRAL_API_KEY not set\n");
  expect(res.status).toBe("failed");
  expect(res.summary).toContain("claude exited 1");
  expect(res.summary).toContain("MISTRAL_API_KEY not set");
  expect(res.raw).toBe("");
});

test("codex parseLimits does not let false in bucket 0 mask true in bucket 1 for spendControlReached", () => {
  const snap = codexParseLimits({
    rateLimitsByLimitId: {
      bucketA: { spendControlReached: false, primary: { usedPercent: 10 } },
      bucketB: { spendControlReached: true, primary: { usedPercent: 20 } },
    },
  });
  expect(snap.spendControlReached).toBe(true);
});
