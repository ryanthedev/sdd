---
name: subagent-driven-development
description: >-
  Orchestration doctrine for delegating scoped work units to CLI agent
  harnesses (claude, codex, agy, grok, kimi, qwen, mistral)
  through the sdd MCP server's seventeen tools (accounts, dispatch, ensemble, status, result,
  wait, cancel, list_adapters, list_jobs, list_models, check_adapter, usage, gate,
  preflight, session, workflow, decide). Covers which adapter fits
  which job, the caller-owned concurrency rule, isolation: "worktree",
  short-poll waits vs the non-blocking wake pattern (background sdd wait
  or /v1/events) for long jobs, harness
  gotchas, auth health checks, durable sessions and workflows on the sdd
  daemon, and recipes: quota-first routing, parallel writers in git worktrees,
  and multi-vendor ensemble reviews ranked by agreement, plus typed
  decisions over a batch (decide on gemini-decision-2 or gpt-6-luna).
  Use when delegating a task to a CLI
  harness, getting a second opinion or ensemble review, generating an image,
  fanning out or racing implementations, or checking
  a harness's quota or login, or ranking, filtering, or classifying many
  items with probabilities.
  Not for: in-process Agent-tool subagents (use oberskills:agent), running a
  whole task as a multi-agent operation (use commander), or writing new MCP
  tools or adapters.
when_to_use: >-
  Trigger phrases: "get a second opinion", "review this with codex/agy", "have
  all the models review this", "ensemble review", "generate an image",
  "delegate this to a subagent", "fan this out", "have codex and agy both try
  it", "run these in parallel", "wake me when the jobs finish", "audit this whole repo",
  "how much codex quota is left", "how much agy quota is left", "is the harness
  logged in", "keep a conversation going with codex", "wait for the quota to
  reset and continue", "run this pipeline and wait for my approval", "start the
  sdd daemon", "rank these candidates", "classify these screenshots", "how much
  decision budget is left". Use before calling any sdd MCP tool.
---

# Subagent-driven development

The `sdd` MCP server delegates a scoped, fresh-context work unit (review, second opinion, implementation, image generation) to a CLI harness — `claude`, `codex`, `agy`, or one of their siblings — that runs as a child process in the current working tree (or a disposable git worktree via `isolation: "worktree"`). Sixteen tools: `dispatch`, `ensemble`, `status`, `result`, `wait`, `cancel`, `list_adapters`, `list_jobs`, `list_models`, `check_adapter`, `usage`, `gate`, `preflight`, `session`, `workflow`, `decide`. Claude stays the brain and owns the diff; the harness does one bounded task and reports back.

## The honest value proposition

Async by itself isn't the differentiator — Bash can already background a process and poll it. What this MCP actually buys over hand-rolled Bash:

- **Structured, validated results.** Each adapter's `parseResult` extracts and validates an output-contract marker before calling a job `done`. A harness that exits 0 but never did the work (a misparsed flag, a silently-swallowed prompt) is caught and reported `failed` — a raw `bash &` + grep of stdout has no equivalent backstop.
- **Live job-state as a tool surface.** `status`/`result`/`wait`/`list_adapters` are typed, queryable tools instead of a one-off shell script you reinvent per task.

Don't oversell it as "async that Bash can't do" — that claim doesn't survive scrutiny and undermines trust in the rest of the doctrine.

## 1. Concurrency is YOUR job — the server serializes nothing

`dispatch` returns a `jobId` immediately; it never blocks, and it **never refuses a job for concurrency reasons**. Every dispatch runs, right now, in parallel with everything else already running. There is no write-write guard, no read-during-write interlock, no mode: the server does not model which jobs read the tree and which write it. **You do.**

By default every agent harness runs permissively (so it can edit the tree you hand it). For reviews and read-only analysis, pass `readOnly: true` on `dispatch` — `claude` (`--permission-mode plan`), `codex` (`--sandbox read-only`), `agy` (`--sandbox --mode plan` plus a deny list), `grok` (`--sandbox read-only --permission-mode plan`), and `mistral` (`--agent plan`) enforce read-only natively (agy readOnly reads files by exact path only, so name the files or paste the diff into the prompt); `kimi` and `qwen` reject `readOnly: true` loudly rather than silently running permissively.

What follows is orchestration discipline you must apply yourself — advice, not a guarantee:

