# sdd Reference

Detailed reference for `sdd`'s 13 MCP tools, 11 adapters, billing tiers, video pipeline setup, helper subagents, and CLI entrypoints.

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

### Optional video pipeline tools

The media pipeline shells out to local tools that `bun install` doesn't manage. Install what you need and run preflight:

```bash
brew install yt-dlp
brew install ffmpeg
pip install -U mlx-whisper      # Apple Silicon speech-to-text
brew install uv                 # optional: only needed for shazam song ID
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

### The 13 MCP tools

| Tool | What it does |
|---|---|
| `dispatch` | Start a background job (`adapter` or `"auto"`, `kind`, `model`, `effort`, `readOnly`, `isolation: "worktree"`, `fallback`, `task`, `outputSchema`, `timeoutMs`) |
| `ensemble` | Fan one review prompt across multiple adapters in parallel, wait with progress heartbeats, and return side-by-side verdicts |
| `gate` | Evaluate credit-pool health across Claude, Codex, AGY, and metered pools; return allow/STOP and shift recommendations (Floor-compatible JSON) |
| `status` | Non-blocking state check (`running`, `done`, `failed`, `cancelled`) plus elapsed time |
| `result` | Read `{status, summary, artifacts, raw, errorCode, logPath}` once a job settles |
| `wait` | Block until `all` (default) or `any` job in `jobIds` finishes, with progress notifications |
| `cancel` | Send `SIGTERM` to the job's process group, then escalate to `SIGKILL` after grace |
| `list_adapters` | List discovered built-in and external adapters, kinds, capabilities, and `PATH` presence |
| `list_jobs` | Inspect active in-memory jobs plus recent settled runs from `~/.local/state/sdd/jobs.jsonl` |
| `list_models` | Query live model catalogs and supported effort tiers (`claude`, `codex`, `agy`, `grok`) |
| `check_adapter` | Run a sandboxed temp-dir liveness and auth probe (`ok`, `failed`, `timeout`, `present_unverified`, `missing`) |
| `usage` | Report `claude` weekly/Fable usage, `codex` account quota (zero tokens), active cooldowns, and configured metered spend |
| `preflight` | Verify video-pipeline binaries (`yt-dlp`, `mlx_whisper`, `ffmpeg`, optional `uv`) |

### Quota, cooldowns, and pacing

Every settled job writes one line to `~/.local/state/sdd/ledger.jsonl` (private `0600`, append-only), and recent job metadata persists in `~/.local/state/sdd/jobs.jsonl`.

`usage` pulls your live prepaid meters into one view: `claude` weekly + Fable usage (`claude -p "/usage"`, zero tokens), `codex` account windows and credits (`codex app-server`, zero tokens), active cross-process cooldowns (`~/.local/state/sdd/cooldowns.json`), and any configured metered spend pools. Call `usage({recent: N})` for recent jobs, or `usage({breakdown: true, days: N})` for daily and per-project totals.

`gate` evaluates pacing rules (`~/.config/sdd/router.json`) against rolling 24h samples (`~/.local/state/sdd/quota-samples.jsonl`) and recommends shifting when a prepaid pool is tight or stopped. Quota walls trigger an automatic cross-process cooldown; pass `adapter: "auto"` or `fallback: ["claude", "codex", "agy"]` on `dispatch` to route around cooled-down, stopped, or missing adapters automatically.

## The 11 adapters

One adapter maps to one underlying CLI. Tools that do more than one job expose extras as `kind` values (`agy` has `default`/`image`/`vision`; `codex` and `grok` have `default`/`image`).

| Group | Adapter | What it runs |
|---|---|---|
| Agent harnesses | `claude` | Review or implementation via `claude -p --no-session-persistence`. Supports `model` (`opus`/`sonnet`/`fable`/`haiku` — Claude 5.5/5.2 generation or full IDs), `effort` (`low..max`), `readOnly`, and `addDir` |
| | `codex` | Review or implementation (`gpt-6.3-astra` default) with per-call `model`, `effort` (`low..persistent`), `serviceTier`, `readOnly`, and `addDir` |
| | `agy` | Review / implement. Supports `model` (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-helium`, `claude-opus-5-5`, `claude-sonnet-5-5`), `effort` (`low..max`), `readOnly` (reads files by exact path only (agy reports no listing or search tool); no shell, writes, MCP or URL fetches; plan files may still land under `~/.gemini/antigravity-cli/brain/`, unverified under the deny list), and `addDir` |
| | `grok`, `kimi`, `qwen`, `mistral` | Second opinions from xAI (`grok-4.7`/`4.6`), Moonshot, Alibaba, and Mistral (`readOnly` on `grok`/`mistral`; `model` on `grok`/`kimi`) |
| Image and vision | `agy` / `codex` / `grok` (`kind: "image"`) | Text-to-PNG generation written to a verified `outputPath` (PNG magic-byte checked) |
| | `agy` (`kind: "vision"`) | Fuse a video transcript and keyframes into one structured understanding JSON (default `gemini-4-carbon-high`) |
| Video pipeline | `yt-dlp`, `whisper`, `ffmpeg-frames` | Fetch video, transcribe locally with `mlx-whisper`, extract scene-cut keyframes |
| | `shazam` | Acoustic-fingerprint song identification (requires `uv`) |

