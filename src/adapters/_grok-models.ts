import type { ModelInfo } from "../types.ts";

/**
 * Parse `grok models` stdout (`* <id> (default)` and `- <id>` lines).
 * Tolerant: skips headers and blank lines.
 */
export function parseModels(raw: unknown): ModelInfo[] {
  if (typeof raw !== "string") return [];
  const out: ModelInfo[] = [];
  for (const line of raw.split("\n")) {
    const match = /^\s*([*-])\s+([a-z0-9][a-z0-9._/-]*)(?:\s+\(([^)]+)\))?\s*$/i.exec(line);
    if (!match) continue;
    const isDefault = match[1] === "*" || match[3]?.toLowerCase() === "default";
    out.push({ id: match[2]!, ...(isDefault ? { isDefault: true } : {}) });
  }
  return out;
}

export function grok5Models(raw: unknown): ModelInfo[] {
  return parseModels(raw).filter(m => /^grok-5(?:-[a-z0-9][a-z0-9._-]*)?$/.test(m.id));
}
