import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadJobHistory } from "../src/lib/job-history.ts";
import { JobStore } from "../src/lib/jobs.ts";
import type { UsageRecord } from "../src/types.ts";

const usage: UsageRecord = {
  model: "fixture", calls: 1, items: null, ok: null, failed: null,
  inputTokens: 3, outputTokens: 1, costUsd: 0.04, costIsEstimate: true,
};

for (const scenario of ["valid", "missing", "empty", "tampered", "partial", "extra", "deleted", "symlink", "miss"]) {
  test(`replay verification and settled usage — ${scenario}`, async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "replay-")));
    const recorded: Array<UsageRecord | null> = [];
    const historyPath = join(dir, "jobs.jsonl");
    const store = new JobStore({ logDir: dir, historyPath, ledger(entry) { recorded.push(entry.usage); } });
    try {
      const path = join(dir, "artifact");
      const contents = "original".repeat(10_000);
      const digest = "sha256:" + createHash("sha256").update(contents).digest("hex");
      if (scenario === "symlink") {
        writeFileSync(join(dir, "target"), contents);
        symlinkSync(join(dir, "target"), path);
      } else if (scenario !== "deleted") {
        writeFileSync(path, scenario === "tampered" ? "changed" : contents);
      }
      const artifacts = scenario === "empty" ? [] : [path];
      if (scenario === "partial") artifacts.push(join(dir, "other"));
      const artifactDigests: Record<string, string> = scenario === "empty" ? {} : { [path]: digest };
      if (scenario === "extra") artifactDigests[join(dir, "extra")] = digest;
      const id = store.dispatch({
        name: "fixture", injectContract: p => p, buildArgs: () => [process.execPath, "-e", "console.log('fixture')"],
        parseResult: () => ({
          status: "done", summary: "ok", raw: "", artifacts, cacheHit: scenario !== "miss",
          ...(scenario !== "missing" ? { artifactDigests } : {}),
        }),
        parseUsage: () => usage,
      }, "prompt");
      await store.wait([id]);
      const job = store.get(id);
      if (scenario === "valid" || scenario === "miss") {
        expect(job?.state).toBe("done");
        expect(job?.result).toMatchObject({ cacheHit: scenario === "valid", artifactDigests });
      } else {
        expect(job?.state).toBe("failed");
        expect(job?.result?.cacheHit).not.toBe(true);
        expect(job?.result?.errorCode).toBe("contract_missing");
      }
      expect(recorded).toEqual([usage]);
      expect(job?.usage).toEqual(usage);
      const [saved] = loadJobHistory(historyPath);
      expect(saved?.usage).toEqual(usage);
      if (scenario === "valid") expect(saved?.result).toMatchObject({ cacheHit: true, artifactDigests });
    } finally {
      await store.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
