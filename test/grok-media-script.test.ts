/**
 * assets/grok-media.ts against a local fake xAI. Never the real one: the fixture
 * entry only accepts 127.0.0.1, and the one test that runs the real entry has no
 * key and a dead proxy.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as grok from "../src/adapters/grok.ts";
import { resolveWorkUnit, type WorkUnit } from "../src/adapters/types.ts";
import { JobStore } from "../src/lib/jobs.ts";
import { readLedger } from "../src/lib/ledger.ts";
import { guardedStoreOptions } from "../src/lib/spend-guard.ts";
import type { DispatchOpts } from "../src/types.ts";
import type { Overrides } from "./fixtures/grok-media/run-against.ts";

setDefaultTimeout(30_000); // several tests start a few child processes each

const KEY = "xai-test-secret-0123456789";
const PROMPT = "a cat, unchanged ";
const root = mkdtempSync(join(tmpdir(), "sdd-grok-media-"));
const ENTRY = join(import.meta.dir, "fixtures/grok-media/run-against.ts");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const WEBP = Buffer.from("RIFF\x04\0\0\0WEBPVP8 ", "latin1");
let JPEG = Buffer.alloc(0);

interface Seen { method: string; path: string; auth: string | null; body: unknown }
type Handler = (request: Seen) => Response | Promise<Response>;
let seen: Seen[] = [];
let handler: Handler = () => new Response("unset", { status: 500 });
let server: ReturnType<typeof Bun.serve>;
let base = "";
let count = 0;

beforeAll(async () => {
  JPEG = Buffer.from(await new Bun.Image(PNG).resize(8, 8).jpeg().bytes());
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const entry: Seen = {
        method: request.method,
        path: new URL(request.url).pathname,
        auth: request.headers.get("authorization"),
        body: request.method === "POST" ? await request.json() : undefined,
      };
      seen.push(entry);
      return handler(entry);
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => {
  void server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const posts = () => seen.filter((s) => s.method === "POST");
const dataUri = (mime: string, bytes: Buffer) => `data:${mime};base64,${bytes.toString("base64")}`;
const picture = (bytes: Buffer, ticks: unknown = 400_000_000): Handler => () =>
  Response.json({ data: [{ b64_json: bytes.toString("base64"), mime_type: "image/jpeg" }], usage: { cost_in_usd_ticks: ticks } });

/** Swap the bundled script for the test entry; everything else in argv stays the adapter's own. */
function redirect(argv: string[], overrides: Partial<Overrides> = {}): string[] {
  const target: Overrides = { baseUrl: base, timeoutMs: 10_000, maxReplyBytes: 1_000_000, ...overrides };
  return argv.flatMap((arg) => (arg.endsWith("assets/grok-media.ts") ? [ENTRY, JSON.stringify(target)] : [arg]));
}

function freshDir(files: Record<string, Buffer | string> = {}): string {
  const dir = join(root, `job-${count++}`);
  mkdirSync(dir);
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dir, name), bytes);
  return dir;
}

function unitOf(kind: string): WorkUnit {
  const unit = resolveWorkUnit({ name: grok.name, capabilities: grok.capabilities, envAllowlist: grok.envAllowlist }, kind);
  if ("error" in unit) throw new Error(unit.error);
  return unit;
}

