/**
 * Shared path-traversal barricade for optional `--add-dir` and output/input
 * path arguments across adapters:
 *   - Non-string, empty, leading `-` (option injection), or control characters
 *     → throws `TypeError` before spawn.
 *   - Sensitive credential directories (`~/.ssh`, `~/.aws`, `~/.gnupg`,
 *     `~/.config/sdd`) → rejected even for absolute paths (after symlink
 *     resolution).
 *   - Relative path → resolved against `opts.cwd` (or `process.cwd()`);
 *     escaping via `..` OR via symlinks inside `cwd` throws `TypeError`.
 */
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DispatchOpts } from "../types.ts";

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const MAX_SYMLINK_HOPS = 16;

/**
 * Resolve symlinks on `target` — including dangling symlinks pointing to a
 * not-yet-existing file — so a symlink inside `cwd` targeting an outside path
 * cannot bypass containment. Walks existing ancestors when the leaf doesn't
 * exist yet, resolving any intermediate symlink components along the way.
 */
export function realpathOrNearest(target: string, hops = 0): string {
  if (hops > MAX_SYMLINK_HOPS) {
    throw new TypeError(`path-barricade: too many symlink hops resolving ${target}`);
  }
  const abs = resolve(target);
  try {
    return realpathSync(abs);
  } catch {
    // Check if `abs` itself is a dangling symlink (lstat succeeds while realpath fails).
    try {
      const lst = lstatSync(abs);
      if (lst.isSymbolicLink()) {
        const linkTarget = readlinkSync(abs);
        const resolvedLink = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(abs), linkTarget);
        return realpathOrNearest(resolvedLink, hops + 1);
      }
    } catch {
      // Truly does not exist yet — walk up to nearest existing ancestor.
    }

    const parts: string[] = [];
    let cur = abs;
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      parts.unshift(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      cur = parent;
      let lst: ReturnType<typeof lstatSync> | undefined;
      try {
        lst = lstatSync(cur);
      } catch {
        lst = undefined;
      }
      if (lst) {
        if (lst.isSymbolicLink()) {
          const linkTarget = readlinkSync(cur);
          const resolvedLink = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(cur), linkTarget);
          return realpathOrNearest(join(resolvedLink, ...parts), hops + 1);
        }
        if (existsSync(cur)) {
          try {
            return join(realpathSync(cur), ...parts);
          } catch {
            return abs;
          }
        }
      }
    }
  }
}

function sensitiveDirs(): string[] {
  const dirs: string[] = [];
  const home = homedir();
  if (home) {
    dirs.push(
      join(home, ".ssh"),
      join(home, ".aws"),
      join(home, ".gnupg"),
      join(home, ".config", "sdd"),
    );
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME;
  if (typeof xdgConfig === "string" && xdgConfig.length > 0) {
    dirs.push(join(xdgConfig, "sdd"));
  }
  return dirs.map((d) => realpathOrNearest(d));
}

/** Reject paths pointing into high-value credential directories. */
export function assertNotSensitivePath(adapterName: string, targetPath: string, label: string): void {
  const canon = realpathOrNearest(targetPath);
  for (const dir of sensitiveDirs()) {
    if (canon === dir || canon.startsWith(`${dir}${sep}`)) {
      throw new TypeError(
        `${adapterName}: ${label} targets a protected credential directory: ${targetPath}`,
      );
    }
  }
}

/**
 * Validate and resolve a path option (`addDir`, `outputPath`, etc.) with
 * option-injection, control-char, sensitive-dir, and symlink-aware `cwd`
 * containment checks.
 */
export function resolveContainedPath(
  adapterName: string,
  raw: unknown,
  cwd: string | undefined,
  label: string,
): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new TypeError(`${adapterName}: ${label} must be a non-empty string if provided, got: ${JSON.stringify(raw)}`);
  }
  if (raw.startsWith("-")) {
    throw new TypeError(`${adapterName}: ${label} must not start with '-' (option-injection risk), got: ${raw.slice(0, 80)}`);
  }
  if (hasControlChar(raw)) {
    throw new TypeError(`${adapterName}: ${label} must not contain control characters`);
  }
  if (isAbsolute(raw)) {
    if (raw.includes(`${sep}..${sep}`) || raw.endsWith(`${sep}..`)) {
      throw new TypeError(`${adapterName}: ${label} must not contain '..' segments in an absolute path: ${raw}`);
    }
    assertNotSensitivePath(adapterName, raw, label);
    return raw;
  }

  const base = typeof cwd === "string" && cwd.length > 0 ? resolve(cwd) : process.cwd();
  const resolved = resolve(base, raw);
  const realBase = realpathOrNearest(base);
  const realTarget = realpathOrNearest(resolved);
  const rel = relative(realBase, realTarget);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new TypeError(
      `${adapterName}: ${label} escapes the job cwd via '..' or symlink: ${raw} (resolved: ${realTarget}, cwd: ${realBase})`,
    );
  }
  assertNotSensitivePath(adapterName, realTarget, label);
  return resolved;
}

