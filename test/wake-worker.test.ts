import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createSddHttpClient, SddHttpError } from "../src/client.ts";

const root = join(import.meta.dir, "..");
const token = "private-native-credential";

const binary = `#!${process.execPath}
import { existsSync, appendFileSync, readFileSync } from "node:fs";
const file = process.env.XDG_STATE_HOME + "/";
const flag = key => existsSync(file + key);
const answer = obj => { console.log(JSON.stringify(obj)); process.exit(0) };
const fail = text => { console.error(text); process.exit(1) };
const [, , cmd, method, ...args] = process.argv;
const arg = key => args[args.indexOf("--" + key) + 1];
if (cmd !== "call" || process.env.OMNI_CONV_TOKEN || process.env.OMNI_PANE || process.env.OMNI_TOKEN) fail("denied");
if (flag("down")) fail("offline");
if (method === "caller.identify") {
  const t = arg("token");
  if (t === "pane") answer({origin:"pane:123"});
  if (t === "other") answer({origin:"conv:other"});
  if (t !== "${token}" && t !== "rotated") fail("denied " + t);
  answer({origin:"conv:test"});
}
const boot = flag("restart") ? "B" : "A";
const messages = flag("messages") ? readFileSync(file+"messages","utf8").trim().split("\\n").map(line=>JSON.parse(line)) : [];
if (method === "daemon.info") {
  if (flag("daemon_closed")) fail("omni: the daemon closed the connection (SECRET_STDERR_LEAK --token " + "${token}" + ")");
  answer({boot_id:boot});
}
if (method === "agent.conv.list") {
  if (flag("list_transport_closed")) fail("omni: the daemon closed the connection");
  const live = !flag("parked");
  if (flag("paginate")) {
    const after = arg("after_conv_id");
    if (!after) answer({conversations:[{conv_id:"other-1",status:"idle",live:true}],after_conv_id:"other-1"});
    if (flag("list_state_closed")) answer({conversations:[{conv_id:"test",status:"idle",state:"closed",live:false}],after_conv_id:null});
    answer({conversations:flag("closed")?[]:[{conv_id:"test",status:"idle",live}],after_conv_id:null});
  }
  if (flag("list_state_closed")) answer({conversations:[{conv_id:"test",status:"idle",state:"closed",live:false}]});
  answer({conversations:flag("closed")?[]:[{conv_id:"test",status:"idle",live}]});
}
if (method === "msg.history" && arg("peer")==="conv:test") {
  if (flag("history_closed")) fail("omni: the daemon closed the connection (BODY_LEAK)");
  if (flag("missing_history") && messages.length === 0) fail("omni: not_found (-32003): channel not found: dm:cli|conv:test");
  if (flag("paginate")) {
    const before = args.includes("--before_seq") ? Number(arg("before_seq")) : Infinity;
    const eligible = messages.filter(m => m.seq < before);
    const page = eligible.slice(-2);
    answer({messages:page,has_more:eligible.length > page.length,newest_seq:messages.at(-1)?.seq ?? 0});
  }
  answer({messages});
}
if (method === "agent.conv.history" && arg("conv_id")==="test") {
  if (flag("conv_history_closed")) fail("omni: the daemon closed the connection");
  const allItems = [
    {kind:"assistant_text",text:"other"},
    ...(flag("non_matching_turn") ? [{kind:"user_message",text:"unrelated message",turn_id:"turn-wrong",origin:{kind:"user"}}] : []),
    ...messages.filter(m=>m.boot===boot && !flag("busy")).map(m=>({
      kind:"user_message",text:m.body,turn_id:"turn-"+m.seq,origin:{kind:"agent_nudge",sender:"cli",woke:true}
    })),
  ];
  if (flag("paginate")) {
    const cursor = args.includes("--before_item_id") ? arg("before_item_id") : undefined;
    const split = Math.max(1, Math.floor(allItems.length / 2));
    if (!cursor && allItems.length > 1) answer({items:allItems.slice(split),before_item_id:"page-1"});
    answer({items:allItems.slice(0, split),before_item_id:null});
  }
  answer({items:allItems});
}
if (method==="msg.send" && arg("to")==="conv:test" && arg("delivery")==="nudge") {
  if (flag("deny")) fail("denied");
  if (flag("send_omni_closed")) fail("omni: not_found (-32003): no conversation \`conv:test\` to wake: it closed, or was never started");
  if (flag("closed")) fail("conversation closed");
  appendFileSync(file+"messages",JSON.stringify({body:arg("body"),seq:messages.length+1,from:"cli",boot})+"\\n");
  if (flag("send_transport_closed")) fail("omni: the daemon closed the connection");
  if (flag("ambiguous")) fail("connection lost");
  answer({queued:true});
}
fail("denied");
`;

