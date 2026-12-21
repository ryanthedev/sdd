import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseDecisionRequest, runDecisionBatch } from "../decisions/index.ts";
import { newJobId } from "../lib/ids.ts";
import { realpathOrNearest, resolveContainedPath } from "../lib/path-barricade.ts";

export const EXIT_DONE = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const DECIDE_ARGS = "[--provider auto|gemini|openai] [--account <name>] [--model <id>] [--dry-run] [--timeout-ms N] [--json] [--] <request.json> [<results.json>]";

export interface DecideIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

const processIo: DecideIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

function parse(argv: readonly string[], cwd: string) {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      provider: { type: "string" },
      account: { type: "string" },
      model: { type: "string" },
      "dry-run": { type: "boolean" },
      "timeout-ms": { type: "string", default: "600000" },
      json: { type: "boolean" },
    },
  });
  const [input, output] = positionals;
  if (!input || positionals.length > 2) throw new Error("expected a request path and an optional results path");
  const provider = values.provider;
  if (provider !== undefined && !["auto", "gemini", "openai"].includes(provider)) {
    throw new Error("--provider must be auto, gemini or openai");
  }
  const raw = values["timeout-ms"];
  const timeoutMs = Number(raw);
  if (!/^\d+$/.test(raw) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error("--timeout-ms must be a positive integer up to 2147483647");
  }
  const file = resolveContainedPath("decide", input, cwd, "request");
  if (!statSync(file).isFile()) throw new Error("request must be a file");
  const request = parseDecisionRequest(JSON.parse(readFileSync(file, "utf8")), {
    cwd, baseDir: dirname(file), account: values.account, model: values.model,
  });
  const outputPath = output ?? `decisions-${newJobId()}.json`;
  if (realpathOrNearest(resolve(cwd, outputPath)) === realpathOrNearest(file)) {
    throw new Error("results path would overwrite the request");
  }
  return { request: { ...request, dryRun: request.dryRun || !!values["dry-run"] }, outputPath, provider, timeoutMs, json: values.json };
}

export async function runDecide(argv: readonly string[], io: DecideIo = processIo): Promise<number> {
  const cwd = process.cwd();
  let parsed;
  try {
    parsed = parse(argv, cwd);
  } catch (error) {
    io.stderr(`decide: ${error instanceof Error ? error.message : String(error)}\nusage: bun run src/cli/decide.ts ${DECIDE_ARGS}\n`);
    return EXIT_USAGE;
  }

  const { request, outputPath, provider, timeoutMs, json } = parsed;
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error("cancelled"));
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    const outcome = await runDecisionBatch(request, { cwd, outputPath, provider, signal: controller.signal });
    if (json) io.stdout(`${JSON.stringify(outcome)}\n`);
    if (!outcome.ok) {
      io.stderr(`decide: ${outcome.error}\n`);
      return ["unknown_provider", "unsupported_modality", "invalid_model", "invalid_output_path", "invalid_request"].includes(outcome.code)
        ? EXIT_USAGE : EXIT_FAILED;
    }
    controller.signal.throwIfAborted();
    if (!outcome.dryRun) {
      if (outcome.outputError) throw new Error(outcome.outputError);
      const { summary } = outcome.response;
      if (summary.stopped) throw new Error(`batch stopped: ${summary.stopped}`);
      if (!summary.ok) throw new Error("all items failed");
    }
    if (!json) io.stdout(`${resolve(cwd, outputPath)}\n`);
    return EXIT_DONE;
  } catch (error) {
    io.stderr(`decide: ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT_FAILED;
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

if (import.meta.main) process.exitCode = await runDecide(process.argv.slice(2));
