import type { CliIo } from "./sdd.ts";

export async function runWake([command, ...args]: string[], io: CliIo): Promise<number> {
  const json = args.includes("--json");
  const ids = args.filter(a => a !== "--json");
  if (ids.some(id => id.startsWith("-")) ||
      !(command === "list" && !ids.length || command === "add" && ids.length || command === "retry" && ids.length === 1)) {
    io.stderr("Usage: sdd wake add <jobId...> | list [--json] | retry <notificationId>\n");
    return 2;
  }
  try {
    const { createSddHttpClient } = await import("../daemon/http-client.ts");
    const client = createSddHttpClient({ timeoutMs: 10_000 });
    const token = process.env.OMNI_CONV_TOKEN;
    const result = command === "list" ? await client.wakeList()
      : command === "add" ? await client.wakeAdd(ids, token) : await client.wakeRetry(ids[0]!, token);
    if (json) io.stdout(JSON.stringify(result) + "\n");
    else {
      for (const w of result.notifications) {
        const diag = w.lastOperation || w.lastCause ? [w.lastOperation, w.lastCause].filter(Boolean).join(":") : null;
        io.stdout([w.notificationId, w.jobId, w.origin, w.outcome ?? "running", w.state,
          `attempts=${w.attempts}`, w.turnId, w.lastError, diag].filter(Boolean).join(" ") + "\n");
      }
      if (result.error) io.stderr(result.error + "\n");
    }
    return result.error ? 1 : 0;
  } catch (error) {
    io.stderr(`wake: ${error instanceof Error ? error.message : "daemon unavailable"}\n`);
    return 2;
  }
}