async function eventually(check: () => Promise<boolean>) {
  const limit = Date.now() + 15_000;
  while (!await check()) {
    if (Date.now() > limit) throw new Error("wake condition timed out");
    await Bun.sleep(100);
  }
}

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "sdd-wakes-"));
  const file = (name: string) => join(dir, name);
  const flag = (name: string, on = true) => on ? writeFileSync(file(name), "") : rmSync(file(name));
  mkdirSync(file("adapters"));
  writeFileSync(file("omni"), binary, { mode: 0o700 });
  writeFileSync(file("adapters/plain.ts"), `
export const name="plain";
export const binary="sh";
export function injectContract(p){return p}
export function buildArgs(p,opts){
  require("node:fs").appendFileSync(${JSON.stringify(file("opts"))}, JSON.stringify(opts));
  return [process.execPath,"-e","if (process.env.OMNI_CONV_TOKEN || process.env.OMNI_TOKEN || process.env.OMNI_PANE) process.exit(2); setTimeout(()=>process.exit("+Number(p.includes("fail"))+"),"+parseInt(p)+")"];
}
export function parseResult(stdout,stderr,code){return {status:code===0?"done":"failed",summary:"private-output",artifacts:[],raw:stdout}}
`);
  const port = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const baseUrl = port.url.origin;
  const env = {
    HOME: dir, XDG_STATE_HOME: dir, XDG_CONFIG_HOME: file("config"), SDD_ADAPTER_DIRS: file("adapters"),
    SDD_WORKER_PORT: String(port.port), SDD_DAEMON_URL: baseUrl, PATH: dir + ":" + process.env.PATH,
    OMNI_TOKEN: "bad", OMNI_PANE: "pane", OMNI_CONV_TOKEN: token, OMNI_CONV_ID: "spoof",
    SDD_MCP_TOKEN: "http-test", SDD_JOB_PLANE: "daemon",
  };
  await port.stop(true);
  const client = createSddHttpClient({ baseUrl });
  const logs: string[] = [];
  function launch() {
    const proc = Bun.spawn([process.execPath, join(root, "src/daemon/worker.ts")], { env, stderr: "pipe", stdout: "ignore" });
    const stderr = new Response(proc.stderr).text();
    return async (signal: "SIGKILL" | "SIGTERM") => {
      proc.kill(signal);
      await proc.exited;
      logs.push(await stderr);
    };
  }
  let stop = launch();
  const ready = () => eventually(() => client.health().then(h => h.ok, () => false));
  const input = (prompt: string) => ({ adapter: "plain", prompt, cwd: dir, wakeOrigin: true });
  async function dispatch(prompt: string, wakeOrigin = true, timeoutMs?: number) {
    const reply = await client.dispatch({ ...input(prompt), wakeOrigin, timeoutMs }, token);
    if (reply.dryRun) throw new Error("unexpected dry run");
    return reply.jobId;
  }
  async function cli(...args: string[]) {
    const p = Bun.spawn([process.execPath, join(root, "src/cli/sdd.ts"), ...args], { env, stdout: "pipe", stderr: "pipe" });
    return { code: await p.exited, out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text() };
  }
  const list = async () => (await client.wakeList()).notifications;
  const row = async (id: string) => (await list()).find(w => w.jobId === id);
  const wait = (id: string, state = "confirmed") => eventually(async () => (await row(id))?.state === state);
  const db = () => new Database(file("sdd/sdd.db"));
  return {
    ready, client, file, flag, dispatch, cli, list, row, wait, db, env, baseUrl, input,
    async restart(signal: "SIGKILL" | "SIGTERM" = "SIGKILL") { await stop(signal); stop = launch(); await ready(); },
    async close() {
      await stop("SIGTERM");
      try {
        expect(logs.join("")).not.toContain(token);
        for (const path of ["opts", "sdd/sdd.db", "sdd/sdd.db-wal", "messages"]) {
          if (existsSync(file(path))) expect(readFileSync(file(path)).includes(token)).toBe(false);
        }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  };
}

test("real daemon verifies before spawn, isolates credentials, and wakes once for each terminal outcome", async () => {
  const f = await fixture();
  try {
    await f.ready();
    const request = { ...f.input("50"), idempotencyKey: "stable" };
    for (const bad of [undefined, "forged", "revoked", "pane"]) {
      try {
        await f.client.dispatch(request, bad);
        throw new Error("accepted invalid origin");
      } catch (error) {
        if (!(error instanceof SddHttpError)) throw error;
        expect(error.code).toBe("wake_unavailable");
        expect(error.message).toContain(bad ? "invalid_token" : "missing_token");
        if (bad) expect(JSON.stringify(error)).not.toContain(bad);
      }
    }
    for (const field of ["origin", "convId", "thread", "pane", "OMNI_CONV_ID"]) {
      const res = await fetch(f.baseUrl + "/v1/dispatch", {
        method: "POST", body: JSON.stringify({ ...request, [field]: "conv:spoof" }),
        headers: { "content-type": "application/json" },
      });
      expect(res.ok).toBe(false);
    }
    f.flag("down");
    await expect(f.client.dispatch(request, token)).rejects.toThrow("omni_unreachable");
    expect(existsSync(f.file("opts"))).toBe(false);
    expect((await f.client.listJobs()).jobs).toHaveLength(0);
    f.flag("down", false);
    const reply = await f.client.dispatch(request, token);
    if (reply.dryRun) throw new Error("dry run");
    expect(reply.origin).toBe("conv:test");
    expect(reply.notificationId).toBeTruthy();
    expect(await f.client.dispatch(request, "rotated")).toEqual(reply);
    const fail = await f.dispatch("1fail", false);
    await f.client.waitJob(fail);
    const slow = await f.dispatch("1800", false);
    expect((await f.cli("wake", "add", fail, slow)).code).toBe(0);
    const original = await f.row(fail);
    expect((await f.client.wakeAdd([fail], token)).notifications[0]?.notificationId).toBe(original?.notificationId);
    await expect(f.client.wakeAdd([fail], "other")).rejects.toThrow("origin_conflict");
    expect((await f.cli("wait", "--timeout-ms", "10", slow)).code).toBe(124);
    expect(await f.row(slow)).toMatchObject({ outcome: null, attempts: 0 });
    const cancelled = await f.dispatch("20000");
    await f.client.cancelJob(cancelled);
    const timeout = await f.dispatch("20000", true, 100);
    const expected = new Map([[reply.jobId, "done"], [slow, "done"], [fail, "failed"], [cancelled, "cancelled"], [timeout, "timeout"]]);
    await eventually(async () => (await f.list()).filter(w => w.state === "confirmed").length === 5);
    for (const w of await f.list()) {
      expect(expected.get(w.jobId)).toBe(w.outcome!);
      expect(w.turnId).toStartWith("turn-");
      expect(w.attempts).toBe(1);
    }
    expect((await f.cli("wake", "retry", reply.notificationId!)).code).toBe(0);
    expect(JSON.parse((await f.cli("wake", "list", "--json")).out).notifications).toHaveLength(5);
    const messages = readFileSync(f.file("messages"), "utf8");
    expect(messages.trim().split("\n")).toHaveLength(5);
    expect(messages).not.toMatch(/private-output|1fail/);
  } finally { await f.close(); }
}, 30_000);

test("a SIGKILL preserves completed results and reconciles lost jobs once", async () => {
  const f = await fixture();
  try {
    await f.ready();
    f.flag("busy");
    const completed = await f.dispatch("1fail");
    await f.wait(completed, "sent");
    const running = await f.dispatch("60000");
    const receipt = await f.row(running);
    expect(receipt?.outcome).toBeNull();
    await f.restart();
    f.flag("busy", false);
    await f.wait(completed);
    await f.wait(running);
    expect(await f.row(completed)).toMatchObject({ outcome: "failed", attempts: 1 });
    expect(await f.row(running)).toMatchObject({ outcome: "interrupted", notificationId: receipt?.notificationId, attempts: 1 });
    expect(await f.list()).toHaveLength(2);
    expect(readFileSync(f.file("messages"), "utf8")).toContain("interrupted (result unknown)");
    const graceful = await f.dispatch("60000");
    await f.restart("SIGTERM");
    await f.wait(graceful);
    expect(await f.row(graceful)).toMatchObject({ outcome: "interrupted", attempts: 1 });
    expect(await f.row(running)).toMatchObject({ attempts: 1 });
  } finally { await f.close(); }
}, 30_000);

test("ambiguous sends stay queued while busy, survive duplicate retries, and resend after a lost Omni queue", async () => {
  const f = await fixture();
  try {
    await f.ready();
    f.flag("ambiguous");
    f.flag("busy");
    const id = await f.dispatch("5");
    await eventually(async () => (await f.row(id))?.lastError === "unreachable");
    f.flag("ambiguous", false);
    const receipt = (await f.row(id))!;
    await Promise.all([1, 2].map(() => f.client.wakeRetry(receipt.notificationId, token)));
    await f.wait(id, "sent");
    expect(await f.row(id)).toMatchObject({ attempts: 1, turnId: null });
    f.flag("restart");
    f.flag("busy", false);
    await f.wait(id);
    expect(await f.row(id)).toMatchObject({ attempts: 2, turnId: "turn-2" });
    const messages = readFileSync(f.file("messages"), "utf8").trim().split("\n");
    expect(messages).toHaveLength(2);
    expect(messages.every(m => m.includes(receipt.notificationId))).toBe(true);
  } finally { await f.close(); }
}, 30_000);

test("storage failure is visible without changing the job, transient downtime recovers and permanent failures stop", async () => {
  const f = await fixture();
  try {
    await f.ready();
    const db = f.db();
    try {
      db.run("CREATE TRIGGER broken BEFORE UPDATE OF outcome ON wakes BEGIN SELECT RAISE(FAIL,'disk'); END");
      const id = await f.dispatch("200");
      f.flag("down");
      await f.client.waitJob(id);
      expect((await f.client.getJob(id)).job.state).toBe("done");
      expect((await f.client.wakeList()).error).toContain("storage failure");
      db.run("DROP TRIGGER broken");
      await eventually(async () => (await f.row(id))?.lastError === "unreachable");
      f.flag("down", false);
      await f.wait(id);
      for (const flag of ["deny", "closed"]) {
        f.flag(flag);
        const failed = await f.dispatch("5");
        await f.wait(failed, "failed");
        expect((await f.row(failed))?.lastError).toBe(flag === "deny" ? "denied" : flag);
        f.flag(flag, false);
      }
      f.flag("busy");
      const queued = await f.dispatch("5");
      await f.wait(queued, "sent");
      f.flag("closed");
      await f.wait(queued, "failed");
      expect((await f.row(queued))?.lastError).toBe("closed");
      f.flag("closed", false);
      const expiring = await f.dispatch("5");
      await f.wait(expiring, "sent");
      db.run("UPDATE wakes SET expiresAt=1 WHERE jobId=?", [expiring]);
      await f.wait(expiring, "expired");
    } finally { db.close(); }
  } finally { await f.close(); }
}, 30_000);

test("stdio and guarded HTTP MCP bind only the verified caller on the daemon plane", async () => {
  const f = await fixture();
  try {
    await f.ready();
    for (const plane of ["local", "daemon"]) {
      const c = new Client({ name: "test-wakes", version: "1" });
      try {
        await c.connect(new StdioClientTransport({
          command: process.execPath, args: [join(root, "src/server.ts")], stderr: "ignore",
          env: { ...f.env, SDD_JOB_PLANE: plane, XDG_STATE_HOME: f.file("stdio") },
        }));
        const res = await c.callTool({ name: "dispatch", arguments: f.input("5") });
        if (plane === "local") expect(res.structuredContent).toMatchObject({ code: "wake_unavailable", reason: "local_plane" });
        else {
          expect(res.structuredContent).toMatchObject({ origin: "conv:test", notificationId: expect.any(String) });
        }
      } finally { await c.close(); }
    }
    for (const verified of [false, true]) {
      const res = await fetch(f.baseUrl + "/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json", accept: "application/json, text/event-stream",
          authorization: "Bearer http-test", ...(verified && { "x-omni-conv-token": token }),
        },
        body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/call",
          params: { name: "dispatch", arguments: { ...f.input("1fail"), callerDepth: 0 } } }),
      });
      const result = await res.text();
      expect(result).toContain(verified ? "notificationId" : "missing_token");
      expect(result).not.toContain(token);
    }
    for (const op of ["list", "retry", "add"]) {
      const res = await fetch(f.baseUrl + "/v1/wake/" + op, {
        method: op === "list" ? "GET" : "POST", headers: { origin: "https://untrusted.example" },
      });
      expect(res.status).toBe(403);
    }
    await eventually(async () => (await f.list()).filter(w => w.state === "confirmed").length === 2);
    expect((await f.list()).map(w => w.outcome).sort((a, b) => String(a).localeCompare(String(b)))).toEqual(["done", "failed"]);
  } finally { await f.close(); }
}, 30_000);

