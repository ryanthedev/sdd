# Harness roster — capabilities & auth

A *harness* here is an external CLI (`codex`, `agy`, and friends) that `sdd` spawns as a child process in the current working tree to do one bounded task — review, second opinion, implementation, image generation, or a step of the video pipeline — and report back a structured `{status, summary, artifacts, raw}` result. Each harness is wrapped by an adapter in `src/adapters/`; `list_adapters` enumerates all twelve, and reports a `kinds` list for any harness that does more than one thing.

The load-bearing distinction: **a harness that shows up in `list_adapters` with `binaryPresent: true` is INSTALLED, not necessarily USABLE.** `binaryPresent` is a `Bun.which` PATH check and nothing more — it cannot see whether the CLI is logged in, has an active subscription, or has an API key in the environment. The honest way to tell whether a harness will actually run is `check_adapter(name)`, which runs a real minimal probe through the dispatch path and reports what happened. See [Auth is not presence](#auth-is-not-presence) below.

## Capability table

By default every agent harness runs permissively (so it can act headlessly without blocking on TTY prompts). Pass `readOnly: true` on `dispatch` to run in native non-writing mode where supported: `claude` (`--permission-mode plan`), `codex` (`--sandbox read-only`), `agy` (`--sandbox --mode plan` plus a deny list; reads files by exact path only, so name the files or paste the diff or command output into the prompt; see the agy gotcha in SKILL.md), `grok` (`--sandbox read-only --permission-mode plan`; plan mode alone lets shell writes through, and temp dirs and the grok home folder stay writable), and `mistral` (`--agent plan`). `kimi` (whose CLI refuses `--plan` alongside `-p`) and `qwen` reject `readOnly: true` loudly rather than silently running permissively. Whether two writable jobs can safely share a `cwd` is still the caller's call — the server serializes nothing.

### Agent harnesses

| Adapter | Provider / CLI | PATH binary | What it's for | Auth requirement |
|---|---|---|---|---|
| `claude` | Anthropic Claude Code (`claude -p`, `--no-session-persistence`) | `claude` | Review / second opinion / implement; supports `model` (`opus`/`sonnet`/`fable`/`haiku` — Claude 5.5/5.2 generation — or full ID), `effort` (`low\|medium\|high\|xhigh\|max`), `readOnly:true` (`--permission-mode plan`), and `addDir` | Claude Code's own login flow or `ANTHROPIC_API_KEY`; verify with `check_adapter` |
| `codex` | OpenAI Codex (`codex exec`) | `codex` | Review / second opinion / implement (`gpt-6.3-astra` default); runs `--sandbox workspace-write` (or `--sandbox read-only` with `readOnly:true`); supports `model` (live via `list_models`), `effort` (`low\|medium\|high\|xhigh\|max\|ultra\|persistent`), `serviceTier` (`fast\|flex\|priority`), and `addDir` | codex's own login flow (ChatGPT/OpenAI account or key); verify with `check_adapter` |
| `grok` | xAI Grok Build CLI (`grok -p`) | `grok` | Review / second opinion; supports `model` (live via `list_models`), `readOnly:true` (`--sandbox read-only --permission-mode plan`), and `addDir` | `XAI_API_KEY` env var |
| `kimi` | Moonshot Kimi (`kimi-code`, `kimi -p`) | `kimi` | Review / second opinion; supports `model` (`-m`) and `addDir`; rejects `readOnly:true` (CLI refuses `--plan` with `-p`) | `MOONSHOT_API_KEY` env var |
| `qwen` | Alibaba Qwen Code (gemini-cli lineage), `qwen -p` | `qwen` | Review / second opinion; rejects `readOnly:true` | `DASHSCOPE_API_KEY` env var |
| `mistral` | Mistral Vibe, `vibe -p` | `vibe` (name ≠ binary) | Review / second opinion; supports `readOnly:true` (`--agent plan`) and `addDir` | `MISTRAL_API_KEY` env var |
| `agy` | General review/implement harness, `agy --print` | `agy` | Review AND implement; supports `model` (live via `list_models`), `effort` (`low\|medium\|high\|xhigh\|max`), `readOnly:true` (`--sandbox --mode plan` plus a deny list; reads files by exact path only (agy reports no listing or search tool), so name the files or paste the diff; no shell, writes, MCP or URL fetches; plan files may land under `~/.gemini/antigravity-cli/brain/`, unverified under the deny list), and `addDir` | agy's own login flow; verify with `check_adapter` |

### Artifact producers

| Adapter | Provider / CLI | PATH binary | What it's for | Auth requirement |
|---|---|---|---|---|
| `agy` + `kind:"image"` | Nano Banana image generation (built into agy), `agy --print` | `agy` | Text prompt → exactly one PNG saved to an explicit absolute path | agy's own login flow (same as `agy`) |
| `codex` + `kind:"image"` | codex's `imagegen` system skill → built-in `image_gen` tool, `codex exec` | `codex` | Text prompt → exactly one PNG saved to an explicit absolute path | codex's own login flow (same as `codex`) |
| `grok` + `kind:"image"` | xAI's media API, via the bundled `assets/grok-media.ts` (no grok CLI) | `bun` | Text prompt, plus up to 5 `images[]` → exactly one `.jpg` or `.png` at `outputPath`. Metered; parameters and prices in [`docs/reference.md`](../../../docs/reference.md#pictures-and-clips-from-xai-grok) | `XAI_API_KEY` in the environment or `~/.config/sdd/.env`, and a `grok` budget block |
| `grok` + `kind:"video"` | same script | `bun` | Text prompt, plus `images[]` or one `video[]` clip → exactly one `.mp4` with sound at `outputPath`; `params.mode` `text`, `animate`, `frames`, `reference`, `edit` or `extend` | same as `grok` `kind:"image"` |
| `image-api` | Vercel AI Gateway, via the bundled `assets/image-api.ts` | `bun` (name ≠ binary) | Text prompt, plus up to 10 `images[]` → exactly one PNG at `outputPath`; `model` `nano-banana-3`, `seedream-5.5` or `gpt-image-2.6`. Metered; parameters and prices in [`docs/reference.md`](../../../docs/reference.md#pictures-by-api-key-image-api) | `AI_GATEWAY_API_KEY` in the environment or `~/.config/sdd/.env`, and an `image-api` budget block |
| `agy` + `kind:"vision"` | agy's vision model (default `gemini-4-carbon-high`), `agy --print --sandbox` | `agy` | Transcript + keyframes (`addDir`, read-only) → one fused-understanding JSON at `outputPath` | agy's own login flow (same as `agy`) |

### Video pipeline

Orchestrated by the [`video-ingest`](../../video-ingest/SKILL.md) skill — read it before dispatching these. They wrap real CLIs, not instructable agents: the "prompt" **is** the URL or file path, `injectContract` is the identity function, and none of them is an agent that can edit your tree. `bun run src/lib/preflight.ts` gates the first three (none is managed by `bun install`); `shazam` is optional and reported but not gated.

| Adapter | Provider / CLI | PATH binary | What it's for | Auth requirement |
|---|---|---|---|---|
| `yt-dlp` | `yt-dlp` | `yt-dlp` | One video URL (YouTube, Instagram, TikTok, X) → WAV + the 720p-capped video + best-effort subs, in `outputDir` | None for YouTube/TikTok; a burner-account `cookies` file for gated X / Instagram (see the video-ingest skill) |
| `whisper` | mlx-whisper (large-v3-turbo) | `mlx_whisper` (name ≠ binary) | One audio file → `transcript.srt` + `transcript.txt` in `outputDir` | None — runs locally |
| `ffmpeg-frames` | `ffmpeg` | `ffmpeg` | One video file → scene-cut keyframes + `manifest.json` (frame → seconds) in `outputDir` | None — runs locally |
| `shazam` | shazamio, via the bundled `assets/shazam-recognize.py` | `uv` (name ≠ binary) | One audio **or** video file → a track-identity JSON at `outputPath` (`matched`, title, artist, album, label, ISRC, Shazam + Apple Music links) | None — but `uv` must be on PATH; it provisions the recognizer from the script's inline metadata on first run |

`shazam` is the one video-pipeline adapter preflight does **not** gate: `uv` is reported under `optional[]`, because the fetch → transcribe → frames → fuse sequence is complete without it. Two things about it that will otherwise bite:

- **A no-match is `done`, not `failed`.** "Not in the catalog" is a real answer to the question. Read `matched` in the JSON; never read an empty title as a broken job.
- **Hand it the media file, not a pre-made wav, if you like** — it transcodes with `ffmpeg` before fingerprinting. That transcode is load-bearing, not a convenience: fed an `.mp4` directly, the underlying library sniffs it as raw mpeg audio and produces a fingerprint that fails to match while looking exactly like an honest negative.

## The review roster

`codex`, `grok`, `kimi`, `qwen`, and `mistral` are **interchangeable second-opinion harnesses**. They share the same output contract — a `VERDICT:` line plus a `## Findings` section — so any one of them can stand in for another, and they fan out cleanly in parallel for an *ensemble* review: dispatch several against the same target in one turn, then `wait` on the batch and compare their findings.

Review is what you *ask* them for, not what they are *limited to*: each still runs permissively and could write to the tree. Fanning them out at the same target is fine — none of them is supposed to edit anything — but don't overlap them with an implementation job in the same `cwd`.

They differ along two axes:

- **Provider / model.** Each speaks to a different vendor's model, so their blind spots and strengths differ — the reason an ensemble is worth more than one call repeated.
- **Auth style.** `grok` / `kimi` / `qwen` / `mistral` are **API-key-auth** (a single env var), while `codex` uses **its own login flow** (an account/subscription). This matters for fan-out: an env-key harness fails instantly at spawn if the key is unset, whereas a login-flow harness fails only if the session isn't active.

`claude` emits the same `VERDICT:` + `## Findings` contract, so its findings merge with the roster's. It runs on the Claude plan rather than a per-token key, which is why `ensemble(profile:"review")` includes it and the metered roster stays opt-in.

`agy` can also serve as a second opinion, but it is not part of this contract-sharing roster — its output contract is the `AGY_RESULT:` marker, not `VERDICT:`/`## Findings`.

## Media inputs (modalities)

`dispatch` takes `images[]`, `audio[]`, and `video[]` file paths. Each capability declares what it reads as `modalities` (`image`, `pdf`, `audio`, `video`), and `list_adapters` shows them. The check runs against the resolved **kind**, not the harness:

| Adapter / kind | Reads | Notes |
|---|---|---|
| `claude` | `image`, `pdf` | `images[]` are listed in the prompt and their parent dirs added with `--add-dir` |
| `codex` (`default`, `image`) | `image` | Attached with `-i`; a path containing a comma is refused |
| `agy` (`default`) | `image`, `pdf`, `audio`, `video` | Read via agy's own file reads, including under `readOnly` |
| `agy` `image` / `vision`, `grok` (`default`) | none | Refused with `unsupported_modality` |
| `grok` `image` | `image` | Up to 5 PNG, JPEG or WebP pictures |
| `grok` `video` | `image`, `video` | Images as frames or references, or one MP4 to edit or extend |
| `image-api` | `image` | Up to 10 PNG, JPEG or WebP pictures |
| `whisper`, `shazam` | `audio` | Exactly one file, used in place of the prompt-as-path |
| `ffmpeg-frames` | `video` | Exactly one file, used in place of the prompt-as-path |

Routing (`adapter:"auto"`, `fallback`) skips a target that can't read the media. Naming one explicitly fails with `unsupported_modality`, and its `supporting` list says where to go instead. Media is never silently dropped. Full rules: [`docs/reference.md`](../../../docs/reference.md#input-modalities-adaptermodalities).

## Sessions (multi-turn resume)

Three harnesses resume their own vendor session, which is what the `session` tool and `session_turn` workflow steps use. Every other adapter is refused (`unsupported_session`).

| Harness | How a later turn resumes | Limits |
|---|---|---|
| `claude` | `--resume <id>`; a fixed new id via `--session-id`; `--fork-session` to branch | Setting both a new id and a resume id needs `forkSession` |
| `codex` | `codex exec resume <id>` (JSONL output carries the thread id) | Sandbox is passed as `-c sandbox_mode=…` on resume |
| `agy` (`default` kind) | `--conversation <id>` with `--output-format json` (verified agy 1.6.1) | agy picks the id itself: `sessionId` and `forkSession` are refused. `image`/`vision` stay stateless |

One-shot jobs stay stateless (`claude` adds `--no-session-persistence`). Without the daemon, `session(action:"turn")` still resumes in-process (`mode: "standalone"`), but its state dies with the server.

## agy quota (`agy usage`)

`usage(adapter:"agy")` runs `agy usage` (no model call, zero tokens; verified agy 1.6.1) and reports four windows: `gemini-5h` and `gemini-weekly` for Gemini models, and `third-party-5h` and `third-party-weekly` for agy's Claude and GPT models. Read the window that matches the model you plan to send, because a full third-party window doesn't stop Gemini work. An unparsed reading is an error, never `0%`. With the sdd daemon running, its `QuotaPool` polls the same four windows every 3 min and `gate` reads that warm snapshot. When the wall arrives anyway, the job fails fast with `agy: QUOTA_EXHAUSTED scope=<third-party|individual> resets_in=<time>`.

## Auth is not presence

`binaryPresent` answers exactly one question: is the CLI binary on `PATH`? It says nothing about whether a dispatch will succeed, because every harness has a second gate that PATH can't see:

- **Env-key adapters** (`grok`, `kimi`, `qwen`, `mistral`) fail at spawn time if their key (`XAI_API_KEY`, `MOONSHOT_API_KEY`, `DASHSCOPE_API_KEY`, `MISTRAL_API_KEY`) is unset in the environment the server inherited, and report the missing key by name in their `failed` summary.
- **`image-api`** needs `AI_GATEWAY_API_KEY`, and `grok`'s `image` and `video` kinds need `XAI_API_KEY`. A missing key fails the job before anything is sent, so it costs nothing.
- **Login-flow harnesses** (`codex`, `agy` — including their `image`/`vision` kinds, which share the same binary and account) fail if the underlying CLI isn't logged in or the subscription/quota is inactive.
- **The video-pipeline adapters** (`yt-dlp`, `whisper`, `ffmpeg-frames`, `shazam`) have no auth gate at all — but they are also not managed by `bun install`, so their gate is the preflight check (`bun run src/lib/preflight.ts`), not `check_adapter`.

None of this is visible to `list_adapters`. The honest verification is **`check_adapter(name)`** — it runs a minimal live probe through the normal dispatch path and reports what actually happened, surfacing the CLI's own auth/quota error text on failure. Because the probe runs a real (permissive) harness, it defaults to a **fresh throwaway temp cwd** when the caller names no `cwd`, so any write it makes lands off-tree; a caller-supplied `cwd` is honored as-is. Its status ladder:

| Status | Meaning |
|---|---|
| `ok` | Binary present **and** the live probe completed — the harness ran and is authenticated. The reliable signal. |
| `failed` | Binary present but the probe failed; `detail` carries the CLI's own error text (typically an auth / subscription / quota message, tailed from the job log where stderr lands). |
| `timeout` | Probe still running at the timeout — inconclusive (slow model, network, or a hang); the probe job is cancelled. Retry with a larger `timeoutMs`. |
| `present_unverified` | Binary present but the adapter opts out of automatic probing (`probeable: false`): `image-api` and `grok` (they have kinds that cost money per job; grok's text kind is not probed either), `yt-dlp`, `whisper`, `ffmpeg-frames`, `shazam` — a probe would hit the network or run a slow transcode, and a generic health-check prompt can't supply the `outputPath`/`outputDir`/`addDir` their `buildArgs` demand. Dispatch a real job to confirm. Every other agent harness is probeable. |
| `missing` | Binary not on `PATH` — not installed. |

`check_adapter(adapter, timeoutMs?, cwd?)` defaults to a 60s probe timeout (clamped to the JobStore wait cap). Before you rely on a harness you have **not** already exercised this session, check it.

## Output contracts — what "done" means per harness

A job's terminal state is decided by exit code **and** the adapter's `parseResult` marker check: a missing contract marker is `failed` even on a clean exit 0. What each harness must emit:

| Harness(es) | Required output contract |
|---|---|
| `claude`, `codex`, `grok`, `kimi`, `qwen`, `mistral` | A `VERDICT:` line **plus** a `## Findings` section (`src/lib/review-contract.ts`). Missing either → `failed`. `claude` checks the same markers inside its JSON envelope's `result` on a stateful turn. |
| `agy` | Last line of output exactly `AGY_RESULT: DONE` or `AGY_RESULT: FAILED`. Parsed by **last** match (the harness may echo the injected instruction first). Failure summaries put the cause in the first 300 chars: `agy: stopped with no verdict: it auto-denied a tool needing the "<permission>" permission`, `agy: missing AGY_RESULT marker (exit N)` (stderr/stdout tails), and `agy: reported FAILED: <the model's stated cause>` (bare `agy: reported FAILED` when it said nothing before the marker), and `agy: exited with code N` (marker present, non-zero exit). |
| `agy` `kind:"image"` | `AGY_IMAGE_SAVED: <absolute path>` **and** the file must exist on disk. A marker with no file on disk → `failed`. |
| `codex` `kind:"image"` | `CODEX_IMAGE_SAVED: <absolute path>` **and** the file must exist on disk. Same shared contract (`src/lib/image-contract.ts`), same on-disk proof. |
| `image-api` | `IMAGE_SAVED: <absolute path>` plus a `SDD_IMAGE_API_RESULT:` line, the PNG on disk, and the requested size (`nano-banana-3`: the requested aspect within 2%). A paid picture that misses this is `failed` but kept, and named in `artifacts`. |
| `grok` `kind:"image"` / `kind:"video"` | `IMAGE_SAVED:` or `VIDEO_SAVED: <absolute path>` plus a `SDD_GROK_RESULT:` line, and a fresh file on disk whose content matches its extension. A paid file of another type is `failed` but kept, and named in `artifacts`. |
| `agy` `kind:"vision"` | `AGY_VISION_SAVED: <absolute path>` **and** the JSON must exist on disk. Same last-match rule; a marker with no file → `failed`. |
| `yt-dlp` | An absolute `.wav` path on yt-dlp's own `--print after_move:filepath` line (plus a labelled `SDD_VIDEO_PATH:` line for the retained video), and the file must exist on disk. No path line → `failed` even on exit 0. |
| `whisper` | An `output_dir` scraped from mlx-whisper's `Args: {...}` line, with **both** `transcript.srt` and `transcript.txt` present on disk. Missing either → `failed`. |
| `ffmpeg-frames` | An output dir recovered from ffmpeg's own `Output #0, …, to '<path>':` line, with the frames + `manifest.json` present on disk. |
| `shazam` | A `SDD_SHAZAM_RESULT:<path>` line from the bundled script, the JSON present on disk, and either a title/artist pair or an explicit `SDD_SHAZAM_NOMATCH` — a result marker with neither is a broken run, not a negative. |
