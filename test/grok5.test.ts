import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { isJsonObject } from "../src/lib/json-schema.ts";
import { createRuntimeExecutor } from "../src/daemon/executor.ts";
import { createRuntime } from "../src/tools/runtime.ts";
import { activeCooldown, clearCooldown } from "../src/lib/cooldown.ts";
import { catalog } from "../src/lib/grok5.ts";
import { parseResult } from "../src/adapters/grok5.ts";
import { grok5Models } from "../src/adapters/_grok-models.ts";
import { DEFAULT_ROUTER_CONFIG, evaluateCandidate } from "../src/lib/credit-policy.ts";

const forbidden = [
  "GROK_AUTH",
  "GROK_CONFIG",
  "GROK_CONFIG_PATH",
  "GROK_AUTH_PROVIDER_COMMAND",
  "XAI_API_KEY",
  "GROK_CODE_XAI_API_KEY",
  "OPENAI_API_KEY",
];
const pin = '[models]\ndefault="grok-5"\nallowed_models=["grok-5"]\n';
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "g5-"));
  const log = join(dir, "calls");
  const env = {
    HOME: dir,
    PATH: dir + ":" + process.env.PATH,
    GROK_HOME: "wrong",
    SDD_EXTRA_ENV: forbidden.join(","),
    ...Object.fromEntries(forbidden.slice(0, -1).map((k) => [k, "paid"])),
  };
  mkdirSync(join(dir, ".config/sdd"), { recursive: true });
  writeFileSync(join(dir, ".config/sdd/.env"), "OPENAI_API_KEY=paid\nXAI_API_KEY=paid");
  writeFileSync(log, "");
  writeFileSync(
    join(dir, "grok"),
    `#!${process.execPath} --no-env-file
import fs from 'node:fs';
const log=x=>fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(x)+'\\n');
const mode=fs.readFileSync(${JSON.stringify(join(dir, "mode"))},'utf8');
log([process.argv,process.env]);
if(process.argv.includes("login")) process.exit(0);
if(process.argv.includes("models")){
 if(mode==="pipe"){
  const child=Bun.spawn(["sleep","6"],{stdout:"inherit"});
  fs.writeFileSync(process.env.GROK_HOME+"/pid",String(child.pid));
  child.unref();
 }
 const id=mode==="missing"?"grok-4.7":"grok-5";
 if(mode!=="logout") console.log("You are logged in with grok.com.");
 console.log("Default model: "+id+"\\nAvailable models:\\n  * "+id+" (default)");
 if(mode==="garbage")console.log("unparsed model");
 if(mode==="multiple")console.log("  - grok-5-fast");
 process.exit(0);
}
for await(const line of console){
 const x=JSON.parse(line);log(x);
 const model=mode==="wrong"&&x.id===3?"grok-4.7":"grok-5";
 const configOptions=[{id:"model",currentValue:model,options:[{value:model}]}];
 const send=o=>console.log(JSON.stringify({jsonrpc:"2.0",...o}));
 if(mode==="rate_limit"&&x.method==="session/set_config_option"){
  send({id:x.id,error:{code:-32603,message:"Internal error",data:{status:429,message:"private-detail"}}});
  continue;
 }
 if(mode==="quota"&&x.method==="session/prompt"){
  send({id:x.id,error:{code:-32603,message:"Quota exceeded: private-detail "+x.params.prompt[0].text}});
  continue;
 }
 if(mode==="stall"){await Bun.sleep(30000);continue}
 if(mode==="permission"){send({id:101,method:"session/request_permission",params:{}});continue}
 let result={protocolVersion:1};
 if(x.method==="session/new"){
  send({method:"_x.ai/session/setup",params:{}});
  send({method:"_x.ai/models/update",params:{currentModelId:model}});
  send({method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"available_commands_update"}}});
 }
 if(x.method==="session/new")result={sessionId:"s",models:{currentModelId:model},configOptions};
 if(x.method==="session/set_config_option")result=mode==="unconfirmed"?{}:{configOptions};
 if(mode==="broad"&&x.method==="session/new")configOptions[0].options.push({value:"grok-4.7"});
 if(x.method==="session/prompt"){
  const update=u=>send({method:"session/update",params:{sessionId:"s",update:u}});
  const chunk=text=>update({sessionUpdate:"agent_message_chunk",content:{type:"text",text}});
  if(mode==="tools"){
   chunk("Checking the diff.");
   update({sessionUpdate:"tool_call",toolCallId:"1",title:"Read"});
   update({sessionUpdate:"tool_call_update",toolCallId:"1",status:"completed"});
   chunk("VER");
   chunk("DICT: ok\\n## Find");
   chunk("ings\\nNone.");
  }else chunk(mode==="markers"?"no":"VERDICT: ok\\n## Findings\\nNone.");
  if(mode==="vendor")send({method:"_x.ai/session_notification",params:{sessionId:"s",update:{sessionUpdate:"model_changed",model_id:"grok-4.7"}}});
  if(mode==="switch")send({method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"config_option_update",configOptions:[{id:"model",currentValue:"grok-4.7"}]}}});
  result={stopReason:"end_turn",usage:mode==="unknown"?{}:{modelUsage:{[mode==="usage"?"grok-4.7":model]:{modelCalls:1}}}};
 }
 send({id:x.id,result});
}`,
    { mode: 0o755 },
  );
  const mode = (value: string) => writeFileSync(join(dir, "mode"), value);
  mode("ok");
  const cli = (...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, "src/cli/sdd.ts", ...args], { env, timeout: 15000 });
    return r.stdout.toString() + r.stderr.toString();
  };
  return {
    dir,
    env,
    mode,
    cli,
    calls: () => readFileSync(log, "utf8"),
    clean: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("only exact Grok 5 catalog IDs qualify and cooldown is not a quota reading", () => {
  expect(grok5Models("- grok-4.7\n- grok-50\n- grok-imagine-5\n- grok-5\n- grok-5-beta")).toEqual([
    { id: "grok-5" },
    { id: "grok-5-beta" },
  ]);
  expect(
    evaluateCandidate(
      { adapter: "grok5", binaryPresent: true, cooldown: { untilMs: Date.now() + 60000, reason: "quota" } },
      [],
      DEFAULT_ROUTER_CONFIG,
      Date.now(),
    ),
  ).toMatchObject({ status: "COOLDOWN", headroomPct: null });
});

test("only the final verdict and findings pair validates a review", () => {
  const first = "VERDICT: early\n## Findings\nNone.\n";
  expect(parseResult(first + "VERDICT: new\nsee ## Findings above", "", 0).status).toBe("failed");
  expect(parseResult(first + "VERDICT: new\n## Findings\nUpdated.", "", 0).status).toBe("done");
});

test("subscription routing and accounts", () => {
  const f = fixture();
  try {
    expect(DEFAULT_ROUTER_CONFIG.billingTier).toMatchObject({ grok: "metered", grok5: "prepaid" });
    expect(Object.values(DEFAULT_ROUTER_CONFIG.routeOrder).flat()).not.toContain("grok5");
    expect(f.cli("account", "add", "grok5", "bad", "--env-file", join(f.dir, "bad"))).toContain("refuses env_file");
    f.cli("account", "add", "grok5", "browser", "--ambient", "--activate");
    f.cli("list-models", "grok5");
    expect(f.calls()).toContain(join(f.dir, ".grok"));
    f.cli("account", "add", "grok5", "work", "--login", "--activate");
    f.cli("account", "login", "grok5", "work");
    const status = f.cli("account", "status", "grok5", "work", "--json");
    expect(status).toContain('"authenticated": true');
    expect(status).toContain('"headroomPct": null');
    expect(f.cli("list-models", "grok5")).toContain("grok-5");
    expect(f.calls()).toContain(join(f.dir, ".config/sdd/accounts/grok5/work"));
    expect(f.calls()).toContain('"login"');
    f.cli("account", "add", "grok5", "second", "--login", "--activate");
    const second = join(f.dir, ".config/sdd/accounts/grok5/second");
    const before = f.calls().length;
    expect(f.cli("list-models", "grok5")).toContain("grok-5");
    expect(f.calls().slice(before)).toContain(second);
    f.mode("logout");
    expect(f.cli("account", "status", "grok5", "second", "--json")).toContain('"authenticated": false');
    for (const key of forbidden) expect(f.calls()).not.toContain('"' + key + '"');
  } finally {
    f.clean();
  }
}, 30000);

for (const mode of ["quota", "rate_limit"]) {
  test(`ACP ${mode} cools only the affected Grok account without logging vendor details`, async () => {
    const f = fixture();
    const old = process.env.PATH;
    const accountsConfigPath = join(f.dir, "accounts.json");
    const cooldownPath = join(f.dir, "cooldowns.json");
    const key = "grok5@limited";
    writeFileSync(join(f.dir, "config.toml"), pin);
    writeFileSync(accountsConfigPath, JSON.stringify({
      version: 1,
      active: { grok5: "limited" },
      accounts: { grok5: { limited: { kind: "grok_home", dir: f.dir }, other: { kind: "ambient" } } },
    }), { mode: 0o600 });
    process.env.PATH = f.env.PATH;
    const rt = createRuntime({ accountsConfigPath, jobStoreOptions: { cooldownPath, logDir: join(f.dir, "logs") } });
    try {
      f.mode(mode);
      const prompt = crypto.randomUUID();
      const out = await createRuntimeExecutor(rt).executeHarness({ adapter: "grok5", prompt, cwd: f.dir });
      expect(f.calls().includes(prompt)).toBe(mode === "quota");
      expect(out).toMatchObject({ status: "failed", errorCode: mode, poolKey: key });
      expect(out.summary).not.toContain(prompt);
      expect(readFileSync(out.logPath, "utf8")).not.toContain("private-detail");
      clearCooldown(key);
      expect(activeCooldown(key, cooldownPath)?.reason).toBe(out.summary);
      expect(activeCooldown("grok5", cooldownPath)).toBeUndefined();
    } finally {
      process.env.PATH = old;
      clearCooldown(key);
      await rt.jobStore.shutdown();
      f.clean();
    }
  });
}

test("real daemon executor checks every ACP job before releasing text", async () => {
  const f = fixture();
  const old = process.env.PATH;
  process.env.PATH = f.env.PATH;
  const path = join(f.dir, "accounts.json");
  const home = join(f.dir, "work");
  mkdirSync(home);
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      active: { grok5: "work" },
      accounts: { grok5: { work: { kind: "grok_home", dir: home } } },
    }),
    { mode: 0o600 },
  );
  const rt = createRuntime({ accountsConfigPath: path, jobStoreOptions: { logDir: join(f.dir, "logs") } });
  try {
    const ex = createRuntimeExecutor(rt);
    for (const mode of [
      "missing",
      "logout",
      "wrong",
      "garbage",
      "unconfirmed",
      "broad",
      "multiple",
      "override",
      "unlocked",
      "vendor",
      "switch",
      "usage",
      "unknown",
      "markers",
      "tools",
      "permission",
      "ok",
      "grok-4.7",
      "grok-50",
      "grok-imagine-test",
      "",
      "grok-5-beta",
    ]) {
      f.mode(mode);
      writeFileSync(
        join(home, "config.toml"),
        mode === "override" ? pin + '[model."grok-5"]\nenv_key="XAI_API_KEY"' : mode === "unlocked" ? "" : pin,
      );
      const prompt = crypto.randomUUID();
      const model = mode.startsWith("grok") || mode === "" ? mode : undefined;
      const out = await ex.executeHarness({ adapter: "grok5", prompt, model, cwd: f.dir });
      if (mode === "permission") expect(out.summary).toContain("interactive permission required");
      if (mode === "tools") {
        expect(out.status, out.summary).toBe("done");
        expect(f.calls()).toContain(prompt);
        continue;
      }
      expect(out.status, mode + " " + out.summary).toBe(mode === "ok" ? "done" : "failed");
      if (mode !== "ok") expect(out.errorCode).toBeTruthy();
      expect(f.calls().includes(prompt), mode).toBe(
        ["ok", "vendor", "switch", "usage", "unknown", "markers"].includes(mode),
      );
    }
    expect(f.calls()).toContain("--no-subagents");
    expect(f.calls()).not.toMatch(/always-approve|bypassPermissions/);
  } finally {
    process.env.PATH = old;
    await rt.jobStore.shutdown();
    f.clean();
  }
}, 30000);

