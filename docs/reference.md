# sdd Reference

Detailed reference for `sdd`'s 15 MCP tools, 11 adapters, billing tiers, video pipeline setup, helper subagents, and CLI entrypoints.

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

### The 15 MCP tools

| Tool | What it does |
|---|---|
| `dispatch` | Start a background job (`adapter` or `"auto"`, `profile`, `exclude`, `kind`, `model`, `effort`, `readOnly`, `isolation: "worktree"`, `fallback`, `task`, `outputSchema`, `timeoutMs`, `images`/`audio`/`video` media paths — checked against the resolved KIND's capability `modalities` (e.g. agy `default` reads attachments, `image`/`vision` do not; codex attaches `images` on both kinds; grok declares none): routing skips incompatible candidates, an explicit adapter/kind is refused with `unsupported_modality`, whose `supporting` list names `adapter` (its default kind) or `adapter#kind`. whisper/shazam take one `audio` file, ffmpeg-frames one `video` file, in place of the prompt-as-path) |
| `ensemble` | Fan one review prompt across named `adapters` or a healthy `profile` panel (`exclude` drops targets) in parallel, wait with progress heartbeats, and return side-by-side verdicts |
| `gate` | Evaluate credit-pool health across Claude, Codex, AGY, and metered pools; return allow/STOP, shift recommendations, the chosen profile `target`, and an optional `panel` (`profile`, `exclude`, `panel: 1..10`; Floor-compatible JSON). Read-only: never commits a route selection |
| `status` | Non-blocking state check (`running`, `done`, `failed`, `cancelled`) plus elapsed time |
| `result` | Read `{status, summary, artifacts, raw, errorCode, logPath}` once a job settles |
| `wait` | Block until `all` (default) or `any` job in `jobIds` finishes, with progress notifications |
| `cancel` | Send `SIGTERM` to the job's process group, then escalate to `SIGKILL` after grace |
| `list_adapters` | List discovered built-in and external adapters, kinds, capabilities, input `modalities`, and `PATH` presence |
| `list_jobs` | Inspect active in-memory jobs plus recent settled runs from `~/.local/state/sdd/jobs.jsonl` |
| `list_models` | Query live model catalogs and supported effort tiers (`claude`, `codex`, `agy`, `grok`) |
| `check_adapter` | Run a sandboxed temp-dir liveness and auth probe (`ok`, `failed`, `timeout`, `present_unverified`, `missing`) |
| `usage` | Report `claude` weekly/Fable usage, `codex` and `agy` account quota (zero tokens), active cooldowns, and configured metered spend |
| `preflight` | Verify video-pipeline binaries (`yt-dlp`, `mlx_whisper`, `ffmpeg`, optional `uv`) |
| `session` | Multi-turn harness session (`action: turn \| status \| fork \| close`, `sessionId` — generated on the first turn if omitted, `prompt`, `adapter`, `profile`, `cwd`, `model`, `effort`, `readOnly`, `onQuota`, `allowHandoff`, `timeoutMs`). Daemon running: durable Session object (single-flight per session, `onQuota: "wait"` parks durably, cross-harness handoff). Daemon stopped: `turn` runs in-process (`mode: "standalone"`, resumes via `resumeSessionId`, refuses `onQuota: "wait"`); `status`/`fork`/`close` return `daemon_unavailable` (run `sdd daemon start`) |
| `workflow` | Durable multi-step run on the daemon (`action: start \| status \| signal`, `runId`, `steps` of `dispatch`/`session_turn`/`sleep`/`wait_signal`, `signalName` + `payload`). Daemon stopped: every action returns `daemon_unavailable` (`sdd daemon is not running — run sdd daemon start`) |

### Quota, cooldowns, and pacing

Every settled job writes one line to `~/.local/state/sdd/ledger.jsonl` (private `0600`, append-only), and recent job metadata persists in `~/.local/state/sdd/jobs.jsonl`.

`usage` pulls your live prepaid meters into one view: `claude` weekly + Fable usage (`claude -p "/usage"`, zero tokens), `codex` account windows and credits (`codex app-server`, zero tokens), `agy` Gemini and third-party (Claude/GPT) weekly and 5-hour windows (`agy usage`, zero tokens; windows `gemini-weekly`, `gemini-5h`, `third-party-weekly`, `third-party-5h`), active cross-process cooldowns (`~/.local/state/sdd/cooldowns.json`), and any configured metered spend pools. Call `usage({recent: N})` for recent jobs, or `usage({breakdown: true, days: N})` for daily and per-project totals.

`gate` evaluates pacing rules (`~/.config/sdd/router.json`) against rolling 24h samples (`~/.local/state/sdd/quota-samples.jsonl`) and recommends shifting when a prepaid pool is tight or stopped. Quota walls trigger an automatic cross-process cooldown; pass `adapter: "auto"` or `fallback: ["claude", "codex", "agy"]` on `dispatch` to route around cooled-down, stopped, or missing adapters automatically.

### Task profiles and weighted routing

A **task profile** is a named, ordered list of routing **targets**. Each target is an adapter plus optional defaults: `model`, `effort`, `kind`, `readOnly`, `serviceTier`, and a routing `weight`. A profile can also set profile-wide `readOnly` and `kind` defaults; a target's own value wins. Profiles live in `src/lib/task-profiles.ts` (pure, no I/O) and are merged with `~/.config/sdd/router.json` at call time.

Built-in profiles (model IDs verified 2026-12-19):

| Profile | Use | Targets, in order |
|---|---|---|
| `default` | Balanced general-purpose work | `claude:sonnet` `medium`, `codex:gpt-6.3-astra` `medium`, `agy:gemini-4-neon-medium` |
| `fast` | Cheap, quick spot-checks and small edits | `claude:haiku` `low`, `codex:gpt-6-luna` `low`, `agy:gemini-helium-low` |
| `spec` | Specs, plans and design write-ups | `claude:opus` `high`, `codex:gpt-6.3-astra` `high`, `agy:gemini-4-neon-high` |
| `code` | Implementation work that edits the tree | `claude:sonnet` `high`, `codex:gpt-6.3-astra` `high`, `agy:gemini-4-neon-high` |
| `review` | Read-only review and second opinions (profile `readOnly: true`) | `codex:gpt-6.3-astra` `high`, `claude:opus` `high`, `agy:gemini-4-neon-high` |
| `deep` | Deep analysis, subtle correctness, security-sensitive reasoning | `codex:gpt-6.3-astra` `xhigh`, `claude:opus` `xhigh`, `agy:gemini-4-neon-xhigh` |
| `vision` | Fuse a transcript and keyframes into one understanding JSON (`kind: "vision"`) | `agy:gemini-4-carbon-high` |
| `image` | Generate an image (`kind: "image"`, adapter-default image models) | `codex`, `agy` |
| `visual` | Read-only understanding of attached images (`images`, profile `readOnly: true`) | `claude:sonnet` `medium`, `codex:gpt-6.3-astra` `medium`, `agy:gemini-4-neon-medium` |
| `audio` | Read-only understanding of attached audio (`audio`, profile `readOnly: true`) | `agy:gemini-4-carbon-high` |
| `video` | Read-only understanding of attached video (`video`, profile `readOnly: true`) | `agy:gemini-4-carbon-high` |
| `transcribe` | Local speech-to-text transcription of an audio file | `whisper` |

**agy effort rule.** An agy model ID ending in `-low`, `-medium`, `-high`, or `-xhigh` already pins its reasoning tier, so an agy target never carries `effort` (router.json entries that set one get a warning and the effort is dropped). An explicit caller `effort` against such a model is refused with an error, never silently dropped; pick the model with the tier you want instead.

**Weights.** Every target has an effective weight: its own `weight`, else router.json `weights["adapter:model"]`, else `weights[adapter]`, else `1`. Weights must be finite and `>= 0`; invalid values are ignored with a warning (they never become `0`). Weight `0` removes a target from auto-routing in every mode.

**Deterministic weighted-deficit routing.** `routingMode` picks the order among targets that are equally healthy:

| `routingMode` | Order |
|---|---|
| `auto` (default) | Strict profile order, unless any target in the profile has an explicit weight (own or global); then weighted |
| `priority` | Strict profile order (weight-0 targets still excluded) |
| `weighted` | Weighted-deficit order |

Weighted order sorts targets by deficit, `targetShare - actualShare`, highest first. `targetShare` is weight / total weight. `actualShare` is the target's share of recent committed selections in the rolling `pacing.windowSeconds` window (default 24 h), read from `~/.local/state/sdd/route-history.jsonl` (private `0600`, append-only, 14-day retention). Ties break by higher weight, then profile order. The comparison is cross-multiplied with a scale-relative epsilon, so float noise never reorders a true tie and the same inputs always give the same order. No randomness is involved.

Health still comes first. The gate ranks healthy candidates by billing tier (prepaid, then local, then metered), then non-tight before tight, then verified meters before failed probes, and only then by weighted deficit or profile order. Weights cannot route prepaid work onto a metered key.

**Exclude.** `exclude` drops targets by bare adapter name (`agy`), `adapter:model` (`codex:gpt-6-luna`), or full target key. A target key is `adapter`, plus `#kind` for a non-default kind, plus `:model` when set (for example `agy#vision:gemini-4-carbon-high`).

**Route commits.** Only a committed selection counts toward `actualShare`. `dispatch` with `adapter: "auto"` commits the winning target after the job spawns successfully. `sdd route --commit` commits from the CLI. The `gate` MCP tool, `sdd gate`, plain `sdd route`, and `ensemble` never commit.

#### Using profiles on `dispatch` and `ensemble`

- **`dispatch(adapter: "auto", profile: "fast", prompt)`** routes to the best healthy target of the profile, and that target supplies `model`, `effort`, `kind`, `readOnly`, and `serviceTier`. Explicit caller args always win over target defaults, and target defaults win over profile defaults.
- **`dispatch(adapter: "codex", profile: "deep", prompt)`** keeps the named adapter and fills unset options from that adapter's target in the profile (`gpt-6.3-astra`, `xhigh`).
- **Unknown profiles are refused** (`unknown_profile`), never guessed. `task` (`default|review|code|spec`) remains a backward-compatible alias; `profile` wins when both are set.
- **Fallbacks never inherit the primary's spec.** When `fallback` moves a job to another adapter, it uses that adapter's own target. The primary's `model` and `serviceTier` never cross harnesses; `kind` and `readOnly` carry over, and a caller `effort` carries over only when the fallback accepts it.
- **`ensemble(profile: "review", prompt)`** builds the reviewer panel from every distinct healthy target of the profile, using cached limits only. Each reviewer gets its target's `model`, `effort`, and `serviceTier`, and `readOnly` defaults to `true`. Passing `adapters` with a profile restricts the panel to those adapters; `exclude` drops targets. Without a profile, `ensemble` still needs two or more `adapters`.

#### `~/.config/sdd/router.json` schema

The file is strict JSON; the comments below are annotations only. Every key is optional; a missing or malformed file falls back to the defaults, and invalid entries are dropped with a stderr warning instead of failing.

```jsonc
{
  "enabled": ["claude", "codex", "agy"],      // non-empty list restricts automatic routing to these adapters
  "disabled": ["grok"],                        // excluded from automatic routing and blocked by gate
  "billingTier": { "agy": "prepaid" },         // "prepaid" | "metered" | "local"
  "pacing": {
    "windowSeconds": 86400,                    // rolling window for quota samples and recent route counts
    "claude": { "weeklyHardStop": 90, "dailyBurst": 20, "fableHardStop": 75, "fableDailyBurst": 10 },
    "codex": { "window5hHardStop": 95, "weeklyHardStop": 90 },
    "agy": { "window5hHardStop": 95, "weeklyHardStop": 90 },  // gemini-* pool; claude-*/gpt-* models use third-party-*
    "shift": { "burstFrac": 0.7, "weeklyFrac": 0.7, "targetMaxPct": 80 }
  },
  "routingMode": "auto",                       // "auto" | "priority" | "weighted"
  "weights": { "codex": 2, "agy:gemini-helium-low": 0 },  // adapter or adapter:model → weight >= 0
  "profiles": {
    "fast": {                                  // overrides the built-in fast profile
      "targets": [
        { "adapter": "codex", "model": "gpt-6-luna", "effort": "low", "weight": 3 },
        { "adapter": "agy", "model": "gemini-helium-low", "weight": 1 },
        "claude"                               // a bare string is an adapter-only target
      ]
    },
    "audit": {                                 // a new profile needs at least one valid target
      "description": "Security audit",
      "readOnly": true,
      "targets": [{ "adapter": "codex", "model": "gpt-6.3-astra", "effort": "xhigh" }]
    }
  },
  "routeOrder": { "review": ["codex", "claude", "agy"] }  // legacy: reorders default/review/code/spec only
}
```

Precedence per profile: `profiles.<name>` beats legacy `routeOrder.<name>`, which beats the built-in. A `profiles` entry without a usable `targets` list overrides only `description`, `readOnly`, and `kind` of an existing profile. Legacy `routeOrder` keeps each named adapter's built-in target defaults, adds bare targets for adapters the profile lacks, and never touches `fast`, `deep`, `vision`, or `image`. A config with only `routeOrder` routes exactly as before profiles existed.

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

### Input modalities (`AdapterModalities`)

An adapter can accept media files alongside its text prompt. It says which ones by declaring `modalities`, an `AdapterModalities` record (`src/types.ts`) of optional boolean flags: `image`, `pdf`, `audio`, `video`. An absent flag means "not consumed". `dispatch` takes three matching media inputs, each an array of file paths (absolute or `cwd`-relative): `images[]`, `audio[]`, and `video[]`. Every path goes through the same barricade as `addDir`/`outputPath` before anything spawns: no leading `-`, no control characters, no credential directories, a relative path may not escape `cwd` via `..` or a symlink, and an absolute path is allowed but may not contain `..` segments. There is no `pdf[]` dispatch input: `pdf` is declared by `claude` and `agy` but dispatch only checks `image`/`audio`/`video`.

Modalities are checked against the **resolved kind's capability**, not the harness as a whole, because one harness can read attachments on one kind and ignore them on another:

| Adapter#kind | `modalities` | Media inputs it consumes |
|---|---|---|
| `claude` | `image`, `pdf` | `images[]` (listed in the prompt, parent dirs added via `--add-dir`) |
| `codex` (`default` and `image`) | `image` | `images[]` (attached with `-i`; a path containing a comma is refused) |
| `agy` (`default`) | `image`, `pdf`, `audio`, `video` | `images[]`, `audio[]`, `video[]` |
| `agy#image`, `agy#vision` | none | refused: neither kind reads attachments |
| `grok` (both kinds) | none | refused: neither kind forwards attachments |
| `whisper`, `shazam` | `audio` | exactly one `audio[]` file, used in place of the prompt-as-path |
| `ffmpeg-frames` | `video` | exactly one `video[]` file, used in place of the prompt-as-path |

- **Routing skips incompatible targets.** With `adapter: "auto"` (or a `fallback`), a candidate whose resolved kind lacks a requested modality is never picked.
- **An explicit adapter is refused, not degraded.** Naming an adapter/kind that lacks the modality fails with `unsupported_modality`. The error's `supporting` list names every capability that would accept the request, as `adapter` (its default kind) or `adapter#kind`.
- **Single-input harnesses take one file.** `whisper`, `shazam`, and `ffmpeg-frames` refuse more than one attachment and any media of the wrong type. Dispatch one job per file.

`list_adapters` reports each adapter's harness-level `modalities` object in its structured output (`{ name, binaryPresent, kinds, ..., modalities: { image: true, ... } }`, omitted when the adapter declares none). Its text line appends `modalities: image, pdf, audio, video` (in that order, only the flags that are set), for example `agy — binary present on PATH — kinds: default, image, vision · ... · modalities: image, pdf, audio, video`. This harness-level list must equal the union of its kinds' modalities (a test enforces it); the table above shows which kind actually reads the media.

### What pays for what

Spending prepaid plan quota that resets tonight is a very different choice from metering an API key per call. Check which bucket each CLI hits before fanning out:

| Harness | Auth | Billing |
|---|---|---|
| `claude` | Claude Code login or `ANTHROPIC_API_KEY` | Prepaid plan quota (or API key) |
| `codex` | OpenAI/ChatGPT login | Prepaid plan quota; `usage` shows remaining % and reset time |
| `agy` | `agy` login | Account-backed; `usage` shows remaining % per Gemini and third-party window (`agy usage`). Fails fast with `QUOTA_EXHAUSTED` (`scope=third-party` or `scope=individual`) plus `resets_in`; move Claude work to `claude` until reset |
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
bun run sdd profiles --json
bun run sdd route --profile fast --exclude agy --commit
bun run sdd gate --profile review --panel 3 --json
bun run sdd preflight
```

Profile and routing flags on `sdd gate` and `sdd route`:

| Flag | Effect |
|---|---|
| `sdd profiles [--json]` | Show the merged profiles (built-ins plus router.json) with each target's key, defaults, effective weight, and target share; `--json` adds `routingMode`, `configPath`, and global `weights` |
| `--profile <name>` | Route within a task profile. Wins over `--task`. An unknown name returns `allow: false` and exits `1` |
| `--task default\|review\|code\|spec` | Backward-compatible alias for `--profile` |
| `--exclude a,b` | Drop targets by adapter, `adapter:model`, or target key. Repeatable; lists accumulate |
| `--panel [N]` | Also return the top-N distinct healthy targets (`1..10`, default `10`). `sdd route --panel` prints one target per line |
| `--commit` | `sdd route` only: record the selection in route history so it counts toward weighted shares. `sdd gate --commit` is rejected |

Optional pacing, enabled/disabled roster, task profiles, weights, routing mode, and legacy route order live in `~/.config/sdd/router.json` (schema above); committed route selections persist in `~/.local/state/sdd/route-history.jsonl`; rolling quota samples persist in `~/.local/state/sdd/quota-samples.jsonl` and active cooldowns in `~/.local/state/sdd/cooldowns.json`. See [`docs/usage-contract.md`](usage-contract.md) for the spend ledger format.

## Custom adapters and development

Drop custom adapter modules into `~/.config/sdd/adapters` (or point `SDD_ADAPTER_DIRS` at one or more colon-separated directories) to add new CLIs without forking the repo. Built-in adapters live in `src/adapters/`. Export `name`, `buildArgs`, `injectContract`, and `parseResult` (or a `capabilities` map for multi-kind tools) with no I/O inside the adapter itself. If the adapter reads `opts.images`/`audio`/`video`, export `modalities` (an `AdapterModalities` record); on a multi-kind tool, declare it on each capability that actually consumes the media, since `dispatch` checks the resolved kind. Discovery loads valid modules automatically, warns on malformed ones without crashing, and skips `_`-prefixed helpers and tests.

```bash
bun install
bun test            # full suite
bunx tsc --noEmit   # strict typecheck
```

`.claude-plugin/plugin.json` holds the single `version` source of truth, read at startup by `src/register.ts`. Set `SDD_LOG_JSON=1` for structured JSON logs on stderr, and `SDD_EXTRA_ENV=VAR1,VAR2` when a child CLI legitimately needs extra environment variables passed through the allowlist.

Found a bug or want to add an adapter? Open an issue or send a PR.
