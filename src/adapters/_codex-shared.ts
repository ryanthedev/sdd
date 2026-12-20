/**
 * Shared codex argv assembly — the single place that owns codex flag spelling,
 * flag ordering, the sandbox flag, and the prompt-last invariant. The base
 * `codex` adapter delegates here for its per-call model/effort path, and the
 * variant factory (Phase 2) delegates here for pinned rosters — so the
 * flag-ordering and sandbox-safety logic exists exactly once.
 *
 * Leading `_` in the filename: adapter discovery (discover.ts `isCandidate`)
 * skips underscore-prefixed files, so this helper is never loaded as an
 * adapter.
 *
 * SECURITY (barricade — see src/lib/jobs.ts header):
 *   - The returned argv is a plain `string[]` spawned with `shell:false`;
 *     every cfg value lands as ONE literal argv element and can never be
 *     shell-evaluated or split.
 *   - `cfg` is TRUSTED input by contract: callers validate/allowlist any
 *     untrusted data BEFORE constructing it (codex.ts allowlists per-call
 *     `model`/`effort`; the factory's cfg is author-written code). This
 *     function must never read DispatchOpts directly — the trust decision
 *     belongs to the caller that owns the boundary.
 *   - Caller-influenced flags are emitted BEFORE `--sandbox`. If codex's
 *     flag parsing is later-wins, the trusted sandbox flag therefore prevails
 *     — defense-in-depth on top of the caller-side allowlist.
 *   - The sandbox value is the hardcoded `workspace-write`;
 *     `danger-full-access` is structurally unreachable.
 *
 * Flag names verified against `codex exec --help`:
 *   `-m, --model <MODEL>`, `-p, --profile <CONFIG_PROFILE_V2>`,
 *   `-c, --config <key=value>`.
 */

/** Trusted, pre-validated codex flag configuration (see header). */
export interface CodexArgvConfig {
  /** Model to run (`-m <model>`), e.g. "gpt-6.2-sol". Empty string = omit the flag. */
  model?: string;
  /** Config profile (`-p <profile>`). Empty string = omit the flag. */
  profile?: string;
  /** Raw `-c key=value` overrides, emitted in insertion order. */
  configOverrides?: Record<string, string>;
  /** Additional directory granted to the sandbox (`--add-dir <dir>`). */
  addDir?: string;
  /** Run under `--sandbox read-only` instead of `--sandbox workspace-write`. */
  readOnly?: boolean;
  /** Emit `--skip-git-repo-check`. Set only by the caller that has decided the cwd is disposable. */
  skipGitRepoCheck?: boolean;
  /** Emit `--json` so codex streams JSONL events (including `thread.started` / `agent_message`) to stdout. */
  json?: boolean;
  /**
   * Input image paths, one `-i <path>` pair each, in order. Emitted after every
   * other flag but still BEFORE `--sandbox` (or `-c sandbox_mode=...`) and the
   * prompt: `-i` is variadic in codex (`-i <FILE>...`), so a path list placed
   * last would swallow the prompt.
   */
  images?: readonly string[];
  /**
   * Existing codex session/thread id to resume via `codex exec resume`. Empty
   * string = omit (fresh `codex exec`). Callers must validate (no leading `-`,
   * no control chars) before setting this field.
   */
  resumeSessionId?: string;
}

/**
 * Assemble `codex exec` argv: `["codex","exec", ...flags, "--sandbox",
 * <sandbox>, prompt]`, or `["codex","exec","resume", ...flags, "-c",
 * "sandbox_mode=<sandbox>", resumeSessionId, prompt]` when resuming a session
 * (`codex exec resume` accepts `-c sandbox_mode=...` rather than `--sandbox`).
 * Flag order is fixed (`-m`, `-p`, `-c`..., `--add-dir`, `--skip-git-repo-check`,
 * `--json`, `-i`...) and the prompt is always the LAST element — a flag placed
 * after the prompt would be silently absorbed as prompt text (codex still exits
 * 0), so the ordering is encoded structurally here rather than left to callers.
 *
 * SECURITY: the sandbox is ONLY ever `"read-only"` or `"workspace-write"`;
 * `danger-full-access` is structurally unreachable on both `exec` and `exec resume`.
 */
export function buildCodexArgv(prompt: string, cfg: CodexArgvConfig = {}): string[] {
  const flags: string[] = [];
  if (cfg.model) flags.push("-m", cfg.model);
  if (cfg.profile) flags.push("-p", cfg.profile);
  for (const [key, value] of Object.entries(cfg.configOverrides ?? {})) flags.push("-c", `${key}=${value}`);
  if (cfg.addDir) flags.push("--add-dir", cfg.addDir);
  if (cfg.skipGitRepoCheck) flags.push("--skip-git-repo-check");
  if (cfg.json) flags.push("--json");
  for (const image of cfg.images ?? []) flags.push("-i", image);
  const sandbox = cfg.readOnly ? "read-only" : "workspace-write";
  if (cfg.resumeSessionId) {
    return ["codex", "exec", "resume", ...flags, "-c", `sandbox_mode=${sandbox}`, cfg.resumeSessionId, prompt];
  }
  return ["codex", "exec", ...flags, "--sandbox", sandbox, prompt];
}
