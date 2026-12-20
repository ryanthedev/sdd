/**
 * preflight — MCP tool wrapper over `src/lib/preflight.ts`, eliminating the
 * manual Bash gate (`bun run src/lib/preflight.ts`) before video ingestion.
 */
import { z } from "zod";
import { discoverPlugins } from "../lib/plugins.ts";
import type { Runtime } from "./runtime.ts";
import { preflight } from "../lib/preflight.ts";
import { ok, type ToolModule } from "./shared.ts";

export const name = "preflight";
export const title = "Check video-pipeline external tool availability and versions";
export const description =
  "Checks whether the video-pipeline external CLIs (yt-dlp, mlx-whisper, ffmpeg) " +
  "are on PATH, meet minimum version requirements, and support required capabilities.";

export const inputShape = {
  tools: z
    .array(z.string().min(1))
    .optional()
    .describe("Optional subset of tool names to check (e.g. ['yt-dlp', 'ffmpeg']). Omit to check all."),
};

type Input = z.output<z.ZodObject<typeof inputShape>>;

export function createPreflightTool(rt?: Pick<Runtime, "pluginDirs">): ToolModule<typeof inputShape> {
  return {
    name,
    title,
    description,
    inputShape,
    handler: async (args: Input) => {
      const report = await preflight(args.tools, { pluginSpecs: discoverPlugins(rt?.pluginDirs).preflight });
      const summary = report.ok
        ? `preflight ok (${report.tools.length} tool(s) ready)`
        : `preflight failed: ${report.tools
            .filter((t) => !t.found || t.hint !== undefined)
            .map((t) => `${t.name} (${!t.found ? "missing" : t.hint})`)
            .join(", ")}`;
      return ok(summary, report as unknown as Record<string, unknown>);
    },
  };
}
