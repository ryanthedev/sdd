# sdd Reference

Detailed reference for `sdd`'s 17 MCP tools, 12 adapters, 2 decision providers (`gemini-decision-2`, `gpt-6-luna`), billing tiers, video pipeline setup, helper subagents, CLI entrypoints, and the optional Restate-backed durable daemon (sessions, workflows, warm quota pools).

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

### Named accounts

```sh
sdd account add claude work --login --activate [--plan max_20x] [--capacity 5h=20] [--reserve 10]
sdd account login claude work
sdd account set claude work [--plan <tier|auto>] [--capacity <n|win=n|auto>] [--reserve <pct|auto>] [--priority <n|auto>] [--explicit-only <true|false>] [--label <text>] [--json]
sdd account status [adapter] [name] [--view concise|capacity|windows|pace|routing] [--profile <p>] [--model <m>] [--refresh] [--json]
sdd account list [adapter] [--json]
sdd account use <adapter> <name> [--json]
sdd account env <adapter> [name]
sdd account remove <adapter> <name> [--purge] [--json]
```

`add <adapter> <name>` accepts one of `--dir <path>`, `--env-file <path>` or `--ambient`, plus `--label <text>`, `--priority <n>`, `--explicit-only`, `--activate` and `--json`. By default Claude, Codex and AGY get private 0700 homes under `$XDG_CONFIG_HOME/sdd/accounts` (normally `~/.config/sdd/accounts`). Other providers get a starter 0600 `.env`. Run `login <adapter> <name>` locally for interactive login or file instructions. `env` prints shell exports for directory accounts and refuses credential files. Removal keeps data unless you request `--purge`, which only deletes verified managed paths.

`add --login` runs the isolated interactive login before taking the accounts.json lock, then registers the account atomically; it registers and activates (`--activate`) only after the login and an independent status check both affirm authentication; a failed or unverified login registers nothing and leaves accounts.json untouched (exit 1). Under `--json` the vendor login's stdout goes to stderr so stdout stays valid JSON. Claude's plan tier is auto-detected from `claude auth status` JSON (`planTier`) after `add --login` or `login` when none is set. Without `--login`, a non-ambient `add` prints a `Next: sdd account login <adapter> <name>` hint. `add` also takes `--plan`, `--capacity` (`<n>` or `<window>=<n>[,...]`) and `--reserve <pct>`.

`set <adapter> <name>` updates routing metadata only (`planTier`, `capacity`, `reservePct`, `priority`, `explicitOnly`, `label`) under the accounts.json lock; `auto` (or an empty `--label`) clears a field. It never touches `kind`, `dir` or `envFile`.

