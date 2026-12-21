import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workflowStartRequestSchema } from "../src/daemon/http-api.ts";
import { interpolateTemplate, resolveArtifactPath } from "../src/daemon/run-workflow.ts";

test("workflow HTTP schema retains dispatch controls and rejects invalid overrides", () => {
  const step = { kind: "dispatch" as const, key: "make", prompt: "draw", maxCostUsd: 1, allowMetered: true, idempotencyKey: "job" };
  expect(workflowStartRequestSchema.parse({ steps: [step] }).steps).toEqual([step]);
  for (const bad of [{ maxCostUsd: 0 }, { allowMetered: "yes" }, { idempotencyKey: " " }]) {
    expect(workflowStartRequestSchema.safeParse({ steps: [{ ...step, ...bad }] }).success).toBe(false);
  }
});

test("only whole references to completed, contained regular artifacts resolve", () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "safe-artifacts-")));
  try {
    const file = join(cwd, "image.png");
    writeFileSync(file, "image");
    symlinkSync("/etc/hosts", join(cwd, "escape"));
    const ref = "{{steps.make.artifacts[0]}}";
    const resolve = (value: string, path = file) => resolveArtifactPath(value, cwd, {
      make: { status: "done", summary: file, dispatch: { status: "done", artifacts: [path] } },
    });
    expect(resolve(ref)).toBe(file);
    for (const bad of ["{{steps.make.summary}}", "{{signals.path}}", ref + "/../other", "{{steps.none.artifacts[0]}}", "{{steps.make.artifacts[2]}}"]) {
      expect(() => resolve(bad)).toThrow();
    }
    for (const bad of [cwd, "/etc/hosts", join(cwd, "missing"), join(cwd, "escape")]) {
      expect(() => resolve(ref, bad)).toThrow();
    }
  } finally {
    rmSync(cwd, { recursive: true });
  }
});

test("relative artifacts stay bound to the producer cwd and any recorded digest", () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "artifact-root-")));
  const producer = mkdtempSync(join(cwd, "producer-"));
  try {
    const path = join(producer, "output.png");
    writeFileSync(path, "original");
    writeFileSync(join(cwd, "output.png"), "unrelated");
    const dispatch = { status: "done" as const, artifacts: ["output.png"],
      artifactDigests: { [path]: "sha256:" + new Bun.CryptoHasher("sha256").update("original").digest("hex") } };
    const make = { status: "done" as const, summary: "", cwd: producer, dispatch };
    const resolve = () => resolveArtifactPath("{{steps.make.artifacts.0}}", cwd, { make });
    expect(resolve()).toBe(path);
    writeFileSync(path, "modified");
    expect(resolve).toThrow(/digest/);
  } finally {
    rmSync(cwd, { recursive: true });
  }
});

test("a summary cannot expand a signal reference in a second pass", () => {
  expect(interpolateTemplate("{{steps.a.summary}}", {
    steps: { a: { summary: "{{signals.secret}}" } }, signals: { secret: "private" },
  })).toBe("{{signals.secret}}");
});
