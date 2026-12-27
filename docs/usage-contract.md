# Usage & spend contract (v0.17.0)

Status: 0.15.0 removed the `gemini` adapter and its scripts (`assets/gemini-decide.ts`, `assets/gemini-vision.ts`, the
`SDD_GEMINI_*` markers). Metered decisions now run in-process through generic **decision providers**
(`src/decisions/`): `gemini-decisions` and `openai-decisions` (section 2). Their usage, ledger, and budget follow the
rules below.

Shared contract between the sdd server, the decision engine, and the usage governor (`~/repos/usage-governor`). Every
part below is a cross-repo interface: change it here first.

## 1. Usage record (pure data)

```ts
interface UsageRecord {
  model: string | null;        // model actually called, e.g. "gemini-decision-2"
  calls: number;               // billed API calls made (attempts that reached the API and returned usage)
  items: number | null;        // decision batch: items in the batch; otherwise null
  ok: number | null;
  failed: number | null;
  inputTokens: number | null;  // null = unknown (never 0 for "unknown")
  outputTokens: number | null;
  costUsd: number | null;      // list price x tokens; null = unknown, NEVER rendered as $0
  unknownCalls?: number;       // calls priced at the flat $0.25 fail-closed charge (already inside costUsd); each such job counts as unknownCostJobs
  costIsEstimate: boolean;     // false only when costUsd is the amount the provider reported (image-api, grok image and video); otherwise true
}
```

Harness adapters produce it through an OPTIONAL pure function on the Capability port, separate from `parseResult`:

```ts
parseUsage?(stdout: string, stderr: string): UsageRecord | null;
```

JobStore calls it on EVERY settle — done, failed, signal-killed, cancelled — inside a try (a throw = null). It never
changes the job's terminal status (signal-killed stays `failed`). This is how billed-but-killed jobs still get counted.

Decision providers build the same record from their own per-call usage (`DecisionUsage` in `src/decisions/types.ts`);
nothing is parsed from stdout.

## 2. Decision providers

A decision provider answers typed questions (`boolean` / `choice` / `score`) about a batch of items and implements
`DecisionProvider` (`src/decisions/types.ts`). The registry (`src/decisions/engine.ts`) holds:

| Provider (ledger `adapter`, budget block) | Alias | Model | Price (input) | Parts it reads | Key |
|---|---|---|---|---|---|
| `gemini-decisions` | `gemini` | `gemini-decision-2` | $0.10 / M tokens | text, json, image, audio, video, pdf | `GEMINI_API_KEY` |
| `openai-decisions` | `openai` | `gpt-6-luna` | $0.10 / M tokens ($0.01 cached) | text, json, image | `OPENAI_API_KEY` |

- Keys come from the environment, else a line in `$XDG_CONFIG_HOME/sdd/.env` (default `~/.config/sdd/.env`). Never the
  job cwd's `.env`.
- The MCP `decide` tool, the `sdd decide` CLI and the HTTP decision route all use `runDecisionBatch`.
- Routing: `provider: "auto"` walks gemini then openai and skips a provider that is disabled, lacks a modality, doesn't
  serve the model, has no key, is cooling down, or fails its budget check. Items with audio, video, or pdf parts are
  pinned to `gemini-decisions`. An explicit provider is never replaced; if it can't run, the batch is refused.
- Fallback (opt-in): when a provider hits a quota or rate-limit wall mid-run, the wall becomes a cooldown and the
  unanswered items move to the next compatible provider, on its own default model and its own budget.

### Ledger lines from a decision batch

- One line per provider the batch used: normally one, two when a fallback billed a second provider. Each line counts
  against its own provider's budget.
- `adapter` = the provider name, `kind` = `"decision"`, `exitCode` and `signal` = `null`, `usage` = the section 1 record.
- A dry run makes zero provider calls and writes ONE `calls: 0` line (free). A refused batch (nothing ran) writes none.
- `summary` holds `<provider>: key=value` status tokens only, such as `model=`, `items=`, `ok=`, `failed=`, `skipped=`,
  `calls=`, `input_tokens=`, `cached_input_tokens=`, `output_tokens=`, `cost_usd=`, `unknown_calls=`, `stopped=`,
  `fallback=`, and on a dry run `dry_run=true`, `est_input_tokens=`, `est_cost_usd=`, `problems=`. Every value must
  match `[A-Za-z0-9._-]{1,64}`. No prompts, item ids or contents, provider error text, or answers ever reach the ledger.
  The ledger sanitizes these summaries again on write (`SANITIZED_SUMMARY_ADAPTERS` in `src/lib/ledger.ts`).

## 3. Ledger

- Path: `${XDG_STATE_HOME:-~/.local/state}/sdd/ledger.jsonl`. Override with env `SDD_LEDGER_PATH` (tests).
- Only writer: `appendLedger` in `src/lib/ledger.ts`. It does one `appendFileSync` of ONE line per terminal job or
  decision-provider leg. Lines are never rewritten or truncated. External readers can continue tailing this export.
