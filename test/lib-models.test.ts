import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearModelsCache, readAdapterModels, type ModelsCapableAdapter } from "../src/lib/models.ts";

afterEach(clearModelsCache);

function parseModels(raw: unknown) {
  if (typeof raw !== "string") throw new Error("expected model id");
  return [{ id: raw.trim() }];
}

const cli: ModelsCapableAdapter = {
  name: "codex",
  readModels: { transport: "cli-stdout", binary: "printenv", args: ["CODEX_HOME"] },
  parseModels,
};

test("concurrent probes and cached catalogs are isolated by pool and by implicit account", async () => {
  for (const key of ["poolKey", "account"]) {
    clearModelsCache();
    const read = (name: string) => readAdapterModels(cli, {
      [key]: key === "poolKey" ? "codex@" + name : name, envOverrides: { CODEX_HOME: name },
    });
    const [work, spare, joined] = await Promise.all([read("work"), read("spare"), read("work")]);
    expect(work).toMatchObject({ ok: true, snapshot: { models: [{ id: "work" }] } });
    expect(spare).toMatchObject({ ok: true, snapshot: { models: [{ id: "spare" }] } });
    expect(joined).toBe(work);
    const sameHome = await readAdapterModels(cli, {
      [key]: key === "poolKey" ? "codex@other" : "other", envOverrides: { CODEX_HOME: "work" },
    });
    expect(sameHome).not.toBe(work);
    expect(await read("work")).toBe(work);
    expect(await read("spare")).toBe(spare);
  }
});

test("CLI prepends account flags and caches distinct argument lists separately", async () => {
  const adapter: ModelsCapableAdapter = {
    name: "agy", readModels: { transport: "cli-stdout", binary: "echo", args: ["models"] }, parseModels,
  };
  const plain = await readAdapterModels(adapter);
  const isolated = await readAdapterModels(adapter, { extraArgs: ["--no-server"] });
  expect(plain).toMatchObject({ snapshot: { models: [{ id: "models" }] } });
  expect(isolated).toMatchObject({ snapshot: { models: [{ id: "--no-server models" }] } });
});

test("JSON-RPC receives account overrides and allowlisted env file values with explicit precedence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "models-"));
  const envFile = join(dir, "env");
  const previous = process.env.SDD_TEST_CATALOG;
  try {
    process.env.SDD_TEST_CATALOG = "ambient";
    writeFileSync(envFile, "SDD_TEST_CATALOG=file", { mode: 0o600 });
    const script = `
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const { method, id } = JSON.parse(line);
        if (id === undefined) return;
        const result = method === "initialize" ? {} : process.env.CODEX_HOME + "/" + process.env.SDD_TEST_CATALOG;
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });`;
    for (const override of [false, true]) {
      const result = await readAdapterModels({
        name: "codex", envAllowlist: ["SDD_TEST_CATALOG"],
        readModels: { transport: "app-server-jsonrpc", binary: process.execPath, args: [script], method: "model/list" },
        parseModels,
      }, { refresh: true, extraArgs: ["-e"], envFile, envFileOverridesAmbient: override, envOverrides: { CODEX_HOME: "work" } });
      expect(result).toMatchObject({ ok: true, snapshot: { models: [{ id: override ? "work/file" : "work/ambient" }] } });
    }
  } finally {
    if (previous === undefined) delete process.env.SDD_TEST_CATALOG;
    else process.env.SDD_TEST_CATALOG = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("environment-only probes cannot reuse another home when account and pool are omitted", async () => {
  const read = (home: string) => readAdapterModels(cli, { envOverrides: { CODEX_HOME: home } });
  const first = await read("one");
  expect(await read("two")).toMatchObject({ snapshot: { models: [{ id: "two" }] } });
  expect(await read("one")).toBe(first);
});