test("transport disconnects and missing DM history never falsely close; pre-send retries survive restart with sanitized diagnostics", async () => {
  const f = await fixture();
  try {
    await f.ready();
    // 1. First-contact delivery succeeds when msg.history returns Omni's missing-DM-history not_found error.
    f.flag("missing_history");
    const firstContact = await f.dispatch("5");
    await f.wait(firstContact);
    expect(await f.row(firstContact)).toMatchObject({
      state: "confirmed", attempts: 1, lastError: null, lastOperation: null, lastCause: null, turnId: "turn-1",
    });
    f.flag("missing_history", false);

    // 2. Exact Omni transport error on daemon.info stays pending with attempts=0 and sanitized diagnostics across worker restart.
    f.flag("daemon_closed");
    const transient = await f.dispatch("5");
    await eventually(async () => (await f.row(transient))?.lastCause === "transport_closed");
    const pendingRow = (await f.row(transient))!;
    expect(pendingRow).toMatchObject({
      state: "pending", attempts: 0, lastError: "unreachable",
      lastOperation: "daemon.info", lastCause: "transport_closed", turnId: null,
    });
    const listJson = (await f.cli("wake", "list", "--json")).out;
    expect(listJson).toContain('"lastOperation":"daemon.info"');
    expect(listJson).toContain('"lastCause":"transport_closed"');
    expect(listJson).not.toContain("SECRET_STDERR_LEAK");
    expect(listJson).not.toContain(token);
    expect(listJson).not.toContain("--token");

    // Restart worker while still failing; retry schedule persists and recovers automatically once Omni is healthy.
    await f.restart("SIGKILL");
    f.flag("daemon_closed", false);
    f.flag("history_closed");
    await eventually(async () => (await f.row(transient))?.lastOperation === "msg.history");
    expect(await f.row(transient)).toMatchObject({
      state: "pending", attempts: 0, lastError: "unreachable",
      lastOperation: "msg.history", lastCause: "transport_closed", turnId: null,
    });
    expect((await f.cli("wake", "list", "--json")).out).not.toContain("BODY_LEAK");

    f.flag("history_closed", false);
    await f.wait(transient);
    expect(await f.row(transient)).toMatchObject({
      state: "confirmed", attempts: 1, lastError: null, lastOperation: null, lastCause: null, turnId: "turn-2",
    });

    // 3. Parked/terminal-handed conversations (live:false without closed status/state) stay open and wakeable.
    f.flag("busy");
    f.flag("parked");
    const parkedWhileBusy = await f.dispatch("5");
    await f.wait(parkedWhileBusy, "sent");
    await Bun.sleep(1000);
    expect(await f.row(parkedWhileBusy)).toMatchObject({
      state: "sent", attempts: 1, lastError: null, lastOperation: null, lastCause: null, turnId: null,
    });
    f.flag("busy", false);
    await f.wait(parkedWhileBusy);
    expect(await f.row(parkedWhileBusy)).toMatchObject({
      state: "confirmed", attempts: 1, lastError: null, lastOperation: null, lastCause: null, turnId: "turn-3",
    });
    f.flag("parked", false);

    // 4. Authoritative closure from exact Omni msg.send error and from agent.conv.list state=closed.
    f.flag("send_omni_closed");
    const closedOnSend = await f.dispatch("5");
    await f.wait(closedOnSend, "failed");
    expect(await f.row(closedOnSend)).toMatchObject({
      state: "failed", attempts: 1, lastError: "closed",
      lastOperation: "msg.send", lastCause: "conversation_closed", turnId: null,
    });
    f.flag("send_omni_closed", false);

    f.flag("busy");
    const closedWhileBusy = await f.dispatch("5");
    await f.wait(closedWhileBusy, "sent");
    f.flag("list_state_closed");
    await f.wait(closedWhileBusy, "failed");
    expect(await f.row(closedWhileBusy)).toMatchObject({
      state: "failed", attempts: 1, lastError: "closed",
      lastOperation: "agent.conv.list", lastCause: "conversation_closed", turnId: null,
    });
    f.flag("list_state_closed", false);
    f.flag("busy", false);

    // 5. Pre-send failure enforces 24-hour expiry with attempts still 0.
    f.flag("daemon_closed");
    const expiring = await f.dispatch("5");
    await eventually(async () => (await f.row(expiring))?.lastCause === "transport_closed");
    const db = f.db();
    try { db.run("UPDATE wakes SET expiresAt=1, nextAt=? WHERE jobId=?", [Date.now(), expiring]); } finally { db.close(); }
    await f.wait(expiring, "expired");
    expect(await f.row(expiring)).toMatchObject({
      state: "expired", attempts: 0, lastError: "delivery deadline elapsed",
      lastOperation: null, lastCause: "deadline_elapsed", turnId: null,
    });
    f.flag("daemon_closed", false);
  } finally { await f.close(); }
}, 30_000);

