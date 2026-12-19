/**
 * dispatch — spawn a work unit on a named adapter. Thin wrapper: all spawn/
 * lifecycle logic lives in JobStore (Phase 2); this handler only resolves the
 * adapter name, shapes DispatchOpts, and translates JobStore's thrown errors
 * (unknown-adapter is caught earlier here; bad cwd, a malformed adapter argv,
 * etc. are caught from the JobStore call) into a clean MCP result.
 */
import { z } from "zod";
import type { DispatchOpts } from "../types.ts";
import { resolveWorkUnit, type Adapter } from "../adapters/types.ts";
import { activeCooldown } from "../lib/cooldown.ts";
import { runGate } from "./gate.ts";
import { findAdapter, type Runtime } from "./runtime.ts";
import { err, friendlyMessage, ok, type ToolModule } from "./shared.ts";

export const name = "dispatch";
export const title = "Dispatch a work unit to an adapter";
export const description =
  "Spawn a scoped work-unit prompt on a named adapter (see list_adapters for available names) as a child " +
  "process in the given cwd. Returns immediately with a jobId — dispatch never blocks; poll with status/result " +
  "or block with wait. Every dispatch runs immediately and concurrently: an agent harness may edit the tree it " +
  "is given, so deciding which jobs can safely share a cwd — and serializing the ones that can't — is YOUR job.";

export const inputShape = {
  adapter: z
    .string()
    .min(1)
    .describe('Adapter name as reported by list_adapters (e.g. "codex"), or "auto" to pick the healthiest prepaid adapter via the credit router.'),
  prompt: z.string().min(1).describe("The work-unit prompt sent to the harness."),
  kind: z
    .string()
    .min(1)
    .optional()
    .describe(
      "What to ask this harness for, when it can do more than one thing — e.g. \"image\" to generate a PNG " +
        '(pair it with outputPath). Omit for the harness\'s normal job. Use list_adapters to see each ' +
        "harness's kinds; asking for one it doesn't have is an error, never a silent fallback.",
    ),
  cwd: z.string().optional().describe("Working directory for the child process. Defaults to the server's cwd."),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(24 * 60 * 60 * 1000)
    .optional()
    .describe("Hard wall-clock timeout in ms (max 24h). JobStore terminates the process group if exceeded."),
  model: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Adapter-specific: model to run for adapters that support model selection (claude, codex, agy, grok, kimi), e.g. "gpt-6.3-astra", "opus", "fable", "gemini-4-neon-high". ' +
        "Call list_models to see live model ids. Ignored by adapters that don't read it.",
    ),
  effort: z
    .enum(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"])
    .optional()
    .describe(
      "Adapter-specific: reasoning-effort level. Accepted values vary by harness (codex: low..persistent; agy and claude: low..max) — " +
        "each adapter enforces its own allowlist and rejects unsupported values loudly. Ignored by adapters that don't read it.",
    ),
  readOnly: z
    .boolean()
    .optional()
    .describe(
      "Run in native read-only / plan mode where supported (claude --permission-mode plan, codex --sandbox read-only, " +
        "agy --mode plan plus a deny list, grok --permission-mode plan, mistral --agent plan). Adapters that cannot enforce read-only reject it loudly. " +
        "agy readOnly reads files by exact path only; shell, writes, MCP and URL fetches are denied, so name the files or paste the diff into the prompt.",
    ),
  serviceTier: z
    .enum(["fast", "flex", "priority"])
    .optional()
    .describe(
      'Adapter-specific: codex service tier override (-c service_tier=<tier>), e.g. "priority" or "fast". Ignored by adapters that don\'t read it.',
    ),
  outputPath: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Adapter-specific: absolute or cwd-relative artifact path (image, JSON, or Markdown depending on the " +
        "adapter) for output-producing adapters to save to. Required by those adapters; ignored by others.",
    ),
  outputDir: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Adapter-specific: output directory for fetch/frame-extraction adapters to land media outside the source " +
        "tree. Ignored by adapters that don't read it.",
    ),
  cookies: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Adapter-specific: path to a cookies file for auth-gated fetch adapters (yt-dlp-backed). Ignored by " +
        "adapters that don't read it.",
    ),
  subLangs: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Adapter-specific: subtitle language selector string, e.g. "en,en-US", for transcript-fetching adapters. ' +
        "Ignored by adapters that don't read it.",
    ),
  frameCount: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Adapter-specific: number of frames to extract (integer >= 1). Ignored by adapters that don't read it."),
  sceneThreshold: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe(
      "Adapter-specific: scene-change detection threshold in [0, 1] for frame-extraction adapters. Ignored by " +
        "adapters that don't read it.",
    ),
  addDir: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Adapter-specific: directory to grant a sandboxed analysis adapter read access to (--add-dir). Ignored by " +
        "adapters that don't read it.",
    ),
  sleepRequests: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Adapter-specific: --sleep-requests throttle (integer >= 1) for fetch adapters, to avoid platform rate-limits. " +
        "Ignored by adapters that don't read it.",
    ),
  isolation: z
    .enum(["worktree"])
    .optional()
    .describe(
      'Optional execution isolation. "worktree" creates a disposable detached git worktree at HEAD, runs the job inside it, captures any diff as a .patch artifact, and removes the worktree on settle.',
    ),
  fallback: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Optional ordered fallback adapter names to route to if the primary adapter is stopped by pacing/quota limits, in cooldown, disabled, or missing from PATH.",
    ),
  task: z
    .enum(["default", "review", "code", "spec"])
    .optional()
    .describe('Optional task profile ("default"|"review"|"code"|"spec") used when adapter is "auto" to select route ordering.'),
  allowMetered: z
    .boolean()
    .optional()
    .describe('When adapter is "auto", allow routing to metered API-key adapters if no prepaid adapter is healthy. Default false.'),
  outputSchema: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Optional JSON Schema object. When provided, SDD instructs the harness to emit JSON inside SDD_JSON_BEGIN...SDD_JSON_END fences, validates the parsed JSON, and attaches `structuredOutput` to the result.",
    ),
};

