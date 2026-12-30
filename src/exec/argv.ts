/**
 * Pure argv + stdin-prompt assembly for `sdd/exec`.
 *
 * Security invariants:
 *   - Always returns a plain `string[]` argv array (spawned with `shell: false`).
 *   - Validates model, effort, session IDs, addDir, and media paths before spawn.
 *   - Automatically switches to stdin prompt delivery when prompt size exceeds
 *     `STDIN_AUTO_THRESHOLD_BYTES` (64 KiB) to avoid Linux's 128 KiB `MAX_ARG_STRLEN`.
 *   - Supports `contract: "none" | "review"` so builders and JSON reviewers are
 *     not forced into `VERDICT:` / `## Findings`.
 *   - Supports Haiku-safe read-only Claude flags that do not silently swap
 *     Haiku to Sonnet (unlike `--permission-mode plan`).
 */
import { tmpdir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { resolveMediaPaths, resolveOptionalAddDir } from "../lib/path-barricade.ts";
import { applyReviewInstruction, injectReviewContract } from "../lib/review-contract.ts";
import type { BuiltExecCommand, ExecOptions } from "./types.ts";

/** 64 KiB threshold for `"auto"` stdin prompt delivery (well below Linux 128 KiB MAX_ARG_STRLEN). */
export const STDIN_AUTO_THRESHOLD_BYTES = 64 * 1024;

/**
 * Haiku-safe read-only flags for Claude Code.
 * `--permission-mode plan` silently swaps Haiku to Sonnet; restricting tools +
 * disabling MCP servers under `--permission-mode default` keeps Haiku pinned
 * while enforcing strict read-only access.
 */
export const CLAUDE_HAIKU_SAFE_READ_ONLY_FLAGS = [
  "--permission-mode",
  "default",
  "--tools",
  "Read,Grep,Glob",
  "--allowedTools",
  "Read,Grep,Glob",
  "--strict-mcp-config",
  "--mcp-config",
  '{"mcpServers":{}}',
] as const;

const CLAUDE_EFFORT_LEVELS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh", "max"]);
const CODEX_EFFORT_LEVELS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
const CODEX_SERVICE_TIERS: ReadonlySet<string> = new Set(["fast", "flex", "priority"]);
const AGY_EFFORT_LEVELS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh", "max"]);

const AGY_READ_ONLY_SETTINGS = JSON.stringify({
  permissions: {
    deny: [
      "command(*)",
      "write_file(*)",
      "mcp(*)",
      "read_url(*)",
      "execute_url(*)",
      "download_url(*)",
      "unsandboxed(*)",
    ],
  },
});

const AGY_CONTRACT_SUFFIX =
  "\n\nWhen you have completed the review/implementation above, end your response " +
  "with exactly one line, the last line of output, in one of these two exact forms:\n" +
  "AGY_RESULT: DONE\n" +
  "AGY_RESULT: FAILED\n" +
  "Do not include this line unless it reflects the true outcome.";

const TEMP_ROOTS = [...new Set([tmpdir(), "/tmp", "/private/tmp"].map((p) => resolve(p)))];

function inTempDir(cwd: string): boolean {
  return TEMP_ROOTS.some((root) => resolve(cwd).startsWith(root + sep));
}

function assertCleanId(harness: string, key: string, value: unknown): string {
  if (typeof value !== "string" || !value.trim() || /^-|\p{Cc}/u.test(value)) {
    throw new TypeError(`${harness}: opts.${key} must be a non-empty string without a leading '-' or control characters`);
  }
  return value;
}

function assertNonEmptyString(harness: string, key: string, value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new TypeError(`${harness}: opts.${key} must be a non-empty string without NUL bytes`);
  }
  return value;
}

function shouldUseStdin(prompt: string, mode: ExecOptions["stdinPrompt"]): boolean {
  if (mode === true) return true;
  if (mode === false) return false;
  return Buffer.byteLength(prompt, "utf8") > STDIN_AUTO_THRESHOLD_BYTES;
}

/**
 * Build the argv array and optional stdin payload for a `claude`, `codex`, or
 * `agy` execution. Pure function (except path-barricade symlink resolution).
 */
