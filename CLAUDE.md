# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`sdd` (Subagent-Driven Development) is a Claude Code **plugin**: an MCP server plus a Skills layer. It lets Claude delegate scoped, fresh-context work units to external CLI harnesses that run as child processes in the current working tree. Claude stays the brain and owns the diff; a harness does one bounded task (review, second opinion, implementation, image generation, video ingestion) and reports back a structured `{status, summary, artifacts, raw}` result.

Eleven harnesses ship today: the agent harnesses `claude`, `codex`, `agy`, `grok`, `kimi`, `qwen`, `mistral`, and the video pipeline `yt-dlp`, `whisper`, `ffmpeg-frames`, `shazam`. Adapters that run a bundled script (`shazam`) keep it in `assets/` and must run it hermetically: the job cwd's own project config (`pyproject.toml`) must never reach the script.

One adapter = one HARNESS, not one contract. A harness that does several things exposes them as **kinds** on a single name: `agy` has `default`/`image`/`vision`, `codex` and `grok` have `default`/`image`. This replaced the old `agy-image`/`agy-vision` adapter names, which forced the caller to learn an internal file layout to ask agy for a picture. Same reasoning as the single codex adapter — reasoning tier and model are per-call `dispatch` opts, not pinned variant files. See [`docs/reference.md`](docs/reference.md) for the full adapter table.

Runtime is **Bun** (`>=1.3.3`), TypeScript, strict mode, ESM. No build step — `.ts` runs directly.

## Commands

```bash
bun install              # install deps (@modelcontextprotocol/sdk, zod)
bun test                 # full test suite
bun test test/jobs.test.ts   # single test file
bun test -t "dispatch"       # single test by name pattern
bunx tsc --noEmit        # strict typecheck (also `bun run typecheck`)
bun run src/server.ts    # run the MCP server standalone (stdio); logs to stderr, Ctrl-C exits clean
```

Always run **both** `bun test` and `bunx tsc --noEmit` before considering a change done — `strict` + `noUncheckedIndexedAccess` + `noFallthroughCasesInSwitch` are on, so the typecheck catches things tests won't.

## Architecture

Hexagonal / Clean Architecture. Dependencies point inward toward the core types; the core knows nothing about MCP, tools, or adapters.

