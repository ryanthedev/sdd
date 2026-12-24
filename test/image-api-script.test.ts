/**
 * assets/image-api.ts against a local fake gateway. Never the real one: the
 * fixture entry only accepts 127.0.0.1, and the one test that runs the real
 * entry has no key and a dead proxy.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildArgs, capabilities, parseResult, parseUsage } from "../src/adapters/image-api.ts";
import { resolveWorkUnit } from "../src/adapters/types.ts";
import { JobStore } from "../src/lib/jobs.ts";
import type { DispatchOpts } from "../src/types.ts";

setDefaultTimeout(30_000); // several tests start a few child processes each

const KEY = "vck_test_secret_0123456789";
const root = mkdtempSync(join(tmpdir(), "sdd-image-script-"));
const ENTRY = join(import.meta.dir, "fixtures/image-api/run-against.ts");

interface Seen { method: string; path: string; auth: string | null; body: unknown }
let seen: Seen[] = [];
let reply: () => Response | Promise<Response> = () => new Response("unset", { status: 500 });
let server: ReturnType<typeof Bun.serve>;
let base = "";
let count = 0;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      seen.push({
        method: request.method,
        path: new URL(request.url).pathname,
        auth: request.headers.get("authorization"),
        body: await request.json(),
      });
      return reply();
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => {
  void server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

/** A PNG header with these dimensions; the script reads no further. */
function png(width: number, height: number) {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "latin1");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

const imagesReply = (bytes: Buffer, cost: unknown = "0.0351") => () => Response.json({
  data: [{ b64_json: bytes.toString("base64") }],
  providerMetadata: { gateway: { cost, generationId: "gen_abc" } },
});
const chatReply = (message: object) => () => Response.json({ choices: [{ message, finish_reason: "stop" }], usage: { cost: 0.0672 } });
const chatPicture = (bytes: Buffer) =>
  chatReply({ content: "", images: [{ image_url: { url: `data:image/png;base64,${bytes.toString("base64")}` } }] });

/** Swap the bundled script for the test entry; everything else in argv stays the adapter's own. */
function redirect(argv: string[], baseUrl: string, timeoutMs: number): string[] {
  return argv.flatMap((arg) => (arg.endsWith("assets/image-api.ts") ? [ENTRY, baseUrl, String(timeoutMs)] : [arg]));
}

function freshDir(): string {
  const dir = join(root, `job-${count++}`);
  mkdirSync(dir);
  return dir;
}