test("legacy zero-attempt failed records recover only via verified same-origin explicit retry", async () => {
  const f = await fixture();
  try {
    await f.ready();
    const db = f.db();
    const legacyA = crypto.randomUUID();
    const legacyB = crypto.randomUUID();
    try {
      db.run(
        "INSERT INTO wakes(jobId,origin,notificationId,outcome,state,attempts,checks,nextAt,expiresAt,lastError,turnId) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        ["job-legacy-a", "conv:test", legacyA, "failed", "failed", 0, 1, null, Date.now() - 1000, "closed", null],
      );
      db.run(
        "INSERT INTO wakes(jobId,origin,notificationId,outcome,state,attempts,checks,nextAt,expiresAt,lastError,turnId) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        ["job-legacy-b", "conv:test", legacyB, "done", "failed", 0, 1, null, Date.now() - 1000, "closed", null],
      );
    } finally { db.close(); }

    // Restart worker and wait several ticks: legacy records must NEVER auto-replay.
    await f.restart("SIGTERM");
    await Bun.sleep(1500);
    expect(await f.row("job-legacy-a")).toMatchObject({ state: "failed", attempts: 0, lastError: "closed", turnId: null });
    expect(await f.row("job-legacy-b")).toMatchObject({ state: "failed", attempts: 0, lastError: "closed", turnId: null });

    // Negative authorization: missing, invalid, pane, and cross-origin retries are rejected without sending.
    await expect(f.client.wakeRetry(legacyA, undefined)).rejects.toThrow("missing_token");
    await expect(f.client.wakeRetry(legacyA, "forged")).rejects.toThrow("invalid_token");
    await expect(f.client.wakeRetry(legacyA, "pane")).rejects.toThrow("invalid_token");
    await expect(f.client.wakeRetry(legacyA, "other")).rejects.toThrow("origin_conflict");
    expect(existsSync(f.file("messages"))).toBe(false);

    // Explicit same-origin retry recovers only legacyA, preserving notificationId and outcome.
    f.flag("missing_history");
    const retried = await f.cli("wake", "retry", legacyA);
    expect(retried.code).toBe(0);
    await f.wait("job-legacy-a");
    expect(await f.row("job-legacy-a")).toMatchObject({
      notificationId: legacyA, outcome: "failed", state: "confirmed", attempts: 1,
      lastError: null, lastOperation: null, lastCause: null, turnId: "turn-1",
    });
    // legacyB was not retried and must remain untouched.
    expect(await f.row("job-legacy-b")).toMatchObject({
      notificationId: legacyB, outcome: "done", state: "failed", attempts: 0, lastError: "closed", turnId: null,
    });
    const messages = readFileSync(f.file("messages"), "utf8").trim().split("\n");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(legacyA);
    expect(messages[0]).toContain("job-legacy-a failed");
    f.flag("missing_history", false);

    // If the conversation is genuinely closed when retrying legacyB, recheck rejects it cleanly.
    f.flag("send_omni_closed");
    expect((await f.cli("wake", "retry", legacyB)).code).toBe(0);
    await eventually(async () => (await f.row("job-legacy-b"))?.lastOperation === "msg.send");
    expect(await f.row("job-legacy-b")).toMatchObject({
      notificationId: legacyB, outcome: "done", state: "failed", attempts: 1,
      lastError: "closed", lastOperation: "msg.send", lastCause: "conversation_closed", turnId: null,
    });
    f.flag("send_omni_closed", false);
  } finally { await f.close(); }
}, 30_000);