`status [adapter] [name] [--refresh] [--json]` checks authentication and evaluates quota with the same probe, observation builder and evaluator as `gate`, so the two never disagree on multi-window harnesses (agy, Claude Fable). `--view` picks the output: `concise` (default: status, headroom, tier, usable units, reset ETA), `capacity` (every constraint's capacity/remaining/usable plus capacity-weighted pool totals), `windows` (raw windows, `*` marks the ones the gate judges for `--model`), `pace` (rolling-window rise per judged window; fewer than two samples prints `insufficient history`, never `0`), `routing` (a dry-run `gate` rank explanation honoring `--profile`/`--model`; never commits route history). Use `--account <name>` on gate, route, usage (with adapter) and session turn. HTTP dispatch, ensemble, gate, decide and session turns accept an optional `account` field. Switching the shared default via `use` updates the running daemon when healthy or the local accounts.json otherwise.

### The 17 MCP tools

| Tool | What it does |
|---|---|
| `accounts` | List metadata with `action: "list"` and optional `adapter`, or switch defaults with `action: "use"`, `adapter` and `account`. Each entry is allowlisted to `kind`, `planTier`, `capacity`, `priority`, `explicitOnly`, `reservePct`: never labels, emails, paths or credentials |
| `dispatch` | Start a background job (`adapter` or `"auto"`, `profile`, `exclude`, `kind`, `model`, `effort`, `readOnly`, `isolation: "worktree"`, `fallback`, `task`, `outputSchema`, `timeoutMs`, `images`/`audio`/`video` media paths — checked against the resolved KIND's capability `modalities` (e.g. agy `default` reads attachments, `image`/`vision` do not; codex attaches `images` on both kinds; grok reads media on `image` and `video`, not on `default`): routing skips incompatible candidates, an explicit adapter/kind is refused with `unsupported_modality`, whose `supporting` list names `adapter` (its default kind) or `adapter#kind`. whisper/shazam take one `audio` file, ffmpeg-frames one `video` file, in place of the prompt-as-path) |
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
| `usage` | Report `claude` weekly/Fable usage, `codex` and `agy` account quota (zero tokens), active cooldowns, and configured metered spend for harness adapters. Decision-provider budgets are not listed here; read them from a `decide` dry run's `budget` |
| `preflight` | Verify video-pipeline binaries (`yt-dlp`, `mlx_whisper`, `ffmpeg`, optional `uv`) |
| `session` | Multi-turn harness session (`action: turn \| status \| fork \| close`, `sessionId` — generated on the first turn if omitted, `prompt`, `adapter`, `profile`, `cwd`, `model`, `effort`, `readOnly`, `onQuota`, `allowHandoff`, `timeoutMs`). Daemon running: durable Session object (single-flight per session, `onQuota: "wait"` parks durably, cross-harness handoff). Daemon stopped: `turn` runs in-process (`mode: "standalone"`, resumes via `resumeSessionId`, refuses `onQuota: "wait"`); `status`/`fork`/`close` return `daemon_unavailable` (run `sdd daemon start`) |
| `decide` | Answer typed questions (`boolean` / `choice` / `score`) about a batch of items with calibrated probabilities from a metered decision provider, **in-process** (no child process, no job id). Inline `questions` + `items` OR `requestPath` (inside the cwd); optional `provider` (`auto` \| `gemini` \| `openai`), `model`, `dryRun` (estimate only, zero calls), `outputPath` (results JSON inside the cwd → `artifactPath`), `imageResolution` (`low` \| `medium` \| `high` \| `ultra_high`), `maxConcurrency` (1-32), `allowFallback` (move unanswered items off a quota wall), `timeoutMs` (whole-batch deadline). Spend is gated fail-closed by `budget.json` and recorded in the ledger. Returns `{provider, model, calibration, dryRun, results, usage, artifactPath?}`; a dry run also returns `estimate` and `budget`. See [Decision providers](#decision-providers-decide) |
| `workflow` | Durable multi-step run on the daemon (`action: start \| status \| signal`, `runId`, `steps` of `dispatch`/`session_turn`/`sleep`/`wait_signal`/`decide`, `signalName` + `payload`). Daemon stopped: every action returns `daemon_unavailable` (`sdd daemon is not running — run sdd daemon start`) |

### Quota, cooldowns, and pacing

Every settled job writes one line to `~/.local/state/sdd/ledger.jsonl` (private `0600`, append-only), and recent job metadata persists in `~/.local/state/sdd/jobs.jsonl`.

`usage` pulls your live prepaid meters into one view: `claude` weekly + Fable usage (`claude -p "/usage"`, zero tokens), `codex` account windows and credits (`codex app-server`, zero tokens), `agy` Gemini and third-party (Claude/GPT) weekly and 5-hour windows (`agy usage`, zero tokens; windows `gemini-weekly`, `gemini-5h`, `third-party-weekly`, `third-party-5h`), active cross-process cooldowns (`~/.local/state/sdd/cooldowns.json`), and any configured metered spend pools. Call `usage({recent: N})` for recent jobs, or `usage({breakdown: true, days: N})` for daily and per-project totals.

`gate` evaluates pacing rules (`~/.config/sdd/router.json`) against rolling 24h samples (`~/.local/state/sdd/quota-samples.jsonl`) and recommends shifting when a prepaid pool is tight or stopped. Quota walls trigger an automatic cross-process cooldown; pass `adapter: "auto"` or `fallback: ["claude", "codex", "agy"]` on `dispatch` to route around cooled-down, stopped, or missing adapters automatically.

**Fable needs a Fable limit.** For a Fable model (`fable`, `claude-fable-*`), a Claude account whose usage report was read and lists no `Current week (Fable)` meter is not eligible: its candidate is `STOP` with `policyRefusal` and the reason `this account has no Fable limit on its plan, so Fable is not included`. Such a plan (for example Pro) ends a Fable run at once with "requires usage credits". The gate then picks another account by the usual rules, or stops when there is none; an explicitly requested account is refused, never swapped. `gate`, `sdd route`, `sdd account status --view routing`, `dispatch` routing and the daemon's `route` all read this from one decision (`claudeFableAccess` in `src/lib/credit-policy.ts`). Other models, and requests without a model, are unaffected.

Only positive evidence counts as "no Fable limit". The parser asserts it (`confirmedAbsent: ["weekly-fable"]` on the snapshot) only when it read the all-models weekly meter and understood every meter line. A failed read (`limits unavailable`), a snapshot with no assertion (an older cache or daemon journal entry), a renamed meter (`Fable 5.2` → `weekly-fable-5-2`), or a Fable line it could not quantify is **unknown**, and unknown routes exactly as before.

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

**Route commits.** Only a committed selection counts toward `actualShare`. `dispatch` with `adapter: "auto"` commits the winning target after the job spawns successfully. `sdd route --commit` commits from the CLI, and `POST /v1/gate` commits only with `commit: true`. The `gate` MCP tool, `sdd gate`, plain `sdd route`, and `ensemble` never commit.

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

## The 12 adapters

One adapter maps to one underlying CLI. Tools that do more than one job expose extras as `kind` values (`agy` has `default`/`image`/`vision`; `codex` has `default`/`image`; `grok` has `default`/`image`/`video`; `image-api` has only `image`).

| Group | Adapter | What it runs |
|---|---|---|
| Agent harnesses | `claude` | Review or implementation via `claude -p --no-session-persistence`. Supports `model` (`opus`/`sonnet`/`fable`/`haiku` — Claude 5.5/5.2 generation or full IDs), `effort` (`low..max`), `readOnly`, and `addDir` |
| | `codex` | Review or implementation (`gpt-6.3-astra` default) with per-call `model`, `effort` (`low..persistent`), `serviceTier`, `readOnly`, and `addDir` |
| | `agy` | Review / implement. Supports `model` (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-helium`, `claude-opus-5-5`, `claude-sonnet-5-5`), `effort` (`low..max`), `readOnly` (reads files by exact path only (agy reports no listing or search tool); no shell, writes, MCP or URL fetches; plan files may still land under `~/.gemini/antigravity-cli/brain/`, unverified under the deny list), and `addDir` |
| | `grok`, `kimi`, `qwen`, `mistral` | Second opinions from xAI (`grok-4.7`/`4.6`), Moonshot, Alibaba, and Mistral (`readOnly` on `grok`/`mistral`; `model` on `grok`/`kimi`) |
| Image and vision | `agy` / `codex` (`kind: "image"`) | Text-to-PNG generation written to a verified `outputPath` (PNG magic-byte checked) |
| | `image-api` | Make or edit one PNG by API key through Vercel AI Gateway (`nano-banana-3`, `seedream-5.5`, `gpt-image-2.6`). Metered; see [Pictures by API key](#pictures-by-api-key-image-api) |
| | `grok` (`kind: "image"`, `kind: "video"`) | Make or edit one picture or one MP4 clip through xAI's media API, not the grok CLI. Metered; see [Pictures and clips from xAI](#pictures-and-clips-from-xai-grok) |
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
| `grok` (`default`) | none | refused: the CLI cannot attach a file |
| `grok#image` | `image` | `images[]`, up to 5 PNG, JPEG or WebP pictures to edit or combine |
| `grok#video` | `image`, `video` | `images[]` (frames or references, up to 14) or one `video[]` clip to edit or extend |
| `image-api#image` (its default) | `image` | `images[]`, up to 10 PNG, JPEG or WebP pictures to edit or combine |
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
| `grok#image`, `grok#video` | `XAI_API_KEY` | Metered per picture or per second; needs a `grok` budget block |
| `image-api` | `AI_GATEWAY_API_KEY` | Metered per picture; needs an `image-api` budget block |
| `yt-dlp`, `whisper`, `ffmpeg-frames`, `shazam` | None | Free and local (`shazam` auto-provisions via `uv` on first run) |

Per-CLI flags, capabilities, and gotchas live in [`skills/subagent-driven-development/references/harnesses.md`](../skills/subagent-driven-development/references/harnesses.md), while orchestration rules and recipes live in [`skills/subagent-driven-development/SKILL.md`](../skills/subagent-driven-development/SKILL.md).

## Pictures by API key (`image-api`)

`image-api` makes or edits one picture per job through [Vercel AI Gateway](https://vercel.com/docs/ai-gateway). Every job spends money. The image kinds of `agy`, `codex` and `grok` are separate.

```jsonc
dispatch({ "adapter": "image-api", "model": "seedream-5.5", "prompt": "Extend the beach to the right",
           "images": ["beach.png"], "outputPath": "/abs/wide.png", "params": { "size": "2048x864" } })
```

**Setup**

1. Put `AI_GATEWAY_API_KEY` in the environment, or as a line in `~/.config/sdd/.env` (`$XDG_CONFIG_HOME/sdd/.env` when set). That file must be your own regular file, not writable by group or others.
2. Add a budget block to `~/.config/sdd/budget.json`. There is no built-in default: without the block every job is refused.

```json
{ "image-api": { "dailyUsd": 2, "monthlyUsd": 20 } }
```

**Models and parameters.** `params` takes only the parameters of the chosen model. Any other one is refused.

| `model` | Gateway id | `params` |
|---|---|---|
| `nano-banana-3` (default) | `google/gemini-nano-banana-3` | `aspect` such as `"16:9"` (default `21:9`), `resolution` `1K`\|`2K`\|`4K` (default `2K`) |
| `seedream-5.5` | `bytedance/seedream-5.5` | `size` (default `2048x864`): 921600 to 8294400 pixels, ratio 1:16 to 16:1 |
| `gpt-image-2.6` | `openai/gpt-image-2.6-sunburst` | `size` (default `2048x864`): edges multiples of 16, longest edge at most 3840, ratio at most 3:1, 655360 to 8294400 pixels; `quality` `low`\|`medium`\|`high` (default `high`) |

The gateway decides which `aspect` values nano-banana-3 accepts. `outputPath` is required and ends in `.png`. `images[]` takes up to 10 pictures, at most 30 MB each and 60 MB together. The prompt reaches the image model unchanged, so `outputSchema` is refused. `readOnly` and `isolation` are refused too.

**Estimated prices.** These come from calls measured on 2026-12-24 and are rounded up. They are estimates for the budget check, not a price list. Preview one with `dryRun: true`.

| Model | Estimate per picture |
|---|---|
| `nano-banana-3` | 1K $0.06, 2K $0.09, 4K $0.16 |
| `seedream-5.5` | $0.02 up to 2601123 pixels, $0.035 up to 4624220, $0.06 above; plus $0.01 per input picture |
| `gpt-image-2.6` | $0.03 up to 1.8 megapixels, $0.07 above; plus $0.015 per input picture |

**What a job does**

- It sends exactly one request: no retry, no redirect, no other model. It waits up to 10 minutes for the reply and reads at most 200 MB of it.
- `done` means a PNG is at `outputPath`. The summary gives the model, real size, real cost and seconds.
- A paid picture is kept even when the job fails. If it has the wrong size (`nano-banana-3`: more than 2% off the aspect), the job is `failed`, and the summary and `artifacts` name the saved file. A JPEG or WebP reply also fails and is saved beside `outputPath` under its own extension.
- If the connection fails after sending, or the reply is too large, the summary says the request may have been billed.
- Auto routing never picks it: no built-in profile lists it, and its billing tier is `metered`. If you add it to a profile, auto routing also needs `allowMetered: true`.

To compare models, start one dispatch per model side by side, each with its own `outputPath`. The [`image-generation`](../skills/image-generation/SKILL.md) skill covers choosing a model and writing the prompt.

## Pictures and clips from xAI (`grok`)

`grok#image` makes or edits one picture and `grok#video` makes, edits or extends one MP4 clip through [xAI's media API](https://docs.x.ai). Every job spends money. The grok CLI is not used: only the `default` kind (text) runs it.

```jsonc
dispatch({ "adapter": "grok", "kind": "video", "prompt": "The camera drifts slowly to the right",
           "images": ["first-frame.png"], "outputPath": "/abs/clip.mp4", "params": { "duration": 6, "resolution": "720p" } })
```

**Setup**

1. Put `XAI_API_KEY` in the environment, or as a line in `~/.config/sdd/.env` (same file rules as for `image-api`). It is the only key xAI takes, for the CLI as well.
2. Add a `grok` budget block to `~/.config/sdd/budget.json`. There is no built-in default: without the block every picture and clip is refused.

```json
{ "grok": { "dailyUsd": 5, "monthlyUsd": 40, "allowUnpricedModels": true } }
```

The block covers the whole adapter, so once it exists **text jobs on grok count against it too**. They report no cost: they are refused unless the block has `"allowUnpricedModels": true`, and then each one counts as $0.25.

**Pictures (`kind: "image"`)**

| `model` | `params` |
|---|---|
| `grok-imagine-image-2.0` (default) | `aspect_ratio`, `resolution` `1k`\|`1.5k`\|`2k` (default `1k`), `quality` `low`\|`medium`\|`auto` (default `auto`; xAI refuses `high`) |
| `grok-imagine-image` | `aspect_ratio`, `resolution` |

- `aspect_ratio`: `1:1` `3:4` `4:3` `9:16` `16:9` `2:3` `3:2` `9:19.5` `19.5:9` `9:20` `20:9` `1:2` `2:1` `21:9` `5:2` `auto`. Left out, xAI chooses.
- `images[]` takes up to 5 PNG, JPEG or WebP pictures to edit or combine, at most 30 MB each and 60 MB together. The prompt can name them `<IMAGE_0>`, `<IMAGE_1>`.
- xAI returns JPEG. With an `outputPath` ending in `.jpg` or `.jpeg` the bytes are saved as they are. With `.png` they are converted, which needs a bun with `Bun.Image`; without it the job is refused before anything is sent. If converting fails, the original is kept beside `outputPath` and named in the result.

**Clips (`kind: "video"`).** `params.mode` chooses the request. `outputPath` ends in `.mp4`. Clips include a soundtrack.

| `mode` | Input | Models | Other `params` |
|---|---|---|---|
| `text` (default without media) | none | all three | `duration`, `resolution`, `aspect_ratio` |
| `animate` (default with one image) | one image, the first frame | all three | `duration`, `resolution` |
| `frames` | two images: first and last frame. The same path twice makes a loop | `grok-imagine-video-1.5` | `duration`, `resolution` |
| `reference` | images of a style, character or product, named `<IMAGE_0>` and so on in the prompt | `grok-imagine-video-1.5` (up to 14 images, 15 s), `grok-imagine-video` (up to 7 images, 10 s) | `duration`, `resolution` up to `720p`, `aspect_ratio`, `voices` |
| `edit` | one `video[]` clip, up to 8.7 s | `grok-imagine-video` | none |
| `extend` | one `video[]` clip, 2 to 15 s | `grok-imagine-video` | `duration`: the added part, 2 to 10 s |

- Models: `grok-imagine-video-1.5` (default), `grok-imagine-video-1.5-lite` (cheap), `grok-imagine-video` (the default for `edit` and `extend`).
- `duration` is a whole number of seconds from 1 to 15, default 6. `resolution` is `480p`, `720p` (default) or `1080p`; `grok-imagine-video` goes up to `720p`.
- `aspect_ratio`: `1:1` `16:9` `9:16` `4:3` `3:4` `3:2` `2:3` `21:9` `5:2`. `animate` and `frames` refuse it, because the first frame sets the shape.
- `voices` (`grok-imagine-video-1.5` only): 1 to 3 preset voice ids such as `"eve"`, named `<AUDIO_0>` in the prompt.
- Two or more images without a `mode` are refused, and so is every combination the table does not list. Nothing is ignored.
- A source clip must be an MP4 of at most 100 MB.

**Estimated prices**, for the budget check only. Preview one with `dryRun: true`. The result and the ledger hold the amount xAI reports.

| Model or mode | Estimate |
|---|---|
| `grok-imagine-image-2.0`, `low` (and `auto` without input pictures) | 1k $0.04, 1.5k $0.05, 2k $0.06; plus $0.01 per input picture |
| `grok-imagine-image-2.0`, `medium` (and `auto` when editing) | 1k $0.06, 1.5k $0.07, 2k $0.08; plus $0.01 per input picture |
| `grok-imagine-image` | $0.02; plus $0.01 per input picture |
| `grok-imagine-video-1.5` | per second: 480p $0.08, 720p $0.14, 1080p $0.25; plus $0.01 per input picture |
| `grok-imagine-video-1.5-lite` | per second: 480p $0.02; the real 720p and 1080p prices are not known, so the 1.5 ones are used; plus $0.01 per input picture |
| `grok-imagine-video` | per second: 480p $0.05, 720p $0.07; plus $0.01 per input picture |
| `edit` | $0.70: $0.08 per second for the longest source, since the length is not known when pricing |
| `extend` | $0.08 per added second plus $0.15 |

**What a job does**

- It sends exactly one paid request and never repeats it. The prompt goes unchanged, so `outputSchema` is refused, and `readOnly` and `isolation` are refused too.
- For a clip it then asks xAI for the state every few seconds and downloads the file when it is ready. Both are free and are retried. The whole job has about 15 minutes; `timeoutMs` can make that shorter.
- As soon as xAI accepts a clip, its request id is in the result, also when the job is cancelled or times out. Fetch a paid clip later with `GET https://api.x.ai/v1/videos/<request id>` and the same key; the reply holds a temporary link.
- `done` means a real file of the promised type is at `outputPath`. The summary gives the model, what was asked for, the cost, the seconds the job took and the path; for a clip also its length and request id.
- Auto routing never picks it: no built-in profile lists grok. The `video` profile is about understanding a clip, not making one.
- Because grok has priced kinds, `check_adapter` does not probe it and reports `present_unverified`.

## Decision providers (`decide`)

`decide` asks a metered decision model typed questions about a batch of items and returns probabilities, not prose. It runs in the MCP server process through `runDecisionBatch` (`src/decisions/`): no child process, no `JobStore`, and no job id. The same engine backs the `sdd decide` CLI and the `RunWorkflow` `decide` step.

| Provider | Alias (`provider`) | Model | Parts it reads | Key (env, else `~/.config/sdd/.env`) |
|---|---|---|---|---|
| `gemini-decisions` | `gemini` | `gemini-decision-2` (Gemini Decisions API) | text, json, image, audio, video, pdf | `GEMINI_API_KEY` |
| `openai-decisions` | `openai` | `gpt-6-luna` (OpenAI logprobs) | text, json, image | `OPENAI_API_KEY` |

Both list at $0.10 per million input tokens (openai cached input $0.01), with no output charge.

- **Questions.** `boolean` returns `probability` (P(true)) and `answer`. `choice` (at least two `options`) returns `choice` and per-label `probabilities`. `score` (one string `rubric`) returns `expectedScore` and per-score `probabilities`. Legacy `noul`/`predicate` read as `boolean` and `state` as `choice`.
- **Items.** Each item has an `id` and a `parts` list: `text`, `json`, or `image`/`audio`/`video`/`pdf` with a local `path`, an https `uri`, or base64 `data`. Local paths must stay inside the server's cwd.
- **Routing.** `provider: "auto"` (the default) tries `gemini-decisions`, then `openai-decisions`. It skips a provider that lacks a part's modality, doesn't serve the requested model, has no key, is cooling down, or fails its budget check. Items with audio, video, or pdf parts are pinned to `gemini-decisions`. An explicit provider is never replaced: if it can't run, the call is refused with the reason, and `skipped` lists every provider passed over.
- **Fallback.** `allowFallback: true` moves unanswered items to the next compatible provider when one hits a quota or rate-limit wall. That provider runs its own default model against its own budget. Without it, the batch stops (`stopped: "circuit"`).
- **Cost check first.** `dryRun: true` validates the request and returns the routed `provider`/`model`, an `estimate` (`items`, `calls`, `inputTokens`, `costUsd`, `problems`), and the provider's `budget` (`limits`, `spend`, `capUsd`), with zero provider calls.
- **Budgets.** Each provider has its own fail-closed daily and monthly budget in `~/.config/sdd/budget.json` (`gemini-decisions`, `openai-decisions`; $5/$50 by default), and the request's `maxCostUsd` (default $1.00) caps one batch. `gemini-decisions` inherits the legacy `gemini` block's limits. Every batch writes a sanitized ledger line per provider used (counts and cost only). The full contract is in [`docs/usage-contract.md`](usage-contract.md).
- **Calibration.** Results report `calibration: "native"`: probabilities come from the model's own distribution. That calibration has not been measured on your data, so rank by the probabilities and don't threshold them.

`maxCostUsd` lives in the request, not in the tool args. To set it, pass a `requestPath` file instead of inline `questions` + `items`.

The `sdd:decision-judge` subagent wraps the whole loop: build the batch, dry-run it, run it, and return a ranked list.

## Durable daemon (Restate)

`dispatch`, `ensemble`, `wait`, and the rest of the job tools run in the MCP server process: a job lives as long as that process does. The optional **sdd daemon** adds work that must outlive it: multi-turn sessions, multi-step workflows that sleep or wait for a human, and quota waits that last hours. It is built on [Restate](https://restate.dev) durable execution and lives in `src/daemon/`.

### Architecture

Two local processes, both bound to loopback (`127.0.0.1`) by default:

| Process | Port | Role |
|---|---|---|
| `restate-server` | `8080` ingress, `9070` admin + Admin UI | Durable execution engine. Journals every step, timer, and state write under `~/.local/state/sdd/restate/`, and replays them after a crash or restart |
| sdd Bun worker (`bun run src/daemon/worker.ts`) | `9080` | The Restate service endpoint. Serves the four services below plus a fast `GET /healthz` (`{ok, version, services}`) |

The worker serves four Restate services:

| Service | Restate type | What it holds |
|---|---|---|
| `QuotaPool` | Virtual object, keyed by adapter | Warm account-limits snapshot, cooldown, and 24 h route commits for one harness. A self-scheduling poll loop re-probes every 3 min (backoff on probe failures). `sdd daemon start` bootstraps polling for `claude`, `codex`, and `agy` |
| `Session` | Virtual object, keyed by session id | One multi-turn conversation: turns, current adapter, vendor session id, cwd, profile. Single-flight: one turn at a time per session |
| `RunWorkflow` | Workflow, keyed by run id | One ordered multi-step run (`dispatch`, `session_turn`, `sleep`, `wait_signal`, `decide`) with live status and named signals |
| `HarnessService` | Stateless service | Durable one-shot `dispatch` (with `onQuota` recovery), concurrent `ensemble`, and `route`, which reads every candidate's warm `QuotaPool` state through its shared (non-blocking) handler |

Every side effect inside a service (spawning a harness, probing limits, recording a cooldown or route commit) runs in a journaled `ctx.run` step, so a replay never re-runs a finished harness. Time comes from the journaled clock; durable waits use `ctx.sleep` and durable promises, so a quota park or a `wait_signal` survives a daemon restart. The harness itself still runs through the same `JobStore` as `dispatch`, with the same argv barricade, env allowlist, contract-marker check, and ledger line.

**Restate Admin UI:** open `http://127.0.0.1:9070` to inspect invocations, journals, `Session` and `QuotaPool` state, and running workflows. It is loopback-only, like every daemon address.

### Running the daemon

Prerequisite: `restate-server` on `PATH` (see Restate's install docs). The worker runs from this checkout with `bun`; the Restate SDK comes from `bun install`.

| Command | Effect |
|---|---|
| `sdd daemon start` | Spawn `restate-server`, wait for ingress and admin health, spawn the worker, wait for `/healthz`, register the worker deployment with the admin, then start `QuotaPool` polling. Prints the ingress, Admin UI, and worker URLs. Already healthy: reports `already running`. Exits `1` if the daemon is unhealthy or any poll bootstrap failed |
| `sdd daemon stop` | `SIGTERM` the worker, then restate, escalating to `SIGKILL` after a grace. Only pids recorded in the private pid file whose command line still matches are signalled |
| `sdd daemon status` | Health of restate and the worker, pids, URLs, worker version, and served services. Exits `0` only when healthy |
| `sdd daemon install` | Write the restate config and two LaunchAgents (`dev.ryanthedev.sdd.restate`, `dev.ryanthedev.sdd.worker`) to `~/Library/LaunchAgents` and bootstrap them into `gui/<uid>` with `RunAtLoad` + `KeepAlive`, so the daemon survives logout and reboot. Replaces loaded agents. launchd needs absolute paths, so `restate-server` and `bun` must resolve on `PATH`; the worker plist bakes in the current `PATH` so it can find harness CLIs |
| `sdd daemon uninstall` | Boot out both LaunchAgents and remove their plists |

Every subcommand takes `--json`. `start` and `install` are alternatives: with the LaunchAgents loaded, `start` refuses (`endpoints are already served by another process`). A per-state-dir lock serializes concurrent `start`/`stop`/`install`/`uninstall` calls.

Files under `${XDG_STATE_HOME:-~/.local/state}/sdd/`: `restate.toml` (generated; binds ingress and admin to the daemon host and pins the node name, so a hostname change cannot orphan the store), `restate/` (Restate's durable store), `daemon-pids.json` (`0600`), `daemon.lock`, and `logs/restate.log` / `logs/worker.log`.

Addresses can be overridden through the environment, and nothing widens the host implicitly (`0.0.0.0` only when you set it):

| Variable | Default |
|---|---|
| `SDD_DAEMON_HOST` | `127.0.0.1` (worker bind address) |
| `SDD_WORKER_PORT` | `9080` |
| `SDD_RESTATE_URL` | `http://127.0.0.1:8080` (ingress) |
| `SDD_RESTATE_ADMIN_URL` | `http://127.0.0.1:9070` (admin) |

### Local HTTP API (`/v1`) and `SddHttpClient`

The worker also serves a local HTTP/JSON API at `http://127.0.0.1:9080/v1/` (`src/daemon/http-api.ts`) on the same port. It is for callers that are not MCP clients: Omni Floor, theGrid, and scripts. Every route delegates to the same code the MCP tools run (`runGate`, the `decide`, `dispatch`, `ensemble`, `wait`, `cancel` and `list_jobs` tools, and the Restate daemon client). It never reimplements them.

| Route | Method | Does |
|---|---|---|
| `/v1/health` | `GET` | `{ok, apiVersion: "v1", instanceId, version, services, endpoints}` |
| `/v1/overview` | `GET` | `{ok, version, instanceId, pools, poolTotals, jobs, spend, plugins, profiles}` uses cached pool data and includes up to ten recent jobs with metadata only. Each pool adds `planTier`, `capacitySummary` `{unit, total, remaining, usable, source}` and `resetsAt` (epoch ms; unknown is `null`, never `0`); `poolTotals[]` is one deduplicated capacity-weighted rollup per prepaid harness and unit, with `unknownAccounts` and `complete: false` when coverage is incomplete. Excludes prompts, results, logs, emails, labels and paths. |
| `/v1/plugins` | `GET` | `{ok, dirs, plugins, skipped}` inspects configured directories using normal plugin trust checks and loads adapter modules. Includes bundle names, numeric versions (otherwise null), profiles, billing tiers and adapter capabilities. Skipped entries contain only the directory. Omits environment settings, preflight commands and raw errors. |
| `/v1/accounts` | `GET` | Account names, active selections, schema version and allowlisted entry metadata (`kind`, `planTier`, `capacity`, `priority`, `explicitOnly`, `reservePct`) only: never labels, emails, paths or credentials |
| `/v1/accounts/:adapter/use` | `POST` | Send `{"account":"work"}` to change the default and clear cached limits |
| `/v1/adapters` | `GET` | `list_adapters` (kinds, capabilities, `modalities`, `PATH` presence) |
| `/v1/profiles` | `GET` | `sdd profiles` (each profile's targets with effective weight and target share) |
| `/v1/gate` | `POST` | `gate`, plus optional `cachedOnly` and `commit`. Read-only by default; `commit: true` appends the chosen route to `route-history.jsonl` when the decision allows (unlike the MCP `gate` tool, which never commits) |
| `/v1/decide` | `POST` | `decide` (in-process, fail-closed budget). A body that names a local path (`requestPath`, `outputPath`, a media `path`) must give an absolute `cwd` |
| `/v1/dispatch` | `POST` | `dispatch` requires absolute `cwd`. Accepts optional `callerDepth`, `idempotencyKey`, `wait: true` and `waitTimeoutMs` (max `600000`) to block until the job settles |
| `/v1/events` | `GET` | Server-sent job events with optional `jobIds`, `afterSeq` and `instanceId` query parameters |
| `/v1/jobs` | `GET` | `list_jobs` (the worker's live jobs plus settled history it loaded from `jobs.jsonl` at startup; jobs another process spawned after that are not seen); optional `?state=running\|done\|failed` |
| `/v1/jobs/wait` | `POST` | `{jobIds, mode?, timeoutMs?}` waits for `all` (default) or `any`, up to 600000 ms. Returns `done`, `stillRunning`, `unknown` and terminal `results` |
| `/v1/jobs/:id` | `GET` | `status` + `result` (one job report) |
| `/v1/jobs/:id/wait` | `POST` | `wait` (`timeoutMs`, max `600000`) |
| `/v1/jobs/:id/cancel` | `POST` | `cancel` |
| `/v1/ensemble` | `POST` | `ensemble` requires absolute `cwd` |
| `/v1/sessions/:id/turns` | `POST` | Durable turn with optional `account` |
| `/v1/sessions/:id/turn` | `POST` | `session` `turn` (always durable) |
| `/v1/sessions/:id` | `GET`, `DELETE` | `session` `status` / `close` |
| `/v1/workflows/:id/start` | `POST` | `workflow` `start` (all five step kinds). Local media in a `decide` step requires an absolute step or workflow `cwd`. The step value takes precedence. An absent or relative effective root returns 400 `cwd_required` |
| `/v1/workflows/:id` | `GET` | `workflow` `status` |
| `/v1/workflows/:id/signal` | `POST` | `workflow` `signal` (`{name, payload?}`) |

Request bodies are JSON objects up to 4 MiB (`413 payload_too_large` above that). Schemas are strict, so an unknown or misspelled key is a `400`, never dropped. Every error body is `{ok: false, code, error, details?}`, with error text bounded and secrets redacted. An unknown path is `404 not_found`; a wrong method is `405` with an `Allow` header.

Dispatch and ensemble reject missing or relative `cwd` with HTTP 400. Forward the caller’s nonnegative nesting depth with `callerDepth`. Retrying an identical dispatch with the same stored key returns its job ID. Reusing the key for a different dispatch returns `409 idempotency_conflict`.

Open `eventsUrl({ jobIds, afterSeq, instanceId })` with a streaming client. The URL encodes the job ID array as a comma-separated filter. The stream sends `job.started` and `job.completed` metadata and a keepalive comment every 15 seconds. Up to 32 streams can connect by default (HTTP 429 at capacity). Without a cursor the stream starts live. To resume, pass the last event’s sequence number as `afterSeq` and its worker `instanceId`. Replay excludes that sequence. On `reconcile`, refresh job state and discard the stale cursor because the buffer overflowed or the worker changed.

Things that differ from the MCP tools:

- **Jobs belong to the worker.** `/v1/dispatch` and `/v1/ensemble` spawn in the worker's own `JobStore`. A job id from the MCP server is unknown to `/v1/jobs/:id`, and the other way round.
- **Sessions and workflows never fall back.** There is no standalone turn. If Restate ingress is unreachable the route returns `503 daemon_unavailable`. An upstream `404` stays `404 not_found`; any other upstream error is `502 daemon_error`.

The API is unauthenticated, so it answers **loopback peers only** (`127.0.0.0/8`, `::1`, IPv4-mapped loopback), whatever `SDD_DAEMON_HOST` says. Any other peer, or one whose address is unknown, gets `403` with code `forbidden_remote_client`. The request headers must look local too (a DNS-rebinding guard): `Host` must be literally `127.0.0.1`, `localhost` or `[::1]` with an optional port, and an `Origin` header, when present, must be `http://` or `https://` plus one of those same authorities. A loopback peer that fails either check also gets `403 forbidden_remote_client`. So call the API as `http://127.0.0.1:<port>`; a `127.0.0.2` URL passes the client's own origin check but is refused by this guard. `/healthz`, `/discover` and the Restate service routes keep the configured bind. If the worker binds a specific non-loopback address, `/v1` cannot be reached at all; with `0.0.0.0` it is reachable at `http://127.0.0.1:<port>/v1/`.

**`SddHttpClient` (`src/client.ts`).** A typed TypeScript client, exported as the package subpath `sdd/client`. It has one method per route and re-exports the request and response types:

```ts
import { createSddHttpClient, SddHttpError } from "sdd/client"; // or "./src/client.ts" in this repo

const sdd = createSddHttpClient(); // http://127.0.0.1:9080
const { jobId } = await sdd.dispatch({ adapter: "auto", profile: "review", prompt: "Review the diff", cwd: "/abs/repo" });
const done = await sdd.waitJob(jobId, { timeoutMs: 600_000 });
```

| Method | Route |
|---|---|
| `overview()`, `plugins()` | `GET /v1/overview`, `GET /v1/plugins` |
| `accounts()`, `useAccount(adapter, account)` | `GET /v1/accounts`, `POST /v1/accounts/:adapter/use` |
| `health()`, `adapters()`, `profiles()` | `GET /v1/health`, `/v1/adapters`, `/v1/profiles` |
| `gate(req)`, `decide(req)`, `dispatch(req)`, `ensemble(req)` | `POST /v1/gate`, `/v1/decide`, `/v1/dispatch`, `/v1/ensemble` |
| `eventsUrl(opts?)`, `waitJobs(req)` | `GET /v1/events` (URL only), `POST /v1/jobs/wait` |
| `listJobs()`, `getJob(id)`, `waitJob(id, opts?)`, `cancelJob(id)` | `/v1/jobs`, `/v1/jobs/:id`, `.../wait`, `.../cancel` |
| `sessionTurn(id, req)`, `sessionStatus(id)`, `sessionClose(id)` | `/v1/sessions/:id/turn`, `GET` / `DELETE /v1/sessions/:id` |
| `workflowStart(id, req)`, `workflowStatus(id)`, `workflowSignal(id, name, payload?)` | `/v1/workflows/:id/start`, `/v1/workflows/:id`, `.../signal` |

- **Origin.** `baseUrl` defaults to `SDD_DAEMON_URL`, else `http://${SDD_DAEMON_HOST}:${SDD_WORKER_PORT}`. It must be a bare loopback origin (`localhost`, `127.x.x.x` or `[::1]`, no path, query or credentials), or the client throws a `TypeError`. The default is computed when the module loads, so with a widened `SDD_DAEMON_HOST=0.0.0.0` the import itself throws, even if you pass `baseUrl`. Set `SDD_DAEMON_URL=http://127.0.0.1:9080` in that case.
- **Errors.** A non-2xx response throws `SddHttpError` with `status`, `code` (from the error body) and the parsed `body`. Redirects are not followed.
- **Deadline.** `timeoutMs` (default 11 min) is the transport deadline, separate from server-side waits. Ids are path-encoded; `.`, `..` and blank ids are refused.
- **`fetch`** can be injected for tests.

#### Daemon job plane (`SDD_JOB_PLANE=daemon`)

By default the MCP server runs jobs in its own in-process `JobStore` (`LocalJobBackend`). Setting `SDD_JOB_PLANE=daemon` explicitly makes `src/register.ts` route the six job tools (`dispatch`, `status`, `result`, `wait`, `cancel`, `list_jobs`) through `DaemonJobBackend` (`src/tools/job-backend.ts`), which forwards them to the running daemon's `/v1` API. Tool schemas are unchanged. Unset, empty or `local` keeps the local plane; nothing probes for a daemon, and any other value refuses to start. The server banner then ends with `[job plane: daemon]`. This is what makes MCP-dispatched jobs visible to `sdd wait` and `GET /v1/events`.

- **Dispatch request.** The dispatch `cwd` is resolved to an absolute path against the MCP server's cwd, and relative `outputPath`, `outputDir`, `cookies`, `addDir`, `images`, `audio` and `video` are made absolute against it. Paths the barricade would refuse are sent unchanged so the daemon refuses them too. With `isolation: "worktree"`, relative paths are left for the daemon to resolve against the worktree. The request also carries `callerDepth` (from `SDD_DEPTH`) and a fresh per-call `idempotencyKey`.
- **No fallback.** Once a dispatch request is sent, it is never retried or run locally. A refused connection returns `daemon_unavailable` (no job started). An ambiguous failure (dropped connection, 5xx, invalid reply) returns `dispatch_outcome_unknown` with the `idempotencyKey`. Read tools return `daemon_unavailable` rather than answering from the local store.
- **No recursion.** The daemon's `/v1` handlers always use the local plane (`withLocalJobBackend`), whatever runtime they are given.
- **Ensemble stays local.** `ensemble` (and the standalone `session` turn) still run on the MCP server's own `JobStore`. On the daemon plane, `ensemble` job ids it reports as `stillRunning` are unknown to `wait`/`result`/`cancel`, because those tools ask the daemon.

### Stateful sessions (`session` tool and CLI)

A session is a multi-turn conversation with one harness. The first `turn` routes (by `adapter`, or `profile` with `adapter` omitted or `"auto"`) and pins the winning harness and `cwd`; later turns resume that harness's own vendor session, so the model keeps its context. A later turn with a different `cwd` is refused.

- **`onQuota`** decides what a turn does on a quota or rate-limit wall: `"fail"` (default) returns the failed turn; `"wait"` parks the session durably (`status: "waiting_quota"`) until the reported reset (or one 3 min poll interval when none is reported), then retries once; a reset more than 6 h out is refused; `"fallback"` routes to another harness that excludes the walled one.
- **Handoff.** `allowHandoff: true` (or `onQuota: "fallback"`) moves the conversation to another harness on a wall. A vendor session cannot cross harnesses, so the new harness gets a transcript of the earlier turns plus the new prompt; the turn reports `handoff: true` and `quotaShifts`.
- **`fork`** returns a snapshot seed (turns, cwd, profile, adapter, vendor session id); no tool consumes a seed yet. **`close`** ends a session, and later turns are refused.

With the daemon running, `session` is backed by the `Session` object (`mode: "durable"`). A failed daemon call is reported, never retried in-process, because the daemon may already have run the turn. With the daemon stopped, only `turn` works: it runs in the MCP server through the same turn logic (`mode: "standalone"`), keeps state only for that server process, and refuses `onQuota: "wait"`; `status`, `fork`, and `close` return `daemon_unavailable`.

The CLI always needs the daemon (it exits with `sdd daemon is offline ... run 'sdd daemon start'` otherwise):

```bash
bun run sdd session turn review-42 "Review src/lib/jobs.ts for races" --profile review --read-only --on-quota wait
bun run sdd session turn review-42 "Now propose a fix for the top finding"
bun run sdd session status review-42 --json
bun run sdd session close review-42
```

`session turn` flags: `--adapter auto|claude|codex|agy`, `--profile`, `--cwd`, `--model`, `--effort`, `--read-only`, `--on-quota fail|wait|fallback`, `--handoff`, `--json`. `fork` is MCP-only.

### Durable workflows and signals (`workflow` tool and `sdd signal`)

A workflow is an ordered list of steps that runs on `RunWorkflow` and survives restarts. `workflow(action:"start", runId?, steps, cwd?, onQuota?, maxTotalCostUsd?)` returns at once (a `runId` is generated if omitted; starting the same `runId` again is idempotent). Each step needs a unique `key`:

| Step `kind` | Fields | Does |
|---|---|---|
| `dispatch` | `prompt`, `adapter` or `profile`, `dispatchKind`, `model`, `effort`, `cwd`, `readOnly`, `images`, `audio`, `video`, `outputPath`, `outputDir`, `serviceTier`, `timeoutMs`, `onQuota`, `fallback`, `maxQuotaWaitMs` | One durable harness run. Unsupported inputs fail before spawn with `unsupported_modality`. Quota fallbacks keep attachments and output destinations and use their own model and service tier. `onQuota: "wait"` sleeps until the reported reset (else 3 min) and retries, for at most `maxQuotaWaitMs` (default 6 h) in total |
| `session_turn` | `sessionId`, `prompt`, `adapter` or `profile`, `dispatchKind`, `model`, `effort`, `cwd`, `readOnly`, `timeoutMs`, `onQuota`, `fallback` (no `allowHandoff`; use `onQuota: "fallback"`) | One turn on a durable `Session` |
| `sleep` | `ms` | Durable timer |
| `decide` | `questions`, `items`, `provider`, `model`, `maxCostUsd`, `concurrency`, `cwd`, `allowFallback` | Run a typed decision batch and retain the result in `outputs[key].decision` |
| `wait_signal` | `signalName`, `timeoutMs` | Park (`status: "waiting_signal"`) until a caller sends that signal |

The optional `maxTotalCostUsd` must be a positive finite USD amount. Before each paid dispatch, decision batch or session turn, including retries and fallbacks, the estimate or step `maxCostUsd` must fit the remaining budget. A decision without an explicit step cap inherits the remaining workflow budget. Session turns use the selected adapter’s estimate. Global `~/.config/sdd/budget.json` checks still apply. A call can settle above its estimate, reducing what remains for later steps.

Status includes `totalCostUsd`, cumulative settled spend including failed calls, preserved across Restate replay. Each unknown paid call costs $0.25 (`UNKNOWN_COST_CHARGE_USD`) when usage reports null or omits the cost. Uncapped workflows also track spend. The workflow reads settled usage without writing another ledger entry.

Prompts may reference `{{steps.<key>.summary}}` (an earlier step's summary) and `{{signals.<name>}}` (a signal payload). A failed step stops the run unless it sets `continueOnError: true`. `workflow(action:"status", runId)` returns `status` (`pending`, `running`, `waiting_quota`, `waiting_signal`, `sleeping`, `done`, `failed`), `currentStep`, `completedSteps`, `waitingFor`, per-step `outputs`, and `error`. `workflow(action:"signal", runId, signalName, payload)` resolves a waiting step.

**`decide` steps.** The `RunWorkflow` service also runs a `decide` step: `{ key, kind: "decide", questions, items, provider?, model?, maxCostUsd?, concurrency?, cwd?, allowFallback?, continueOnError? }`. It runs one decision batch inside a journaled `ctx.run`, so a replay never bills twice. Text parts may use `{{steps.<key>.summary}}` and `{{signals.<name>}}`. The step takes the normalized shape: choice `options` are `{label, description}` objects and media parts carry `source: {kind: "path" | "uri" | "data", ...}`. It is `done` only when every item succeeds and the batch did not stop early. Otherwise it is `failed`, with the partial results kept in `outputs[<key>].decision`.

There is no in-process fallback: with the daemon stopped, every `workflow` action returns `daemon_unavailable`. A workflow exists to survive restarts, and an in-memory one would not.

```bash
bun run sdd workflow status release-7 --json
bun run sdd signal release-7 approve '{"ok":true,"note":"ship it"}'
```

`sdd signal <runId> <signalName> [jsonPayload]` sends a signal from the CLI (payload is JSON; omit it for a bare signal). Workflows are started through the MCP `workflow` tool; the CLI only reads status and signals.

### How the daemon feeds quota routing

When the daemon is up, the `gate` tool (and `sdd gate`/`sdd route`) reads each adapter's warm `QuotaPool` snapshot before probing itself. `dispatch(adapter:"auto")` and `ensemble(profile)` route from cached limits only and do not read the daemon. The read is bounded to 200 ms and doubles as the health check; a snapshot counts only if it is error-free, has valid windows, and is no older than the pool's poll interval. A daemon cooldown longer than the local one wins. Anything else (daemon down, stale or unreadable pool, `refresh: true`, cached-only reads, non-default state paths without `SDD_RESTATE_URL`) falls back to the normal local probe, so the daemon is never required for `gate`. `agy` is polled like `claude` and `codex`: its pool carries the live `gemini-5h`, `gemini-weekly`, `third-party-5h`, and `third-party-weekly` windows from `agy usage`.

## Skills and helper subagents

Three skills ship under `skills/`. `subagent-driven-development` carries the orchestration doctrine, concurrency rules, CLI gotchas, and recipes (quota-first routing, parallel worktree writers, ranked ensemble reviews). `video-ingest` wires `yt-dlp`, `whisper`, `ffmpeg-frames`, optional `shazam`, and `agy` vision fusion behind a preflight gate. And `commander` turns your agent into a proxy lead that charters 3 to 5 disjoint tracks across interactive panes (`herdr-core` `hc` or Omni Loops `omni`), host subagents, and `sdd` jobs, then verifies and merges the result.

Five ready-made Claude Code subagents ship in `agents/`:

| Agent | Purpose |
|---|---|
| `sdd:codex-builder` | Checks `codex` quota, runs a scoped build, independently diffs against baseline, flags out-of-scope edits, and runs tests |
| `sdd:codex-reviewer` | Runs a second-opinion `codex` review, confirms the tree stayed clean, and labels every finding `CONFIRMED` or `UNCONFIRMED` |
| `sdd:video-digest` | Turns a video URL into a fused transcript-plus-visuals digest |
| `sdd:spend-watch` | Summarizes Claude, `codex`, and live `agy` windows (`gemini-5h`, `gemini-weekly`, `third-party-5h`, `third-party-weekly`), warm daemon `QuotaPool` state, per-provider decision budgets (`gemini-decisions`, `openai-decisions`), and active cooldowns in one pass |
| `sdd:decision-judge` | Ranks, filters, or classifies a batch of items with `decide`: dry-runs the batch to check cost, routes across `gemini-decision-2` and `gpt-6-luna`, and returns a ranked list (never thresholds) |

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
bun run sdd daemon start          # or: daemon stop | status | install | uninstall
bun run sdd session turn <sessionId> "<prompt>" --profile review --on-quota wait
bun run sdd workflow status <runId>
bun run sdd signal <runId> <signalName> '{"ok":true}'
bun run sdd wait --timeout-ms 600000 <jobId> [<jobId>...]
bun run sdd decide --dry-run request.json   # then: sdd decide [--provider auto|gemini|openai] request.json results.json
```

The daemon, session, workflow, and signal commands are covered in [Durable daemon (Restate)](#durable-daemon-restate).

`sdd decide [--provider auto|gemini|openai] [--model <id>] [--dry-run] [--timeout-ms N] [--json] [--] <request.json> [<results.json>]` runs one decision batch in-process (same engine, budget, and ledger as the `decide` tool; see [Decision providers](#decision-providers-decide)). The request file and any local media must sit inside the cwd. Results default to `decisions-<jobId>.json`. stdout is the results path, or the full outcome with `--json`. It exits `0` when done, `1` when the batch failed, was refused by the budget, stopped, or timed out, and `2` on a usage error (nothing called). Exit codes are detailed in [`docs/usage-contract.md`](usage-contract.md#3a-sdd-decide-command).

`sdd wait [--any] [--timeout-ms N] [--json] [--url <url>] <jobId...>` blocks on daemon jobs through `POST /v1/jobs/wait`. It repeats bounded server waits until the jobs finish (all, or one with `--any`) or the overall `--timeout-ms` passes; without `--timeout-ms` it waits until they finish. It reads the daemon `instanceId` from `/v1/health` first and checks it again before treating an unknown id or a failed request, so a restarted daemon is reported as `daemon_restarted`. Each chunk request is aborted 5 s past its own timeout, so a daemon that stops answering cannot hold the command past `--timeout-ms`. Exit codes: `0` all returned jobs done, `1` at least one failed, `2` usage error, unknown job id, or daemon unavailable or restarted, `124` overall timeout with jobs still running. `--json` prints one object: `{ok, outcome, exitCode, instanceId?, error?, done, stillRunning, unknown, results}`, where `outcome` is `done`, `failed`, `timeout`, `unknown_job`, `daemon_unavailable`, `daemon_restarted` or `invalid_request`. It sees only jobs the daemon worker holds: ids from `/v1/dispatch` or from an MCP server running with `SDD_JOB_PLANE=daemon`. A default local-plane MCP job id is `unknown_job`. A worker started from code that predates `/v1/jobs/wait` (no `instanceId` in `/v1/health`) answers `405`, reported as `invalid_request`; restart it with `sdd daemon stop` and `sdd daemon start`.

**Wake, don't block.** For long jobs, run `sdd wait --json <ids>` as a background command (optionally with `--timeout-ms` as a safety timer) and end the agent's turn; the host re-invokes the agent when it exits. A host with a streaming HTTP client can instead subscribe to `GET /v1/events` and wake on `job.completed`. Full recipe: [`recipes.md` §6](../skills/subagent-driven-development/references/recipes.md#6-wake-dont-block).

Profile and routing flags on `sdd gate` and `sdd route`:

| Flag | Effect |
|---|---|
| `sdd profiles [--json]` | Show the merged profiles (built-ins, plugins and router.json) with each target's key, defaults, effective weight, and target share; `--json` adds `routingMode`, `configPath`, and global `weights` |
| `--profile <name>` | Route within a task profile. Wins over `--task`. An unknown name returns `allow: false` and exits `1` |
| `--task default\|review\|code\|spec` | Backward-compatible alias for `--profile` |
| `--exclude a,b` | Drop targets by adapter, `adapter:model`, or target key. Repeatable; lists accumulate |
| `--panel [N]` | Also return the top-N distinct healthy targets (`1..10`, default `10`). `sdd route --panel` prints one target per line |
| `--commit` | `sdd route` only: record the selection in route history so it counts toward weighted shares. `sdd gate --commit` is rejected |

Optional pacing, enabled/disabled roster, task profiles, weights, routing mode, and legacy route order live in `~/.config/sdd/router.json` (schema above); committed route selections persist in `~/.local/state/sdd/route-history.jsonl`; rolling quota samples persist in `~/.local/state/sdd/quota-samples.jsonl` and active cooldowns in `~/.local/state/sdd/cooldowns.json`. See [`docs/usage-contract.md`](usage-contract.md) for the spend ledger format.

### Status dashboard

`sdd status [--json] [--refresh] [--url <url>]` shows prepaid headroom, running and recent jobs, metered USD spend over 24 hours and this month, active reservations and loaded/skipped plugin counts. For a harness with several prepaid accounts, each row adds the plan tier, usable capacity units and reset ETA, and one `<adapter> pool` line shows the capacity-weighted rollup (flagging unknown accounts as incomplete). Unknown quota and unavailable spend are labeled explicitly.

The CLI checks loopback daemon health and reads `GET /v1/overview`. Use `--url` to override the loopback origin. The default uses cached quota. `--refresh` probes live limits via `POST /v1/gate` before reading the overview. When the connection is refused, the CLI builds a local overview with the same refresh setting. Local jobs belong to a separate store and cannot show live daemon jobs. HTTP errors from a running daemon surface as failures.

`--json` returns the overview fields plus `source` (`daemon` or `local`). Exit codes are `0` for success, `1` for a failed read and `2` for invalid arguments.

## Adapter plugin bundles

| Command | Behavior |
|---|---|
| `sdd plugin list [--json]` | List local bundles and report skipped paths and reasons. |
| `sdd plugin inspect <name> [--json]` | Show the last matching bundle, adapters, schema and cost support, environment allowlists, profiles and probes. |
| `sdd plugin doctor [--json]` | Check directory ownership, permissions, symlinks and bundle validity, then run plugin preflight. Exits `0` if healthy or `1` for rejected paths, invalid bundles or failed checks. |
| `sdd plugin init <name> [--dir <path>] [--json]` | Create a fresh `<path>/<name>/` under the specified parent or the user plugin directory. Existing targets are refused. |

Use an ASCII letter or digit first, followed by letters, digits, dots, underscores or hyphens. Object prototype names and built-in adapter names are reserved. Init writes a 0755 directory with 0644 `sdd-plugin.json` and `adapter.ts`. The starter runs a Bun smoke test locally with an empty environment allowlist. Replace the example command, parameter schema, cost estimate and preflight before connecting a paid service. List, inspect and doctor execute trusted plugin modules. Local reports may include paths and raw errors.


Install a trusted bundle in `~/.config/sdd/plugins/<name>/` (or under `$XDG_CONFIG_HOME/sdd/plugins/`). SDD never searches the current project for plugins. To opt into other locations, set `SDD_PLUGIN_DIRS` to a PATH-style list of bundle directories or directories containing bundles. The daemon resolves relative entries in `SDD_PLUGIN_DIRS` and `SDD_ADAPTER_DIRS` from the directory where you start it or install the LaunchAgent. Reinstall the worker LaunchAgent after changing its environment.

For example, put an adapter module named `acme.ts` that exports `name = "acme"` next to this `sdd-plugin.json`:

```json
{
  "name": "acme",
  "version": "1.0.0",
  "adapters": ["acme.ts"],
  "envAllowlist": ["ACME_TOKEN"],
  "profiles": { "acme-review": { "targets": [{ "adapter": "acme" }] } },
  "billingTier": { "acme": "metered" },
  "preflight": [
    { "name": "acme", "binary": "acme", "versionArgs": ["--version"],
      "minVersion": "1.0", "installHint": "Install the Acme CLI" }
  ]
}
```

- **Discovery order.** SDD loads built-ins, `SDD_ADAPTER_DIRS`, the user adapters directory, the user plugins directory, then `SDD_PLUGIN_DIRS`. Later external names win. SDD visits sibling bundles in sorted order. Built-in adapter and core profile names are reserved. Invalid bundles are skipped as a unit with a stderr diagnostic.
- **Trust.** Modules run in the host process with the user's privileges. Review the code and probe commands before installation. Keep the bundle self-contained, use relative module paths, and remove group and world write permissions from directories and files. On systems with `getuid`, the current user must own the bundle directory and its files and subdirectories. SDD rejects symlinked bundle directories and links that resolve outside the bundle.
- **Environment.** The bundle allowlist overrides module allowlists. When neither is set, adapters get the standard base environment and user-authorized `SDD_EXTRA_ENV` only. This filtering applies to child processes. It does not sandbox module code.
- **Routing.** Only `name` is required. Profiles use the router target format. Plugin adapters default to `metered`, the only accepted plugin tier. To authorize a different tier, set e.g. `{"billingTier":{"acme":"local"}}` in your own `router.json`. User profile settings also take precedence.
- **Checks.** Run `sdd list-adapters`, `sdd profiles --json` and `sdd preflight`. Plugin checks resolve a binary on PATH and probe its first dotted version using `--version` by default. Their results appear under `plugins` and never change the video gate's `ok` or exit status.

## Custom adapters and development

Drop custom adapter modules into `~/.config/sdd/adapters` (or point `SDD_ADAPTER_DIRS` at one or more colon-separated directories) to add new CLIs without forking the repo. Built-in adapters live in `src/adapters/`. Export `name`, `buildArgs`, `injectContract`, and `parseResult` (or a `capabilities` map for multi-kind tools) with no I/O inside the adapter itself. If the adapter reads `opts.images`/`audio`/`video`, export `modalities` (an `AdapterModalities` record); on a multi-kind tool, declare it on each capability that actually consumes the media, since `dispatch` checks the resolved kind. Discovery loads valid modules automatically, warns on malformed ones without crashing, and skips `_`-prefixed helpers and tests.

```bash
bun install
bun test            # full suite
bunx tsc --noEmit   # strict typecheck
```

`.claude-plugin/plugin.json` holds the single `version` source of truth, read at startup by `src/register.ts`. Set `SDD_LOG_JSON=1` for structured JSON logs on stderr, and `SDD_EXTRA_ENV=VAR1,VAR2` when a child CLI legitimately needs extra environment variables passed through the allowlist.

Found a bug or want to add an adapter? Open an issue or send a PR.
