import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { linkSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHttpApiHandler } from "../src/daemon/http-api.ts";
import { DurableDispatches } from "../src/lib/durable-dispatch.ts";
import { createRuntime, type Runtime } from "../src/tools/runtime.ts";

const roots: string[] = [], runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) await rt.jobStore.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sdd-recovery-"));
  roots.push(root);
  const adaptersDir = join(root, "adapters");
  mkdirSync(adaptersDir);
  const code = "require('node:fs').appendFileSync('spawns','1');console.log(JSON.stringify({text:'x'.repeat(4096)}));";
  writeFileSync(join(adaptersDir, "sample.ts"), [
    'export const name="sample", binary="sh", effortLevels=["high"];',
    'export function injectContract(p){return p}',
    'export function buildArgs(p){ return [' +
      JSON.stringify(process.execPath) + ',"-e",' + JSON.stringify(code) + '+(p.startsWith("wait")?"setInterval(()=>{},5000)":"")] }',
    'export function parseResult(stdout){return {status:"done",summary:stdout,raw:stdout,artifacts:[]}}',
  ].join("\n"));
  const restart = (builtIn = adaptersDir) => {
    const runtime = createRuntime({ adaptersDir: builtIn, ledgerPath: join(root, "ledger"), budgetPath: join(root, "budget"), accountsConfigPath: join(root, "accounts.json"),
      jobStoreOptions: { durablePath: join(root, "dispatch.db"), logDir: join(root, "logs") } });
    runtimes.push(runtime);
    const service = createHttpApiHandler({ runtime, version: "test" });
    return async (path: string, body?: object): Promise<Record<string, unknown>> => {
      const response = await service.handle(new Request("http://127.0.0.1/v1/dispatches" + path, body ? {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      } : {}));
      if (!response) throw Error("missing HTTP response");
      return { ...await response.json() as Record<string, unknown>, code: response.status };
    };
  };
  const counts = () => existsSync(join(root, "spawns")) ? readFileSync(join(root, "spawns"), "utf8").length : 0;
  const input = { cwd: root, adapter: "sample", model: "test", effort: "high", prompt: "Test",
    outputSchema: { type: "object", required: ["text"] }, timeoutMs: 15000, waitTimeoutMs: 5000 };
  return { restart, counts, input, adaptersDir };
}

test("a damaged service journal can never forget an acknowledged stop", async () => {
  const { restart, input } = fixture();
  const call = restart(), path = "/" + (await call("")).serviceId + "/cancel:plan:2";
  expect(await call(path + "/cancel", {})).toMatchObject({ cancelled: true });
  const db = new Database(join(input.cwd, "dispatch.db"));
  try { db.run("DROP TABLE dispatches"); } finally { db.close(); }
  expect(() => restart()).toThrow(/schema/);
});

test("a deleted cancellation record blocks a new launch even while the original service is running", async () => {
  const { restart, counts, input } = fixture();
  const call = restart(), path = "/" + (await call("")).serviceId + "/missing";
  expect(await call(path + "/cancel", {})).toMatchObject({ cancelled: true });
  const db = new Database(join(input.cwd, "dispatch.db"));
  try { db.run("DELETE FROM dispatches"); } finally { db.close(); }
  expect((await call(path, input)).code).toBe(500);
  expect(() => restart()).toThrow(/incomplete/i);
  expect(counts()).toBe(0);
});

test("an exception before admission leaves a confirmed failure", async () => {
  const { restart, counts, input } = fixture();
  const call = restart(), path = "/" + (await call("")).serviceId + "/invalid";
  writeFileSync(join(input.cwd, "accounts.json"), "invalid");
  const failed = await call(path, input);
  expect(failed.status).toBe("failed");
  expect(await restart()(path)).toEqual(failed);
  expect(counts()).toBe(0);
});

test("a lost launch response survives a new runtime with the full structured result and no second spawn", async () => {
  const { restart, counts, input } = fixture();
  const call = restart(), info = await call("");
  expect(info).toMatchObject({ code: 200, protocol: 2, adapters: ["sample"] });
  const path = "/" + info.serviceId + "/trial:research:2";
  const first = await call(path, input);
  expect(first).toMatchObject({ code: 200, key: "trial:research:2", adapter: "sample", status: "done",
    output: { text: "x".repeat(4096) } });
  const again = restart();
  expect((await again("")).serviceId).toBe(info.serviceId);
  expect(await again(path)).toEqual(first);
  expect(await again(path, { ...input, waitTimeoutMs: 10 })).toEqual(first);
  expect((await again(path, { ...input, prompt: "another" })).code).toBe(409);
  expect(counts()).toBe(1);
});

test("cancelling before admission persists through restart and cannot be undone by a late start", async () => {
  const { restart, counts, input } = fixture();
  const call = restart(), path = "/" + (await call("")).serviceId + "/cancel:plan:4";
  expect(await call(path)).toMatchObject({ status: "unknown" });
  expect(await call(path + "/cancel", {})).toMatchObject({ cancelled: true });
  const again = restart();
  expect(await again(path, input)).toMatchObject({ status: "cancelled" });
  expect(await again(path + "/cancel", {})).toMatchObject({ cancelled: true });
  expect(counts()).toBe(0);
});

