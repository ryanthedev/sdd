import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as codex from "../src/adapters/codex.ts";
import { resolveWorkUnit } from "../src/adapters/types.ts";
import { execHarness } from "../src/exec/index.ts";
import { formatDenialSummary } from "../src/lib/denial.ts";
import { classifyFailure } from "../src/lib/error-classify.ts";
import { JobStore } from "../src/lib/jobs.ts";

const denial = "writing is blocked by read-only sandbox; rejected by user approval settings";

test("Codex failures recognize native diagnostics only, preserving quota and rate limits", () => {
  const ctx = { cwd: "/repo", opts: { addDir: "/extra", images: ["/media/pic.png"] }, startedAtMs: Date.now() };
  const expected = formatDenialSummary("codex", "unknown", ctx);
  const error = JSON.stringify({ type: "turn.failed", error: { message: denial + " private content" } });
  const quote = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: denial } });
  for (const parse of [codex.parseResult, codex.capabilities.image!.parseResult]) {
    for (const code of [0, 1]) {
      expect(parse("", denial + " private content", code, ctx).summary).toBe(expected);
      expect(parse(error, "private stderr", code, ctx).summary).toBe(expected);
      expect(parse(quote, "", code, ctx).summary).not.toContain("permission denied");
    }
    for (const [message, classification] of [["quota exhausted", "quota"], ["429 rate limit", "rate_limit"]] as const) {
      const result = parse("", `${message}\n${denial}`, 1, ctx);
      expect(classifyFailure(result.summary)).toBe(classification);
      expect(result.summary).not.toContain("permission denied");
    }
  }
});

test("Codex jobs spawn once, respect native denials and save an image when permitted", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sdd-codex-permissions-"));
  const store = new JobStore({ logDir: join(cwd, "logs") });
  const outputPath = join(cwd, "out.png");
  const config = join(cwd, "config.toml");
  const count = join(cwd, "spawns");
  const oldPath = process.env.PATH;
  const oldHome = process.env.CODEX_HOME;
  try {
    writeFileSync(join(cwd, "codex"), `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
appendFileSync("spawns", "x");
const prompt = process.argv.at(-1);
if (readFileSync(process.env.CODEX_HOME + "/config.toml", "utf8").includes("read-only")) {
  console.error(prompt, "private file content");
  if (prompt.includes("exec probe")) console.log(JSON.stringify({ type: "error", message: "${denial}" }));
  else console.error("${denial}");
  process.exit(1);
}
if (!prompt.includes("CODEX_IMAGE_SAVED")) process.exit(2);
const path = prompt.split("Absolute save path (use exactly this, save nowhere else): ")[1];
writeFileSync(path, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "CODEX_IMAGE_SAVED: " + path } }));
`, { mode: 0o755 });
    process.env.PATH = `${cwd}:${oldPath}`;
    process.env.CODEX_HOME = cwd;
    const expected = formatDenialSummary("codex", "unknown", { cwd, opts: {}, startedAtMs: Date.now() });
    writeFileSync(config, 'sandbox_mode = "read-only"');
    async function dispatch(kind: string) {
      const unit = resolveWorkUnit(codex, kind);
      if ("error" in unit) throw new Error(unit.error);
      const id = store.dispatch(unit, "private prompt", { cwd, ...(kind === "image" ? { outputPath } : {}) });
      await store.wait([id], 3000);
      return store.get(id);
    }
    for (const kind of ["default", "image"]) {
      writeFileSync(count, "");
      const job = await dispatch(kind);
      expect(job?.state).toBe("failed");
      expect(job?.result?.summary).toBe(expected);
      expect(readFileSync(count, "utf8")).toBe("x");
      expect(existsSync(outputPath)).toBe(false);
    }
    writeFileSync(count, "");
    const result = await execHarness({ harness: "codex", prompt: "exec probe", cwd });
    expect(result.status).toBe("failed");
    expect(result.summary).toBe(expected);
    expect(readFileSync(count, "utf8")).toBe("x");

    writeFileSync(config, 'sandbox_mode = "workspace-write"');
    const image = await dispatch("image");
    expect(image?.state).toBe("done");
    expect(image?.result?.artifacts).toEqual([outputPath]);
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    if (oldHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldHome;
    await store.shutdown();
    rmSync(cwd, { recursive: true, force: true });
  }
});
