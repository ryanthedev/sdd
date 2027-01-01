// One private ACP process per job. No prompt in Grok's argv or environment.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { classifyFailure } from "../src/lib/error-classify.ts";
import { catalog, checkGrokConfig, grokEnvironment, stopGrok } from "../src/lib/grok5.ts";
import { isJsonObject } from "../src/lib/json-schema.ts";

class Refusal extends Error {}
function requirePin(options: unknown, model: string) {
  const matches = Array.isArray(options) ? options.filter((o) => isJsonObject(o) && o.id === "model") : [];
  const option: unknown = matches[0];
  if (
    matches.length !== 1 ||
    !isJsonObject(option) ||
    option.currentValue !== model ||
    !Array.isArray(option.options) ||
    option.options.length !== 1 ||
    option.options[0]?.value !== model
  ) {
    throw new Refusal("ACP did not confirm an exclusive " + model + " pin");
  }
}

// Session selection alone is not a served-model receipt. Inspect all
// structured metadata, including updates and nested per-model usage.
function inspect(value: unknown, model: string, usage = false): boolean {
  if (Array.isArray(value)) return value.map((v) => inspect(v, model, usage)).includes(true);
  if (!isJsonObject(value)) return false;
  let served = false;
  for (const [key, field] of Object.entries(value)) {
    const k = key.replaceAll("_", "").toLowerCase();
    if (k === "configoptions") requirePin(field, model);
    if (["model", "modelid", "currentmodelid", "servedmodel", "servedmodelid", "effectivemodel"].includes(k)) {
      if (field !== model) throw new Refusal("ACP model mismatch, expected " + model);
      if (usage || k.startsWith("served")) served = true;
    }
    if (["modelusage", "usagebymodel", "permodelusage", "bymodel"].includes(k)) {
      if (!isJsonObject(field) || Object.keys(field).some((id) => id !== model)) {
        throw new Refusal("unexpected per-model usage");
      }
      const row = field[model];
      if (isJsonObject(row) && typeof row.modelCalls === "number" && row.modelCalls > 0) served = true;
    }
    if (inspect(field, model, usage || k === "usage")) served = true;
  }
  return served;
}

