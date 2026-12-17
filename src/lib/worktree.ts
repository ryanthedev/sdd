/**
 * Managed git worktree isolation for parallel writable dispatches.
 *
 * When a caller passes `isolation: "worktree"`, JobStore creates a disposable
 * detached worktree at HEAD under tmpdir, runs the harness inside it, and on
 * settle captures any modifications (including newly created untracked files)
 * into a unified diff patch file attached to `job.result.artifacts`, then
 * removes the worktree cleanly.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { log } from "./log.ts";

export interface ManagedWorktree {
  repoRoot: string;
  wtDir: string;
}

/** Create a detached git worktree at HEAD for `repoCwd`. Throws if not a git repo. */
export function createManagedWorktree(repoCwd: string, jobId: string): ManagedWorktree {
  const top = spawnSync("git", ["-C", repoCwd, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (top.status !== 0 || !top.stdout.trim()) {
    const detail = (top.stderr || "").trim();
    throw new Error(`isolation "worktree" requires a git repository (${repoCwd})${detail ? `: ${detail}` : ""}`);
  }
  const repoRoot = top.stdout.trim();
  const safeId = jobId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "job";
  const wtDir = mkdtempSync(join(tmpdir(), `sdd-wt-${safeId}-`));

  const add = spawnSync("git", ["-C", repoRoot, "worktree", "add", "--detach", wtDir, "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (add.status !== 0) {
    rmSync(wtDir, { recursive: true, force: true });
    throw new Error(`git worktree add failed: ${(add.stderr || add.stdout || "").trim()}`);
  }
  return { repoRoot, wtDir };
}

/**
 * Capture all changes (modified + newly created files) from `wt.wtDir` into
 * `patchPath` (if non-empty) and remove the disposable worktree. Never throws.
 */
export function captureAndRemoveWorktree(wt: ManagedWorktree, patchPath: string): string | undefined {
  let savedPatch: string | undefined;
  try {
    // Mark untracked files with intent-to-add so `git diff HEAD` includes them.
    spawnSync("git", ["-C", wt.wtDir, "add", "-N", "."], { stdio: "ignore" });
    const diff = spawnSync("git", ["-C", wt.wtDir, "diff", "HEAD"], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (diff.status === 0 && diff.stdout.trim().length > 0) {
      writeFileSync(patchPath, diff.stdout, { mode: 0o600 });
      savedPatch = patchPath;
    }
  } catch (e) {
    log(`worktree capture failed for ${wt.wtDir}: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    try {
      spawnSync("git", ["-C", wt.repoRoot, "worktree", "remove", "--force", wt.wtDir], { stdio: "ignore" });
    } catch {
      /* ignore */
    }
    try {
      rmSync(wt.wtDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  return savedPatch;
}