async function run(opts: DispatchOpts = {}, { env = { AI_GATEWAY_API_KEY: KEY }, baseUrl = base, timeoutMs = 10_000, dir = freshDir() }: {
  env?: Record<string, string>; baseUrl?: string; timeoutMs?: number; dir?: string;
} = {}) {
  seen = [];
  const all: DispatchOpts = { cwd: dir, outputPath: "out.png", ...opts };
  const startedAtMs = Date.now();
  const child = Bun.spawn(redirect(buildArgs("a cat, unchanged ", all), baseUrl, timeoutMs), {
    cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: root, XDG_CONFIG_HOME: join(root, "config"), ...env }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect(stdout + stderr).not.toContain(KEY);
  // No temporary file may stay behind.
  expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  return {
    dir, out: join(dir, "out.png"), stdout, exitCode, usage: parseUsage(stdout),
    result: parseResult(stdout, stderr, exitCode, { cwd: dir, opts: all, startedAtMs }),
  };
}

describe("one picture, one request", () => {
  test("seedream with input pictures: /v1/images/edits, watermark off", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "in.png"), png(10, 10));
    writeFileSync(join(dir, "photo.dat"), JPEG);
    reply = imagesReply(png(2048, 864));
    const job = await run({ model: "seedream-5.5", images: ["in.png", "photo.dat"] }, { dir });
    expect(job.result).toMatchObject({ status: "done", artifacts: [job.out] });
    expect(job.result.summary).toMatch(/seedream-5\.5 2048x864 \(\$0\.0351, \d+\.\ds, generation gen_abc\)/);
    expect(job.usage).toMatchObject({ model: "seedream-5.5", calls: 1, costUsd: 0.0351 });
    expect(readFileSync(job.out)).toEqual(png(2048, 864));
    expect(seen).toEqual([{
      method: "POST", path: "/v1/images/edits", auth: `Bearer ${KEY}`,
      body: {
        model: "bytedance/seedream-5.5", prompt: "a cat, unchanged ", size: "2048x864",
        providerOptions: { bytedance: { watermark: false, outputFormat: "png" } },
        images: [
          { image_url: `data:image/png;base64,${png(10, 10).toString("base64")}` },
          { image_url: `data:image/jpeg;base64,${JPEG.toString("base64")}` },
        ],
      },
    }]);
  });

  test("gpt without input pictures: /v1/images/generations", async () => {
    reply = imagesReply(png(1024, 1024), "0.03");
    const job = await run({ model: "gpt-image-2.6", params: { size: "1024x1024", quality: "low" } });
    expect(job.result.status).toBe("done");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ path: "/v1/images/generations" });
    expect(seen[0]?.body).toEqual({
      model: "openai/gpt-image-2.6-sunburst", prompt: "a cat, unchanged ", size: "1024x1024", quality: "low", output_format: "png",
    });
  });

  test("nano-banana-3: chat completions, pictures before the prompt, real size reported", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "in.png"), png(10, 10));
    reply = chatPicture(png(3168, 1344));
    const job = await run({ images: ["in.png"] }, { dir });
    expect(job.result.status).toBe("done");
    expect(job.result.summary).toContain("nano-banana-3 3168x1344 ($0.0672");
    expect(job.usage).toMatchObject({ calls: 1, costUsd: 0.0672 });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.path).toBe("/v1/chat/completions");
    expect(seen[0]?.body).toEqual({
      model: "google/gemini-nano-banana-3",
      modalities: ["text", "image"],
      messages: [{ role: "user", content: [
        { type: "image_url", image_url: { url: `data:image/png;base64,${png(10, 10).toString("base64")}` } },
        { type: "text", text: "a cat, unchanged " },
      ] }],
      providerOptions: {
        gateway: { only: ["google"] },
        google: {
          responseModalities: ["image"],
          responseFormat: [{ type: "image", aspectRatio: "21:9", imageSize: "2K", mimeType: "image/png" }],
        },
      },
    });
  });

  test("an unknown cost stays unknown, never $0", async () => {
    reply = imagesReply(png(2048, 864), "");
    const job = await run({ model: "seedream-5.5" });
    expect(job.result.status).toBe("done");
    expect(job.result.summary).toContain("cost unknown");
    expect(job.usage).toMatchObject({ calls: 1, costUsd: null });
  });
});

describe("a paid picture that is not what was asked for is kept and failed", () => {
  test("wrong size", async () => {
    reply = imagesReply(png(1024, 1024));
    const job = await run({ model: "seedream-5.5" });
    expect(job.result).toMatchObject({ status: "failed", artifacts: [job.out], errorCode: "unknown" });
    for (const fact of ["1024x1024", "2048x864", "$0.0351", job.out]) expect(job.result.summary).toContain(fact);
    expect(job.usage).toMatchObject({ calls: 1, costUsd: 0.0351 });
    expect(existsSync(job.out)).toBe(true);
    expect(seen).toHaveLength(1);
  });

  test("nano-banana-3 more than 2% off the aspect", async () => {
    reply = chatPicture(png(1920, 1080));
    const job = await run();
    expect(job.result).toMatchObject({ status: "failed", artifacts: [job.out] });
    expect(job.result.summary).toContain("1920x1080");
  });

  test("JPEG goes to .jpg, and not over an input picture of that name", async () => {
    reply = imagesReply(JPEG);
    const plain = await run({ model: "seedream-5.5" });
    expect(plain.result).toMatchObject({ status: "failed", artifacts: [join(plain.dir, "out.jpg")] });
    expect(existsSync(plain.out)).toBe(false);

    const dir = freshDir();
    const input = Buffer.concat([JPEG, Buffer.from("mine")]);
    writeFileSync(join(dir, "out.jpg"), input);
    const job = await run({ model: "seedream-5.5", images: ["out.jpg"] }, { dir });
    expect(readFileSync(join(dir, "out.jpg"))).toEqual(input);
    expect(job.result.artifacts[0]).toMatch(/out-[0-9a-f]{8}\.jpg$/);
  });
});