/**
 * Validate an optional list of input media paths (`opts.images`, `opts.audio`,
 * `opts.video`). Absent → undefined. Present → must be an array; every item is
 * run through `resolveContainedPath` (non-empty string, no leading `-`, no
 * control characters, no sensitive dirs, relative paths may not escape `cwd`
 * via `..` or symlinks; absolute paths are allowed). Returns the resolved paths
 * in input order. Throws `TypeError` naming the offending index.
 */
export function resolveMediaPaths(
  adapter: string,
  raw: unknown,
  cwd: string | undefined,
  key: string,
): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new TypeError(`${adapter}: opts.${key} must be an array of path strings if provided, got: ${typeof raw}`);
  }
  // Index loop, not .map: map skips holes, so a sparse array would smuggle an
  // unvalidated `undefined` slot through to the adapter's argv.
  const items: readonly unknown[] = raw;
  const out: string[] = [];
  for (let i = 0; i < items.length; i++) {
    out.push(resolveContainedPath(adapter, items[i], cwd, `opts.${key}[${i}]`));
  }
  return out;
}

const MEDIA_KEYS = { image: "images", audio: "audio", video: "video" } as const;
type MediaKind = keyof typeof MEDIA_KEYS;

/**
 * Resolve the ONE media file a single-input CLI harness (whisper, shazam,
 * ffmpeg-frames) runs on when the caller attached it via `opts.audio` /
 * `opts.video` instead of passing it as the prompt.
 *
 * - The accepted list absent or empty → `undefined`; the caller falls back to
 *   the legacy prompt-is-the-path contract.
 * - More than one entry → TypeError: the harness takes one file per job, and
 *   silently running only the first would drop the rest.
 * - Any non-empty list of a modality the harness does not take → TypeError,
 *   never ignored.
 * - The single entry goes through `resolveMediaPaths` (containment, no leading
 *   `-`, no control chars, no sensitive dirs) and comes back resolved.
 */
export function resolveSingleMediaInput(
  adapter: string,
  opts: DispatchOpts,
  accepted: MediaKind,
): string | undefined {
  for (const kind of Object.keys(MEDIA_KEYS) as MediaKind[]) {
    if (kind === accepted) continue;
    const key = MEDIA_KEYS[kind];
    const raw = opts[key];
    if (raw === undefined || (Array.isArray(raw) && raw.length === 0)) continue;
    throw new TypeError(`${adapter}: opts.${key} is not supported — this harness only takes opts.${MEDIA_KEYS[accepted]}`);
  }
  const key = MEDIA_KEYS[accepted];
  const paths = resolveMediaPaths(adapter, opts[key], opts.cwd, key);
  if (paths === undefined || paths.length === 0) return undefined;
  if (paths.length > 1) {
    throw new TypeError(
      `${adapter}: opts.${key} must hold exactly one file (got ${paths.length}) — dispatch one job per file`,
    );
  }
  return paths[0];
}

export function resolveOptionalAddDir(adapterName: string, opts: DispatchOpts): string | undefined {
  const raw = opts.addDir;
  if (raw === undefined) return undefined;
  return resolveContainedPath(adapterName, raw, opts.cwd, "opts.addDir");
}

/**
 * Validate `opts.readOnly` at an adapter's trust boundary. Absent → false;
 * non-boolean → TypeError. For adapters that cannot enforce read-only mode
 * natively, pass `supported: false` so `readOnly: true` throws loudly instead
 * of silently running permissively.
 */
export function resolveReadOnly(adapterName: string, opts: DispatchOpts, supported: boolean): boolean {
  const raw = opts.readOnly;
  if (raw === undefined) return false;
  if (typeof raw !== "boolean") {
    throw new TypeError(`${adapterName}: opts.readOnly must be a boolean if provided, got: ${typeof raw}`);
  }
  if (raw && !supported) {
    throw new TypeError(`${adapterName}: opts.readOnly is not supported by this adapter`);
  }
  return raw;
}