export function buildExecArgv(opts: ExecOptions): BuiltExecCommand {
  const { harness } = opts;
  if (typeof opts.prompt !== "string") {
    throw new TypeError(`${harness}: opts.prompt must be a string`);
  }
  if (opts.prompt.includes("\0")) {
    throw new TypeError(`${harness}: opts.prompt must not contain NUL bytes`);
  }

  const contract = opts.contract ?? "none";
  if (contract !== "none" && contract !== "review") {
    throw new TypeError(`${harness}: opts.contract must be "none" | "review", got ${JSON.stringify(contract)}`);
  }

  const stream = opts.stream !== false;
  const readOnly = opts.readOnly === true;
  const binary = opts.binary !== undefined ? assertNonEmptyString(harness, "binary", opts.binary) : harness;
  const addDir = resolveOptionalAddDir(harness, { addDir: opts.addDir, cwd: opts.cwd });

  let finalPrompt = opts.prompt;
  if (contract === "review") {
    const withInstruction = applyReviewInstruction(finalPrompt);
    finalPrompt = harness === "agy" ? `${withInstruction}${AGY_CONTRACT_SUFFIX}` : injectReviewContract(withInstruction);
  }

  switch (harness) {
    case "claude":
      return buildClaudeCommand(binary, finalPrompt, opts, { stream, readOnly, addDir });
    case "codex":
      return buildCodexCommand(binary, finalPrompt, opts, { stream, readOnly, addDir });
    case "agy":
      return buildAgyCommand(binary, finalPrompt, opts, { stream, readOnly, addDir });
  }
}

function buildClaudeCommand(
  binary: string,
  prompt: string,
  opts: ExecOptions,
  ctx: { stream: boolean; readOnly: boolean; addDir: string | undefined },
): BuiltExecCommand {
  for (const key of ["audio", "video"] as const) {
    const files = opts[key];
    if (files !== undefined && files.length > 0) {
      throw new TypeError(`claude: opts.${key} is not supported`);
    }
  }
  const images = resolveMediaPaths("claude", opts.images, opts.cwd, "images") ?? [];
  const argv: string[] = [binary];

  if (ctx.readOnly) {
    if (opts.haikuSafeReadOnly === false) {
      argv.push("--permission-mode", "plan");
    } else {
      argv.push(...CLAUDE_HAIKU_SAFE_READ_ONLY_FLAGS);
    }
  }

  const { stateful, sessionId, resumeSessionId, forkSession } = opts;
  if (stateful === true || sessionId !== undefined || resumeSessionId !== undefined) {
    if (resumeSessionId !== undefined) {
      assertCleanId("claude", "resumeSessionId", resumeSessionId);
      if (sessionId !== undefined && forkSession !== true) {
        throw new TypeError("claude: setting both sessionId and resumeSessionId requires forkSession");
      }
      argv.push("--resume", resumeSessionId);
      if (forkSession === true) argv.push("--fork-session");
    }
    if (sessionId !== undefined) {
      assertCleanId("claude", "sessionId", sessionId);
      argv.push("--session-id", sessionId);
    }
  } else {
    argv.push("--no-session-persistence");
  }

  if (ctx.stream) {
    argv.push("--output-format", "stream-json", "--verbose", "--include-partial-messages");
  } else {
    argv.push("--output-format", "json");
  }

  if (opts.model !== undefined) {
    argv.push("--model", assertNonEmptyString("claude", "model", opts.model));
  }
  if (opts.effort !== undefined) {
    if (typeof opts.effort !== "string" || !CLAUDE_EFFORT_LEVELS.has(opts.effort)) {
      throw new TypeError(`claude: invalid effort "${String(opts.effort)}"`);
    }
    argv.push("--effort", opts.effort);
  }

  const dirs = new Set<string>();
  if (ctx.addDir !== undefined) dirs.add(resolve(ctx.addDir));
  for (const img of images) dirs.add(resolve(dirname(img)));
  for (const d of dirs) argv.push("--add-dir", d);

  let finalPrompt = prompt;
  if (images.length > 0) {
    finalPrompt += `\n\nAttached image file(s) to inspect:\n- ${images.join("\n- ")}`;
  }

  const useStdin = shouldUseStdin(finalPrompt, opts.stdinPrompt);
  if (useStdin) {
    argv.push("-p");
    return { argv, stdinText: finalPrompt, finalPrompt };
  }
  argv.push("-p", finalPrompt);
  return { argv, stdinText: null, finalPrompt };
}

