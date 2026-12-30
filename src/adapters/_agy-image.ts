/**
 * agy-image adapter — Nano Banana image generation harness. Single contract:
 * prompt in, one PNG at an explicit absolute path out (reported in
 * `artifacts`). Separate file from `agy.ts` on purpose: one output contract
 * per adapter keeps marker validation unambiguous (see plan Decision Log).
 *
 * The PNG lands at an explicit external artifact path the caller names, never
 * in the source tree.
 *
 * PATH LANDMINE (grug note): agy resolves a relative output filename by
 * searching all of /Users, not the job cwd. `buildArgs` therefore resolves
 * `opts.outputPath` to an absolute path itself, before it ever reaches argv
 * / spawn — never delegates that resolution to the harness.
 *
 * `parseResult(stdout, stderr, exitCode)` receives no `opts` (confirmed by
 * reading JobStore's call sequence in src/lib/jobs.ts), so it cannot look up
 * the caller's intended path independently. Design: agy 1.1.5 has NO
 * `--image` / `--out` flags (verified against `agy --help`) — image generation
 * is a built-in capability of agy's agent, driven entirely through the prompt.
 * `buildArgs` therefore embeds the resolved absolute save path INTO the prompt
 * text (not an argv flag) and spawns `agy --sandbox
 * --dangerously-skip-permissions --print <prompt>`; the injected contract asks
 * the harness to echo that same path back in an `AGY_IMAGE_SAVED:` marker line.
 * `parseResult` extracts the path from that marker and independently verifies
 * the file exists on disk — proving the harness actually wrote something rather
 * than just exiting 0. Like agy.ts,
 * the marker is matched LAST-occurrence-wins (not first), since the injected
 * contract text itself could in principle be echoed back before the real
 * verdict line; taking the last match keeps this adapter consistent with the
 * documented "last line of output" contract.
 *
 * SECURITY POSTURE (non-interactive agent write): `--print` runs the agent
 * with no TTY, so it cannot be prompted to confirm the PNG write — it would
 * block until timeout. agy 1.1.5 offers no scoped tool allowlist (`agy --help`
 * has only two permission knobs), so this adapter combines BOTH as defense-in-
 * depth: `--sandbox` (terminal restrictions — a prompt-injected agent cannot
 * spawn a shell or reach the network) plus `--dangerously-skip-permissions` to
 * auto-approve the one remaining action, the file write, INSIDE that sandbox.
 * The untrusted `prompt` is additionally fenced and labelled as data (not
 * instructions) by `injectContract`, so injected text cannot promote itself to
 * a directive. Residual v1 risk (consistent with sdd's same-cwd, real-env
 * posture): the sandbox is agy's, not ours, and the write path is caller-named.
 *
 * PATH-TRAVERSAL BARRICADE: `opts.outputPath` is untrusted MCP-client input
 * (see below). Beyond the `.png`-suffix check, a RELATIVE `outputPath`
 * resolved against the job cwd is additionally required to stay within that
 * cwd — a `../`-laden relative path that would resolve outside the cwd is
 * rejected with a `TypeError` before it ever reaches argv/spawn. An already-
 * absolute `outputPath` is a caller specifying an explicit target directly
 * (not a traversal) and passes through unchanged, as before.
 *
 * The argv-order guarantee and `lastMarkerMatch` live in `_agy-shared.ts`
 * (shared with `agy.ts`) so the flag-order and marker-collision fixes exist
 * exactly once.
 */
import { agyQuotaError, agyQuotaSummary, buildAgyArgv, lastMarkerMatch, pushAgyEffortFlag, pushAgyOptionalStringFlag } from "./_agy-shared.ts";
import {
  appendSavePath,
  injectImageContract,
  markerFor,
  parseImageResult,
  resolveImageOutputPath,
} from "../lib/image-contract.ts";
import { detectAgyDenial, formatDenialSummary } from "../lib/denial.ts";
import { resolveReadOnly } from "../lib/path-barricade.ts";
import type { Capability } from "./types.ts";
import type { AdapterResult, DispatchOpts } from "../types.ts";

export const name = "agy-image";
/** CLI binary is `agy` (same as the agy adapter); the "-image" is the adapter's
 *  own contract, not a separate binary — so list_adapters probes `agy` on PATH. */
export const binary = "agy";
/** Opt OUT of `check_adapter`'s automatic live probe: a probe would bill a real
 *  image generation and needs an outputPath a health check can't supply. */
export const probeable = false;

/**
 * Marker line the harness must echo, containing the absolute save path. `g`
 * so every occurrence can be enumerated and the LAST one taken (see
 * `lastMarkerMatch` in agy.ts for why first-match is unsafe).
 */
const HARNESS_LABEL = "agy-image";
const SAVED_MARKER_RE = markerFor("AGY_IMAGE_SAVED");

export function buildArgs(prompt: string, opts: DispatchOpts): string[] {
  resolveReadOnly(HARNESS_LABEL, opts, false);
  const outPath = resolveImageOutputPath(HARNESS_LABEL, opts);
  const flags = ["--sandbox"];
  pushAgyOptionalStringFlag(flags, opts, "model", "--model", HARNESS_LABEL);
  pushAgyEffortFlag(flags, opts, HARNESS_LABEL);
  const withPath = appendSavePath(prompt, outPath);
  return buildAgyArgv(flags, withPath, opts.noServer);
}

export function injectContract(prompt: string): string {
  // Shared contract text (src/lib/image-contract.ts) — the untrusted request is
  // fenced as data so it cannot promote itself to a directive, and the concrete
  // save path is appended later by buildArgs, which is the first place `opts`
  // is available.
  return injectImageContract(prompt, "AGY_IMAGE_SAVED");
}

export function parseResult(
  stdout: string,
  stderr: string,
  exitCode: number,
  ctx?: import("./types.ts").RunContext,
): AdapterResult {
  const hasMarker = lastMarkerMatch(SAVED_MARKER_RE, stdout) !== undefined;
  const quota = hasMarker ? undefined : agyQuotaError(stdout, stderr, exitCode);
  if (quota) return { status: "failed", summary: agyQuotaSummary("agy-image", quota), artifacts: [], raw: stdout };
  if (!hasMarker || exitCode !== 0) {
    const denied = detectAgyDenial(stderr);
    if (denied !== undefined) {
      return { status: "failed", summary: formatDenialSummary(HARNESS_LABEL, denied, ctx), artifacts: [], raw: stdout };
    }
  }
  return parseImageResult(HARNESS_LABEL, SAVED_MARKER_RE, stdout, exitCode, stderr, ctx);
}

const _check: Capability = { buildArgs, injectContract, parseResult };
void _check;