### What pays for what

Spending prepaid plan quota that resets tonight is a very different choice from metering an API key per call. Check which bucket each CLI hits before fanning out:

| Harness | Auth | Billing |
|---|---|---|
| `claude` | Claude Code login or `ANTHROPIC_API_KEY` | Prepaid plan quota (or API key) |
| `codex` | OpenAI/ChatGPT login | Prepaid plan quota; `usage` shows remaining % and reset time |
| `agy` | `agy` login | Account-backed, no quota meter. Fails fast with `QUOTA_EXHAUSTED` (`scope=third-party` or `scope=individual`) plus `resets_in`; move Claude work to `claude` until reset |
| `grok`, `kimi`, `qwen`, `mistral` | `XAI_API_KEY`, `MOONSHOT_API_KEY`, `DASHSCOPE_API_KEY`, `MISTRAL_API_KEY` | Metered per token; fan out deliberately |
| `yt-dlp`, `whisper`, `ffmpeg-frames`, `shazam` | None | Free and local (`shazam` auto-provisions via `uv` on first run) |

Per-CLI flags, capabilities, and gotchas live in [`skills/subagent-driven-development/references/harnesses.md`](../skills/subagent-driven-development/references/harnesses.md), while orchestration rules and recipes live in [`skills/subagent-driven-development/SKILL.md`](../skills/subagent-driven-development/SKILL.md).

## Skills and helper subagents

Three skills ship under `skills/`. `subagent-driven-development` carries the orchestration doctrine, concurrency rules, CLI gotchas, and recipes (quota-first routing, parallel worktree writers, ranked ensemble reviews). `video-ingest` wires `yt-dlp`, `whisper`, `ffmpeg-frames`, optional `shazam`, and `agy` vision fusion behind a preflight gate. And `commander` turns your agent into a proxy lead that charters 3 to 5 disjoint tracks across interactive panes (`herdr-core` `hc` or Omni Loops `omni`), host subagents, and `sdd` jobs, then verifies and merges the result.

Four ready-made Claude Code subagents ship in `agents/`:

| Agent | Purpose |
|---|---|
| `sdd:codex-builder` | Checks `codex` quota, runs a scoped build, independently diffs against baseline, flags out-of-scope edits, and runs tests |
| `sdd:codex-reviewer` | Runs a second-opinion `codex` review, confirms the tree stayed clean, and labels every finding `CONFIRMED` or `UNCONFIRMED` |
| `sdd:video-digest` | Turns a video URL into a fused transcript-plus-visuals digest |
| `sdd:spend-watch` | Summarizes Claude, `codex`, and active cooldown status in one pass |

Both `codex-*` subagents require a git repo as `cwd`.

## CLI usage outside MCP

Scripts, CI pipelines, and tools that aren't MCP clients can call `sdd` directly:

```bash
bun run sdd list-adapters
bun run sdd list-models codex
bun run sdd usage --refresh
bun run sdd gate claude --json
bun run sdd route --task spec --json
bun run sdd preflight
```

Optional pacing, enabled/disabled roster, and task route order live in `~/.config/sdd/router.json`; rolling quota samples persist in `~/.local/state/sdd/quota-samples.jsonl` and active cooldowns in `~/.local/state/sdd/cooldowns.json`. See [`docs/usage-contract.md`](usage-contract.md) for the spend ledger format.

## Custom adapters and development

Drop custom adapter modules into `~/.config/sdd/adapters` (or point `SDD_ADAPTER_DIRS` at one or more colon-separated directories) to add new CLIs without forking the repo. Built-in adapters live in `src/adapters/`. Export `name`, `buildArgs`, `injectContract`, and `parseResult` (or a `capabilities` map for multi-kind tools) with no I/O inside the adapter itself. Discovery loads valid modules automatically, warns on malformed ones without crashing, and skips `_`-prefixed helpers and tests.

```bash
bun install
bun test            # full suite
bunx tsc --noEmit   # strict typecheck
```

`.claude-plugin/plugin.json` holds the single `version` source of truth, read at startup by `src/register.ts`. Set `SDD_LOG_JSON=1` for structured JSON logs on stderr, and `SDD_EXTRA_ENV=VAR1,VAR2` when a child CLI legitimately needs extra environment variables passed through the allowlist.

Found a bug or want to add an adapter? Open an issue or send a PR.
