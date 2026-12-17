/**
 * stderr-only logger. stdout IS the JSON-RPC transport on a stdio MCP server —
 * a console.log anywhere in src/ corrupts the protocol stream. Everything the
 * server wants to say to a human (startup banner, discovery warnings, shutdown)
 * goes through here, to stderr.
 *
 * Set `SDD_LOG_JSON=1` for structured JSON lines (`ts`, `level`, `msg`).
 */
export function log(...args: unknown[]): void {
  if (process.env.SDD_LOG_JSON === "1") {
    const msg = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
    process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level: "info", msg })}\n`);
    return;
  }
  console.error("[sdd]", ...args);
}