type Input = z.output<z.ZodObject<typeof inputShape>>;

export function createDispatchTool(rt: Runtime): ToolModule<typeof inputShape> {
  return {
    name,
    title,
    description,
    inputShape,
    handler: async (args: Input) => {
      const compatible = (candidate: Adapter): boolean => {
        if ("error" in resolveWorkUnit(candidate, args.kind)) return false;
        if (args.readOnly === true && candidate.supportsReadOnly !== true) return false;
        if (args.effort !== undefined && candidate.effortLevels && !candidate.effortLevels.includes(args.effort)) {
          return false;
        }
        return true;
      };

      let chosenName = args.adapter;
      let adapter: Adapter | undefined;
      let routedFrom: string | undefined;
      let routeReason: string | undefined;

      if (chosenName === "auto") {
        // Non-blocking: uses cached limits + on-disk cooldowns/ledger/config (0ms, zero probe spawns).
        const decision = await runGate(rt, {
          adapter: "auto",
          task: args.task,
          model: args.model,
          kind: args.kind,
          candidates: args.fallback && args.fallback.length > 0 ? args.fallback : undefined,
          allowMetered: args.allowMetered,
          cachedOnly: true,
          filterAdapter: compatible,
        });
        if (!decision.allow || !decision.recommendedAdapter) {
          return err(`auto-route failed: ${decision.reason}`, { code: "no_healthy_adapter", decision });
        }
        routedFrom = "auto";
        routeReason = decision.reason;
        chosenName = decision.recommendedAdapter;
        adapter = findAdapter(rt, chosenName);
        if (!adapter) {
          return err(`auto-route selected unknown adapter "${chosenName}".`, { code: "unknown_adapter" });
        }
      } else {
        adapter = findAdapter(rt, chosenName);
        if (!adapter) {
          return err(`unknown adapter "${args.adapter}" — call list_adapters to see available adapters.`, {
            code: "unknown_adapter",
          });
        }
      }

      if (routedFrom === undefined && args.fallback && args.fallback.length > 0) {
        const check = await runGate(rt, {
          adapter: chosenName,
          model: args.model,
          kind: args.kind,
          candidates: [chosenName, ...args.fallback],
          allowMetered: true,
          cachedOnly: true,
          filterAdapter: compatible,
        });
        if (!check.allow) {
          const evalByName = new Map(check.candidates.map((c) => [c.adapter, c]));
          let picked: Adapter | undefined;
          for (const candidateName of args.fallback) {
            const candidate = findAdapter(rt, candidateName);
            if (!candidate || !compatible(candidate)) continue;
            const ev = evalByName.get(candidateName);
            if (ev && !ev.healthy) continue;
            if (activeCooldown(candidateName, rt.cooldownPath)) continue;
            if (Bun.which(candidate.binary ?? candidate.name) === null) continue;
            routedFrom = chosenName;
            routeReason = check.reason;
            chosenName = candidateName;
            picked = candidate;
            break;
          }
          if (!picked) {
            return err(
              `dispatch blocked: primary "${chosenName}" unavailable (${check.reason}) and no healthy compatible fallback in [${args.fallback.join(", ")}]`,
              { code: "no_healthy_adapter", decision: check },
            );
          }
          adapter = picked;
        }
      }

      const opts: DispatchOpts = {
        ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        ...(args.model !== undefined ? { model: args.model } : {}),
        ...(args.effort !== undefined ? { effort: args.effort } : {}),
        ...(args.readOnly !== undefined ? { readOnly: args.readOnly } : {}),
        ...(args.serviceTier !== undefined ? { serviceTier: args.serviceTier } : {}),
        ...(args.outputPath !== undefined ? { outputPath: args.outputPath } : {}),
        ...(args.outputDir !== undefined ? { outputDir: args.outputDir } : {}),
        ...(args.cookies !== undefined ? { cookies: args.cookies } : {}),
        ...(args.subLangs !== undefined ? { subLangs: args.subLangs } : {}),
        ...(args.frameCount !== undefined ? { frameCount: args.frameCount } : {}),
        ...(args.sceneThreshold !== undefined ? { sceneThreshold: args.sceneThreshold } : {}),
        ...(args.addDir !== undefined ? { addDir: args.addDir } : {}),
        ...(args.sleepRequests !== undefined ? { sleepRequests: args.sleepRequests } : {}),
        ...(args.isolation !== undefined ? { isolation: args.isolation } : {}),
        ...(args.outputSchema !== undefined ? { outputSchema: args.outputSchema } : {}),
      };

      // Capability resolution happens HERE and nowhere else: the JobStore
      // receives an already-resolved WorkUnit and has no notion of `kind`, so
      // the one component that spawns processes stays exactly as narrow as it
      // was before capabilities existed.
      const unit = resolveWorkUnit(adapter, args.kind);
      if ("error" in unit) return err(unit.error, { code: "unknown_kind" });

      try {
        const jobId = rt.jobStore.dispatch(unit, args.prompt, opts);
        const note = routedFrom ? ` (routed from ${routedFrom}: ${routeReason})` : "";
        return ok(`dispatched "${adapter.name}" as ${jobId}${note}`, {
          jobId,
          adapter: adapter.name,
          ...(routedFrom ? { routedFrom, routeReason } : {}),
        });
      } catch (e) {
        return err(`dispatch failed: ${friendlyMessage(e)}`, { code: "dispatch_failed" });
      }
    },
  };
}