test("paginated long histories, non-matching turns, ambiguous transport-closed sends, and busy-to-idle delivery dedup cleanly", async () => {
  const f = await fixture();
  try {
    await f.ready();
    // Seed prior messages so msg.history and agent.conv.history span multiple pages.
    writeFileSync(f.file("messages"), [
      JSON.stringify({ body: "old-1", seq: 1, from: "cli", boot: "A" }),
      JSON.stringify({ body: "old-2", seq: 2, from: "cli", boot: "A" }),
      JSON.stringify({ body: "old-3", seq: 3, from: "cli", boot: "A" }),
    ].join("\n") + "\n");

    f.flag("paginate");
    f.flag("non_matching_turn");
    f.flag("busy");
    f.flag("send_transport_closed");

    const id = await f.dispatch("5");
    // Ambiguous send with exact 'the daemon closed the connection' error stays pending with attempts=1.
    await eventually(async () => (await f.row(id))?.lastCause === "transport_closed");
    expect(await f.row(id)).toMatchObject({
      state: "pending", attempts: 1, lastError: "unreachable",
      lastOperation: "msg.send", lastCause: "transport_closed", turnId: null,
    });

    // Clear transport error while still busy: paginated inbox detects held message without duplicate send!
    f.flag("send_transport_closed", false);
    await f.wait(id, "sent");
    expect(await f.row(id)).toMatchObject({ state: "sent", attempts: 1, turnId: null });

    // Non-matching turn must NOT confirm the wake; only when thread goes idle and matching nudge turn starts.
    await Bun.sleep(1000);
    expect(await f.row(id)).toMatchObject({ state: "sent", attempts: 1, turnId: null });

    f.flag("busy", false);
    await f.wait(id);
    expect(await f.row(id)).toMatchObject({
      state: "confirmed", attempts: 1, lastError: null, lastOperation: null, lastCause: null, turnId: "turn-4",
    });

    // Exactly 1 new message was appended (total 4 including 3 seeded).
    const lines = readFileSync(f.file("messages"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(4);
  } finally { await f.close(); }
}, 30_000);
