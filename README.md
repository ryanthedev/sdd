# sdd: Subagent-Driven Development

![sdd hero](assets/hero.png)

`sdd` is a Bun/TypeScript MCP server, CLI, and skill pack that hands bounded jobs to external AI CLIs and returns structured, contract-checked results.

Most developers pay for two or three AI coding CLIs and drive one. Codex sits logged in on your machine while its five-hour quota window rolls over unused. Nothing carries forward. You keep paying for capacity you leave on the table, while your main agent burns its context window on second opinions, video transcripts, and long refactors it didn't need to hold in memory.

`sdd` runs the right CLI as a hermetic child process, enforces an output contract on exit, and hands back `{status, summary, artifacts, raw}`. Use it straight inside Claude Code or AGY as a plugin, call it from shell scripts and CI through the `sdd` binary, or compose it underneath a software factory. At the factory layer, [Omni Floor](https://github.com/ryanthedev/floor) incorporates `sdd` alongside `usage-governor` and `devicepool` to run bounded agent steps under a single control plane.

> The banner above came out of `sdd` itself, generated through the `agy` adapter with `kind: "image"`.

## Why not a shell one-liner?

Sure, Bash can background a process and grep stdout. What a raw shell wrapper misses is the backstop, and you usually only notice after a silent exit 0 poisons a run.

Every `sdd` adapter injects an output-contract marker into the prompt and validates that marker before marking a job `done`. A CLI that exits 0 after swallowing a prompt, misparsing a flag, or refusing a tool comes back `failed` with its redacted stderr tail instead of passing as a silent green checkmark. On top of the contract check, `JobStore` enforces a `shell: false` argv barricade, per-adapter environment allowlists (so third-party CLIs don't inherit unrelated cloud or database tokens), symlink-checked path barricades, clamped wall-clock timeouts, bounded 2 MiB streaming buffers, and an on-disk PID registry that reaps orphaned children if the server crashes or loses stdin.

## Install

### Claude Code plugin

Add the [rtd marketplace](https://github.com/ryanthedev/rtd-claude-inn) once, then install `sdd`:

```bash
/plugin marketplace add ryanthedev/rtd-claude-inn
/plugin install sdd@rtd
```

Installing wires up the MCP server (launched hermetically with `--no-env-file` and an empty bunfig), the `subagent-driven-development`, `commander`, and `video-ingest` skills, and five helper subagents.

### Local repo and CLI

Requires `bun >= 1.3.3`:

```bash
bun install
bun run sdd --help
bun run src/server.ts
```

### Optional video pipeline and Gemini key

The media pipeline shells out to local tools that `bun install` doesn't manage. Install what you need and run preflight:

```bash
brew install yt-dlp
brew install ffmpeg
pip install -U mlx-whisper      # Apple Silicon speech-to-text
brew install uv                 # optional: only needed for shazam song ID
echo 'GEMINI_API_KEY=...' >> ~/.config/sdd/.env   # optional: AI Studio key for gemini
bun run src/lib/preflight.ts    # or: bun run sdd preflight
```

`uv` is optional: preflight reports it under `optional[]` and never fails the gate if it's absent. Everything except `shazam` runs without it.

**Instagram needs extra care.** Unlike YouTube, TikTok, or X, Instagram rate-limits aggressively and often demands a login. Pass a logged-in cookies file to `yt-dlp` via `cookies` (use a burner account, never your primary, and never commit or log that file), track the nightly channel (`pip install -U --pre "yt-dlp[default]"`) since Instagram breaks extractors often, and throttle with `sleepRequests`.

## How it works

Three moves drive the async loop, and the first one never blocks:

1. Call `dispatch` with an adapter name and prompt. You get a `jobId` synchronously while the child runs in the background.
2. Poll with `status`, or block with `wait` (default 30 s poll; pass `mode: "any"` to wake on the first finished job instead of waiting on a straggler; long waits emit MCP `notifications/progress` heartbeats).
3. Collect `{status, summary, artifacts, raw}` plus structured `errorCode` via `result`.

Writable dispatches can pass `isolation: "worktree"` so `sdd` creates a disposable git worktree, runs the adapter there, captures committed, uncommitted, untracked, and binary changes (`git diff --binary`) into a `.patch` artifact, and cleans up. If patch capture fails, the worktree stays on disk so work isn't lost. Without `isolation: "worktree"`, writable dispatches in the same `cwd` run in parallel with no server-side lock. Pass `readOnly: true` for reviews (enforced natively on `claude`, `codex`, `agy`, `grok`, and `mistral`; agy readOnly reads files by exact path only (agy reports no listing or search tool), so name the files or paste the diff), and serialize overlapping writers yourself.

### The 12 MCP tools

| Tool | What it does |
|---|---|
| `dispatch` | Start a background job (`adapter`, `kind`, `model`, `effort`, `readOnly`, `isolation: "worktree"`, `fallback`, `outputSchema`, `timeoutMs`) |
| `ensemble` | Fan one review prompt across multiple adapters in parallel, wait with progress heartbeats, and return side-by-side verdicts |
| `status` | Non-blocking state check (`running`, `done`, `failed`, `cancelled`) plus elapsed time |
| `result` | Read `{status, summary, artifacts, raw, errorCode, logPath}` once a job settles |
| `wait` | Block until `all` (default) or `any` job in `jobIds` finishes, with progress notifications |
| `cancel` | Send `SIGTERM` to the job's process group, then escalate to `SIGKILL` after grace |
| `list_adapters` | List discovered built-in and external adapters, kinds, capabilities, and `PATH` presence |
| `list_jobs` | Inspect active in-memory jobs plus recent settled runs from `~/.local/state/sdd/jobs.jsonl` |
| `list_models` | Query live model catalogs and supported effort tiers (`claude`, `codex`, `agy`, `grok`) |
| `check_adapter` | Run a sandboxed temp-dir liveness and auth probe (`ok`, `failed`, `timeout`, `present_unverified`, `missing`) |
| `usage` | Report `codex` account quota (zero tokens), Claude `usage-governor` state, and Gemini's dual-pool spend ledger |
| `preflight` | Verify video-pipeline binaries (`yt-dlp`, `mlx_whisper`, `ffmpeg`, optional `uv`) |

### Quota, cooldowns, and spend accounting

Every settled job writes one line to `~/.local/state/sdd/ledger.jsonl` (private `0600`, append-only), and recent job metadata persists in `~/.local/state/sdd/jobs.jsonl`.

`usage` pulls three meters into one view. If you run a Claude usage governor (`$USAGE_GOVERNOR_DIR/state.json`, default `~/.claude/usage-governor`), it leads with weekly percent, 24 h burn, and `RUN`/`STOP`. Next comes `codex`, read straight from its account endpoint at zero token cost for window percent used, reset time, and credit balance. Last, `usage` totals Gemini dollars over the last 24 hours and the current month against `~/.config/sdd/budget.json` across two independent pools: decision calls ($5/day, $50/month default) and video fusion (`vision`, $15/day, $150/month default). Concurrent Gemini jobs take atomic file-locked reservations before calling the API so parallel batches can't slip past the cap, and you can slice the history with `usage({recent: N})` or `usage({breakdown: true, days: N})`.

Quota walls trigger an automatic cooldown. When you pass `fallback: ["claude", "codex"]` on `dispatch`, `sdd` skips cooled-down or missing adapters and routes to the next healthy one on your list.

## The 12 adapters

One adapter maps to one underlying CLI. Tools that do more than one job expose extras as `kind` values (`agy` has `default`/`image`/`vision`; `codex` and `grok` have `default`/`image`; `gemini` has `default`/`vision`).

| Group | Adapter | What it runs |
|---|---|---|
| Agent harnesses | `claude` | Review or implementation via `claude -p --no-session-persistence`. Supports `model`, `effort` (`low..max`), `readOnly`, and `addDir` |
| | `codex` | Review or implementation with per-call `model`, `effort` (`low..ultra`), `serviceTier`, `readOnly`, and `addDir` |
| | `agy` | Review / implement. Supports `model`, `effort` (`low..max`), `readOnly` (reads files by exact path only (agy reports no listing or search tool); no shell, writes, MCP or URL fetches; plan files may still land under `~/.gemini/antigravity-cli/brain/`, unverified under the deny list), and `addDir` |
| | `grok`, `kimi`, `qwen`, `mistral` | Second opinions from xAI, Moonshot, Alibaba, and Mistral (`readOnly` on `grok`/`mistral`; `model` on `grok`/`kimi`) |
| Image and vision | `agy` / `codex` / `grok` (`kind: "image"`) | Text-to-PNG generation written to a verified `outputPath` (PNG magic-byte checked) |
| | `agy` (`kind: "vision"`) | Fuse a video transcript and keyframes into one structured understanding JSON |
| | `gemini` (`kind: "vision"`) | API-key fallback for video fusion on Flash-Lite when `agy` is out of quota (~$0.007 per 2-minute clip) |
| Video pipeline | `yt-dlp`, `whisper`, `ffmpeg-frames` | Fetch video, transcribe locally with `mlx-whisper`, extract scene-cut keyframes |
| | `shazam` | Acoustic-fingerprint song identification (requires `uv`) |
| Decision model | `gemini` | Gemini Decisions API: yes/no, choice, and score probabilities over text, images, video, audio, or PDFs (~1 s, $0.10/M input tokens; never writes code). Legacy `state`/`boolean` fields accepted |

### What pays for what

Spending prepaid plan quota that resets tonight is a very different choice from metering an API key per call. Check which bucket each CLI hits before fanning out:

| Harness | Auth | Billing |
|---|---|---|
| `claude` | Claude Code login or `ANTHROPIC_API_KEY` | Plan quota (or API key) |
| `codex` | OpenAI/ChatGPT login | Prepaid plan quota; `usage` shows remaining % and reset time |
| `agy` | `agy` login | Account-backed, no quota meter. Fails fast with `QUOTA_EXHAUSTED` (`scope=third-party` or `scope=individual`) plus `resets_in`; move Claude work to `claude` until reset |
| `grok`, `kimi`, `qwen`, `mistral` | `XAI_API_KEY`, `MOONSHOT_API_KEY`, `DASHSCOPE_API_KEY`, `MISTRAL_API_KEY` | Metered per token; fan out deliberately |
| `yt-dlp`, `whisper`, `ffmpeg-frames`, `shazam` | None | Free and local (`shazam` auto-provisions via `uv` on first run) |
| `gemini` | `GEMINI_API_KEY` | Metered (AI Studio). Decisions: $0.10/M input tokens (~$0.0002 for a 19 s clip with four questions). Vision fallback: ~$0.007 per 2-minute reel |

Per-CLI flags, capabilities, and gotchas live in [`skills/subagent-driven-development/references/harnesses.md`](skills/subagent-driven-development/references/harnesses.md), while orchestration rules and recipes live in [`skills/subagent-driven-development/SKILL.md`](skills/subagent-driven-development/SKILL.md).

## Skills and helper subagents

Three skills ship under `skills/`. `subagent-driven-development` carries the orchestration doctrine, concurrency rules, CLI gotchas, and four field-tested recipes (quota-first routing, parallel worktree writers, ranked ensemble reviews, and repo-scale decision targeting). `video-ingest` wires `yt-dlp`, `whisper`, `ffmpeg-frames`, optional `shazam`, and `agy`/`gemini` vision fusion behind a preflight gate. And `commander` turns your agent into a proxy lead that charters 3 to 5 disjoint tracks across interactive panes (`herdr-core` `hc` or Omni Loops `omni`), host subagents, and `sdd` jobs, then verifies and merges the result.

Five ready-made Claude Code subagents ship in `agents/`:

| Agent | Purpose |
|---|---|
| `sdd:codex-builder` | Checks `codex` quota, runs a scoped build, independently diffs against baseline, flags out-of-scope edits, and runs tests |
| `sdd:codex-reviewer` | Runs a second-opinion `codex` review, confirms the tree stayed clean, and labels every finding `CONFIRMED` or `UNCONFIRMED` |
| `sdd:gemini-judge` | Ranks, filters, or scores a batch of files, screenshots, or videos through Gemini Decisions |
| `sdd:video-digest` | Turns a video URL into a fused transcript-plus-visuals digest |
| `sdd:spend-watch` | Summarizes Claude governor, `codex`, and Gemini spend in one pass |

Both `codex-*` subagents require a git repo as `cwd`.

## CLI usage outside MCP

Scripts, CI pipelines, and tools that aren't MCP clients (like [alsp](https://github.com/ryanthedev/agent-lsp) or Omni Floor) can call `sdd` directly:

```bash
bun run sdd list-adapters
bun run sdd list-models codex
bun run sdd usage --refresh
bun run sdd preflight
bun run sdd decide request.json results.json
```

`sdd decide` delegates to `src/cli/decide.ts`, which shares the exact budget check and spend ledger path as the MCP `gemini` adapter:

```bash
bun run src/cli/decide.ts [--timeout-ms N] [--model M] [--] <request.json> [<results.json>]
```

- **Auth and budget:** reads `GEMINI_API_KEY` from the environment or `~/.config/sdd/.env` (`$XDG_CONFIG_HOME/sdd/.env`), never from the target project's `.env`. Budget caps live in `~/.config/sdd/budget.json` (defaults: $5/day, $50/month; per-job `maxCostUsd` default $1). See [`docs/usage-contract.md`](docs/usage-contract.md).
- **Exit codes:** `0` prints the absolute results path to stdout; `1` means job failure, budget exceeded, or timeout (reason on stderr); `2` is a CLI usage error.
- **Dry run:** add `"dryRun": true` to the request file to estimate cost without calling the API.

Minimal request file (inline JSON is rejected):

```json
{
  "questions": {
    "is_bug_fix": { "type": "noul", "instructions": "Is this change a bug fix?" }
  },
  "items": [
    { "id": "a", "input": "Fix off-by-one in the page counter" },
    { "id": "b", "input": "Add dark mode toggle" }
  ]
}
```

## Custom adapters and development

Drop custom adapter modules into `~/.config/sdd/adapters` (or point `SDD_ADAPTER_DIRS` at one or more colon-separated directories) to add new CLIs without forking the repo. Built-in adapters live in `src/adapters/`. Export `name`, `buildArgs`, `injectContract`, and `parseResult` (or a `capabilities` map for multi-kind tools) with no I/O inside the adapter itself. Discovery loads valid modules automatically, warns on malformed ones without crashing, and skips `_`-prefixed helpers and tests.

```bash
bun install
bun test            # full suite
bunx tsc --noEmit   # strict typecheck
```

`.claude-plugin/plugin.json` holds the single `version` source of truth, read at startup by `src/register.ts`. Set `SDD_LOG_JSON=1` for structured JSON logs on stderr, and `SDD_EXTRA_ENV=VAR1,VAR2` when a child CLI legitimately needs extra environment variables passed through the allowlist.

Found a bug or want to add an adapter? Open an issue or send a PR.