test("CLI and stdio MCP dispatch, wait and result use the same uncached gate", async () => {
  const f = fixture();
  mkdirSync(join(f.dir, ".grok"));
  writeFileSync(join(f.dir, ".grok/config.toml"), pin);
  const client = new Client({ name: "g5", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["src/server.ts"], env: f.env }));
    const call = async (name: string, args: Record<string, unknown>) =>
      (await client.callTool({ name, arguments: args })).structuredContent;
    expect(await call("dispatch", { adapter: "grok5", prompt: "media", images: ["photo.png"] })).toMatchObject({
      code: "unsupported_modality",
    });
    expect(await call("dispatch", { adapter: "grok5", prompt: "effort", effort: "high" })).toMatchObject({
      code: "unsupported_effort",
    });
    for (const mode of ["ok", "missing"]) {
      f.mode(mode);
      const prompt = crypto.randomUUID();
      const status = mode === "ok" ? "done" : "failed";
      expect(f.cli("dispatch", "grok5", prompt, "--model", "grok-5")).toContain(" " + status + ":");
      const report = await call("list_models", { adapter: "grok5" });
      expect(JSON.stringify(report)).toContain(mode === "ok" ? "grok-5" : "Grok 5 not available on this account");
      const receipt = await call("dispatch", { adapter: "grok5", prompt, model: "grok-5" });
      if (!isJsonObject(receipt)) throw new Error("missing dispatch receipt");
      const jobId = receipt.jobId;
      expect(typeof jobId).toBe("string");
      await call("wait", { jobIds: [jobId] });
      expect(await call("result", { jobId })).toMatchObject({ status });
      expect(f.calls().includes(prompt)).toBe(mode === "ok");
    }
    const before = f.calls().length;
    const secret = crypto.randomUUID();
    expect(await call("check_adapter", { adapter: "grok5", cwd: f.dir })).toMatchObject({ status: "failed" });
    expect(await call("ensemble", { adapters: ["grok5", "grok5"], prompt: secret })).toMatchObject({
      results: [{ status: "failed" }, { status: "failed" }],
    });
    expect(f.calls().slice(before)).not.toContain("session/prompt");
    expect(f.calls()).not.toContain(secret);
    for (const key of forbidden) expect(f.calls()).not.toContain('"' + key + '"');
  } finally {
    await client.close();
    f.clean();
  }
}, 30000);

