# Recipes: running sdd at full strength

Seven recipes that combine the sdd tools into bigger moves. Each one stays honest about trade-offs and failure modes.

## Contents

| Recipe | Use it when | Core move |
|---|---|---|
| [1. Quota-first routing](#1-quota-first-routing) | Before any fan-out of three or more jobs | Spend prepaid quota (`claude`, `codex`, `agy`) before metered keys |
| [2. Parallel writers in worktrees](#2-parallel-writers-in-worktrees) | Two or more implementation jobs, or a bake-off | One `git worktree` (or `isolation: "worktree"`) per writer, Claude merges |
| [3. Ensemble review, ranked](#3-ensemble-review-ranked) | A diff that matters enough for more than one reviewer | Multiple vendors, findings clustered and ranked by agreement |
| [4. Durable sessions and workflows](#4-durable-sessions-and-workflows) | Multi-turn work, a quota wall worth waiting out, or a human approval gate | `session` / `workflow` on the Restate-backed sdd daemon |
| [5. Typed decisions over a batch](#5-typed-decisions-over-a-batch) | Many items to rank, filter, dedupe, or classify | One `decide` batch, dry-run first, ranked by probability |
| [6. Wake, don't block](#6-wake-dont-block) | Jobs that run for minutes, or a fan-out you shouldn't sit on | Background `sdd wait --json <ids>` (or `GET /v1/events`), end the turn, wake on exit |
| [7. Make a clip with grok](#7-make-a-clip-with-grok) | A short video from a prompt, from pictures, or from another clip | One paid `grok#video` job, priced first with `dryRun` |

## 1. Quota-first routing

claude, codex, and agy run on accounts you already pay for, and their quota windows reset whether you used them or not. grok, kimi, qwen, and mistral bill per token. So the cheapest job is the one that spends surplus you have already bought.

1. **Read the meters once:** `usage(adapter:"codex")` and `usage(adapter:"agy")` before a fan-out. Neither costs tokens and both are cached about 60 s, so one call each covers the whole batch. With the sdd daemon running, `gate` reads the warm `QuotaPool` snapshots it polls every 3 min instead of probing.
2. **Route by what it says:**

| `usage` shows | Do |
|---|---|
| Headroom, and the window resets soon | Put codex on everything it can do (review, implement, image). That quota is gone at reset anyway |
| Window nearly used up | Keep codex for the job that most needs it (the hard implementation, the `effort:"high"` review) and send breadth to the metered roster |
| `limitReached` set | Don't dispatch codex. Route to agy or the metered roster. readOnly agy cannot run `git diff`, so paste the diff into the prompt |

3. **agy has a live meter and a legible wall.** `usage(adapter:"agy")` runs `agy usage` (no model call, zero tokens; verified agy 1.6.1, 2026-12-19) and reports four windows: `gemini-5h` and `gemini-weekly` for Gemini models, `third-party-5h` and `third-party-weekly` for agy's Claude and GPT models. Read the pool that matches the model you plan to send: a full third-party window does not stop Gemini work. A failed or unparsed `agy usage` reports an error, never `0%`; don't read a missing reading as "plenty left". The meter can lag, so the wall stays the backstop: when agy is out, the job fails within a few seconds with a summary that starts `agy: QUOTA_EXHAUSTED scope=<third-party|individual> resets_in=<time>` (same token for `kind:"image"` and `kind:"vision"`). Then:

| `scope` | What's out | Re-dispatch the same prompt on |
|---|---|---|
| `third-party` | Non-Google models on agy: Claude, and probably GPT-OSS (inferred from the message, unverified). Gemini models on agy still run | `claude`, mapping the agy model id: `claude-opus-5-5-high` becomes `model:"claude-opus-5-5", effort:"high"` (same for `sonnet`). Keep `readOnly`, `cwd`, `addDir`. Or stay on agy with a Gemini model if the user doesn't need Claude |
| `individual` | Every agy model | `claude` for a Claude model; `codex` for code, review, or an image |

   - **Stop dispatching agy until `resets_in` passes.** Don't let every job in a fan-out fail first: after the first `QUOTA_EXHAUSTED`, route the rest of the batch directly. `individual` walls have been seen with resets several days out (151 h on 2026-11-22).
   - **The fallback is not free.** agy runs on the subscription; `claude` runs on the user's Claude plan. A one-line Fable job measured $0.38 equivalent (2026-11-26), probably mostly Claude Code's startup context (unverified), so prefer fewer, larger jobs on `claude`, and say so when a fan-out moves there.
   - **Only on `QUOTA_EXHAUSTED`.** Any other agy failure (a missing file, a refused tool under readOnly) fails the same way on `claude`; fix the input instead.
4. **Metered harnesses are cheap, not free.** A review costs cents. Fan them out on purpose, for the vendor diversity, not as a default.
5. **Let a profile do the routing.** Instead of hand-picking a harness per job, dispatch with `adapter:"auto"` and a task profile. The router skips cooled-down, stopped, and missing adapters, keeps prepaid ahead of metered, and applies the winning target's model and effort:

```
dispatch(adapter:"auto", profile:"fast", prompt)    # claude haiku → codex gpt-6-luna → agy gemini-helium-low
dispatch(adapter:"auto", profile:"code", prompt, exclude:["agy"])
```

   - **Route media by modality, not by name.** Attach files with `images[]`, `audio[]`, or `video[]` and pick the matching profile. The router keeps only targets whose resolved kind declares that modality (`AdapterModalities`; `list_adapters` shows `modalities: image, pdf, audio, video`):

```
dispatch(adapter:"auto", profile:"visual", prompt, images:["ui/before.png", "ui/after.png"])  # claude sonnet → codex → agy
dispatch(adapter:"auto", profile:"audio", prompt, audio:["standup.m4a"])                       # agy default kind
dispatch(adapter:"auto", profile:"video", prompt, video:["bug-repro.mp4"])                     # agy default kind
dispatch(adapter:"auto", profile:"transcribe", prompt:"transcribe", audio:["standup.m4a"], outputDir)  # whisper, local and free
```

   - **A refusal tells you where to go.** Naming an adapter or kind that can't read the media (`grok`'s text kind, `agy#image`, `agy#vision`, or `codex` with `audio`) fails with `unsupported_modality`. Its `supporting` list names the capabilities that can (`adapter` or `adapter#kind`), so re-dispatch there; the media is never silently dropped. `whisper`, `shazam`, and `ffmpeg-frames` take exactly one file per job.

   - **Spread load with weights.** To keep one plan from carrying everything, set weights in `~/.config/sdd/router.json`, for example `"weights": {"codex": 2, "claude": 1}` or a per-target `"weight"` inside `profiles.<name>.targets`. Among equally healthy targets, the router then picks the one furthest below its weighted share of recent committed dispatches. The order is deterministic, with no random draw, so the same history gives the same pick.
   - **Turn a target off without deleting it:** weight `0` (for example `"weights": {"agy:gemini-helium-low": 0}`).
   - **Preview before a batch:** `bun run sdd profiles` shows each target's effective weight and share; `bun run sdd route --profile fast` shows the next pick without committing. Scripts that dispatch outside MCP should call `sdd route --profile <name> --commit` once per real dispatch so the weighted shares stay accurate.
   - **agy effort is in the model name.** `gemini-helium-low` already means low effort; never pass `effort` alongside a tier-suffixed agy model, or dispatch refuses the call.

## 2. Parallel writers in worktrees

The base rule (SKILL.md §1) is that two writers must never share a `cwd`. A worktree removes the collision instead of the parallelism: each writer gets its own checkout, so they run at the same time and Claude merges the results.

```bash
# one per writer, outside the repo so tools in the main tree never index it
git -C <repo> worktree add -b sdd/<task>-codex <repo>/../<repo>-sdd-<task>-codex HEAD
git -C <repo> worktree add -b sdd/<task>-agy   <repo>/../<repo>-sdd-<task>-agy   HEAD
```

Then dispatch each writer with `cwd: <its worktree>` in the same turn, and wait on the pair: short-poll `wait`, or for long writers the background wake in [recipe 6](#6-wake-dont-block).

- **Bake-off:** give the SAME task to two harnesses (say codex `effort:"high"` and agy), run the tests in each worktree, and keep the better diff. Two vendors attempting one hard change is the cheapest way to get a second design for free.
- **Split work:** give DIFFERENT, independent tasks to different worktrees. Independent means disjoint files; if two tasks touch one file, expect a merge conflict, and resolving it is Claude's job.

Gotchas that bite every time:

- **The worktree starts at HEAD.** Uncommitted edits in the main tree are not in it. Commit or stash first, or the harness works on stale code.
- **Dependencies are not installed.** A fresh worktree has no `node_modules`/`.venv`. Run the install (`bun install`, `npm ci`, …) in each worktree before a job that runs tests.
- **Review before merging:** `git -C <worktree> diff HEAD` shows exactly what the harness did. Read it; the harness's own summary is not the diff.
- **Merge, then clean up:** commit in the worktree, `git merge sdd/<task>-codex` (or cherry-pick) from the main tree, then `git worktree remove <path>` and `git branch -d sdd/<task>-codex`. A forgotten worktree keeps its branch checked out and blocks deleting it.
- **Reviews and images don't need worktrees.** Readers can share the tree; only writers need isolating.

## 3. Ensemble review, ranked

`codex`, `grok`, `kimi`, `qwen` and `mistral` share one output contract (`VERDICT:` + `## Findings`) and come from five vendors with different blind spots. Five reviews are only useful if the result is one ranked list, not five piles. This recipe makes that list.

**Step 1: fan out.** Run recipe 1 first. `check_adapter` any roster member you haven't used this session (a missing env key fails instantly). Then dispatch every available reviewer in ONE turn with the same prompt, and ask for a fixed finding format so the outputs can be merged:

```
Review <diff range or files> for correctness and security defects. Do not edit any file.
Under ## Findings, one finding per line, exactly:
- [critical|high|medium|low] path:line: <one-sentence claim>
```

Shortcut: `ensemble(profile:"review", prompt)` fans the prompt across every distinct healthy target of the `review` profile (codex, claude, agy by default). The profile panel never includes metered adapters, so name grok, kimi, qwen, or mistral with `ensemble(adapters:[...])` and no profile when you want them. Each reviewer keeps its target's model and effort and runs readOnly. Pass `exclude` to drop one, or `adapters` to restrict the panel. readOnly agy reads files by exact path only, so paste the diff into the shared prompt.

**Step 2: cluster.** Read every result. Two findings are one cluster when they name the same file, lines within about 5 of each other, and the same defect. For each cluster record: the claim, `k` (how many reviewers raised it), `n` (how many reviewed), and the reviewers' severities.

**Step 3: rank.** Order the clusters by:

1. **Agreement `k`, high to low.** Independent vendors converging on one line is the strongest signal this recipe has.
2. **Reviewer severity, high to low** (the highest severity any reviewer gave).

**Step 4 (optional, experimental): break ties with `decide`.** When many clusters tie on agreement and severity, a `score` question ("how much damage would this defect do if real? 1 = cosmetic, 5 = data loss") over the tied clusters gives an order within the tie. Use it only to order work. Never use it to decide whether a finding is true, and never let it outrank agreement or severity (recipe 5).

**Step 5: verify.** Read the code for the top clusters and mark each one confirmed or rejected.

## 4. Durable sessions and workflows

`dispatch` jobs live and die with the MCP server. When the work is a conversation, a run that must sit out a quota reset, or a pipeline that waits for a human, put it on the sdd daemon instead: Restate journals every step, so a crash or restart resumes the run without re-running finished harnesses.

**Start the daemon once.**

```bash
bun run sdd daemon start      # restate-server (8080 ingress, 9070 admin) + Bun worker (9080), all on 127.0.0.1
bun run sdd daemon status     # health, pids, URLs, served services
# or, to survive reboot:  bun run sdd daemon install   (LaunchAgents; don't also run start)
```

`restate-server` must be on `PATH`. The Restate Admin UI at `http://127.0.0.1:9070` shows every invocation, its journal, and `Session` / `QuotaPool` state. Use it to see why a run is parked.

**A session that survives a quota wall.** Iterating on one change with the same harness:

```
session(action:"turn", prompt:"Review src/lib/jobs.ts for races; list findings", profile:"review", readOnly:true, onQuota:"wait")
  → { sessionId: "…", turn: {...} }
session(action:"turn", sessionId:"…", prompt:"Write a failing test for finding 1")
session(action:"status", sessionId:"…")    # turns, current adapter, waiting_quota?
session(action:"close", sessionId:"…")
```

- **`onQuota:"wait"`** parks the session until the harness's reset, then retries the turn once. It is the right call when only this harness will do, like a long codex conversation. A reset more than 6 h out is refused.
- **`allowHandoff:true`** moves to another harness instead and sends it a transcript of the earlier turns. Use it when continuity matters more than the vendor.
- **One turn at a time.** Turns of one session run one at a time. To try two directions, run two sessions (separate worktrees if they write). `fork` returns a snapshot seed of the turns so far, but no tool consumes a seed yet.
- **From a script:** `sdd session turn <id> "<prompt>" --profile review --read-only --on-quota wait`, then `sdd session status <id>` and `sdd session close <id>`.

**A workflow with an approval gate.** Implement, review, wait for a human, then finish:

```
workflow(action:"start", runId:"release-7", cwd:"/path/to/worktree", onQuota:"wait", steps:[
  { key:"impl",    kind:"dispatch", profile:"code", prompt:"Implement the change described in TASK.md; commit it" },
  { key:"review",  kind:"dispatch", profile:"review", readOnly:true,
    prompt:"Review the last commit. Implementer said: {{steps.impl.summary}}" },
  { key:"approve", kind:"wait_signal", signalName:"approve", timeoutMs:86400000 },
  { key:"notes",   kind:"dispatch", profile:"fast",
    prompt:"Write release notes. Review: {{steps.review.summary}}. Approver note: {{signals.approve}}" }
])
workflow(action:"status", runId:"release-7")    # waiting_signal, waitingFor: "approve"
workflow(action:"signal", runId:"release-7", signalName:"approve", payload:{ ok:true, note:"ship it" })
```

From a terminal, `sdd workflow status release-7` and `sdd signal release-7 approve '{"ok":true,"note":"ship it"}'` do the same. Starting a workflow is MCP-only.

Gotchas:

- **Every step key must be unique.** Duplicates are refused up front. A failed step stops the run unless it sets `continueOnError: true`.
- **Poll, don't block.** `start` returns at once. Check `status` between other work. `waiting_quota` and `sleeping` are healthy states, not hangs.
- **readOnly agy still can't list files.** A `review` step routed to agy needs the diff in its prompt. Paste the diff, or pin that step's `adapter` to `codex` or `claude` (workflow steps take no `exclude`).
- **One writer per tree.** The daemon doesn't serialize workflows or sessions that share a `cwd`. Give each writing workflow its own worktree (recipe 2).
- **No daemon, no workflow.** With the daemon stopped, `workflow` returns `daemon_unavailable`, and `session` keeps only standalone `turn`. Start the daemon; don't rebuild the pipeline from bare `dispatch` calls.

## 5. Typed decisions over a batch

Some questions are a typed answer per item, not a review: "which of these 300 files touch auth?", "which screenshots show the error dialog?", "rank these 40 candidate fixes by how likely they address the bug". `decide` answers them in one in-process batch on a metered decision model: `gemini-decision-2` (`gemini-decisions`) or `gpt-6-luna` (`openai-decisions`), each about $0.10 per million input tokens. That is far cheaper than a harness job per item, and it spends no Claude or codex quota.

**Step 1: write typed questions.** Use `boolean` for yes/no, `choice` to pick one label (at least two `options`), and `score` for a rating against one string `rubric`. Keep the instructions precise; they are the whole prompt.

```
decide(dryRun:true,
  questions:[{ id:"auth", type:"boolean", instructions:"Does this file read, check, or issue credentials?" }],
  items:[{ id:"src/lib/jobs.ts", parts:[{ type:"text", text:"<file text>" }] }, ...])
```

**Step 2: dry-run, then run.** The dry run makes zero provider calls and returns the routed provider, an `estimate` (`costUsd`, `inputTokens`, `problems`), and the provider's `budget`. If the estimate is worth it, re-run without `dryRun`. For a big batch, or to cap spend with `maxCostUsd`, write the request JSON to a file inside the cwd and pass `requestPath`. Add `outputPath` to get the full results as a file.

**Step 3: rank.** Sort `boolean` by `probability`, `choice` by the target label's entry in `probabilities`, and `score` by `expectedScore`. Treat close values as ties. Don't cut at a fixed probability: `calibration: "native"` means the probabilities come from the model's own distribution, not that anyone measured them on your items.

Gotchas:

- **Media decides the provider.** Images work on both providers. Audio, video, and pdf parts only run on `gemini-decisions`, and `auto` routes them there. Pinning `provider:"openai"` with such parts is refused.
- **Paths stay inside the server's cwd.** `decide` takes no `cwd`, so download remote media into the project first. A YouTube URL is not a media part.
- **A refusal is a real answer.** No key, a cooldown, or a spent budget refuses the call with the reason, and `skipped` names every provider passed over. `allowFallback:true` only helps with a quota or rate-limit wall mid-run. It moves the rest of the items to the other provider on that provider's own budget.
- **Check the budget before a big batch.** `usage` does not show decision budgets. Read `budget` from a dry run, or ask the `sdd:spend-watch` subagent.
- **Let the subagent do it.** `sdd:decision-judge` runs this whole recipe from a plain-language task and returns the ranked list.
- **In a workflow.** The `RunWorkflow` service runs a `decide` step (so the batch is journaled and never billed twice), but the MCP `workflow` tool does not accept that step yet. From MCP, run `decide` between `workflow` calls instead.

## 6. Wake, don't block

An implementation job can run for many minutes. Blocking your turn on MCP `wait` for that long holds the turn and leaves you unable to react to anything else. Instead, hand the wait to a background process and end the turn: the host wakes you when it exits.

**Step 0: put the jobs in the daemon.** `sdd wait` and `/v1/events` see only jobs held by the sdd daemon worker.

```bash
bun run sdd daemon start          # once; or sdd daemon install for LaunchAgents
```

Then run the MCP server with `SDD_JOB_PLANE=daemon` (set it in the server's environment; `dispatch`, `status`, `result`, `wait`, `cancel` and `list_jobs` then forward to the daemon), or dispatch through `POST /v1/dispatch` from a script. The plane is opt-in only: nothing probes for a daemon, and an unknown value refuses to start.

**Step 1: dispatch × N in one turn.**

```
dispatch(adapter:"auto", profile:"code", prompt:"…", cwd:"/abs/worktree-a")   → jobId A
dispatch(adapter:"auto", profile:"code", prompt:"…", cwd:"/abs/worktree-b")   → jobId B
```

**Step 2: start the waiter in the background, then end the turn.**

```bash
bun run sdd wait --json A B                       # all done; --any wakes on the first
bun run sdd wait --json --timeout-ms 3600000 A B  # with a safety timer
```

Run it as a background command (your host's "run in background" option), not a foreground call. `sdd` is the plugin's CLI (`bin` in `package.json`); from an sdd checkout use `bun run sdd`. Without `--timeout-ms` it waits until the jobs finish. A safety timer, either `--timeout-ms` or a separate background `sleep`, guarantees a wake even if a job hangs.

**Step 3: on wake, read the JSON and branch on the exit code.** stdout is `{ok, outcome, exitCode, instanceId?, error?, done, stillRunning, unknown, results}`.

| Exit | `outcome` | Do |
|---|---|---|
| `0` | `done` | Read `results` (each job's terminal report). With `--any`, the others are still in `stillRunning`: re-arm on them |
| `1` | `failed` | At least one job failed: read its `results` entry, fix or re-dispatch |
| `2` | `unknown_job`, `daemon_unavailable`, `daemon_restarted`, `invalid_request` | Unknown id (often a local-plane job id), daemon down, or restarted (its in-memory jobs are gone). Check `list_jobs` before re-dispatching |
| `124` | `timeout` | The safety timer fired. Re-arm `sdd wait` on `stillRunning`, or `cancel` |
| other (e.g. `127`) | none | The waiter never ran (command not found, crash). Fix the invocation; the jobs are unaffected |

**Alternative: subscribe to events.** A host with a streaming HTTP client can skip the waiter process and open `GET /v1/events?jobIds=A,B` on `http://127.0.0.1:9080`. The Server-Sent Events stream sends `job.started` and `job.completed` with metadata only (`seq`, `instanceId`, `jobId`, `status`, `errorCode`), plus a keepalive comment every 15 s. Wake the agent on `job.completed`, then fetch `GET /v1/jobs/:id` for the result. To resume after a disconnect, pass the last `seq` as `afterSeq` with its `instanceId`; on `event: reconcile`, refresh state from `/v1/jobs` and drop the cursor. From TypeScript, `SddHttpClient.eventsUrl({ jobIds })` builds the URL.

Gotchas:

- **Local job ids are invisible.** With the default local plane, MCP `dispatch` ids live in the MCP server process; `sdd wait` exits `2` (`unknown_job`). `ensemble` jobs stay local even on the daemon plane, so wait on them with MCP `wait`.
- **The host must re-invoke you.** Ending the turn is only safe when the host wakes you on background exit. Otherwise, or on the local plane, loop the short-poll `wait`.
- **A stale daemon lacks the routes.** A worker started from older code has no `instanceId` in `GET /v1/health` and answers `POST /v1/jobs/wait` with `405` (`sdd wait` reports `invalid_request`). Restart it: `sdd daemon stop`, then `sdd daemon start`.
- **No fallback after send.** A daemon-plane `dispatch` is never retried or run locally. `daemon_unavailable` means nothing started. `dispatch_outcome_unknown` means it may be running: check `list_jobs` first, because a second `dispatch` gets a fresh `idempotencyKey` and would start a duplicate.
- **Loopback only.** `/v1/*` answers loopback peers whose `Host` (and `Origin`, when sent) is `127.0.0.1`, `localhost` or `[::1]`; anything else gets `403 forbidden_remote_client`. Point `--url` and SSE clients at `http://127.0.0.1:9080`.
- **A daemon restart drops jobs.** The worker's job store is in memory. `sdd wait` reports `daemon_restarted` rather than `unknown_job` when the `instanceId` changed.

### Use a separate Codex account for a review

Run `sdd account add codex work` and `sdd account login codex work` locally.
Check `sdd account status codex work --refresh`, then pass `account: "work"`
to dispatch. Use `sdd account use codex work` only to change the shared default.

## 7. Make a clip with grok

`grok` with `kind: "video"` makes one MP4 clip with sound per job through xAI's media API. It costs real money per second, so price it first. It needs `XAI_API_KEY` and a `grok` budget block.

```
dispatch(adapter:"grok", kind:"video", prompt:"The boat turns slowly toward the camera",
         images:["/abs/boat.png"], params:{ duration: 6, resolution: "480p" },
         outputPath:"/abs/boat.mp4", dryRun:true)      # read estimateUsd and budget.allowed, then send without dryRun
```

| You have | Send |
|---|---|
| Only an idea | the prompt (`mode: "text"`) |
| A first frame | one image (`animate`) |
| A first and a last frame | two images, `mode: "frames"`; the same path twice makes a loop |
| Pictures of a character, product or style | up to 14 images, `mode: "reference"`; name them `<IMAGE_0>`, `<IMAGE_1>` in the prompt |
| A clip to change | `video: [clip]`, `mode: "edit"` (up to 8.7 s) |
| A clip that is too short | `video: [clip]`, `mode: "extend"`, `duration` 2 to 10 for the added part |

- **Try the idea cheaply first.** `model: "grok-imagine-video-1.5-lite"` at 480p is estimated at $0.02 per second, against $0.14 for the default model at 720p.
- **Don't send a job again just because it failed or timed out.** The clip may be made and paid for. If the summary names a request id, get the clip with `GET https://api.x.ai/v1/videos/<request id>` first.
- **Text jobs on grok share the budget block.** With a `grok` block they are refused unless it sets `allowUnpricedModels: true`, and then count $0.25 each.
- **The `video` task profile is something else.** It routes a clip to a model that can watch it.

All modes, limits and prices: [`docs/reference.md`](../../../docs/reference.md#pictures-and-clips-from-xai-grok).
