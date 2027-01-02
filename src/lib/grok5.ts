import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { constants, mkdtempSync, rmSync, closeSync, openSync, readFileSync } from "node:fs";
import { grok5Models, parseModels } from "../adapters/_grok-models.ts";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { AccountEnvironment } from "./accounts.ts";
import { isJsonObject } from "./json-schema.ts";

// Construct from scratch, including for the Bun wrapper itself. Neither
// SDD_EXTRA_ENV nor an ambient GROK_HOME can select a credential source.
export function grokEnvironment(account?: AccountEnvironment) {
  if (account?.envFile !== undefined) throw new Error("grok5 refuses env_file accounts");
  const HOME = homedir();
  return {
    HOME,
    PATH: process.env.PATH ?? "",
    GROK_HOME: account?.envOverrides?.GROK_HOME ?? join(HOME, ".grok"),
  };
}

export const oauthLine = /^You are logged in with grok\.com\.\r?$/m;

function config(path: string) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const data: unknown = Bun.TOML.parse(readFileSync(fd, "utf8"));
    if (isJsonObject(data)) return data;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  throw new Error("grok5: cannot verify Grok configuration");
}

// A custom catalog key can alias another model, and a fleet pin can
// supersede the user's allowlist. Reject ambiguous credential/routing layers.
export function checkGrokConfig(home: string, model?: string) {
  for (const root of [home, "/etc/grok"]) {
    for (const file of ["managed_config.toml", "requirements.toml", ...(root === home ? ["config.toml"] : [])]) {
      const data = config(join(root, file));
      const models = data.models;
      if (
        Object.keys(data).some((k) =>
          /^(model|auth|endpoints|grok_com_config|experiments|campaigns|version_overrides|api_key|base_url)$/i.test(k),
        ) ||
        (models !== undefined &&
          (!isJsonObject(models) ||
            Object.keys(models).some((k) => !["default", "allowed_models", "default_reasoning_effort"].includes(k)))) ||
        (file !== "config.toml" && models !== undefined)
      ) {
        throw new Error("grok5: custom model, authentication or routing configuration refused");
      }
      if (model && file === "config.toml") {
        const allowed = isJsonObject(models) && models.allowed_models;
        if (!Array.isArray(allowed) || allowed.length !== 1 || allowed[0] !== model) {
          throw new Error("grok5: pin models.allowed_models to only " + model + " in the account config.toml");
        }
      }
    }
  }
}

// Both Grok processes own a private process group. The CLI can exit
// before a descendant closes its copy of stdout.
export function stopGrok(child: ChildProcess) {
  // Signal before closing stdin. Otherwise ACP may start exiting on EOF
  // while Darwin is checking permission to signal its process group.
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
      throw new Error("grok5: failed to terminate Grok process group");
    }
  } finally {
    child.stdin?.destroy();
    child.stdout?.destroy();
  }
}

export async function readCatalog(env: ReturnType<typeof grokEnvironment>, timeout = 15000) {
  checkGrokConfig(env.GROK_HOME);
  const dir = mkdtempSync(join(tmpdir(), "g5-"));
  try {
    const child = spawn("grok", ["--leader-socket", join(dir, "s"), "--no-auto-update", "models"], {
      env, cwd: dir, detached: true, shell: false, stdio: ["ignore", "pipe", "ignore"],
    });
    const cleanup = () => stopGrok(child);
    process.once("exit", cleanup);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("grok5: catalog timed out")), timeout);
      });
      let raw = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => { raw += chunk; });
      await Promise.race([
        Promise.all([once(child, "exit"), once(child.stdout, "end")]),
        deadline,
      ]);
      return { code: child.exitCode, raw };
    } finally {
      clearTimeout(timer);
      process.off("exit", cleanup);
      cleanup();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function catalog(env: ReturnType<typeof grokEnvironment>, timeout = 15000) {
  const { code, raw } = await readCatalog(env, timeout);
  if (code !== 0) throw new Error("grok5: catalog failed, check login and model pin");
  if (!oauthLine.test(raw)) throw new Error("grok5: grok.com OAuth login required");
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  const entries = parseModels(raw);
  if (
    !oauthLine.test(lines[0] ?? "") ||
    !lines[1]?.startsWith("Default model: ") ||
    lines[2] !== "Available models:" ||
    lines.length !== entries.length + 3 ||
    !entries.some((m) => m.isDefault && lines[1] === "Default model: " + m.id)
  ) {
    throw new Error("grok5: unrecognized catalog");
  }
  const models = grok5Models(raw);
  if (!models.length) throw new Error("Grok 5 not available on this account (candidates: none)");
  return models;
}
