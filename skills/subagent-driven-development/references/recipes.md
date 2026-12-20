# Recipes: running sdd at full strength

Three recipes that combine the sdd tools into bigger moves. Each one stays honest about trade-offs and failure modes.

## Contents

| Recipe | Use it when | Core move |
|---|---|---|
| [1. Quota-first routing](#1-quota-first-routing) | Before any fan-out of three or more jobs | Spend prepaid quota (`claude`, `codex`, `agy`) before metered keys |
| [2. Parallel writers in worktrees](#2-parallel-writers-in-worktrees) | Two or more implementation jobs, or a bake-off | One `git worktree` (or `isolation: "worktree"`) per writer, Claude merges |
| [3. Ensemble review, ranked](#3-ensemble-review-ranked) | A diff that matters enough for more than one reviewer | Multiple vendors, findings clustered and ranked by agreement |

## 1. Quota-first routing

claude, codex, and agy run on accounts you already pay for, and their quota windows reset whether you used them or not. grok, kimi, qwen, and mistral bill per token. So the cheapest job is the one that spends surplus you have already bought.

1. **Read the meter once:** `usage(adapter:"codex")` before a fan-out. It costs no tokens and is cached about 60 s, so one call covers the whole batch.
2. **Route by what it says:**

| `usage` shows | Do |
|---|---|
| Headroom, and the window resets soon | Put codex on everything it can do (review, implement, image). That quota is gone at reset anyway |
| Window nearly used up | Keep codex for the job that most needs it (the hard implementation, the `effort:"high"` review) and send breadth to the metered roster |
| `limitReached` set | Don't dispatch codex. Route to agy or the metered roster. readOnly agy cannot run `git diff`, so paste the diff into the prompt |

3. **agy has no meter, but its wall is legible.** agy exports no limits reading, so `usage` can't see it ahead of time; never read a missing agy reading as "plenty left". When agy is out, the job fails within a few seconds with a summary that starts `agy: QUOTA_EXHAUSTED scope=<third-party|individual> resets_in=<time>` (same token for `agy-image` and `agy-vision`). Then:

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

   - **A refusal tells you where to go.** Naming an adapter or kind that can't read the media (`grok`, `agy#image`, `agy#vision`, or `codex` with `audio`) fails with `unsupported_modality`. Its `supporting` list names the capabilities that can (`adapter` or `adapter#kind`), so re-dispatch there; the media is never silently dropped. `whisper`, `shazam`, and `ffmpeg-frames` take exactly one file per job.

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

Then dispatch each writer with `cwd: <its worktree>` in the same turn, and `wait` on the pair.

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

**Step 4: verify.** Read the code for the top clusters and mark each one confirmed or rejected.