test("an active key belongs to a single launcher and cancellation is confirmed only after reaping", async () => {
  const { restart, input } = fixture();
  const a = restart(), b = restart(), path = "/" + (await a("")).serviceId + "/busy:plan:6";
  const slow = { ...input, prompt: "wait", waitTimeoutMs: 25 };
  const started = await a(path, slow);
  expect(started.status).toBe("running");
  expect(await b(path, slow)).toMatchObject({ status: "unknown", jobId: started.jobId });
  expect(await b(path + "/cancel", {})).toMatchObject({ cancelled: false });
  expect(await a(path + "/cancel", {})).toMatchObject({ cancelled: true });
  expect(await restart()(path, slow)).toMatchObject({ status: "cancelled", jobId: started.jobId });
  expect(runtimes[0]!.jobStore.get(String(started.jobId))?.state).toBe("failed");
  expect(runtimes[1]!.jobStore.list()).toHaveLength(0);
});

test("a refusal persists and a request for another service, invalid schema or removed read-only mode starts nothing", async () => {
  const { restart, counts, input } = fixture();
  const call = restart(), path = "/" + (await call("")).serviceId + "/bad";
  expect((await call("/other/bad", input)).code).toBe(409);
  for (const readOnly of [true, false]) {
    expect(await call(path, { ...input, readOnly })).toMatchObject({ code: 400, error: expect.stringContaining("readOnly mode has been removed") });
  }
  expect((await call(path, { ...input, fallback: ["sample"] })).code).toBe(400);
  expect(await call(path)).toMatchObject({ status: "unknown" });
  const refused = await call(path, { ...input, adapter: "missing" });
  expect(refused).toMatchObject({ status: "failed", adapter: "missing" });
  expect(await restart()(path)).toEqual(refused);
  expect(counts()).toBe(0);
});

test("a durable request runs a custom adapter next to the built-in ones", async () => {
  const { restart, counts, input, adaptersDir } = fixture();
  const before = process.env.SDD_ADAPTER_DIRS;
  process.env.SDD_ADAPTER_DIRS = adaptersDir;
  try {
    const call = restart(join(import.meta.dir, "../src/adapters")), info = await call("");
    expect(info.adapters).toContain("sample");
    expect(await call("/" + info.serviceId + "/custom", input)).toMatchObject({ status: "done", adapter: "sample" });
    expect(counts()).toBe(1);
  } finally {
    if (before === undefined) delete process.env.SDD_ADAPTER_DIRS;
    else process.env.SDD_ADAPTER_DIRS = before;
  }
});

test("starts that arrive together for one key launch one agent", async () => {
  const { restart, counts, input } = fixture();
  const a = restart(), b = restart(), path = "/" + (await a("")).serviceId + "/together";
  await Promise.all([a, b, a, b].map(call => call(path, input)));
  expect(await restart()(path, input)).toMatchObject({ status: "done" });
  expect(counts()).toBe(1);
});

// A real folder with a link beside it, so the result does not depend on where the temporary folder is.
function linkedFolder() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sdd-link-")));
  roots.push(root);
  const real = join(root, "real"), link = join(root, "link");
  mkdirSync(join(real, "data"), { recursive: true });
  symlinkSync(real, link);
  return { real: join(real, "data"), linked: join(link, "data"), link };
}

test("a database below a linked folder opens, and is the same database as on the real path", () => {
  const { real, linked } = linkedFolder();
  const first = new DurableDispatches(join(linked, "dispatch.db"));
  expect(first.claim("trial", { adapter: "sample" })).toBe("claimed");
  for (const folder of [linked, real]) {
    const again = new DurableDispatches(join(folder, "dispatch.db"));
    expect(again.serviceId).toBe(first.serviceId);
    expect(again.claim("trial", { adapter: "sample" })).toBe("existing");
  }
});

test("a database file that is itself a link is refused, on a real and on a linked path", () => {
  const { real, linked } = linkedFolder();
  new DurableDispatches(join(real, "dispatch.db"));
  symlinkSync(join(real, "dispatch.db"), join(real, "symbolic.db"));
  symlinkSync(join(real, "absent.db"), join(real, "dangling.db"));
  for (const folder of [real, linked]) for (const name of ["symbolic.db", "dangling.db"]) {
    expect(() => new DurableDispatches(join(folder, name))).toThrow(/without links/);
  }
  expect(existsSync(join(real, "absent.db"))).toBe(false);
  linkSync(join(real, "dispatch.db"), join(real, "hard.db"));
  expect(() => new DurableDispatches(join(linked, "hard.db"))).toThrow(/without links/);
});

test("a running service refuses a database file replaced by a link, and ignores a folder link that moves", () => {
  const { real, linked, link } = linkedFolder();
  const service = new DurableDispatches(join(linked, "dispatch.db"));
  service.stop("before");
  rmSync(link);
  symlinkSync(join(real, "missing"), link);
  expect(service.read("before")?.stopped).toBe(1);
  renameSync(join(real, "dispatch.db"), join(real, "moved.db"));
  symlinkSync(join(real, "moved.db"), join(real, "dispatch.db"));
  expect(() => service.read("before")).toThrow(/unable to open/);
});