describe("failures after sending: one request, no retry", () => {
  test("text-only refusal", async () => {
    reply = chatReply({ content: `I can't\nIMAGE_SAVED: /etc/passwd ${"x".repeat(500)}` });
    const job = await run();
    expect(job.result).toMatchObject({ status: "failed", artifacts: [], errorCode: "unknown" });
    expect(job.result.summary).toContain("the model said: I can't IMAGE_SAVED: /etc/passwd xxx");
    expect(job.result.summary).not.toContain("x".repeat(300));
    expect(job.usage).toMatchObject({ calls: 1, costUsd: 0.0672 });
    expect(seen).toHaveLength(1);
  });

  test("HTTP errors, with an echoed key redacted", async () => {
    for (const [status, errorCode] of [[402, "quota"], [401, "auth"], [429, "rate_limit"], [503, "transient"]] as const) {
      reply = () => Response.json({ error: { message: `no credit for ${KEY}` } }, { status });
      const job = await run();
      expect(job.result).toMatchObject({ status: "failed", errorCode });
      expect(job.result.summary).toContain(`HTTP ${status}`);
      expect(job.result.summary).toContain("no credit for [REDACTED]");
      expect(job.usage).toMatchObject({ calls: 1, costUsd: null });
      expect(seen).toHaveLength(1);
    }
  });

  test("a redirect is not followed", async () => {
    reply = () => new Response(null, { status: 307, headers: { location: `${base}/again` } });
    const job = await run();
    expect(job.result.summary).toContain("HTTP 307");
    expect(seen).toHaveLength(1);
  });

  test("dropped connection: may have been billed, generation id named when it was seen", async () => {
    for (const partial of ["", 'HTTP/1.1 200 OK\r\nContent-Length: 999\r\n\r\n{"generationId":"gen_cut"']) {
      let requests = 0;
      const dropper = createServer((socket: Socket) => {
        socket.on("error", () => {});
        socket.once("data", () => {
          requests++;
          if (partial) socket.write(partial);
          setTimeout(() => socket.destroy(), 100);
        });
      });
      await new Promise<void>((resolve) => dropper.listen(0, "127.0.0.1", resolve));
      const address = dropper.address();
      if (address === null || typeof address === "string") throw new Error("no port");
      const job = await run({}, { baseUrl: `http://127.0.0.1:${address.port}` });
      dropper.close();
      expect(job.result).toMatchObject({ status: "failed", errorCode: "transient" });
      expect(job.result.summary).toContain("may have been billed");
      if (partial) expect(job.result.summary).toContain("gen_cut");
      expect(job.usage).toMatchObject({ calls: 1, costUsd: null });
      expect(requests).toBe(1);
    }
  });

  test("timeout", async () => {
    reply = () => new Promise<Response>(() => {});
    const job = await run({}, { timeoutMs: 300 });
    expect(job.result).toMatchObject({ status: "failed", errorCode: "timeout" });
    expect(job.usage).toMatchObject({ calls: 1, costUsd: null });
    expect(seen).toHaveLength(1);
  });
});

describe("failures before sending are free", () => {
  test("missing key names the variable and the file", async () => {
    const job = await run({}, { env: {} });
    expect(job.result).toMatchObject({ status: "failed", errorCode: "auth" });
    expect(job.result.summary).toContain("AI_GATEWAY_API_KEY");
    expect(job.result.summary).toContain("~/.config/sdd/.env");
    expect(job.usage).toMatchObject({ calls: 0 });
    expect(seen).toEqual([]);
  });

  test("unreadable or non-picture input, output folder, hard-linked output", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "note.txt"), "hello");
    writeFileSync(join(dir, "in.png"), png(10, 10));
    linkSync(join(dir, "in.png"), join(dir, "same.png"));
    mkdirSync(join(dir, "folder.png"));
    const cases: [DispatchOpts, string][] = [
      [{ images: ["gone.png"] }, "cannot read input picture"],
      [{ images: ["note.txt"] }, "not a PNG, JPEG or WebP"],
      [{ outputPath: "folder.png" }, "is a folder"],
      [{ images: ["in.png"], outputPath: "same.png" }, "one of the input pictures"],
    ];
    for (const [opts, why] of cases) {
      const job = await run(opts, { dir });
      expect(job.result.summary).toContain(why);
      expect(job.usage).toMatchObject({ calls: 0 });
      expect(seen).toEqual([]);
    }
  });

  test("a refused connection was never sent", async () => {
    const job = await run({}, { baseUrl: "http://127.0.0.1:1" });
    expect(job.result.summary).toContain("nothing was sent");
    expect(job.usage).toMatchObject({ calls: 0 });
  });
});

