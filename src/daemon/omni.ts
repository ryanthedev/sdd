import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";

const execute = promisify(execFile);

export type OmniReason = "denied" | "closed" | "unreachable";
export type OmniOperation =
  | "caller.identify"
  | "daemon.info"
  | "msg.history"
  | "msg.send"
  | "agent.conv.history"
  | "agent.conv.list";
export type OmniCause =
  | "conversation_closed"
  | "denied"
  | "transport_closed"
  | "timeout"
  | "daemon_unavailable"
  | "invalid_response"
  | "process_error";

export class OmniError extends Error {
  constructor(
    readonly reason: OmniReason,
    readonly operation?: OmniOperation,
    readonly causeCode?: OmniCause,
  ) {
    super(reason);
  }
}

const TIMEOUT_RE = /\btimed?\s*out\b/i;
const TRANSPORT_CLOSED_RE =
  /\b(?:the daemon closed the connection|connection closed|socket closed|pipe closed|broken pipe|connection reset|connection lost|unexpected eof|eof)\b/i;
const DAEMON_UNAVAILABLE_RE = /\b(?:no omni daemon|omni-hostd|offline|econnrefused|enoent)\b/i;
const DENIED_RE = /\b(?:denied|invalid token|revoked|forbidden|not authorized|unauthorized|permission denied)\b/i;
const SEND_CLOSED_RE = /\b(?:conversation(?:\s+is)?\s+closed|no such conversation|unknown conversation)\b|no conversation\b.*\bto wake/i;
const MISSING_HISTORY_RE = /\b(?:channel not found|not_found)\b/i;

function errorMeta(error: unknown) {
  return {
    stderr: error instanceof Error && "stderr" in error ? String(error.stderr ?? "") : "",
    code: error instanceof Error && "code" in error ? String(error.code ?? "") : "",
    killed: error instanceof Error && "killed" in error && Boolean(error.killed),
  };
}

function classifyError(method: OmniOperation, error: unknown): OmniError {
  if (error instanceof OmniError) return error;
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return new OmniError("unreachable", method, "invalid_response");
  }
  const { stderr, code, killed } = errorMeta(error);
  if (killed || code === "ETIMEDOUT" || TIMEOUT_RE.test(stderr)) {
    return new OmniError("unreachable", method, "timeout");
  }
  if (TRANSPORT_CLOSED_RE.test(stderr)) {
    return new OmniError("unreachable", method, "transport_closed");
  }
  if (code === "ENOENT" || code === "ECONNREFUSED" || DAEMON_UNAVAILABLE_RE.test(stderr)) {
    return new OmniError("unreachable", method, "daemon_unavailable");
  }
  if (DENIED_RE.test(stderr)) {
    return new OmniError("denied", method, "denied");
  }
  if (method === "msg.send" && SEND_CLOSED_RE.test(stderr)) {
    return new OmniError("closed", method, "conversation_closed");
  }
  return new OmniError("unreachable", method, "process_error");
}

// Never propagate subprocess errors: execFile includes argv and stderr in them.
async function call<T>(schema: z.ZodType<T>, method: OmniOperation, ...args: string[]): Promise<T> {
  const { OMNI_TOKEN: _token, OMNI_CONV_TOKEN: _conv, OMNI_PANE: _pane, ...env } = process.env;
  try {
    const { stdout } = await execute("omni", ["call", method, ...args], { env, timeout: 5000, maxBuffer: 8 << 20 });
    return schema.parse(JSON.parse(stdout));
  } catch (error) {
    throw classifyError(method, error);
  }
}

export async function identify(token: string): Promise<string> {
  const { origin } = await call(z.object({ origin: z.string().optional() }), "caller.identify", "--token", token);
  if (!origin || !/^conv:[\w-]+$/.test(origin)) throw new OmniError("denied", "caller.identify", "denied");
  return origin;
}

export async function generation() {
  return (await call(z.object({ boot_id: z.string().min(1) }), "daemon.info")).boot_id;
}

export async function send(origin: string, body: string) {
  await call(z.object({ queued: z.literal(true) }), "msg.send", "--to", origin, "--delivery", "nudge", "--body", body);
}