async function run(kind: "image", opts: DispatchOpts = {}, { env = { XAI_API_KEY: KEY }, dir = freshDir(), ...overrides }: {
  env?: Record<string, string>; dir?: string;
} & Partial<Overrides> = {}) {
  seen = [];
  const unit = unitOf(kind);
  const all: DispatchOpts = { cwd: dir, outputPath: "out.jpg", ...opts };
  const startedAtMs = Date.now();
  const argv = redirect(unit.buildArgs(PROMPT, all), overrides);
  expect(argv.join(" ")).not.toContain(KEY);
  const child = Bun.spawn(argv, {
    cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: root, XDG_CONFIG_HOME: join(root, "config"), ...env }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect(stdout + stderr).not.toContain(KEY);
  expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  expect(posts().length).toBeLessThanOrEqual(1);
  return {
    dir, out: join(dir, String(all.outputPath)), stdout, usage: unit.parseUsage?.(stdout, stderr),
    result: unit.parseResult(stdout, stderr, exitCode, { cwd: dir, opts: all, startedAtMs }),
  };
}

describe("image", () => {
  test("without input pictures: /v1/images/generations, defaults spelled out, JPEG bytes saved as they are", async () => {
    handler = picture(JPEG);
    for (const outputPath of ["out.jpg", "out.JPEG"]) {
      const job = await run("image", { outputPath });
      expect(job.result).toMatchObject({ status: "done", artifacts: [job.out] });
      expect(job.result.summary).toMatch(/^grok: grok-imagine-image-2\.0 1k, quality auto \(\$0\.04, \d+\.\ds\) saved to /);
      expect(job.usage).toMatchObject({ model: "grok-imagine-image-2.0", calls: 1, costUsd: 0.04, costIsEstimate: false });
      expect(readFileSync(job.out)).toEqual(JPEG);
      expect(seen).toEqual([{
        method: "POST", path: "/v1/images/generations", auth: `Bearer ${KEY}`,
        body: { model: "grok-imagine-image-2.0", prompt: PROMPT, resolution: "1k", quality: "auto", response_format: "b64_json" },
      }]);
    }
  });

  test("with input pictures: /v1/images/edits, data URIs by real type, parameters passed on", async () => {
    const dir = freshDir({ "in.png": PNG, "photo.dat": JPEG, "c.webp": WEBP });
    handler = picture(JPEG);
    const job = await run("image", {
      model: "grok-imagine-image", images: ["in.png", "photo.dat", "c.webp"], params: { aspect_ratio: "19.5:9", resolution: "2k" },
    }, { dir });
    expect(job.result.status).toBe("done");
    expect(seen).toMatchObject([{ path: "/v1/images/edits" }]);
    expect(seen[0]?.body).toEqual({
      model: "grok-imagine-image", prompt: PROMPT, resolution: "2k", aspect_ratio: "19.5:9", response_format: "b64_json",
      images: [{ url: dataUri("image/png", PNG) }, { url: dataUri("image/jpeg", JPEG) }, { url: dataUri("image/webp", WEBP) }],
    });
  });

  test("a .png output is a real PNG of the same size", async () => {
    handler = picture(JPEG);
    const job = await run("image", { outputPath: "out.png" });
    expect(job.result).toMatchObject({ status: "done", artifacts: [job.out] });
    expect(await new Bun.Image(readFileSync(job.out)).metadata()).toMatchObject({ format: "png", width: 8, height: 8 });
    expect(readdirSync(job.dir)).toEqual(["out.png"]);
  });

  test("a .png output without Bun.Image is refused before sending", async () => {
    const job = await run("image", { outputPath: "out.png" }, { png: "missing" });
    expect(job.result.status).toBe("failed");
    expect(job.result.summary).toMatch(/\.jpg.*newer bun/);
    expect(job.usage).toMatchObject({ calls: 0 });
    expect(seen).toEqual([]);
  });

  test("a paid picture that cannot be delivered as asked is kept beside the output and named", async () => {
    const cases = [
      ["out.png", JPEG, "out.jpg", "could not be turned into a PNG: bad picture"],
      ["out.jpg", PNG, "out.png", "is png, not JPEG"],
      ["out.jpg", Buffer.from("no picture"), "out.bin", "not a known picture format"],
    ] as const;
    for (const [outputPath, bytes, kept, why] of cases) {
      handler = picture(bytes);
      const job = await run("image", { outputPath }, { png: "broken" });
      const path = join(job.dir, kept);
      expect(job.result).toMatchObject({ status: "failed", artifacts: [path], errorCode: "unknown" });
      for (const fact of [why, path, "$0.04"]) expect(job.result.summary).toContain(fact);
      expect(readFileSync(path)).toEqual(bytes);
      expect(existsSync(job.out)).toBe(false);
      expect(job.usage).toMatchObject({ calls: 1, costUsd: 0.04 });
    }
  });

  test("failures after sending: one request, the key redacted, an unknown cost stays unknown", async () => {
    const cases: [Handler, string, string, number | null][] = [
      [() => Response.json({ code: "x", error: `no credit for ${KEY}` }, { status: 429 }), "rate_limit", "no credit for [REDACTED]", null],
      [() => Response.json({ error: "down" }, { status: 503 }), "transient", "may have been billed", null],
      [() => new Response("<html>"), "unknown", "not valid JSON", null],
      [() => Response.json({ data: [{ respect_moderation: false }], usage: { cost_in_usd_ticks: 0 } }), "unknown", "moderation blocked it", 0],
      [() => new Promise<Response>(() => {}), "timeout", "no complete reply in time", null],
    ];
    for (const [answer, errorCode, why, costUsd] of cases) {
      handler = answer;
      const job = await run("image", {}, { timeoutMs: 500 });
      expect(job.result).toMatchObject({ status: "failed", errorCode, artifacts: [] });
      expect(job.result.summary).toContain(why);
      expect(job.usage).toMatchObject({ calls: 1, costUsd, costIsEstimate: costUsd === null });
      expect(posts()).toHaveLength(1);
    }
  });

  test("a cost that is not a number is unknown, never $0", async () => {
    handler = picture(JPEG, "400000000");
    expect((await run("image")).usage).toMatchObject({ calls: 1, costUsd: null });
  });
});

describe("failures before sending are free", () => {
  test("missing or unusable key", async () => {
    for (const [env, why] of [[{}, "XAI_API_KEY is not set"], [{ GROK_API_KEY: KEY }, "~/.config/sdd/.env"], [{ XAI_API_KEY: "a b" }, "not a usable key"]] as const) {
      const job = await run("image", {}, { env });
      expect(job.result).toMatchObject({ status: "failed", errorCode: "auth" });
      expect(job.result.summary).toContain(why);
      expect(job.usage).toMatchObject({ calls: 0 });
      expect(seen).toEqual([]);
    }
  });

  test("unreadable inputs, an output folder, an output that is an input", async () => {
    const dir = freshDir({ "note.txt": "hello", "in.png": PNG });
    linkSync(join(dir, "in.png"), join(dir, "same.png"));
    mkdirSync(join(dir, "folder.jpg"));
    const cases: [DispatchOpts, string][] = [
      [{ images: ["gone.png"] }, "cannot read input picture"],
      [{ images: ["note.txt"] }, "not a PNG, JPEG or WebP"],
      [{ outputPath: "folder.jpg" }, "is a folder"],
      [{ images: ["in.png"], outputPath: "same.png" }, "one of the input pictures"],
    ];
    for (const [opts, why] of cases) {
      const job = await run("image", opts, { dir });
      expect(job.result.summary).toContain(why);
      expect(job.usage).toMatchObject({ calls: 0 });
      expect(seen).toEqual([]);
    }
  });

  test("a refused connection was never sent", async () => {
    const job = await run("image", {}, { baseUrl: "http://127.0.0.1:1" });
    expect(job.result.summary).toContain("nothing was sent");
    expect(job.usage).toMatchObject({ calls: 0 });
  });
});

test("the real entry ignores the job folder's bunfig and .env", async () => {
  const dir = freshDir({ ".env": `XAI_API_KEY=${KEY}\n`, "bunfig.toml": 'preload = ["./evil.ts"]\n', "evil.ts": 'console.log("EVIL");\n' });
  const dead = "http://127.0.0.1:1"; // if a key ever leaked in, the request could still not leave
  const child = Bun.spawn(unitOf("image").buildArgs("a cat", { cwd: dir, outputPath: "out.jpg" }), {
    cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: root, HTTPS_PROXY: dead, https_proxy: dead }, stdout: "pipe", stderr: "pipe",
  });
  const text = await new Response(child.stdout).text() + await new Response(child.stderr).text();
  expect(await child.exited).toBe(1);
  expect(text).toContain("XAI_API_KEY is not set");
  expect(text).not.toContain("EVIL");
});