| Layer | Location | Role |
|---|---|---|
| Core domain types | `src/types.ts` | `Job`, `AdapterResult`, `DispatchOpts` — imported inward by everything. |
| The one dangerous capability | `src/lib/jobs.ts` (`JobStore`) | Owns spawning caller-controlled work units as child processes, streaming to per-job logs, pid/process-group reaping, and classifying done vs failed. Every other component stays pure/thin. |
| Outbound port | `src/adapters/types.ts` (`Adapter`, `Capability`, `WorkUnit`) | A `Capability` is ONE contract (`buildArgs`, `injectContract`, `parseResult`); an `Adapter` is a harness holding a `capabilities` record. **No I/O, no spawning** — that's why they are unit-testable by feeding stdout/stderr/exitCode straight into `parseResult`. `resolveWorkUnit(adapter, kind)` collapses the two into the single `WorkUnit` the JobStore runs. |
| Adapter discovery | `src/adapters/discover.ts` | Scans `src/adapters/*.ts` at call time. There is **no central registry** — dropping a valid file in is enough. Malformed/incomplete files are skipped with a stderr warning, never a crash. `discover.ts`/`types.ts`/`*.test.ts`/`*.d.ts`, plus any `_`- or `.`-prefixed file (`_codex-shared.ts`, `_agy-shared.ts`, …), are treated as infra and never loaded as adapters. |
| MCP tools | `src/tools/*.ts` | Thirteen tool factories: `dispatch`, `ensemble`, `status`, `result`, `wait`, `cancel`, `list_adapters`, `list_jobs`, `list_models`, `check_adapter`, `usage`, `gate`, `preflight`. Each takes a shared `Runtime` (`src/tools/runtime.ts` = one `JobStore` + adapters dir). |
| Account limits & models | `src/lib/limits.ts`, `src/lib/models.ts`, `src/lib/credit-policy.ts` | Performs `LimitsProbe` (`app-server-jsonrpc` or `cli-stdout`) and `ModelsProbe`, caches snapshots, tracks rolling 24h quota samples + cross-process cooldowns, and computes pacing/shift routing decisions. Unlike JobStore their argv contains **no caller input at all**. |
| Task profiles & routing | `src/lib/task-profiles.ts`, `src/lib/credit-policy.ts`, `src/cli/sdd.ts` | `task-profiles.ts` is a **pure** module: built-in profiles (`default`, `fast`, `spec`, `code`, `review`, `deep`, `vision`, `image`, `visual`, `audio`, `video`, `transcribe`), router.json merge, effective weights, exclude filtering, and deterministic weighted-deficit ranking. `credit-policy.ts` loads `~/.config/sdd/router.json` (`profiles`, `weights`, `routingMode`, legacy `routeOrder`) and owns the append-only route history (`~/.local/state/sdd/route-history.jsonl`). `dispatch`/`ensemble`/`gate` take `profile` + `exclude`; the CLI adds `sdd profiles`, `--profile`, `--exclude`, `--panel`, `--commit`. Full reference: [`docs/reference.md`](docs/reference.md#task-profiles-and-weighted-routing). |
| Server wiring | `src/register.ts`, `src/server.ts` | `server.ts` dynamically imports `register.ts` so a half-installed plugin fails with a clear message, not a module-resolution stack. `register.ts` builds the `McpServer`, registers the thirteen tools, connects stdio, installs deterministic shutdown (`SIGINT`/`SIGTERM`/`SIGHUP`/`stdin` EOF/`uncaughtException` → reap children → close → exit). |

Async spine: `dispatch` returns a job id **synchronously and never blocks**; the child runs in the background; callers poll with `status`/`result` or block with `wait`. Active jobs live in memory with an on-disk PID registry (`src/lib/pid-registry.ts`) for crash orphan reaping, and recent settled jobs persist to `~/.local/state/sdd/jobs.jsonl` (`src/lib/job-history.ts`) for `list_jobs`.

## Non-obvious invariants — do not break these

- **Security barricade (`JobStore.dispatch`):** children are spawned from an argv **array** with `shell: false` and an explicit `cwd`. A prompt with shell metacharacters is literal argument text and can never be evaluated. A runtime guard in `#buildArgv` rejects any non-array/non-string argv from an adapter, backing the type-level `string[]` guarantee. Never introduce a shell string or `shell: true`.
- **Contract-marker validation is the correctness backstop:** a job's terminal state is decided by exit code **AND** the adapter's `parseResult` marker check. A missing contract marker → `failed` **even on exit 0** (the guard against a harness that exits clean without doing the work). A signal-killed job is always `failed` (never trust a parser on a job we terminated). A throwing `parseResult` is contained → `failed`.
- **Terminal means the log is flushed:** a job leaves `running` only after its per-job log stream has closed, so a caller can read `logPath` right after `done`. Until then `get()` reads `running` and `cancel()` still acts. The log stream has an `error` listener: a log that can't be written is reported once to stderr and never fails the job (its result comes from captured buffers) or crashes the server.
- **Parse markers by LAST occurrence, not first** (see `agy.ts`) — the harness may echo the injected instruction, so the first match is the echo and the real result is last.
- **The JobStore imposes no concurrency policy:** every dispatch runs immediately and in parallel — a job is never refused for concurrency reasons, no matter what else is running in the same `cwd`. Agent harnesses are unconditionally permissive (codex `--sandbox workspace-write`, agy `--dangerously-skip-permissions`, grok `--always-approve`, qwen `--yolo`, mistral `--auto-approve`; kimi emits none because it *refuses* one alongside `-p`, but its one-shot mode is permissive all the same), so any dispatched harness may edit the tree it is handed. Deciding whether two jobs can safely share a working tree — and serializing the ones that can't — is the **caller's** job, not the server's.
- **The account-limits capability is all-or-nothing and pure:** an adapter that reports quota exports `readLimits` (pure DATA describing the call) *and* `parseLimits` (a pure normalizer). Declaring one without the other is a malformed adapter and discovery skips the file. The adapter never spawns — `src/lib/limits.ts` performs the call — which is what keeps the port I/O-free and `parseLimits` fixture-testable. `parseLimits` must DEGRADE on an unrecognized payload (drop fields), never throw, and must never report an unquantifiable window as `0%` — that reads as "plenty left" on a payload we didn't understand.
- **Spend and job telemetry are recorded by the server.** On every settle (done, failed, signal-killed, cancelled) JobStore calls the capability's optional pure `parseUsage(stdout, stderr)` and appends ONE line to the ledger (`src/lib/ledger.ts`, the only writer; `${XDG_STATE_HOME:-~/.local/state}/sdd/ledger.jsonl`, private 0600, append-only, never prompts). `parseUsage` never changes terminal status. `cancel` sends SIGTERM, then SIGKILL after a grace. Any configured metered budget in `~/.config/sdd/budget.json` is enforced fail-closed by `gate` ($0.25 per unknown-cost billed job). The contract is documented in `docs/usage-contract.md`.
- **Routing is deterministic and health-first.** `task-profiles.ts` does no I/O and uses no randomness: callers pass router config and recent counts in. The gate ranks by billing tier (prepaid < local < metered), tightness and probe health *before* weighted deficit or profile order, so weights never push prepaid work onto a metered key. Weight `0` disables a target for auto-routing; invalid weights are ignored, never coerced to `0`. Unknown profile names are refused, never silently replaced by `default`. A config with only legacy `routeOrder` must route exactly as before profiles.
- **agy tier-suffixed models pin effort.** An agy model ending `-low`/`-medium`/`-high`/`-xhigh` (e.g. `gemini-helium-low` in the `fast` profile) never carries `effort`; `resolveTargetOptions` throws on an explicit caller effort against one rather than dropping it.
- **Only real dispatches commit route history.** `dispatch(adapter:"auto")` appends the winning target after a successful spawn, and `sdd route --commit` appends from the CLI. The `gate` MCP tool, `sdd gate`, and `ensemble` are read-only. A fallback never inherits the primary's `model`/`serviceTier`.
- **`plugin.json` `version` is the single source of truth**, read at startup by `register.ts:readVersion` (prefers `$CLAUDE_PLUGIN_ROOT`, falls back to a path relative to the module). Bump it there, nowhere else.
- **stdout is the JSON-RPC transport — never `console.log` anywhere in `src/`.** All human-facing output (banner, warnings, shutdown) goes through the stderr logger in `src/lib/log.ts` (`SDD_LOG_JSON=1` switches it to structured JSON). Child env is filtered through per-adapter `envAllowlist` (plus `SDD_EXTRA_ENV` opt-in) and is **never** written to a job log.

## Adding an adapter

Create `src/adapters/<name>.ts` exporting `name`, `buildArgs`, `injectContract`, `parseResult` flat — discovery normalizes that into a single `default` capability, so a one-job harness needs no extra ceremony and no registration. To add a SECOND thing an existing harness can do, export a `capabilities` record from that harness's file instead (see `agy.ts` / `codex.ts`) and put the implementation in a `_`-prefixed module so discovery doesn't load it as a harness of its own — never a new adapter name. Put all CLI flags before any positional prompt arg (a flag placed after the prompt gets absorbed as prompt text by some harnesses; encode the ordering structurally in `buildArgs`). `injectContract` must append a marker the harness will emit; `parseResult` must extract and validate it, returning `failed` when the marker is absent. If the harness consumes `opts.images`/`audio`/`video`, declare `modalities` — flat: module-level (threaded onto its one capability); multi: on EACH capability that actually reads the media, since `dispatch` checks the resolved kind, not the harness-level advertisement. Add a `test/adapter-<name>.test.ts` that drives `parseResult` with representative stdout/stderr/exitCode triples.

## Orchestration doctrine

`skills/subagent-driven-development/SKILL.md` holds the doctrine on when to fan out, when the caller must serialize jobs that share a working tree, and how to use `wait`. Read it before changing tool semantics or the skill.
