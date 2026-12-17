/**
 * Managed git worktree isolation for parallel writable dispatches.
 *
 * When a caller passes `isolation: "worktree"`, JobStore creates a disposable
 * detached worktree at `baseHead` under tmpdir (preserving any subdirectory
 * `cwd` relative to repo root), runs the harness inside it, and on settle
 * captures ALL changes since `baseHead` (including commits made by the worker,
 * uncommitted edits, newly created untracked files, and binary files) into a
 * unified `--binary` patch file attached to `job.result.artifacts`.
 *
 * Safety invariant: if diff capture or patch write fails for ANY reason, the
 * worktree is PRESERVED on disk and `{ ok: false, error, preservedDir }` is
 * returned so successful worker output is never silently destroyed.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { log } from "./log.ts";
import { realpathOrNearest } from "./path-barricade.ts";

const GIT_TIMEOUT_MS = 30_000;
const MAX_PATCH_BYTES = 64 * 1024 * 1024;

export interface ManagedWorktree {
  repoRoot: string;
  wtDir: string;
  /** Effective cwd inside `wtDir` (preserves subdirectory cwd if caller passed one). */
  effectiveCwd: string;
  /** Commit SHA the worktree was checked out from, used as the diff base. */
  baseHead: string;
}

export type CaptureResult =
  | { ok: true; patchPath?: string }
  | { ok: false; error: string; preservedDir: string };

/** Create a detached git worktree at HEAD for `repoCwd`. Throws if not a git repo. */
export function createManagedWorktree(repoCwd: string, jobId: string): ManagedWorktree {
  const top = spawnSync("git", ["-C", repoCwd, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (top.status !== 0 || !top.stdout.trim()) {
    const detail = (top.stderr || "").trim();
    throw new Error(`isolation "worktree" requires a git repository (${repoCwd})${detail ? `: ${detail}` : ""}`);
  }
  const repoRoot = top.stdout.trim();

  const head = spawnSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (head.status !== 0 || !head.stdout.trim()) {
    throw new Error(`git rev-parse HEAD failed: ${(head.stderr || head.stdout || "").trim()}`);
  }
  const baseHead = head.stdout.trim();

  const safeId = jobId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "job";
  const wtDir = mkdtempSync(join(tmpdir(), `sdd-wt-${safeId}-`));

  const add = spawnSync("git", ["-C", repoRoot, "worktree", "add", "--detach", wtDir, baseHead], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (add.status !== 0) {
    rmSync(wtDir, { recursive: true, force: true });
    throw new Error(`git worktree add failed: ${(add.stderr || add.stdout || "").trim()}`);
  }

  // Preserve subdirectory cwd inside the worktree if caller passed one.
  const relSub = relative(realpathOrNearest(repoRoot), realpathOrNearest(repoCwd));
  const effectiveCwd =
    relSub && !relSub.startsWith("..") && !isAbsolute(relSub) ? join(wtDir, relSub) : wtDir;

  return { repoRoot, wtDir, effectiveCwd, baseHead };
}

/** Remove a worktree unconditionally (used on pre-spawn error cleanup). */
export function removeWorktreeBestEffort(wt: ManagedWorktree): void {
  try {
    spawnSync("git", ["-C", wt.repoRoot, "worktree", "remove", "--force", wt.wtDir], {
      timeout: GIT_TIMEOUT_MS,
      stdio: "ignore",
    });
  } catch {
    /* ignore */
  }
  try {
    rmSync(wt.wtDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

/**
 * Capture all changes since `wt.baseHead` (committed, uncommitted, untracked,
 * and binary) into `patchPath`. Removes `wt.wtDir` ONLY when capture succeeds.
 * On any capture error, preserves `wt.wtDir` and returns `{ ok: false, ... }`.
 */
export function captureAndRemoveWorktree(wt: ManagedWorktree, patchPath: string): CaptureResult {
  try {
    const addRes = spawnSync("git", ["-C", wt.wtDir, "add", "-N", "."], {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (addRes.error || addRes.status !== 0) {
      const detail = addRes.error?.message ?? (addRes.stderr || `exit ${addRes.status}`).trim();
      return { ok: false, error: `git add -N failed: ${detail}`, preservedDir: wt.wtDir };
    }

    const diff = spawnSync("git", ["-C", wt.wtDir, "diff", "--binary", wt.baseHead], {
      encoding: "utf8",
      maxBuffer: MAX_PATCH_BYTES,
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (diff.error || diff.status !== 0) {
      const detail = diff.error?.message ?? (diff.stderr || `exit ${diff.status}`).trim();
      return { ok: false, error: `git diff --binary failed: ${detail}`, preservedDir: wt.wtDir };
    }

    let savedPatch: string | undefined;
    if (diff.stdout.length > 0) {
      writeFileSync(patchPath, diff.stdout, { mode: 0o600 });
      savedPatch = patchPath;
    }

    removeWorktreeBestEffort(wt);
    return { ok: true, patchPath: savedPatch };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log(`worktree capture failed for ${wt.wtDir}: ${msg} (preserving worktree)`);
    return { ok: false, error: msg, preservedDir: wt.wtDir };
  }
}
