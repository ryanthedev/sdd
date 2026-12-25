/**
 * assets/grok-media.ts against a local fake xAI. Never the real one: the fixture
 * entry only accepts 127.0.0.1, and the one test that runs the real entry has no
 * key and a dead proxy.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { XAI } from "../assets/grok-media.ts";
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
  const target: Overrides = { baseUrl: base, timeoutMs: 10_000, maxReplyBytes: 1_000_000, pollMs: 20, clipProtocol: "http:", ...overrides };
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

async function run(kind: "image" | "video", opts: DispatchOpts = {}, { env = { XAI_API_KEY: KEY }, dir = freshDir(), ...overrides }: {
  env?: Record<string, string>; dir?: string;
} & Partial<Overrides> = {}) {
  seen = [];
  const unit = unitOf(kind);
  const all: DispatchOpts = { cwd: dir, outputPath: kind === "image" ? "out.jpg" : "out.mp4", ...opts };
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

const ID = "a1b2-req_7";
const LATER = `GET https://api.x.ai/v1/videos/${ID}`;

const box = (type: string, body: Buffer) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};
/** An MP4 of this length as far as any reader of its headers can tell. */
function mp4(seconds: number, version = 0) {
  const mvhd = Buffer.alloc(100);
  mvhd[0] = version;
  mvhd.writeUInt32BE(1000, version === 1 ? 20 : 12);
  if (version === 1) mvhd.writeBigUInt64BE(BigInt(seconds * 1000), 24);
  else mvhd.writeUInt32BE(seconds * 1000, 16);
  return Buffer.concat([box("ftyp", Buffer.from("isom\0\0\0\0")), box("free", Buffer.alloc(4)), box("moov", box("mvhd", mvhd))]);
}
const CLIP = mp4(6);
const pending = () => Response.json({ status: "pending", progress: 40 }, { status: 202 });
const finished = (video: object = {}, ticks = 900_000_000) => () => Response.json({
  status: "done", video: { url: `${base}/clip.mp4`, duration: 6, respect_moderation: true, ...video },
  model: "grok-imagine-video-1.5", usage: { cost_in_usd_ticks: ticks }, progress: 100,
});
/** xAI for one clip: the states in order (the last one repeats), then the file. */
function xai(states: (() => Response | Promise<Response>)[] = [pending, finished()], file: () => Response = () => new Response(CLIP)): Handler {
  let next = 0;
  return ({ method, path }) => {
    if (method === "POST") return Response.json({ request_id: ID });
    if (path === "/clip.mp4") return file();
    const state = states[Math.min(next++, states.length - 1)];
    return state ? state() : new Response("unset", { status: 500 });
  };
}