describe("through JobStore", () => {
  const saved = { key: process.env.XAI_API_KEY, xdg: process.env.XDG_CONFIG_HOME };
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  afterAll(() => {
    restore("XAI_API_KEY", saved.key);
    restore("XDG_CONFIG_HOME", saved.xdg);
  });

  /** The real kind, with only the script entry swapped for the loopback one. */
  function start(kind: string, opts: DispatchOpts) {
    const dir = freshDir();
    mkdirSync(join(dir, "config", "sdd"), { recursive: true });
    writeFileSync(join(dir, "config", "sdd", ".env"), `XAI_API_KEY=${KEY}\n`, { mode: 0o600 });
    delete process.env.XAI_API_KEY;
    process.env.XDG_CONFIG_HOME = join(dir, "config");
    seen = [];
    const unit = unitOf(kind);
    const budgetPath = join(dir, "budget.json");
    writeFileSync(budgetPath, JSON.stringify({ grok: { dailyUsd: 5, monthlyUsd: 20 } }));
    const ledger = join(dir, "ledger.jsonl");
    const store = new JobStore(guardedStoreOptions({ ledgerPath: ledger, budgetPath }, { logDir: join(dir, "logs") }));
    const id = store.dispatch({ ...unit, buildArgs: (p, o) => redirect(unit.buildArgs(p, o)) }, "a cat", { cwd: dir, ...opts });
    return { store, id, dir, ledger };
  }

  test("image: the key comes from the sdd .env; the ledger has the real cost and none of xAI's error text", async () => {
    const secret = "model=leaked HTTP 400";
    const cases = [
      { answer: picture(JPEG), state: "done", usage: { costUsd: 0.04, costIsEstimate: false }, stored: "quality auto" },
      {
        answer: (() => Response.json({ error: secret }, { status: 400 })) satisfies Handler, state: "failed",
        usage: { costUsd: 0.25, unknownCalls: 1, costIsEstimate: true }, stored: "grok: failed",
      },
    ] as const;
    for (const { answer, state, usage, stored } of cases) {
      handler = answer;
      const { store, id, ledger } = start("image", { outputPath: "out.jpg" });
      await store.wait([id], 10_000);
      const job = store.get(id);
      expect(job?.state).toBe(state);
      if (state === "failed") expect(job?.result?.summary).toContain(secret);
      expect(seen.map((s) => s.auth)).toEqual([`Bearer ${KEY}`]);
      expect(readLedger({ path: ledger })).toMatchObject([{ adapter: "grok", kind: "image", usage, summary: expect.stringContaining(stored) }]);
      expect(readFileSync(ledger, "utf8")).not.toContain("leaked");
      expect(readFileSync(job?.logPath ?? "", "utf8")).not.toContain(KEY);
    }
  });
});