- **Fan out jobs that can't collide.** Reviews and second opinions against the same tree, image generation to an out-of-tree path, independent reads — dispatch several in the same turn, then wait on the batch (§2: short-poll `wait`, or background `sdd wait` for long jobs). This is still the big win.
- **Serialize jobs that write the same tree.** Sequence them deliberately: `dispatch(implement) → wait (or wake, §2) → dispatch(review)`. Never two implementation harnesses in one `cwd` at once.
- **The failure mode is real and silent.** Dispatch two harnesses into the same tree and they both run: interleaved edits, one clobbering the other's file, a review reading a half-written tree. Nothing errors. Nothing warns. You get a corrupted diff and a confident summary.
- **When in doubt, give them separate trees.** Distinct `cwd`s (a worktree, a temp clone) make the collision structurally impossible instead of merely avoided. To run writers in parallel on purpose, including a bake-off where two harnesses attempt the same change, follow [recipe 2](references/recipes.md#2-parallel-writers-in-worktrees).

## 2. Waiting: poll short, wake on long jobs

`wait(jobIds, timeoutMs?)` defaults to a short poll (~30s) and returns `{done, stillRunning, unknown}` — never partial results mistaken for complete ones.

- **Short jobs:** poll `wait` in a loop, making other useful tool calls in between.
- **Long jobs: don't block your turn on MCP `wait`** ([recipe 6](references/recipes.md#6-wake-dont-block)). A long `timeoutMs` (capped at 10 min a call) holds the turn, so you can't react to anything else while the job runs. Use the non-blocking wake pattern instead:
  1. `dispatch` × N in one turn and collect the job ids.
  2. Start `sdd wait --json <id> [<id>...]` as a **background** command (`sdd` is the plugin's CLI; from an sdd checkout, `bun run sdd wait …`) (`--any` to wake on the first finished job). Optionally add a safety timer: `--timeout-ms N`, or a separate background `sleep`, so a hung job still wakes you.
  3. End your turn. The host re-invokes you when the background command exits; then read its JSON (`outcome`, `done`, `stillRunning`, `results`) and act on the exit code: `0` every returned job done (with `--any`, the rest are in `stillRunning`: re-arm on them), `1` at least one failed (read `results`), `2` usage error, unknown id, daemon down or restarted (branch on `outcome`), `124` safety timeout with jobs still running (re-arm `sdd wait` on `stillRunning`). Any other exit code (e.g. `127`) means the waiter never ran.
- **Or subscribe instead of waiting.** A host with a streaming HTTP client can open `GET /v1/events?jobIds=<a>,<b>` (Server-Sent Events) and wake the agent on `job.completed`. Events carry metadata only (`jobId`, `status`, `errorCode`, `seq`, `instanceId`), so fetch `GET /v1/jobs/:id` for the result. Resume with `afterSeq` + `instanceId`; on `reconcile`, refresh job state from `/v1/jobs`.
- **Precondition: the jobs must live in the daemon.** `sdd wait` and `/v1/events` only see jobs held by the sdd daemon worker (`sdd daemon start`). Get them there by running the MCP server with `SDD_JOB_PLANE=daemon` (the six job tools then forward to the daemon) or by dispatching through `POST /v1/dispatch`. A default local-plane MCP job id is unknown to the daemon: `sdd wait` exits `2` with `outcome: "unknown_job"`. `ensemble` jobs stay local on either plane.
- **Wake needs a host that re-invokes.** Ending the turn only works if your host wakes you when a background command exits. Without that, or on the local job plane (no daemon), loop the short-poll `wait` for long jobs too.
- **No fallback after send.** On the daemon plane a dispatch is never retried or run locally. `daemon_unavailable` means no job started. `dispatch_outcome_unknown` means the job may be running: check `list_jobs` before dispatching again, because a re-dispatch gets a fresh `idempotencyKey`.

## 3. Per-harness gotchas

### codex — review / second opinion

**One adapter, chosen per call.** There is no `codex-high`/`codex-low`/`codex-sol` roster to remember — those pinned variants were removed because `model` and `effort` on the dispatch call reach codex directly (verified against the CLI: an unknown `-c` key is rejected by name under `--strict-config`, so the effort override is genuinely applied, not silently swallowed).

| Want | Call |
|---|---|
| Balanced review / second opinion | `dispatch(adapter:"codex", readOnly:true, prompt, cwd)` — default model (`gpt-6.3-astra`), `medium` effort |
| Deep analysis, subtle correctness, security-sensitive code | add `effort:"high"` or `effort:"xhigh"` (up to `"max"` / `"ultra"` / `"persistent"` on `gpt-6.3-astra`) |
| Fast/cheap spot-check | add `effort:"low"` (optionally `model:"gpt-6.2-sol"` or `serviceTier:"priority"` / `"fast"`) |
| Hard coding on the flagship tier | `model:"gpt-6.3-astra", effort:"xhigh"` or `"persistent"` (call `list_models("codex")` for the live catalog) |

**Per-call model, effort, readOnly, and serviceTier selection:**
- Call `list_models` to inspect live model IDs, default efforts, supported effort levels, and service tiers without guessing.
- Use `dispatch(adapter:"codex", model:"<name>", effort:"low|medium|high|xhigh|max|ultra|persistent", serviceTier?:"fast|flex|priority", readOnly?:true, ...)`.
- Per-call `model`, `effort`, and `serviceTier` are **allowlisted** — NOT arbitrary `-c key=value` config. `readOnly:true` switches codex to `--sandbox read-only`; otherwise it runs `--sandbox workspace-write`. `danger-full-access` is structurally unreachable.

**Checking quota before you spend it:**
- `usage(adapter:"codex")` reports the plan tier, each metered window's percent used, when it resets, and credit state. It reads codex's own account endpoint over the app-server protocol — **no model call, no tokens, no work unit** — so it is cheap to call before a fan-out.
- `check_adapter("codex")` now includes the same block, read *before* its live probe: when the probe fails, you see whether quota is the reason instead of guessing between "not logged in" and "out of quota".
- Snapshots are cached ~60s so a fan-out doesn't spawn one app-server per job; pass `refresh:true` when you need certainty.

**Output contract & gotchas:**
- stdout carries the final answer; stderr carries progress. `summary`/`raw` are built from stdout only — never treat stderr text as the result.
- Output contract: a `VERDICT:` line plus a `## Findings` section. Missing either, or a non-zero exit, is `failed` regardless of what else is in stdout.
- codex does its own web verification when a review needs it — no extra step required from the caller.

### claude — review / implement
- Invokes `claude -p <prompt>` with `--no-session-persistence` (never clutters `/resume`).
- Supports `model` (aliases `opus`, `sonnet`, `fable`, `haiku`, or any full model ID), `effort` (`low|medium|high|xhigh|max`, validated in the adapter because the CLI silently ignores unknown values), `addDir`, and `readOnly:true` (`--permission-mode plan` instead of `--dangerously-skip-permissions`).
- Shares the `VERDICT:` + `## Findings` output contract, so it plugs straight into ensemble reviews alongside `codex`, `grok`, `kimi`, `qwen`, and `mistral`.

### agy — review / implement
- **Flag order:** all flags go before `--print`; the prompt is the single argv element immediately after it. The adapter enforces this structurally, and you should keep the order if you ever construct an agy call outside this MCP.
- `opts.effort` reaches agy as `--effort low|medium|high|xhigh|max` (verified against agy 1.5.14; `ultra` is rejected loudly). Call `list_models("agy")` for the live model roster.
- `opts.readOnly: true` runs agy with `--sandbox --mode plan` (no `--dangerously-skip-permissions`) **plus a `--settings` deny list**, and prepends a notice telling the model what is unavailable; the model reads files by exact path only (agy reports no listing or search tool). Without `readOnly: true`, agy runs with `--dangerously-skip-permissions` and may edit the tree. What readOnly agy can really do (verified on agy 1.5.14, 2026-11-22):
  - **It reads files by exact path only.** agy's own tool list shows no list, glob or grep tool (reported by agy, not enforced by a deny rule), and `read_file` fails on directories. Name the exact files, or paste the diff or command output, into the prompt. A prompt like "review the most recent commit" or "list every TODO" cannot succeed.
  - **Why the deny list exists:** without it, headless plan mode honours the user's own agy allow list (`~/.gemini/antigravity-cli/settings.json`), so `command(*)` and `mcp(*)` rules there let shell and MCP calls run under "read-only", and the OS sandbox still allows writes to temp dirs. Plan mode alone is not read-only.
  - **Verified denied** (refused with a rule-match error the model can see; the turn continues): `command`, `write_file` (including `edit_file`), `mcp`, and `unsandboxed` (`run_workflow`), inherited by subagents. `read_url`, `execute_url` and `download_url` are denied by rule but were not exercised.
  - **Unverified:** `search_web`, `send_message`, `schedule`, `swarm`, `ask_question`, `manage_task` and `list_resources`/`read_resource` under the deny list, and agy's other settings layers (project files, app settings, admin settings). Do not assume they are blocked.
  - **Plan artifacts:** plan mode may still write plan documents into `~/.gemini/antigravity-cli/brain/<conversation>/`, outside your tree. Whether the `write_file` deny blocks that was not checked.
  - **Failure summaries** (the cause is in the first 300 chars; `agy.ts` `parseResult` is the source of truth):
    - `agy: stopped with no verdict: it auto-denied a tool needing the "<permission>" permission (headless mode cannot prompt)` is agy's own headless auto-deny line on stderr. The summary adds a clause: `command` says shell commands are blocked, `write_file` says file writes are blocked, any other permission says that tool is blocked. It is the expected shape when a tool outside the deny list defaults to ask. Every deny-listed permission (`command`, `write_file`, `mcp`, `unsandboxed`, `read_url`, `execute_url`, `download_url`) appearing here under readOnly is unexpected, so treat it as a sign the deny list was not applied.
    - `agy: missing AGY_RESULT marker (exit N)` is the generic stop (stderr and stdout tails follow).
    - `agy: exited with code N` is a marker with a non-zero exit.
    - `agy: reported FAILED: <cause>` carries the model's own stated reason, usually a missing file or command output; a bare `agy: reported FAILED` means it said nothing before the marker.
  - **If you must re-run writable agy** to get shell access: writable agy runs `--dangerously-skip-permissions`, so it auto-approves MCP calls and URL fetches, and the OS sandbox only limits shell file access to the workspace and temp dirs. A fresh worktree starts at HEAD, so uncommitted work is not in it. Prefer pasting the context into a readOnly prompt.
  - Stamp: agy 1.5.14, 2026-11-22. Re-verify after an agy upgrade.
- Output contract: the last line of output must be exactly `AGY_RESULT: DONE` or `AGY_RESULT: FAILED`. Parsing takes the **last** matching line, not the first — a harness that echoes the instruction back before its real verdict would otherwise fool a first-match parse.

### image generation — `kind: "image"` on agy or codex
These rules are for the CLI harnesses. For pictures by API key (`image-api`, `grok`), use the [`image-generation`](../image-generation/SKILL.md) skill instead: it covers choosing the model, prompting, sizes and checks.

- Always pass an absolute `outputPath` (or one that resolves inside the job cwd) ending in `.png`. A bare relative filename risks the harness searching broadly for a match instead of writing where you meant.
- The PNG lands at an explicit external artifact path, not inside the source tree — so it doesn't collide with a job working in the tree.
- The reported path is only trusted once the file's existence is verified on disk; a marker claiming success with no file on disk is `failed`.
- **Never Read the PNG back into context.** The adapter already `existsSync`-checked the file before reporting `done` — at most run `ls -l <path>` to confirm a non-trivial size (existence alone passes a zero-byte file), then report the path and stop. Loading pixels burns vision tokens on a "verification" the contract already performed. Read the image when the user asks to see it or wants a critique, or when what is in it has to be right, such as an edit or a locked layout.
- **Grill before you generate.** A vague request ("make me an image") wastes a whole generation round-trip on a guess. Ask 2–4 batched questions — subject & action, style/medium, composition/lighting/mood, aspect ratio & any in-image text — in one message, each with example answers. Skip the interview entirely when the request already carries subject + style + one of composition/lighting/mood, when the user says "just do it" / "surprise me", or when iterating on a prior image (change only what they asked). Fill unanswered slots with a sensible default silently; don't re-ask.
- **Write the prompt as a narrative scene, not keyword tags.** Nano Banana is built on Gemini's language understanding — a descriptive paragraph beats a Midjourney-style comma list (Google's own guidance: "describe the scene, don't just list keywords"). Anatomy: `[style/medium] [shot type] of [subject] [action], set in [setting], illuminated by [lighting], creating [mood]; [camera/lens for photos]; text "[quoted]" in [font style]; [aspect ratio] format.` Frame exclusions positively ("empty street", never "no cars"). Put any in-image text in quotes. State the aspect ratio in the prompt; on `agy` and `codex` nothing else sets it (1:1, 16:9, 9:16, 4:3, 21:9, …).

## Ready-made codex subagents

For the common cases there are two plugin subagents that run the codex procedure for you (quota gate, baseline, dispatch, independent verification): `sdd:codex-builder` for scoped implementation (flags out-of-scope edits, runs tests itself, leaves the diff uncommitted) and `sdd:codex-reviewer` for a second-opinion review (verifies each finding, labels it CONFIRMED / UNCONFIRMED, confirms the tree is unchanged). Prefer them over hand-rolling the same dispatch sequence. Definitions: `agents/codex-builder.md`, `agents/codex-reviewer.md`.

Three more subagents cover the rest. `sdd:spend-watch` reports every meter in one read-only pass: Claude, codex, agy's four live windows, warm daemon `QuotaPool` state, and the `gemini-decisions` / `openai-decisions` budgets. `sdd:decision-judge` turns a judging task into one `decide` batch: it dry-runs it for cost, runs it, and returns a ranked list. `sdd:video-digest` turns a video URL into a fused digest. Definitions live in `agents/`.

## 4. Which adapter for which job

| Job | Adapter |
|---|---|
| Code review, second opinion | `claude`, `codex`, or the review roster (`grok`, `kimi`, `qwen`, `mistral`); pass `readOnly:true` on harnesses that support it |
| Deep review — subtle correctness, security-sensitive code | `codex` with `effort:"high"`/`"xhigh"`/`"max"`/`"persistent"` (`gpt-6.3-astra` default) or `claude` with `model:"opus"` (`claude-opus-5-5`) / `model:"fable"` (`claude-fable-5-2`), `effort:"high"` |
| Fast/cheap spot-check | `dispatch(adapter:"auto", profile:"fast")` (claude `haiku`, codex `gpt-6-luna`, agy `gemini-helium-low`), or `codex` with `effort:"low"` (optionally `serviceTier:"priority"`) |
| What models & effort levels exist right now? | `list_models` — live catalog, no tokens, no work unit |
| Am I about to hit a quota wall? | `usage` or `gate` — live Claude, Codex & agy meters (agy: `gemini-5h`/`gemini-weekly`/`third-party-5h`/`third-party-weekly`), cooldowns, and shift recommendations |
| Multi-turn conversation with one harness | `session(action:"turn", ...)` — see [§7](#7-durable-sessions-and-workflows-the-sdd-daemon) |
| Multi-step run that sleeps, waits out a quota wall, or waits for a human | `workflow(action:"start", steps)` on the sdd daemon — see [§7](#7-durable-sessions-and-workflows-the-sdd-daemon) |
| Ensemble review (multi-model, parallel) | `ensemble(profile:"review", prompt)` for a healthy profile panel, `ensemble(adapters, prompt)`, or fan out `claude` + `codex` + `agy` (plus any configured siblings), then rank with [recipe 3](references/recipes.md#3-ensemble-review-ranked) |
| Implement a change in the working tree | `claude`, `agy`, or `codex` (pass `isolation:"worktree"` to isolate edits cleanly) |
| Generate an image | `agy` or `codex` with `kind: "image"` + `outputPath` |
| Make or edit a picture by API key (metered) | `image-api` + `outputPath`; for an ensemble run one dispatch per model side by side. Models and prompting: the [`image-generation`](../image-generation/SKILL.md) skill |
| Make a video clip, animate a picture, or edit or extend a clip (metered) | `grok` with `kind: "video"` + an `.mp4` `outputPath`; see [recipe 7](references/recipes.md#7-make-a-clip-with-grok). `kind: "image"` makes pictures the same way |
| Fuse a transcript + keyframes into one understanding JSON | `agy` with `kind: "vision"` (default `gemini-4-carbon-high`) |
| Ingest a video from a URL | the `video-ingest` skill (`yt-dlp` → `whisper` ∥ `ffmpeg-frames` → agy `kind:"vision"`) |
| Rank, filter, dedupe, or classify many items (text, JSON, images, audio, video, PDFs) with probabilities | `decide` (in-process; `gemini-decision-2` or `gpt-6-luna`), or the `sdd:decision-judge` subagent; see [Typed decisions](#typed-decisions-decide) |

### Task profiles: name the job shape, let the router pick the target

A **profile** is a named, ordered list of targets (adapter + `model` + `effort` + `kind` + `readOnly` + `serviceTier` + `weight`). Pass `profile` instead of hand-picking a model, and `sdd` routes to the best healthy target and applies its defaults. Built-ins: `default`, `fast`, `spec`, `code`, `review` (readOnly), `deep`, `vision`, `image`, and the multimodal `visual`, `audio`, `video` (readOnly; pass `images`/`audio`/`video` paths — routing skips adapters lacking that modality) and `transcribe` (whisper). Run `sdd profiles` (or `bun run sdd profiles --json`) to see the merged roster, effective weights, and target shares before relying on one.

| Want | Call |
|---|---|
| Best healthy target for a job shape | `dispatch(adapter:"auto", profile:"fast"\|"code"\|"deep"\|..., prompt)`; the winner's model/effort/kind/readOnly/serviceTier apply |
| A specific harness, profile-calibrated | `dispatch(adapter:"codex", profile:"deep", prompt)`; codex's target in `deep` fills unset options (`gpt-6.3-astra`, `xhigh`) |
| Route around a harness | add `exclude:["agy"]` (or `"adapter:model"`, or a full target key) |
| Multi-vendor review panel | `ensemble(profile:"review", prompt)`; every distinct healthy target reviews, readOnly by default |
| Check routing without spending | `gate(profile:"review", panel:3)` or `sdd route --profile review --panel 3`; neither commits |

Rules that keep routing honest:

- **Explicit args win.** Caller `model`/`effort`/`kind`/`readOnly`/`serviceTier` beat the target's defaults, which beat the profile's. An unknown profile name is refused (`unknown_profile`), never replaced with `default`. `task` is a legacy alias; `profile` wins.
- **Health beats weight.** The gate ranks by billing tier (prepaid first), then non-tight, then probe health, and only then by weight. Weights cannot move prepaid work onto a metered key.
- **Fable only routes to accounts that have it.** With a Fable model, the gate stops a Claude account whose usage report shows no Fable limit (`no Fable limit on its plan, so Fable is not included`) and picks another account, or stops if none has it. An account whose usage could not be read stays eligible.
- **Weighted-deficit routing is deterministic.** With `routingMode: "weighted"` (or `"auto"` plus any explicit weight), equally healthy targets are ordered by `targetShare - actualShare`, where `actualShare` comes from recent *committed* selections. Only `dispatch(adapter:"auto")` (after a successful spawn) `sdd route --commit`, and `POST /v1/gate` with `commit: true` commit; the `gate` tool and `ensemble` never do. Weight `0` takes a target out of auto-routing.
- **agy tier-suffixed models pin effort.** `gemini-helium-low`, `gemini-4-neon-high`, and other agy models ending `-low|-medium|-high|-xhigh` carry no `effort`. Passing `effort` against one is an error; choose the model with the tier you want.
- **Fallbacks use their own target.** When `fallback` moves a job, the primary's `model` and `serviceTier` never cross harnesses.

### Media inputs: `images` / `audio` / `video`

`dispatch` takes `images[]`, `audio[]`, and `video[]`: arrays of file paths (relative paths may not escape `cwd`; absolute paths are allowed outside credential dirs). Each capability declares the media it reads as `modalities` (an `AdapterModalities` record: `image`, `pdf`, `audio`, `video`), and `list_adapters` shows them (`modalities: image, pdf, audio, video`).

| Want | Call |
|---|---|
| Describe or check screenshots | `dispatch(adapter:"auto", profile:"visual", prompt, images:["shot.png"])`; claude, codex, or agy |
| Understand a recording | `dispatch(adapter:"auto", profile:"audio", prompt, audio:["call.m4a"])`; agy default kind |
| Understand a clip | `dispatch(adapter:"auto", profile:"video", prompt, video:["demo.mp4"])`; agy default kind |
| Transcribe locally | `dispatch(adapter:"auto", profile:"transcribe", prompt:"transcribe", audio:["call.m4a"], outputDir)`; whisper, one file per job |

- **Modalities are checked per kind.** agy's `default` kind reads all three; `agy#image`, `agy#vision`, and grok's `default` kind read none; `grok#image` and `grok#video` read what they turn into a new picture or clip, so they are no help for understanding media. Routing skips a target that can't read the media; naming one explicitly fails with `unsupported_modality`, and its `supporting` list says where to send it instead.
- **Media is never silently dropped.** Don't retry an `unsupported_modality` refusal on the same adapter without the media; pick one from `supporting`.

Weights, profiles, and `routingMode` live in `~/.config/sdd/router.json`; schema and CLI flags (`sdd profiles`, `--profile`, `--exclude`, `--panel`, `--commit`) are in [`docs/reference.md`](../../docs/reference.md#task-profiles-and-weighted-routing).

The review roster (`codex`, `grok`, `kimi`, `qwen`, `mistral`) are interchangeable second-opinion harnesses sharing one output contract (`VERDICT:` + `## Findings`) — fan them out in parallel for an ensemble review. They are *scoped* to reviewing by their prompt, not sandboxed to it: each still runs permissively and could touch the tree, so don't overlap them with an implementation job in the same `cwd`. Full per-harness capability + auth detail: [`references/harnesses.md`](references/harnesses.md).

The video-pipeline adapters (`yt-dlp`, `whisper`, `ffmpeg-frames`, `shazam`) wrap real CLIs, not instructable agents — their "prompt" *is* the URL or file path. Don't hand-sequence them from here; the [`video-ingest`](../video-ingest/SKILL.md) skill owns that pipeline, its preflight gate, and its per-platform auth.

Call `list_adapters` before dispatching to confirm the adapter's underlying CLI is actually on `PATH` (`binaryPresent`) — dispatching to an adapter whose binary is missing fails at spawn time, not at discovery time.

### Typed decisions: `decide`

`decide` is not a harness. It runs in the MCP server, returns when the batch is done (no job id, no `wait`), and bills a metered decision provider per input token.

| Want | Call |
|---|---|
| Check cost and budget first | `decide(questions, items, dryRun:true)`; zero provider calls, returns `estimate` and `budget` |
| Run the batch | `decide(questions, items)`, or `decide(requestPath)` when you need `maxCostUsd` or a large batch |
| Pin a provider | `provider:"gemini"` (`gemini-decisions`, `gemini-decision-2`) or `provider:"openai"` (`openai-decisions`, `gpt-6-luna`) |
| Survive a quota wall | `allowFallback:true`; unanswered items move to the other provider on its own budget |

- **`auto` tries gemini, then openai.** It skips a provider with no key, a cooldown, a spent budget, or a missing modality. Audio, video, and pdf parts always go to `gemini-decisions`; openai reads text, json, and images only.
- **An explicit provider is never swapped.** If it can't run, the call is refused with the reason. Don't retry the same batch on the other provider just to get around a budget.
- **Paths stay inside the server's cwd.** `decide` takes no `cwd`. Media paths, `requestPath`, and `outputPath` resolve against the server's cwd and are refused outside it.
- **Budgets are per provider.** `~/.config/sdd/budget.json` holds `gemini-decisions` and `openai-decisions` ($5 daily / $50 monthly by default), and `usage` does not show them. Read them from a dry run's `budget`, or ask `sdd:spend-watch`.
- **Rank by the answer, never threshold it** (see §6).

### Presence ≠ usable: check before you rely

`list_adapters`' `binaryPresent` is a `PATH` check only — it cannot see login or subscription state, so an installed-but-unauthenticated harness looks identical to a working one until dispatch fails. Before relying on a harness you have **not** already exercised this session, call `check_adapter(name)`. It runs a minimal live probe through the normal dispatch path — in a fresh throwaway temp dir when you name no `cwd`, so a permissive harness can't scribble on your working tree while being health-checked — and returns one of `ok | failed | timeout | present_unverified | missing`:

- `ok` — installed **and** authenticated; the reliable green light.
- `failed` — installed but the probe failed; `detail` carries the CLI's own auth/quota/subscription error text.
- `timeout` — inconclusive (slow model, network, or hang); the probe job is cancelled — retry with a larger `timeoutMs`.
- `present_unverified` — the adapter opts out of automatic probing (`probeable: false`): `image-api`, `grok`, `yt-dlp`, `whisper`, `ffmpeg-frames`, `shazam`, because a probe would bill a real generation, hit the network, or run a slow transcode — and a generic health-check prompt can't supply the `outputPath`/`outputDir`/`addDir` they require. Confirm these by dispatching a real job. Every other agent harness is probeable and gets the real liveness+auth probe.
- `missing` — binary not on `PATH`; not installed.

Full per-harness capability + auth table: [`references/harnesses.md`](references/harnesses.md).

## 5. Tool surface

Use `accounts(action: "list")` to inspect named pools (allowlisted metadata: `kind`, `planTier`, `capacity`, `priority`, `explicitOnly`, `reservePct`). To see why an account is or isn't picked, run `sdd account status --view routing [--profile <p>] [--model <m>]` (dry run, never commits) or `--view capacity` for usable units per window; `insufficient history` under `--view pace` means pacing has too few samples to judge, not zero use. Pin a job with `account` or use `accounts(action: "use", adapter, account)` to change the shared default when requested. Keep credentials and login in the local CLI.

`dispatch(adapter, prompt, account?, cwd?, timeoutMs?, model?, effort?, readOnly?, isolation?, fallback?, profile?, exclude?, task?, allowMetered?, outputSchema?, serviceTier?, addDir?, images?, audio?, video?, ...) → jobId`, `ensemble(adapters? | profile?, prompt, exclude?, cwd?, ...)`, `status(jobId)`, `result(jobId)`, `wait(jobIds, timeoutMs?, mode?)`, `cancel(jobId)`, `list_adapters()`, `list_jobs(includeHistory?, limit?)`, `list_models(adapter?, refresh?)`, `check_adapter(adapter, timeoutMs?, cwd?)`, `usage(adapter?, refresh?)`, `gate(adapter?, profile?, task?, exclude?, panel?, candidates?, allowMetered?, refresh?)`, `preflight()`, `session(action, sessionId?, prompt?, adapter?, profile?, cwd?, model?, effort?, readOnly?, onQuota?, allowHandoff?, timeoutMs?)`, `workflow(action, runId?, steps?, cwd?, onQuota?, signalName?, payload?)` (daemon-backed; see §7 and the reference), `decide(questions+items | requestPath, provider?, model?, dryRun?, outputPath?, imageResolution?, maxConcurrency?, allowFallback?, timeoutMs?)` (in-process typed decisions, returns when done), `accounts(action, adapter?, account?)` (metadata-only account listing and default switching). Seventeen tools total. Full parameter and return-shape reference: [`docs/reference.md`](../../docs/reference.md).

## 6. Recipes: running it at full strength

[`references/recipes.md`](references/recipes.md) turns the tools into six bigger moves. Read the recipe before running it; each one says what was measured and what is still a bet.

| Recipe | One line |
|---|---|
| **Quota-first routing** | Call `usage("codex")` and `usage("agy")` before a fan-out; spend prepaid quota that resets anyway before metered keys. Let `profile` + `adapter:"auto"` pick the healthy target, and weight targets in router.json to spread load. On `agy: QUOTA_EXHAUSTED`, move Claude-model work to the `claude` adapter until the reset |
| **Parallel writers in worktrees** | One `git worktree` per writer, so implementations run in parallel or race each other; Claude reviews and merges |
| **Ensemble review, ranked** | Five vendors, one fixed finding format, findings clustered and ranked by agreement, then reviewer severity, then (as an experiment) the decision model |
| **Durable sessions and workflows** | `sdd daemon start`, then `session` for multi-turn work that resumes the same harness (and waits out or hands off on a quota wall), or `workflow` for a multi-step run that sleeps, parks on quota, or waits for a human `signal` |
| **Typed decisions over a batch** | One `decide` batch on `gemini-decision-2` or `gpt-6-luna`: typed questions, dry-run for cost, then rank the items by probability. `sdd:decision-judge` runs it end to end |
| **Wake, don't block** | Daemon job plane, `dispatch` × N, background `sdd wait --json <ids>` (plus an optional safety timer), end the turn; the host wakes you on exit. Or subscribe to `GET /v1/events` |

Two decision-model rules hold everywhere: **rank by its probabilities, never threshold them** (`decide` reports `calibration: "native"`, but that calibration is unmeasured on your data), and **never use it to judge whether a finding is true** (untested; the reviewer's own severity and agreement outrank it).

## 7. Durable sessions and workflows: the sdd daemon

On the default local job plane, jobs run inside the MCP server: a job dies with it, and nothing waits longer than one `wait`. (`SDD_JOB_PLANE=daemon` moves `dispatch` jobs into the daemon worker; §2.) The optional **sdd daemon** (Restate `restate-server` plus a Bun worker, both on `127.0.0.1`) adds work that outlives the server. Start it once with `bun run sdd daemon start` (needs `restate-server` on `PATH`), or `sdd daemon install` for LaunchAgents that survive reboot (use one or the other; `start` refuses while the LaunchAgents are serving). `sdd daemon status` shows health; `sdd daemon stop` / `uninstall` reverse them. Inspect live invocations, journals, and session state in the Restate Admin UI at `http://127.0.0.1:9070`. Architecture, ports, files, and env overrides: [`docs/reference.md`](../../docs/reference.md#durable-daemon-restate).

| Want | Use |
|---|---|
| One bounded task, result now | `dispatch` + `wait` (no daemon needed) |
| Long jobs you shouldn't block a turn on | `SDD_JOB_PLANE=daemon` `dispatch`, then background `sdd wait --json <ids>` and end the turn ([§2](#2-waiting-poll-short-wake-on-long-jobs)) |
| A conversation: follow-ups that need the harness to remember earlier turns | `session(action:"turn", sessionId?, prompt, adapter\|profile, ...)`; pass the returned `sessionId` back on each turn |
| A pipeline: implement → review → wait for approval → land, or a job that must sit out a quota reset | `workflow(action:"start", runId?, steps)`, then `workflow(action:"status")` / `workflow(action:"signal")` |

**Sessions.**
- The first turn pins the harness and `cwd`; later turns resume that harness's own session.
- Turns run one at a time per session (single-flight). Never send two turns of one session in parallel. To explore two directions, run two sessions (in separate worktrees if they write). `fork` only returns a snapshot seed of the turns so far; no tool consumes a seed yet.
- `onQuota` decides what a walled turn does:
  - `"fail"` (default) returns the failure.
  - `"wait"` parks the session durably until the reset, then retries once. A reset more than 6 h out is refused. Daemon only.
  - `"fallback"` (or `allowHandoff: true`) moves to another harness with a transcript of the earlier turns. The result says `handoff: true`.
- Without the daemon, `turn` still works (`mode: "standalone"`), but its state dies with the server, and `onQuota:"wait"`, `status`, `fork`, and `close` are refused with `daemon_unavailable`. Run `sdd daemon start`; don't retry the call elsewhere.
- A failed durable turn may still have run. Check `session(action:"status")` before you resend it.

**Workflows.**
- Steps are `dispatch`, `session_turn`, `sleep`, and `wait_signal`. Each has a unique `key`. The `RunWorkflow` service also runs a `decide` step (one decision batch), but the MCP `workflow` tool does not accept it yet; see the [reference](../../docs/reference.md#durable-workflows-and-signals-workflow-tool-and-sdd-signal).
- Later prompts can use `{{steps.<key>.summary}}` and `{{signals.<name>}}`.
- A failed step stops the run unless it sets `continueOnError: true`.
- `start` returns at once. Poll `status` (`running`, `waiting_quota`, `waiting_signal`, `sleeping`, `done`, `failed`) rather than blocking.
- Resume a `wait_signal` step with `workflow(action:"signal", runId, signalName, payload)` or `sdd signal <runId> <signalName> '<json>'`.
- There is no fallback without the daemon: every action returns `daemon_unavailable`.

**Outside MCP: the `/v1` HTTP API.** The running worker also serves `http://127.0.0.1:9080/v1/` to loopback callers: Omni Floor, theGrid, or a script. It covers `health`, `adapters`, `profiles`, `gate`, `decide`, `dispatch` (optional `wait: true`), `jobs` (get, wait, batch `jobs/wait`, cancel), `events` (SSE), `ensemble`, `sessions`, and `workflows`, over the same code as the tools. From TypeScript use `SddHttpClient` (`createSddHttpClient()` from `sdd/client`, i.e. `src/client.ts`). Two differences from the tools: jobs live in the worker, so a local-plane MCP job id is unknown there (run the MCP server with `SDD_JOB_PLANE=daemon` to share the worker's jobs), and sessions/workflows return `503 daemon_unavailable` rather than falling back. Route table and client methods: [`docs/reference.md`](../../docs/reference.md#local-http-api-v1-and-sddhttpclient).

**Concurrency still applies.** The daemon serializes turns *within* one session, nothing else. Two sessions, two workflows, or a workflow and a `dispatch` writing the same `cwd` still collide (§1). Give writers separate worktrees. Worked examples are in [recipe 4](references/recipes.md#4-durable-sessions-and-workflows).