- Internal queries use the indexed `ledger` table in the adjacent WAL-mode `sdd.db`. The first read imports existing
  records. Writers serialize the export append and indexing under a SQLite write transaction. A committed byte
  offset lets the next reader recover an unindexed tail after interruption. Reports skip invalid lines, while
  strict spend admission refuses a malformed ledger.
- Never contains prompts, request contents, or env.
- Callers of that writer: `JobStore` on every settle of a harness job (MCP server, daemon executor), and the decision
  engine (`src/decisions/engine.ts`) for decision batches (section 2).

```jsonc
{"v":1,"ts":1794639003485,"jobId":"…","adapter":"gemini-decisions","kind":"decision","cwd":"/abs",
 "state":"done","exitCode":null,"signal":null,"durationMs":1234,
 "summary":"gemini-decisions: model=gemini-decision-2 items=3 ok=3 failed=0 calls=3 cost_usd=0.000658",
 "usage":{…UsageRecord…}|null,"host":"my-machine.local"}
```

### 3a. `sdd decide` command

For programs that are not MCP clients (for example a CLI tool such as [alsp](https://github.com/ryanthedev/agent-lsp)):

```
bun run sdd decide [--provider auto|gemini|openai] [--model <id>] [--dry-run] [--timeout-ms N] [--json] [--] <request.json> [<results.json>]
```

`bun run src/cli/decide.ts …` takes the same arguments.

- Runs `runDecisionBatch` in-process with the same routing, budget check, and ledger lines as the MCP `decide` tool. It
  adds no budget logic and changes no limits.
- The request is a JSON file inside the cwd: canonical (`{questions, items, provider?, model?, maxCostUsd?, dryRun?,
  concurrency?, resolution?}`) or the legacy gemini-decide shape (`src/decisions/schema.ts`). Relative media paths
  resolve against the request file's directory and must stay inside the cwd.
- Results go to `<results.json>` (default `decisions-<jobId>.json` in the cwd, never the request file). `--dry-run`
  validates and estimates, calls nothing, writes the estimate there, and records a `calls: 0` line.
- stdout: the absolute results path on success, or with `--json` the full outcome object. stderr: diagnostics.
- Exit codes:
  - `0`: done.
  - `1`: failed. This covers a budget refusal (`budget_refused`, nothing called), no usable provider, a stopped batch,
    every item failed, a results file that couldn't be written, a timeout, and SIGTERM/SIGINT. Ledger lines for
    anything billed are still written.
  - `2`: usage error. Bad arguments, an invalid request, an unknown provider, an unsupported modality, an invalid
    model, or an invalid output path. Nothing is called.
- `--timeout-ms` (default 600000) is a whole-batch deadline; in-flight calls are aborted. `--model` overrides the
  request's model; `--provider` overrides its provider.

## 4. Budget

- File: `~/.config/sdd/budget.json` (`$XDG_CONFIG_HOME/sdd/budget.json`). Missing = defaults. One block per provider:

```jsonc
{ "gemini-decisions": {"dailyUsd": 5, "monthlyUsd": 50, "allowUnpricedModels"?: false},
  "openai-decisions": {"dailyUsd": 5, "monthlyUsd": 50},
  "gemini":           {"dailyUsd": 5, "monthlyUsd": 50, "vision": {"dailyUsd": 15, "monthlyUsd": 150}} }   // legacy
```

- Built-in defaults: `gemini-decisions` and `openai-decisions` are $5 daily and $50 monthly each. A provider with no
  configured limit and no built-in default is refused, never unlimited.
- **Legacy `gemini` block.** `gemini-decisions` inherits, per field, the top-level `gemini` limits (and
  `allowUnpricedModels`) when its own block doesn't set them. Legacy `gemini` decision-pool ledger lines (any `kind`
  but `"vision"`) count toward its spend, so old and new callers share one budget. The `gemini.vision` pool is legacy
  video-fusion spend from the removed `gemini` adapter; nothing in sdd bills it any more.
- Windows: daily = rolling 24 h by ledger `ts`; monthly = calendar month in LOCAL time.
- Spend per provider = sum of `usage.costUsd` over its ledger lines, plus any shared legacy lines. FAIL CLOSED: a line
  whose cost is unknown (usage null, or `costUsd` null with `calls != 0`) is charged **$0.25** and counted in
  `unknownCostJobs`; a line whose usage says `calls: 0` is free. The engine, the sdd `usage` tool, and the governor use
  this same rule and value (`UNKNOWN_COST_CHARGE_USD`).
- Fail-closed rules (`src/decisions/budget.ts`):
  - an unreadable or malformed budget file → refuse (a missing file = defaults);
  - an explicitly configured but malformed limit (negative, non-finite, wrong type) → refuse, never a looser fallback;
  - an unreadable spend ledger → refuse (a missing ledger = $0);
  - spend ≥ either limit → refuse;
  - an estimate above the per-job cap, or an unknown estimate (unpriced model) without `allowUnpricedModels` → refuse.
- Per-job cap: min(request `maxCostUsd` (default 1.00), daily remaining, monthly remaining). Unknown-cost calls count
  $0.25 each toward it, and the batch stops scheduling new items (`stopped: "budget"`) once it would cross it.
- Concurrent batches in one process hold their estimates against the shared budget until their ledger lines land.
  Residual race: batches in SEPARATE processes that start before the ledger records each other can together overshoot
  by up to ~N x the remaining budget.
- Reading the budget without spending: a `decide` dry run returns `budget` (`limits`, `spend` with `usd24h`,
  `usdMonth`, `jobs24h`, `unknownCostJobs24h`, and `capUsd`) for the provider it routed to.

### Adapter job admission

Dispatch, ensemble, adapter checks and daemon execution share one JobStore admission check.
It applies when the resolved capability declares `estimateCost` or the budget file contains the
adapter's own block. A usage parser alone leaves legacy adapters unchanged. Configure both
`dailyUsd` and `monthlyUsd` for a new paid adapter. Without an estimator, set
`allowUnpricedModels: true` to permit a $0.25 reservation per job. An unreadable budget file
prevents determining which adapters have limits and blocks admission.

Pass a positive `maxCostUsd` to dispatch to further limit the estimate. By default the smaller
remaining daily or monthly balance applies. This checks the estimate before spawn and cannot
cap a vendor's actual bill. A refusal returns `budget_refused`.
The gate checks available funds without running a prompt estimator.

With `dryRun: true`, dispatch returns `estimateUsd` and `budget` (both null for legacy jobs).
Inspect `budget.allowed` and `budget.reason` even on HTTP 200. A preview has no job ID,
reservation or route-history commit. POST `/v1/dispatch` rejects combining it with `wait: true`.

Admission reads every nonblank JSONL line strictly. Only a missing ledger means zero.
Dangling links, read failures and corrupt entries block admission. Reports still skip bad lines.
A SQLite transaction in `<ledger>.reservations.sqlite` serializes the budget check and hold
across processes sharing that ledger. Holds expire one minute after the job timeout
(default 24 hours) to allow termination and output draining. A confirmed ledger append releases
the hold. A failed write leaves it until expiry. Pre-spawn setup failure releases it immediately.
For missing usage or a null billed cost, settlement records the greater of the estimate and
$0.25, with `unknownCalls` marking the estimate. Explicit zero calls with null cost remain free.
Decision batches retain their separate concurrency rules above.

### `image-api`

The bundled script prints `SDD_IMAGE_API_USAGE:{json}` lines and the last one counts:

- `calls: 0` when nothing was sent (missing key, bad input, connection refused). Free.
- `calls: 1` with the cost the gateway reported. `costIsEstimate` is `false`, because this is the charged amount.
- `calls: 1` with `costUsd: null` when a request was sent and no cost came back: a dropped connection, a timeout, a cancelled job, or any HTTP error, including 401 and 402. The settlement rule above then charges the greater of the estimate and $0.25, so a refused request can count more than it cost.

A failed job's ledger `summary` is a fixed text: the real one can quote the model or the gateway, and stays in the job result only. A done summary holds the model, size, cost, seconds, generation id and path.

The budget block is `image-api`. It has no built-in default, so without one every job is refused.

### `grok` pictures and clips

The kinds `image` and `video` follow the `image-api` rules above with `SDD_GROK_USAGE:{json}` lines. The cost is `usage.cost_in_usd_ticks` from xAI's reply (10,000,000,000 ticks are 1 USD), so `costIsEstimate` is `false`.

- A clip's cost arrives with its final state. A job that ends earlier (cancelled, timed out, or failed at xAI without a cost) has `costUsd: null` and is charged the greater of the estimate and $0.25.
- Asking for a clip's state and downloading it are not billed and do not count as `calls`.
- A failed job's ledger `summary` is the same kind of fixed text. The request id stays in the job result.

The budget block is `grok`, with no built-in default. It belongs to the whole adapter: once it exists, text jobs (`default` kind) are admitted against it too. They have no estimator and report no usage, so they are refused unless the block sets `allowUnpricedModels: true`, and then each is charged $0.25.

## 5. Governor state.json addition

```jsonc
"meters": { …, "gemini": {"decision":"RUN"|"STOP","reason":"…","usd_24h":0.42,"usd_month":3.1,
                           "daily_usd":5,"monthly_usd":50,"jobs_24h":12,"failed_24h":1,"unknown_cost_24h":0},
             "gemini_vision": { …same fields, vision pool, daily_usd 15, monthly_usd 150… } }
```

`meters.gemini` is the legacy decision pool and `meters.gemini_vision` the legacy vision pool, computed from
`adapter == "gemini"` ledger lines. A gemini STOP must NEVER make the governor's overall `decision` STOP (that would
block every tool in every session). Missing ledger = $0, RUN. Unreadable budget or ledger = that meter STOPs only.

The governor does not yet read `gemini-decisions` or `openai-decisions` lines. Until it does, sdd's own fail-closed
check (section 4) is the only gate on decision-provider spend. Adding meters for them is a governor-side change; define
their field names here first.