const messages = z.object({
  messages: z.array(z.object({ seq: z.number(), body: z.string().optional(), from: z.string().optional() })),
  has_more: z.boolean().optional(),
  newest_seq: z.number().optional(),
});

// Persist a high-water mark before sending. Older messages may survive a host restart.
export async function inbox(origin: string, body: string, baseline: number | null) {
  let before = Infinity;
  let newest = 0;
  for (;;) {
    let page: z.infer<typeof messages>;
    const { OMNI_TOKEN: _token, OMNI_CONV_TOKEN: _conv, OMNI_PANE: _pane, ...env } = process.env;
    try {
      const { stdout } = await execute(
        "omni",
        ["call", "msg.history", "--peer", origin, "--limit", "100",
          ...(Number.isFinite(before) ? ["--before_seq", String(before)] : [])],
        { env, timeout: 5000, maxBuffer: 8 << 20 },
      );
      page = messages.parse(JSON.parse(stdout));
    } catch (error) {
      const classified = classifyError("msg.history", error);
      // First-contact conversations have no DM channel yet; missing history is
      // never authoritative evidence of conversation closure.
      if (
        !Number.isFinite(before) &&
        classified.reason === "unreachable" &&
        classified.causeCode === "process_error" &&
        MISSING_HISTORY_RE.test(errorMeta(error).stderr)
      ) {
        return { newest: 0, held: false };
      }
      throw classified;
    }
    const first = page.messages[0]?.seq;
    newest = Math.max(newest, page.newest_seq ?? 0, page.messages.at(-1)?.seq ?? 0);
    if (baseline === null || first === undefined) return { newest, held: false };
    if (page.messages.some(m => m.seq > baseline && m.from === "cli" && m.body === body)) return { newest, held: true };
    if (!page.has_more || first <= baseline) return { newest, held: false };
    if (first >= before) throw new OmniError("unreachable", "msg.history", "invalid_response");
    before = first;
  }
}

const history = z.object({
  items: z.array(z.object({
    kind: z.string(), text: z.string().nullish(), turn_id: z.string().nullish(),
    origin: z.unknown().optional(),
  })),
  before_item_id: z.string().nullish(),
});
const nudge = z.object({ kind: z.literal("agent_nudge"), woke: z.literal(true), sender: z.literal("cli") });

export async function startedTurn(origin: string, body: string) {
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    const page = await call(history, "agent.conv.history", "--conv_id", origin.slice(5),
      "--limit", "100", ...(cursor ? ["--before_item_id", cursor] : []));
    for (const item of page.items) {
      if (item.kind === "user_message" && item.turn_id && nudge.safeParse(item.origin).success &&
          item.text?.includes(body)) return item.turn_id;
    }
    const next = page.before_item_id ?? undefined;
    if (next && (next === cursor || seen.has(next))) {
      throw new OmniError("unreachable", "agent.conv.history", "invalid_response");
    }
    if (next) seen.add(next);
    cursor = next;
  } while (cursor);
  return null;
}

// Closed conversations still have readable history. Only infer closure after
// the provider reports the conversation closed or answers every page of the
// active conversation list without it. `live: false` means parked or handed to
// a terminal, which is still open and wakeable.
const conversations = z.object({
  conversations: z.array(z.object({
    conv_id: z.string(),
    status: z.string().optional(),
    state: z.string().optional(),
  })),
  after_conv_id: z.string().nullish(),
});

export async function checkOpen(origin: string) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await call(conversations, "agent.conv.list", "--limit", "50",
      ...(cursor ? ["--after_conv_id", cursor] : []));
    const found = page.conversations.find(c => c.conv_id === origin.slice(5));
    if (found) {
      if (found.status === "closed" || found.state === "closed") {
        throw new OmniError("closed", "agent.conv.list", "conversation_closed");
      }
      return;
    }
    cursor = page.after_conv_id ?? undefined;
    if (cursor && seen.has(cursor)) throw new OmniError("unreachable", "agent.conv.list", "invalid_response");
    if (cursor) seen.add(cursor);
  } while (cursor);
  throw new OmniError("closed", "agent.conv.list", "conversation_closed");
}