function buildCodexCommand(
  binary: string,
  prompt: string,
  opts: ExecOptions,
  ctx: { stream: boolean; readOnly: boolean; addDir: string | undefined },
): BuiltExecCommand {
  for (const key of ["audio", "video"] as const) {
    const files = opts[key];
    if (files !== undefined && files.length > 0) {
      throw new TypeError(`codex: opts.${key} is not supported`);
    }
  }
  const images = resolveMediaPaths("codex", opts.images, opts.cwd, "images") ?? [];
  for (const [i, img] of images.entries()) {
    if (img.includes(",")) {
      throw new TypeError(`codex: opts.images[${i}] must not contain ','`);
    }
  }

  const flags: string[] = [];
  if (opts.model !== undefined) {
    flags.push("-m", assertNonEmptyString("codex", "model", opts.model));
  }
  if (opts.effort !== undefined) {
    if (typeof opts.effort !== "string" || !CODEX_EFFORT_LEVELS.has(opts.effort)) {
      throw new TypeError(`codex: invalid effort "${String(opts.effort)}"`);
    }
    flags.push("-c", `model_reasoning_effort=${opts.effort}`);
  }
  if (opts.serviceTier !== undefined) {
    if (typeof opts.serviceTier !== "string" || !CODEX_SERVICE_TIERS.has(opts.serviceTier)) {
      throw new TypeError(`codex: invalid serviceTier "${String(opts.serviceTier)}"`);
    }
    flags.push("-c", `service_tier=${opts.serviceTier}`);
  }
  if (ctx.addDir !== undefined) flags.push("--add-dir", ctx.addDir);
  if (opts.skipGitRepoCheck === true || inTempDir(opts.cwd)) flags.push("--skip-git-repo-check");
  if (ctx.stream || opts.stateful === true || opts.resumeSessionId !== undefined) {
    flags.push("--json");
  }
  for (const img of images) flags.push("-i", img);

  const sandbox = ctx.readOnly ? "read-only" : "workspace-write";
  const useStdin = shouldUseStdin(prompt, opts.stdinPrompt);
  const promptArg = useStdin ? "-" : prompt;

  if (opts.resumeSessionId !== undefined) {
    const resumeId = assertCleanId("codex", "resumeSessionId", opts.resumeSessionId);
    return {
      argv: [binary, "exec", "resume", ...flags, "-c", `sandbox_mode=${sandbox}`, resumeId, promptArg],
      stdinText: useStdin ? prompt : null,
      finalPrompt: prompt,
    };
  }
  return {
    argv: [binary, "exec", ...flags, "--sandbox", sandbox, promptArg],
    stdinText: useStdin ? prompt : null,
    finalPrompt: prompt,
  };
}

function buildAgyCommand(
  binary: string,
  prompt: string,
  opts: ExecOptions,
  ctx: { stream: boolean; readOnly: boolean; addDir: string | undefined },
): BuiltExecCommand {
  if (opts.forkSession === true) {
    throw new TypeError("agy: opts.forkSession is not supported");
  }
  if (opts.sessionId !== undefined) {
    throw new TypeError("agy: opts.sessionId is not supported");
  }

  const images = resolveMediaPaths("agy", opts.images, opts.cwd, "images") ?? [];
  const audio = resolveMediaPaths("agy", opts.audio, opts.cwd, "audio") ?? [];
  const video = resolveMediaPaths("agy", opts.video, opts.cwd, "video") ?? [];
  const mediaPaths = [...images, ...audio, ...video];

  const argv: string[] = [binary];
  if (opts.noServer === true) argv.push("--no-server");

  if (ctx.readOnly) {
    argv.push("--sandbox", "--mode", "plan", "--settings", AGY_READ_ONLY_SETTINGS);
  } else {
    argv.push("--sandbox");
  }

  if (opts.model !== undefined) {
    argv.push("--model", assertNonEmptyString("agy", "model", opts.model));
  }
  if (opts.effort !== undefined) {
    if (typeof opts.effort !== "string" || !AGY_EFFORT_LEVELS.has(opts.effort)) {
      throw new TypeError(`agy: invalid effort "${String(opts.effort)}"`);
    }
    argv.push("--effort", opts.effort);
  }

  const dirs = new Set<string>();
  if (ctx.addDir !== undefined) dirs.add(resolve(ctx.addDir));
  for (const m of mediaPaths) dirs.add(resolve(dirname(m)));
  for (const d of dirs) argv.push("--add-dir", d);

  if (ctx.stream) {
    argv.push("--output-format", "stream-json");
  } else if (opts.stateful === true || opts.resumeSessionId !== undefined) {
    argv.push("--output-format", "json");
  }

  if (opts.resumeSessionId !== undefined) {
    argv.push("--conversation", assertCleanId("agy", "resumeSessionId", opts.resumeSessionId));
  }

  let finalPrompt = prompt;
  if (mediaPaths.length > 0) {
    finalPrompt += `\n\nAttached media files (inspect natively via read_file using these exact absolute paths):\n- ${mediaPaths.join("\n- ")}`;
  }

  const useStdin = shouldUseStdin(finalPrompt, opts.stdinPrompt);
  if (useStdin) {
    argv.push("--print");
    return { argv, stdinText: finalPrompt, finalPrompt };
  }
  argv.push("--print", finalPrompt);
  return { argv, stdinText: null, finalPrompt };
}