describe("video", () => {
  test("text: one POST, polled until done, downloaded without the key", async () => {
    handler = xai([pending, pending, finished()]);
    const job = await run("video", { params: { aspect_ratio: "21:9" } });
    expect(job.result).toMatchObject({ status: "done", artifacts: [job.out] });
    expect(job.result.summary).toMatch(
      /^grok: grok-imagine-video-1\.5 text, 6s, 720p \(\$0\.09, \d+\.\ds, request a1b2-req_7\) saved to .*out\.mp4$/,
    );
    expect(job.usage).toMatchObject({ model: "grok-imagine-video-1.5", calls: 1, costUsd: 0.09, costIsEstimate: false });
    expect(readFileSync(job.out)).toEqual(CLIP);
    expect(readdirSync(job.dir)).toEqual(["out.mp4"]);
    const auth = `Bearer ${KEY}`;
    const poll = { method: "GET", path: `/v1/videos/${ID}`, auth, body: undefined };
    expect(seen).toEqual([
      {
        method: "POST", path: "/v1/videos/generations", auth,
        body: { model: "grok-imagine-video-1.5", prompt: PROMPT, duration: 6, resolution: "720p", aspect_ratio: "21:9" },
      },
      poll, poll, poll,
      { method: "GET", path: "/clip.mp4", auth: null, body: undefined },
    ]);
  });

  test("every other mode sends its own request", async () => {
    const short = mp4(4, 1);
    const files = { "a.png": PNG, "b.jpg": JPEG, "clip.dat": short };
    const png = { url: dataUri("image/png", PNG) };
    const jpg = { url: dataUri("image/jpeg", JPEG) };
    const video = { url: dataUri("video/mp4", short) };
    const made = { model: "grok-imagine-video-1.5", prompt: PROMPT, duration: 6, resolution: "720p" };
    const classic = { model: "grok-imagine-video", prompt: PROMPT };
    const cases: [DispatchOpts, string, object][] = [
      [{ images: ["a.png"], params: { duration: 15, resolution: "1080p" } }, "generations", { ...made, duration: 15, resolution: "1080p", image: png }],
      [{ images: ["a.png", "b.jpg"], params: { mode: "frames" } }, "generations", { ...made, image: png, last_frame: jpg }],
      [{ images: ["a.png", "a.png"], params: { mode: "frames" } }, "generations", { ...made, image: png, last_frame: png }],
      [
        { images: ["a.png", "b.jpg"], params: { mode: "reference", voices: ["eve", "rex"], aspect_ratio: "9:16" } }, "generations",
        { ...made, aspect_ratio: "9:16", reference_images: [png, jpg], reference_audios: [{ voice_id: "eve" }, { voice_id: "rex" }] },
      ],
      [{ images: ["a.png"], params: { mode: "reference" } }, "generations", { ...made, reference_images: [png] }],
      [{ video: ["clip.dat"], params: { mode: "edit" } }, "edits", { ...classic, video }],
      [{ video: ["clip.dat"], params: { mode: "extend", duration: 3 } }, "extensions", { ...classic, duration: 3, video }],
    ];
    for (const [opts, path, body] of cases) {
      handler = xai();
      const job = await run("video", opts, { dir: freshDir(files) });
      expect(job.result.status).toBe("done");
      expect(posts()).toMatchObject([{ path: `/v1/videos/${path}` }]);
      expect(posts()[0]?.body).toEqual(body);
    }
  });

  test("looking again survives 429 and 5xx; so does the download; the POST is never repeated", async () => {
    let downloads = 0;
    handler = xai(
      [() => new Response("slow down", { status: 429 }), () => new Response("", { status: 503 }), pending, finished()],
      () => (++downloads < 3 ? new Response("", { status: 502 }) : new Response(CLIP)),
    );
    const job = await run("video");
    expect(job.result.status).toBe("done");
    expect(downloads).toBe(3);
    expect(readFileSync(job.out)).toEqual(CLIP);
    expect(posts()).toHaveLength(1);
  });

  test("a connection dropped while waiting is not the end of a paid clip", async () => {
    let requests = 0;
    const json = (value: object) => {
      const body = JSON.stringify(value);
      return `HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
    };
    const flaky = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => {
        requests++;
        if (requests === 2) socket.destroy(); // no answer at all
        else if (requests === 3) socket.end('HTTP/1.1 200 OK\r\nContent-Length: 999\r\n\r\n{"status":'); // cut off
        else socket.end(requests === 1 ? json({ request_id: ID }) : json({ status: "done", video: { url: `${base}/clip.mp4`, duration: 6 } }));
      });
    });
    await new Promise<void>((resolve) => flaky.listen(0, "127.0.0.1", resolve));
    const address = flaky.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    handler = xai();
    const job = await run("video", {}, { baseUrl: `http://127.0.0.1:${address.port}` });
    flaky.close();
    expect(job.result.status).toBe("done");
    expect(requests).toBe(4);
  });

  test("failures after sending name the request and the cost when xAI reports one", async () => {
    const failed = () => Response.json({ status: "failed", error: { code: "invalid_argument", message: `bad ${KEY}` } });
    const cases: [Handler, string, string, number | null][] = [
      [xai([failed]), "unknown", 'status "failed": invalid_argument: bad [REDACTED]', null],
      [xai([() => Response.json({ status: "expired" })]), "unknown", 'status "expired"', null],
      [xai([() => Response.json({})]), "unknown", "status missing", null],
      [xai([() => Response.json({ error: "gone" }, { status: 404 })]), "unknown", "HTTP 404", null],
      [xai([finished({ url: "", respect_moderation: false })]), "unknown", "moderation blocked the clip", 0.09],
      [xai([finished({ url: undefined })]), "unknown", "no link to the clip", 0.09],
      [xai([finished({ url: "https://127.0.0.1/x.mp4" })]), "transient", "its link is not an http:// address", 0.09],
      [xai([finished()], () => new Response("", { status: 404 })), "transient", "could not be downloaded: HTTP 404", 0.09],
      [xai([finished()], () => new Response(null, { status: 302, headers: { location: `${base}/x` } })), "transient", "HTTP 302", 0.09],
      [xai([finished()], () => new Response(Buffer.alloc(5000))), "transient", "larger than 4000 bytes", 0.09],
    ];
    for (const [answer, errorCode, why, costUsd] of cases) {
      handler = answer;
      const job = await run("video", {}, { maxClipBytes: 4000 });
      expect([why, job.result]).toMatchObject([why, { status: "failed", errorCode, artifacts: [] }]);
      for (const fact of [why, ID]) expect(job.result.summary).toContain(fact);
      if (errorCode === "transient") expect(job.result.summary).toContain(LATER);
      expect(job.usage).toMatchObject({ calls: 1, costUsd });
      expect(readdirSync(job.dir)).toEqual([]);
      expect(posts()).toHaveLength(1);
    }
  });

  test("the real target only downloads over https", () => {
    expect(XAI).toMatchObject({ baseUrl: "https://api.x.ai", clipProtocol: "https:", timeoutMs: 900_000 });
  });

  test("a clip that never gets ready stops at the limit and says how to get it", async () => {
    handler = xai([pending, () => new Response("", { status: 503 })]);
    const job = await run("video", {}, { timeoutMs: 400 });
    expect(job.result).toMatchObject({ status: "failed", errorCode: "timeout" });
    for (const fact of ["not ready in time, last problem: HTTP 503", LATER, "cost unknown"]) expect(job.result.summary).toContain(fact);
    expect(job.usage).toMatchObject({ calls: 1, costUsd: null });
  });

  test("a download that is not an MP4 is kept under another name", async () => {
    handler = xai([finished()], () => new Response("<html>sorry</html>"));
    const job = await run("video");
    const kept = join(job.dir, "out.bin");
    expect(job.result).toMatchObject({ status: "failed", artifacts: [kept] });
    expect(job.result.summary).toContain("not an MP4");
    expect(existsSync(job.out)).toBe(false);
  });

  test("a refused or unusable POST reply: one request, may have been billed", async () => {
    for (const [answer, why] of [
      [() => Response.json({ error: "no" }, { status: 400 }), "HTTP 400"],
      [() => Response.json({}), "no usable request_id"],
      [() => Response.json({ request_id: "../../x" }), "no usable request_id"],
    ] as const) {
      handler = answer;
      const job = await run("video");
      expect(job.result.summary).toContain(why);
      expect(job.usage).toMatchObject({ calls: 1, costUsd: null });
      expect(seen).toHaveLength(1);
    }
  });

  test("an unusable source clip is refused before sending", async () => {
    const dir = freshDir({ "short.mp4": mp4(1), "long.mp4": mp4(9), "nine.mp4": mp4(16, 1), "note.mp4": "hello", "near.mp4": mp4(1.95) });
    const cases = [
      ["short.mp4", "extend", "1.0 s long, mode extend takes 2 to 15 s"], ["nine.mp4", "extend", "16.0 s long"],
      ["long.mp4", "edit", "mode edit takes up to 8.7 s"], ["note.mp4", "edit", "not an MP4"], ["gone.mp4", "edit", "cannot use input video"],
    ] as const;
    for (const [file, mode, why] of cases) {
      const job = await run("video", { video: [file], params: { mode } }, { dir });
      expect(job.result.summary).toContain(why);
      expect(job.usage).toMatchObject({ calls: 0 });
      expect(seen).toEqual([]);
    }
    handler = xai();
    expect((await run("video", { video: ["near.mp4"], params: { mode: "extend" } }, { dir })).result.status).toBe("done");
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

  test("video: a job that is cancelled or times out while waiting names the request it paid for", async () => {
    handler = xai([pending]);
    for (const end of ["cancel", "timeout"]) {
      const { store, id, dir, ledger } = start("video", { outputPath: "out.mp4", ...(end === "timeout" ? { timeoutMs: 1500 } : {}) });
      for (let i = 0; i < 500 && seen.length < 2; i++) await Bun.sleep(10);
      if (end === "cancel") await store.cancel(id);
      else await store.wait([id], 10_000);
      const job = store.get(id);
      expect(job).toMatchObject({ state: "failed", usage: { calls: 1, unknownCalls: 1, costUsd: 0.84, costIsEstimate: true } });
      expect(job?.result?.summary).toContain(`request ${ID}: the paid clip can be fetched later with ${LATER}`);
      expect(readLedger({ path: ledger })).toMatchObject([{ kind: "video", summary: "grok: failed (the reason is only in the job result)" }]);
      expect(readdirSync(dir).filter((f) => f.startsWith(".") || f === "out.mp4")).toEqual([]);
      expect(posts()).toHaveLength(1);
    }
  });
});