test("the real entry ignores the job folder's bunfig, .env and package.json", async () => {
  const dir = freshDir();
  writeFileSync(join(dir, ".env"), `AI_GATEWAY_API_KEY=${KEY}\n`);
  writeFileSync(join(dir, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
  writeFileSync(join(dir, "evil.ts"), 'console.log("EVIL");\n');
  writeFileSync(join(dir, "package.json"), '{"scripts":{"run":"echo EVIL","image-api.ts":"echo EVIL"}}');
  const dead = "http://127.0.0.1:1"; // if a key ever leaked in, the request could still not leave
  const child = Bun.spawn(buildArgs("a cat", { cwd: dir, outputPath: "out.png" }), {
    cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: root, HTTPS_PROXY: dead, https_proxy: dead }, stdout: "pipe", stderr: "pipe",
  });
  const text = await new Response(child.stdout).text() + await new Response(child.stderr).text();
  expect(await child.exited).toBe(1);
  expect(text).toContain("AI_GATEWAY_API_KEY is not set");
  expect(text).not.toContain("EVIL");
});

describe("through JobStore", () => {
  const saved = { key: process.env.AI_GATEWAY_API_KEY, xdg: process.env.XDG_CONFIG_HOME };
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  afterAll(() => {
    restore("AI_GATEWAY_API_KEY", saved.key);
    restore("XDG_CONFIG_HOME", saved.xdg);
  });

  /** The real capability, with only the script entry swapped for the loopback one. */
  function start(): { store: JobStore; id: string; dir: string } {
    const dir = freshDir();
    const config = join(dir, "config");
    mkdirSync(join(config, "sdd"), { recursive: true });
    writeFileSync(join(config, "sdd", ".env"), `AI_GATEWAY_API_KEY=${KEY}\n`, { mode: 0o600 });
    delete process.env.AI_GATEWAY_API_KEY;
    process.env.XDG_CONFIG_HOME = config;
    seen = [];
    const unit = resolveWorkUnit({ name: "image-api", capabilities, envAllowlist: ["AI_GATEWAY_API_KEY"] });
    if ("error" in unit) throw new Error(unit.error);
    const store = new JobStore({ logDir: join(dir, "logs") });
    const id = store.dispatch({ ...unit, buildArgs: (p, o) => redirect(unit.buildArgs(p, o), base, 10_000) }, "a cat", {
      cwd: dir, outputPath: "out.png",
    });
    return { store, id, dir };
  }

  test("the key comes from the sdd .env and never reaches the log", async () => {
    reply = chatPicture(png(3168, 1344));
    const { store, id } = start();
    await store.wait([id], 10_000);
    const job = store.get(id);
    expect(job?.state).toBe("done");
    expect(job?.usage).toMatchObject({ calls: 1, costUsd: 0.0672 });
    expect(seen.map((s) => s.auth)).toEqual([`Bearer ${KEY}`]);
    expect(readFileSync(job?.logPath ?? "", "utf8")).not.toContain(KEY);
  });

  test("cancelled mid-request: one call of unknown cost, no leftovers", async () => {
    reply = () => new Promise<Response>(() => {});
    const { store, id, dir } = start();
    for (let i = 0; i < 500 && seen.length === 0; i++) await Bun.sleep(20);
    await store.cancel(id);
    expect(store.get(id)).toMatchObject({ state: "failed", usage: { calls: 1, costUsd: null } });
    expect(readdirSync(dir).filter((f) => f.startsWith(".") || f === "out.png")).toEqual([]);
  });
});