test("a refused Grok config is local to one status row", () => {
  const f = fixture();
  try {
    mkdirSync(join(f.dir, ".grok"));
    writeFileSync(join(f.dir, ".grok/config.toml"), '[model."grok-5"]\napi_key="private-detail"');
    f.cli("account", "add", "grok5", "bad", "--ambient");
    f.cli("account", "add", "grok", "paid", "--ambient");
    f.cli("account", "add", "grok5", "good", "--login");
    const output = f.cli("account", "status", "--json");
    expect(output).not.toContain("private-detail");
    expect(JSON.parse(output).accounts).toEqual(expect.arrayContaining([
      expect.objectContaining({ account: "bad", authenticated: false, reason: expect.stringContaining("refused") }),
      expect.objectContaining({ account: "good", authenticated: true }),
      expect.objectContaining({ account: "paid", authenticated: true }),
    ]));
    expect(f.cli("account", "status")).toContain("refused");
  } finally {
    f.clean();
  }
}, 15000);

test("catalog deadline covers inherited stdout and reaps the pipe holder", async () => {
  const f = fixture();
  try {
    f.mode("pipe");
    const start = performance.now();
    await expect(catalog({ HOME: f.dir, PATH: f.env.PATH, GROK_HOME: f.dir }, 500)).rejects.toThrow("timed out");
    expect(performance.now() - start).toBeLessThan(3000);
    const pid = Number(readFileSync(join(f.dir, "pid"), "utf8"));
    for (let i = 0; i < 50; i++) {
      try { process.kill(pid, 0); } catch (error) {
        expect(error).toMatchObject({ code: "ESRCH" });
        return;
      }
      await Bun.sleep(20);
    }
    throw new Error("catalog descendant survived");
  } finally {
    f.clean();
  }
}, 10000);

test("stalled ACP handshake times out without sending the prompt", async () => {
  const f = fixture();
  try {
    f.mode("stall");
    writeFileSync(join(f.dir, "config.toml"), pin);
    const prompt = crypto.randomUUID();
    const child = Bun.spawn([process.execPath, "--no-env-file", "assets/grok5.ts", "{}", "--", prompt], {
      env: { ...f.env, GROK_HOME: f.dir }, stderr: "pipe",
    });
    expect(await child.exited).toBe(1);
    expect(await new Response(child.stderr).text()).toContain("ACP handshake timed out");
    expect(f.calls()).toContain("initialize");
    expect(f.calls()).not.toContain(prompt);
  } finally {
    f.clean();
  }
}, 28000);