async function run() {
  const opts: unknown = JSON.parse(process.argv[2] ?? "");
  const prompt = process.argv[4];
  if (!isJsonObject(opts) || !prompt || process.argv[3] !== "--") throw new Refusal("invalid job arguments");
  const home = process.env.GROK_HOME;
  if (!home) throw new Refusal("missing account home");
  const env = grokEnvironment({ envOverrides: { GROK_HOME: home } });
  const candidates = (await catalog(env)).map((m) => m.id);
  const selected = opts.model === undefined && candidates.length === 1 ? candidates[0] : opts.model;
  if (typeof selected !== "string" || !candidates.includes(selected)) {
    throw new Refusal("select a listed Grok 5 ID, candidates: " + candidates.join(", "));
  }
  const model = selected;
  checkGrokConfig(env.GROK_HOME, model);
  const dir = mkdtempSync(join(tmpdir(), "g5-"));
  const child = spawn(
    "grok",
    [
      "--leader-socket",
      join(dir, "s"),
      "--no-auto-update",
      "--no-subagents",
      ...(typeof opts.addDir === "string" ? ["--add-dir", opts.addDir] : []),
      "agent",
      "--no-leader",
      "stdio",
    ],
    { env, detached: true, shell: false, stdio: ["pipe", "pipe", "ignore"] },
  );
  const cleanup = () => stopGrok(child);
  process.once("exit", cleanup);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    lines.close();
  }, 20000);
  let answer = "";
  let sessionId: string | undefined;
  let served = false;
  let pendingSession: string | undefined;
  child.on("error", () => lines.close());
  child.stdin.on("error", () => lines.close());
  async function rpc(id: number, method: string, params: Record<string, unknown>) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    while (true) {
      const line = await iterator.next();
      if (expired) throw new Refusal("ACP handshake timed out");
      if (line.done) throw new Refusal("ACP disconnected");
      const msg: unknown = JSON.parse(line.value);
      if (!isJsonObject(msg) || msg.jsonrpc !== "2.0") throw new Refusal("invalid ACP message");
      if (msg.id === undefined && typeof msg.method === "string" && isJsonObject(msg.params)) {
        const params = msg.params;
        const receipt = inspect(params, model);
        if (msg.method.startsWith("_x.ai/") && msg.method !== "_x.ai/session_notification") continue;
        if (msg.method !== "session/update" && msg.method !== "_x.ai/session_notification")
          throw new Refusal("unexpected ACP notification");
        const update = params.update;
        if (typeof params.sessionId !== "string" || !isJsonObject(update) || typeof update.sessionUpdate !== "string")
          throw new Refusal("invalid ACP session update");
        pendingSession ??= params.sessionId;
        if (params.sessionId !== (sessionId ?? pendingSession)) throw new Refusal("ACP session mismatch");
        if (update.sessionUpdate === "model_changed" && update.model_id !== model)
          throw new Refusal("ACP model changed");
        if (update.sessionUpdate === "config_option_update") requirePin(update.configOptions, model);
        if (method === "session/prompt" && update.sessionUpdate === "usage_update" && receipt) served = true;
        // Text chunks can split a marker anywhere. A tool call ends
        // the preceding narrative even when it lacks a trailing newline.
        if (["tool_call", "tool_call_update"].includes(update.sessionUpdate) && answer && !answer.endsWith("\n"))
          answer += "\n";
        if (
          update.sessionUpdate === "agent_message_chunk" &&
          method === "session/prompt" &&
          isJsonObject(update.content) &&
          update.content.type === "text" &&
          typeof update.content.text === "string"
        )
          answer += update.content.text;
        continue;
      }
      if (msg.method === "session/request_permission") throw new Refusal("interactive permission required");
      if (msg.id === id && isJsonObject(msg.error)) {
        // ACP can nest the HTTP status in error.data. Only emit fixed phrases
        // for JobStore's cooldown classifier; vendor errors may echo the task.
        const code = classifyFailure("", JSON.stringify(msg.error));
        if (code === "quota") throw new Refusal("ACP quota exhausted during " + method);
        if (code === "rate_limit") throw new Refusal("ACP rate limit during " + method);
      }
      if (msg.id !== id || msg.error !== undefined || !isJsonObject(msg.result))
        throw new Refusal("ACP rejected or malformed " + method);
      if (inspect(msg.result, model) && method === "session/prompt") served = true;
      return msg.result;
    }
  }
  try {
    const init = await rpc(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
    if (init.protocolVersion !== 1) throw new Refusal("unsupported ACP version");
    const session = await rpc(2, "session/new", { cwd: process.cwd(), mcpServers: [] });
    if (
      typeof session.sessionId !== "string" ||
      !session.sessionId ||
      !isJsonObject(session.models) ||
      session.models.currentModelId !== model
    )
      throw new Refusal("ACP did not confirm the requested session model");
    sessionId = session.sessionId;
    if (pendingSession && pendingSession !== sessionId) throw new Refusal("ACP session mismatch");
    requirePin(session.configOptions, model);
    const selection = await rpc(3, "session/set_config_option", { sessionId, configId: "model", value: model });
    requirePin(selection.configOptions, model);
    checkGrokConfig(env.GROK_HOME, model);
    clearTimeout(timer);
    if (expired) throw new Refusal("ACP handshake timed out");
    const result = await rpc(4, "session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
    if (result.stopReason !== "end_turn") throw new Refusal("ACP turn incomplete");
    if (!served) throw new Refusal("served model unavailable");
    process.stdout.write(answer);
  } finally {
    clearTimeout(timer);
    lines.close();
    process.off("exit", cleanup);
    cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}

// JobStore signals the wrapper group. Exit hooks reap the private Grok group.
process.once("SIGTERM", () => process.exit(143));
process.once("SIGINT", () => process.exit(130));

try {
  await run();
} catch (error) {
  const reason =
    error instanceof Refusal || (error instanceof Error && /^(grok5:|Grok 5 not available)/.test(error.message))
      ? error.message
      : "cannot verify Grok catalog or ACP response";
  console.error(reason.startsWith("grok5:") ? reason : "grok5: " + reason);
  process.exitCode = 1;
}
