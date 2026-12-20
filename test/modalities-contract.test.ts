/**
 * Input-modality contract: `AdapterModalities` threaded through discovery
 * (validated, defensively cloned) and `resolveMediaPaths` — the barricade for
 * `opts.images` / `opts.audio` / `opts.video` path lists.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { discoverAdapters } from "../src/adapters/discover.ts";
import type { Adapter, FlatAdapterModule, MultiAdapterModule } from "../src/adapters/types.ts";
import { resolveContainedPath, resolveMediaPaths } from "../src/lib/path-barricade.ts";
import type { AdapterModalities, DispatchOpts } from "../src/types.ts";

const tmpDirs: string[] = [];
function freshDir(prefix = "sdd-modalities-"): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function captureStderr<T>(fn: () => T): { value: T; lines: string[] } {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
  };
  try {
    return { value: fn(), lines };
  } finally {
    console.error = original;
  }
}

const FLAT_BODY = `
export function buildArgs(prompt) { return ["exec", prompt]; }
export function injectContract(prompt) { return prompt + "\\nVERDICT:"; }
export function parseResult(stdout, stderr, exitCode) {
  return { status: exitCode === 0 ? "done" : "failed", summary: stdout, artifacts: [], raw: stdout };
}
`;

function discoverOne(modalitiesSrc: string | undefined, extra = ""): { adapters: Adapter[]; lines: string[] } {
  const dir = freshDir("sdd-modalities-adapters-");
  const decl = modalitiesSrc === undefined ? "" : `export const modalities = ${modalitiesSrc};\n`;
  writeFileSync(join(dir, "fixture.ts"), `export const name = "fixture";\n${decl}${extra}${FLAT_BODY}`, "utf8");
  const { value, lines } = captureStderr(() => discoverAdapters(dir));
  return { adapters: value, lines };
}

// ---------------------------------------------------------------- types

test("types: modalities and media path opts are optional and type-check on every port shape", () => {
  const m: AdapterModalities = { image: true, pdf: false };
  const opts: DispatchOpts = { cwd: "/tmp", images: ["a.png"], audio: ["b.mp3"], video: ["c.mp4"] };
  const bare: DispatchOpts = {};
  const flat: Pick<FlatAdapterModule, "modalities"> = { modalities: m };
  const multi: Pick<MultiAdapterModule, "modalities"> = {};
  const adapter: Pick<Adapter, "modalities"> = { modalities: { video: true } };
  expect(opts.images).toEqual(["a.png"]);
  expect(bare.images).toBeUndefined();
  expect(flat.modalities?.image).toBe(true);
  expect(multi.modalities).toBeUndefined();
  expect(adapter.modalities?.video).toBe(true);
});

// ---------------------------------------------------------------- discovery

test("discover: adapter without modalities still loads with modalities undefined", () => {
  const { adapters, lines } = discoverOne(undefined);
  expect(lines).toEqual([]);
  expect(adapters).toHaveLength(1);
  expect(adapters[0]?.modalities).toBeUndefined();
});

test("discover: boolean flags are threaded through", () => {
  const { adapters, lines } = discoverOne(`{ image: true, pdf: false, audio: true, video: false }`);
  expect(lines).toEqual([]);
  expect(adapters[0]?.modalities).toEqual({ image: true, pdf: false, audio: true, video: false });
});

test("discover: empty modalities object is valid and yields {}", () => {
  const { adapters } = discoverOne(`{}`);
  expect(adapters[0]?.modalities).toEqual({});
});

test("discover: modalities is a defensive shallow clone that drops unknown keys", () => {
  const { adapters } = discoverOne(
    `{ image: true, extra: "nope" }`,
    `export function mutate() { modalities.image = false; modalities.video = true; }\n`,
  );
  const reported = adapters[0]?.modalities;
  expect(reported).toEqual({ image: true });
  expect(Object.keys(reported ?? {})).toEqual(["image"]);
  const dir = tmpDirs[tmpDirs.length - 1];
  if (dir === undefined) throw new Error("no fixture dir");
  const mod = require(join(dir, "fixture.ts")) as { modalities: object; mutate: () => void };
  expect(reported).not.toBe(mod.modalities);
  mod.mutate();
  expect(reported).toEqual({ image: true });
});

test("discover: multi-capability module threads modalities too", () => {
  const dir = freshDir("sdd-modalities-adapters-");
  writeFileSync(
    join(dir, "multi.ts"),
    `export const name = "multi";
export const modalities = { image: true, video: true };
export const capabilities = {
  default: {
    buildArgs(p) { return ["x", p]; },
    injectContract(p) { return p; },
    parseResult(o) { return { status: "done", summary: o, artifacts: [], raw: o }; },
  },
};
`,
    "utf8",
  );
  const { value, lines } = captureStderr(() => discoverAdapters(dir));
  expect(lines).toEqual([]);
  expect(value[0]?.modalities).toEqual({ image: true, video: true });
});

for (const [label, src] of [
  ["non-object (string)", `"image"`],
  ["null", `null`],
  ["array", `["image"]`],
  ["non-boolean flag", `{ image: "yes" }`],
  ["numeric flag", `{ audio: 1 }`],
] as const) {
  test(`discover: malformed modalities (${label}) skips the file with a warning`, () => {
    const { adapters, lines } = discoverOne(src);
    expect(adapters).toEqual([]);
    expect(lines.some((l) => l.includes("fixture.ts") && l.includes("modalities"))).toBe(true);
  });
}

// ---------------------------------------------------------------- resolveMediaPaths

test("resolveMediaPaths: undefined → undefined", () => {
  expect(resolveMediaPaths("a", undefined, "/tmp", "images")).toBeUndefined();
});

test("resolveMediaPaths: empty array → []", () => {
  expect(resolveMediaPaths("a", [], "/tmp", "images")).toEqual([]);
});

for (const [label, raw] of [
  ["string", "a.png"],
  ["null", null],
  ["object", { 0: "a.png" }],
  ["number", 3],
] as const) {
  test(`resolveMediaPaths: non-array (${label}) throws naming the key`, () => {
    expect(() => resolveMediaPaths("agy", raw, "/tmp", "images")).toThrow(TypeError);
    expect(() => resolveMediaPaths("agy", raw, "/tmp", "images")).toThrow(/agy: opts\.images must be an array/);
  });
}

test("resolveMediaPaths: relative paths resolve against cwd, order preserved", () => {
  const cwd = freshDir();
  mkdirSync(join(cwd, "media"));
  writeFileSync(join(cwd, "media", "a.png"), "x");
  expect(resolveMediaPaths("agy", ["media/a.png", "./b.png", "c.png"], cwd, "images")).toEqual([
    join(cwd, "media", "a.png"),
    join(cwd, "b.png"),
    join(cwd, "c.png"),
  ]);
});

test("resolveMediaPaths: relative '..' that stays inside cwd is allowed", () => {
  const cwd = freshDir();
  expect(resolveMediaPaths("agy", ["sub/../a.png"], cwd, "images")).toEqual([join(cwd, "a.png")]);
});

test("resolveMediaPaths: absolute paths outside cwd are allowed", () => {
  const cwd = freshDir();
  const other = freshDir();
  const abs = join(other, "clip.mp4");
  expect(resolveMediaPaths("whisper", [abs], cwd, "video")).toEqual([abs]);
});

test("resolveMediaPaths: matches resolveContainedPath item-for-item", () => {
  const cwd = freshDir();
  const items = ["a.wav", join(cwd, "b.wav")];
  expect(resolveMediaPaths("x", items, cwd, "audio")).toEqual(
    items.map((p, i) => resolveContainedPath("x", p, cwd, `opts.audio[${i}]`)),
  );
});

for (const [label, item, pattern] of [
  ["empty string", "", /opts\.images\[1\] must be a non-empty string/],
  ["number item", 7, /opts\.images\[1\] must be a non-empty string/],
  ["null item", null, /opts\.images\[1\] must be a non-empty string/],
  ["leading dash", "-rf", /opts\.images\[1\] must not start with '-'/],
  ["leading double dash", "--output=/etc/x", /opts\.images\[1\] must not start with '-'/],
  ["NUL control char", "a\u0000.png", /opts\.images\[1\] must not contain control characters/],
  ["newline control char", "a\n.png", /opts\.images\[1\] must not contain control characters/],
  ["DEL control char", "a\u007f.png", /opts\.images\[1\] must not contain control characters/],
  ["../ escape", "../outside.png", /opts\.images\[1\] escapes the job cwd/],
  ["nested ../ escape", "sub/../../outside.png", /opts\.images\[1\] escapes the job cwd/],
  ["bare ..", "..", /opts\.images\[1\] escapes the job cwd/],
] as const) {
  test(`resolveMediaPaths: rejects ${label} and names the index`, () => {
    const cwd = freshDir();
    expect(() => resolveMediaPaths("agy", ["ok.png", item], cwd, "images")).toThrow(TypeError);
    expect(() => resolveMediaPaths("agy", ["ok.png", item], cwd, "images")).toThrow(pattern);
  });
}

test("resolveMediaPaths: sparse array hole is rejected, not skipped", () => {
  const cwd = freshDir();
  const sparse: unknown[] = ["ok.png"];
  sparse[2] = "also-ok.png";
  expect(() => resolveMediaPaths("agy", sparse, cwd, "images")).toThrow(/opts\.images\[1\] must be a non-empty string/);
});

test("resolveMediaPaths: symlink inside cwd escaping it is rejected", () => {
  const cwd = freshDir();
  const outside = freshDir();
  writeFileSync(join(outside, "secret.png"), "x");
  symlinkSync(outside, join(cwd, "link"));
  expect(() => resolveMediaPaths("agy", ["link/secret.png"], cwd, "images")).toThrow(/escapes the job cwd/);
});

test("resolveMediaPaths: absolute path with '..' segments is rejected", () => {
  expect(() => resolveMediaPaths("agy", ["/tmp/../etc/passwd"], undefined, "images")).toThrow(/'\.\.' segments/);
});

test("resolveMediaPaths: absolute path into a credential dir is rejected", () => {
  expect(() => resolveMediaPaths("agy", [join(homedir(), ".ssh", "id_rsa")], undefined, "images")).toThrow(
    /protected credential directory/,
  );
});

test("resolveMediaPaths: undefined cwd falls back to process.cwd()", () => {
  expect(resolveMediaPaths("agy", ["a.png"], undefined, "images")).toEqual([join(process.cwd(), "a.png")]);
});

test("resolveMediaPaths: uses the caller's key in labels", () => {
  const cwd = freshDir();
  expect(() => resolveMediaPaths("whisper", ["-x"], cwd, "audio")).toThrow(/whisper: opts\.audio\[0\]/);
  expect(() => resolveMediaPaths("ffmpeg", ["-x"], cwd, "video")).toThrow(/ffmpeg: opts\.video\[0\]/);
});
