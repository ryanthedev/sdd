/**
 * Shared Codex argv assembly for default and image jobs.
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
 *     untrusted data BEFORE constructing it. Only codex.ts maps dispatch
 *     options to fixed config keys. Never read DispatchOpts directly here.
 *   - Codex selects permissions from its own configuration on fresh and resumed jobs.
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
  /** Emit `--skip-git-repo-check`. Set only by the caller that has decided the cwd is disposable. */
  skipGitRepoCheck?: boolean;
  /** Emit `--json` so codex streams JSONL events (including `thread.started` / `agent_message`) to stdout. */
  json?: boolean;
  /** One -i pair per input image, after the other flags. */
  images?: readonly string[];
  /**
   * Existing codex session/thread id to resume via `codex exec resume`. Empty
   * string = omit (fresh `codex exec`). Callers must validate (no leading `-`,
   * no control chars) before setting this field.
   */
  resumeSessionId?: string;
}

/** Flags precede the optional resume ID and the final prompt. */
export function buildCodexArgv(prompt: string, cfg: CodexArgvConfig = {}): string[] {
  const flags: string[] = [];
  if (cfg.model) flags.push("-m", cfg.model);
  if (cfg.profile) flags.push("-p", cfg.profile);
  for (const [key, value] of Object.entries(cfg.configOverrides ?? {})) flags.push("-c", `${key}=${value}`);
  if (cfg.addDir) flags.push("--add-dir", cfg.addDir);
  if (cfg.skipGitRepoCheck) flags.push("--skip-git-repo-check");
  if (cfg.json) flags.push("--json");
  for (const image of cfg.images ?? []) flags.push("-i", image);
  if (cfg.resumeSessionId) {
    return ["codex", "exec", "resume", ...flags, cfg.resumeSessionId, prompt];
  }
  return ["codex", "exec", ...flags, prompt];
}
