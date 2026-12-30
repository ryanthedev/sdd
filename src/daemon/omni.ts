import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";

const execute = promisify(execFile);

export class OmniError extends Error {
  constructor(readonly reason: "denied" | "closed" | "unreachable") {
    super(reason);
  }
}

// Never propagate subprocess errors: execFile includes argv and stderr in them.
async function call<T>(schema: z.ZodType<T>, method: string, ...args: string[]): Promise<T> {
  const { OMNI_TOKEN: _token, OMNI_CONV_TOKEN: _conv, OMNI_PANE: _pane, ...env } = process.env;
  try {
    const { stdout } = await execute("omni", ["call", method, ...args], { env, timeout: 5000, maxBuffer: 8 << 20 });
    return schema.parse(JSON.parse(stdout));
  } catch (error) {
    const stderr = error instanceof Error && "stderr" in error ? String(error.stderr) : "";
    if (/closed|not_found|no such conversation/i.test(stderr)) throw new OmniError("closed");
    if (/denied|invalid token|revoked|forbidden|not authorized/i.test(stderr)) throw new OmniError("denied");
    throw new OmniError("unreachable");
  }
}

export async function identify(token: string): Promise<string> {
  const { origin } = await call(z.object({ origin: z.string().optional() }), "caller.identify", "--token", token);
  if (!origin || !/^conv:[\w-]+$/.test(origin)) throw new OmniError("denied");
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
});

// Persist a high-water mark before sending. Older messages may survive a host restart.
export async function inbox(origin: string, body: string, baseline: number | null) {
  let before = Infinity;
  let newest = 0;
  for (;;) {
    const page = await call(messages, "msg.history", "--peer", origin, "--limit", "100",
      ...(Number.isFinite(before) ? ["--before_seq", String(before)] : []));
    const first = page.messages[0]?.seq;
    newest = Math.max(newest, page.messages.at(-1)?.seq ?? 0);
    if (baseline === null || first === undefined) return { newest, held: false };
    if (page.messages.some(m => m.seq > baseline && m.from === "cli" && m.body === body)) return { newest, held: true };
    if (!page.has_more || first <= baseline) return { newest, held: false };
    if (first >= before) throw new OmniError("unreachable");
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
  do {
    const page = await call(history, "agent.conv.history", "--conv_id", origin.slice(5),
      "--limit", "100", ...(cursor ? ["--before_item_id", cursor] : []));
    for (const item of page.items) {
      if (item.kind === "user_message" && item.turn_id && nudge.safeParse(item.origin).success &&
          item.text?.includes(body)) return item.turn_id;
    }
    if (cursor && cursor === page.before_item_id) throw new OmniError("unreachable");
    cursor = page.before_item_id ?? undefined;
  } while (cursor);
  return null;
}

// Closed conversations still have readable history. Only infer closure after
// the provider has answered every page of the active conversation list.
const conversations = z.object({
  conversations: z.array(z.object({ conv_id: z.string(), status: z.string().optional() })),
  after_conv_id: z.string().nullish(),
});

export async function checkOpen(origin: string) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await call(conversations, "agent.conv.list", "--limit", "50",
      ...(cursor ? ["--after_conv_id", cursor] : []));
    const found = page.conversations.find(c => c.conv_id === origin.slice(5));
    if (found && found.status !== "closed") return;
    cursor = page.after_conv_id ?? undefined;
    if (cursor && seen.has(cursor)) throw new OmniError("unreachable");
    if (cursor) seen.add(cursor);
  } while (cursor);
  throw new OmniError("closed");
}
