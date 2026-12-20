import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Server version comes from the plugin manifest — the single source of truth.
 * Prefer $CLAUDE_PLUGIN_ROOT when running inside Claude Code; fall back to a
 * path relative to this module for tests and manual `bun run`.
 */
export function readVersion(): string {
  const candidates: (string | URL)[] = [];
  if (process.env.CLAUDE_PLUGIN_ROOT) {
    candidates.push(join(process.env.CLAUDE_PLUGIN_ROOT, ".claude-plugin", "plugin.json"));
  }
  candidates.push(new URL("../../.claude-plugin/plugin.json", import.meta.url));

  for (const candidate of candidates) {
    try {
      const manifest: unknown = JSON.parse(readFileSync(candidate, "utf8"));
      if (typeof manifest === "object" && manifest !== null && "version" in manifest) {
        const v = manifest.version;
        if (typeof v === "string") return v;
      }
    } catch {
      // try the next candidate
    }
  }
  return "0.0.0";
}
