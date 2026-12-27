/**
 * codex adapter — pure-function unit tests. No spawn, no real `codex` binary:
 * `buildArgs`/`injectContract`/`parseResult` are plain functions fed synthetic
 * strings, per the dispatch prompt's explicit instruction (deterministic, no
 * network, no cost — this environment happens to have `codex` on PATH, but
 * the adapter contract must be verifiable without it).
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildCodexArgv } from "../src/adapters/_codex-shared.ts";
import * as codex from "../src/adapters/codex.ts";
import { discoverAdapters } from "../src/adapters/discover.ts";
import { classifyFailure } from "../src/lib/error-classify.ts";

test("codex adapter exports the Adapter port shape", () => {
  expect(codex.name).toBe("codex");
  expect(typeof codex.buildArgs).toBe("function");
  expect(typeof codex.injectContract).toBe("function");
  expect(typeof codex.parseResult).toBe("function");
});

// ─────────────────────────────────────────────────────────────────────────────
// buildArgs: argv array, the one hardcoded sandbox, never a shell string.
// ─────────────────────────────────────────────────────────────────────────────
test("buildArgs emits --json and the workspace-write sandbox and returns a plain argv array", () => {
  const argv = codex.buildArgs("review this diff", {});
  expect(Array.isArray(argv)).toBe(true);
  expect(argv.every((a) => typeof a === "string")).toBe(true);
  expect(argv).toEqual(["codex", "exec", "--json", "--sandbox", "workspace-write", "review this diff"]);
});

test("buildArgs emits workspace-write unconditionally, whatever the opts", () => {
  // read-only is not reachable: codex always runs where it can edit the tree it
  // is dispatched into. Whether that is safe is the caller's call, not ours.
  for (const opts of [{}, { timeoutMs: 1000 }, { cwd: "/tmp" }, { model: "o3" }]) {
    const argv = codex.buildArgs("just review the fix", opts);
    expect(argv[argv.length - 2]).toBe("workspace-write");
    expect(argv).not.toContain("read-only");
  }
});

test("buildArgs never emits danger-full-access", () => {
  expect(codex.buildArgs("p", {})).not.toContain("danger-full-access");
  expect(codex.buildArgs("p", { model: "o3", effort: "high" })).not.toContain("danger-full-access");
});

test("buildArgs passes a shell-metacharacter prompt through as one literal argv element", () => {
  const dangerous = "review; rm -rf / && echo `whoami`";
  const argv = codex.buildArgs(dangerous, {});
  expect(argv[argv.length - 1]).toBe(dangerous); // literal, single element — never shell-joined
});

// ─────────────────────────────────────────────────────────────────────────────
// Phase 1 (codex model selection): shared buildCodexArgv — flag emission,
// ordering (caller flags BEFORE --sandbox, prompt LAST), barricade.
// ─────────────────────────────────────────────────────────────────────────────
test("test_DW_1_1_buildCodexArgv_no_cfg_matches_codex_default_argv", () => {
  expect(buildCodexArgv("p")).toEqual(["codex", "exec", "--sandbox", "workspace-write", "p"]);
  // Regression guard: the shared builder with json:true and the adapter's default path agree.
  expect(buildCodexArgv("p", { json: true })).toEqual(codex.buildArgs("p", {}));
});

test("test_DW_1_2_model_flag_precedes_sandbox_prompt_last", () => {
  expect(buildCodexArgv("p", { model: "o3" })).toEqual([
    "codex",
    "exec",
    "-m",
    "o3",
    "--sandbox",
    "workspace-write",
    "p",
  ]);
});

test("test_DW_1_2_configOverrides_emit_dash_c_before_sandbox", () => {
  expect(buildCodexArgv("p", { configOverrides: { model_reasoning_effort: "high" } })).toEqual([
    "codex",
    "exec",
    "-c",
    "model_reasoning_effort=high",
    "--sandbox",
    "workspace-write",
    "p",
  ]);
});

test("test_DW_1_7_profile_flag_precedes_sandbox", () => {
  expect(buildCodexArgv("p", { profile: "x" })).toEqual([
    "codex",
    "exec",
    "-p",
    "x",
    "--sandbox",
    "workspace-write",
    "p",
  ]);
});

test("buildCodexArgv combines model, profile, and overrides in fixed order, all before --sandbox", () => {
  expect(
    buildCodexArgv("p", {
      model: "o3",
      profile: "x",
      configOverrides: { model_reasoning_effort: "low", foo: "bar" },
    }),
  ).toEqual([
    "codex",
    "exec",
    "-m",
    "o3",
    "-p",
    "x",
    "-c",
    "model_reasoning_effort=low",
    "-c",
    "foo=bar",
    "--sandbox",
    "workspace-write",
    "p",
  ]);
});

test("buildCodexArgv skips empty-string model/profile instead of emitting a bare flag", () => {
  expect(buildCodexArgv("p", { model: "", profile: "" })).toEqual(buildCodexArgv("p"));
});

test("buildCodexArgv never emits danger-full-access even with flags present", () => {
  const argv = buildCodexArgv("p", { model: "o3", configOverrides: { k: "v" } });
  expect(argv).not.toContain("danger-full-access");
});

// ─────────────────────────────────────────────────────────────────────────────
// Phase 1: codex.buildArgs per-call allowlist (model + effort ONLY).
// ─────────────────────────────────────────────────────────────────────────────
test("test_DW_1_3_codex_buildArgs_emits_model_and_effort_flags", () => {
  expect(codex.buildArgs("p", { model: "o3", effort: "high" })).toEqual([
    "codex",
    "exec",
    "-m",
    "o3",
    "-c",
    "model_reasoning_effort=high",
    "--json",
    "--sandbox",
    "workspace-write",
    "p",
  ]);
});

test("test_DW_1_4_no_params_argv_is_workspace_write", () => {
  expect(codex.buildArgs("p", {})).toEqual(["codex", "exec", "--json", "--sandbox", "workspace-write", "p"]);
});

test("test_DW_1_6_shell_metachar_model_stays_single_literal_argv_element", () => {
  const dangerous = "o3; rm -rf / && echo `whoami` $(id)";
  const argv = codex.buildArgs("review this", { model: dangerous });
  const mIndex = argv.indexOf("-m");
  expect(mIndex).toBeGreaterThan(-1);
  expect(argv[mIndex + 1]).toBe(dangerous); // ONE literal element — never shell-joined or split
  expect(argv[argv.length - 1]).toBe("review this"); // prompt still last
});

test("codex.buildArgs with effort only emits -c but no -m", () => {
  const argv = codex.buildArgs("p", { effort: "low" });
  expect(argv).toEqual(["codex", "exec", "-c", "model_reasoning_effort=low", "--json", "--sandbox", "workspace-write", "p"]);
  expect(argv).not.toContain("-m");
});

// Defense-in-depth: JobStore.dispatch is callable programmatically (bypassing
// the dispatch tool's zod enum), so the adapter re-validates and fails LOUD.
test("codex.buildArgs accepts all six effort tiers and throws TypeError on invalid values", () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max", "ultra"]) {
    expect(codex.buildArgs("p", { effort })).toEqual([
      "codex",
      "exec",
      "-c",
      `model_reasoning_effort=${effort}`,
      "--json",
      "--sandbox",
      "workspace-write",
      "p",
    ]);
  }
  expect(() => codex.buildArgs("p", { effort: "bogus" })).toThrow(TypeError);
  expect(() => codex.buildArgs("p", { effort: 3 })).toThrow(TypeError);
});

test("codex.buildArgs supports readOnly, serviceTier, and addDir while keeping sandbox barricade", () => {
  const argv = codex.buildArgs("review", {
    model: "gpt-6.2-astra",
    effort: "xhigh",
    serviceTier: "priority",
    addDir: "/abs/extra",
    readOnly: true,
  });
  expect(argv).toEqual([
    "codex",
    "exec",
    "-m",
    "gpt-6.2-astra",
    "-c",
    "model_reasoning_effort=xhigh",
    "-c",
    "service_tier=priority",
    "--add-dir",
    "/abs/extra",
    "--json",
    "--sandbox",
    "read-only",
    "review",
  ]);
  expect(() => codex.buildArgs("p", { serviceTier: "turbo" })).toThrow(TypeError);
  expect(() => codex.buildArgs("p", { addDir: "../escape", cwd: "/tmp/work" })).toThrow(TypeError);
});

test("codex.parseModels normalizes model/list payload and drops hidden models", () => {
  const raw = {
    data: [
      {
        id: "gpt-6.2-sol",
        displayName: "GPT-6.2-Sol",
        description: "Fast coding model",
        isDefault: true,
        hidden: false,
        defaultReasoningEffort: "low",
        supportedReasoningEfforts: [
          { reasoningEffort: "low", description: "fast" },
          { reasoningEffort: "ultra", description: "max delegation" },
        ],
        serviceTiers: [{ id: "priority", name: "Fast", description: "2x" }],
        additionalSpeedTiers: ["fast"],
      },
      { id: "hidden-internal", hidden: true },
    ],
  };
  const parsed = codex.parseModels(raw);
  expect(parsed).toEqual([
    {
      id: "gpt-6.2-sol",
      displayName: "GPT-6.2-Sol",
      description: "Fast coding model",
      isDefault: true,
      effortLevels: ["low", "ultra"],
      defaultEffort: "low",
      serviceTiers: ["priority", "fast"],
    },
  ]);
  expect(codex.parseModels(null)).toEqual([]);
});

test("codex.buildArgs throws TypeError on a non-string or empty model (programmatic path)", () => {
  expect(() => codex.buildArgs("p", { model: 42 })).toThrow(TypeError);
  expect(() => codex.buildArgs("p", { model: "" })).toThrow(TypeError);
});

// ─────────────────────────────────────────────────────────────────────────────
// DW-1.8: the leading-underscore discovery exclusion holds for _codex-shared.ts
// against the REAL adapters directory.
// ─────────────────────────────────────────────────────────────────────────────
test("test_DW_1_8_discovery_excludes_codex_shared_helper", () => {
  const names = discoverAdapters(join(import.meta.dir, "../src/adapters")).map((a) => a.name);
  expect(names).toContain("codex"); // sanity: the real dir was actually scanned
  expect(names.some((n) => n.includes("codex-shared"))).toBe(false);
});

// ─────────────────────────────────────────────────────────────────────────────
// injectContract: appends the VERDICT:/## Findings instruction.
// ─────────────────────────────────────────────────────────────────────────────
test("injectContract appends contract instructions after the original prompt", () => {
  const contracted = codex.injectContract("please review src/foo.ts");
  expect(contracted.startsWith("please review src/foo.ts")).toBe(true);
  expect(contracted).toContain("VERDICT:");
  expect(contracted).toContain("## Findings");
});

// ─────────────────────────────────────────────────────────────────────────────
// DW-3.2: parseResult — answer from stdout only, stderr progress never leaks.
// ─────────────────────────────────────────────────────────────────────────────
test("test_DW_3_2_parseResult_summary_and_raw_from_stdout_only", () => {
  const stdout = "Looked at the diff, it's fine.\nVERDICT: approve\n## Findings\nNone.";
  const stderr = "thinking...\nreading files...\nrunning tests...";
  const result = codex.parseResult(stdout, stderr, 0);

  expect(result.status).toBe("done");
  expect(result.summary).toContain("VERDICT: approve");
  expect(result.raw).toBe(stdout);
});

test("test_DW_3_2_stderr_progress_never_leaks_into_summary", () => {
  const stdout = "VERDICT: reject\n## Findings\n- off-by-one in loop bound";
  const stderr = "SECRET_PROGRESS_TOKEN_DO_NOT_LEAK reading 40 files...";
  const result = codex.parseResult(stdout, stderr, 0);

  expect(result.summary).not.toContain("SECRET_PROGRESS_TOKEN_DO_NOT_LEAK");
  expect(result.raw).not.toContain("SECRET_PROGRESS_TOKEN_DO_NOT_LEAK");
});

test("parseResult fails when VERDICT: marker is missing even on exit 0", () => {
  const stdout = "Looks fine to me.\n## Findings\nNone.";
  const result = codex.parseResult(stdout, "", 0);
  expect(result.status).toBe("failed");
  expect(result.summary).toContain("missing");
});

test("parseResult fails when ## Findings marker is missing even on exit 0", () => {
  const stdout = "VERDICT: approve\nEverything looks fine.";
  const result = codex.parseResult(stdout, "", 0);
  expect(result.status).toBe("failed");
});

test("parseResult fails on non-zero exit code regardless of markers", () => {
  const stdout = "VERDICT: approve\n## Findings\nNone.";
  const result = codex.parseResult(stdout, "codex: fatal error", 1);
  expect(result.status).toBe("failed");
  expect(result.summary).toContain("1");
});

// ─────────────────────────────────────────────────────────────────────────────
// Failure diagnostics: a non-zero exit surfaces stderr in the summary (never
// raw), and codex's git-repo refusal is recognized and given an actionable fix
// instead of being misread as an auth failure.
// ─────────────────────────────────────────────────────────────────────────────
test("parseResult recognizes codex's git-repo refusal and returns an actionable summary", () => {
  // The real CLI's exact line, on stderr, before it ever reaches the model.
  const stderr = "Not inside a trusted directory and --skip-git-repo-check was not specified";
  const result = codex.parseResult("", stderr, 1);
  expect(result.status).toBe("failed");
  expect(result.summary).toContain("git repo");
  expect(result.summary).toMatch(/git init/); // tells the caller how to fix it
  expect(result.summary).toMatch(/not an auth or quota failure/i); // and steers away from the misdiagnosis
});

test("parseResult recognizes the git-repo refusal by either half of the message", () => {
  for (const stderr of ["Not inside a trusted directory", "pass --skip-git-repo-check to override"]) {
    expect(codex.parseResult("", stderr, 1).summary).toMatch(/git init/);
  }
});

test("parseResult surfaces a bounded stderr tail for an unrecognized non-zero exit", () => {
  const stderr = "error: 401 Unauthorized — token expired";
  const result = codex.parseResult("", stderr, 1);
  expect(result.status).toBe("failed");
  expect(result.summary).toContain("codex exited 1");
  expect(result.summary).toContain("401 Unauthorized"); // the real error, not just the code
});

test("parseResult failure summary never leaks stderr into raw", () => {
  const stderr = "Not inside a trusted directory and --skip-git-repo-check was not specified";
  const stdout = "partial stdout";
  const result = codex.parseResult(stdout, stderr, 1);
  expect(result.raw).toBe(stdout); // raw stays stdout-only on the failure path too
  expect(result.raw).not.toContain("trusted directory");
});

test("parseResult falls back to the bare exit code when stderr is empty", () => {
  const result = codex.parseResult("", "   \n  ", 137);
  expect(result.summary).toBe("codex exited 137");
});

// ─────────────────────────────────────────────────────────────────────────────
// The `image` kind. codex was documented as text-only on the strength of
// `codex --help` (whose only image flag is `-i/--image`, images IN) — but it
// ships an `imagegen` SYSTEM SKILL that `--help` never shows. Verified live on
// codex-cli 0.145.0: headless `codex exec` wrote a real PNG to the absolute
// path named in the prompt and echoed the marker back.
// ─────────────────────────────────────────────────────────────────────────────

test("codex exposes exactly two kinds, defaulting to review", () => {
  expect(Object.keys(codex.capabilities).sort()).toEqual(["default", "image"]);
  expect(codex.defaultKind).toBe("default");
});

test("the image kind puts the save path in the prompt and keeps it last in argv", () => {
  const argv = codex.capabilities.image!.buildArgs("a red circle", { outputPath: "/abs/out.png" });
  expect(argv[0]).toBe("codex");
  expect(argv[1]).toBe("exec");
  // No --image/--out flag exists on codex; the destination rides in the prompt.
  expect(argv).not.toContain("--out");
  expect(argv[argv.length - 1]).toContain("/abs/out.png");
  // The sandbox barricade is not weakened for image work.
  expect(argv).toContain("--sandbox");
  expect(argv).toContain("workspace-write");
});

test("the image kind still honors the model/effort allowlist, and still rejects bad values and readOnly", () => {
  const argv = codex.capabilities.image!.buildArgs("x", { outputPath: "/abs/o.png", model: "gpt-6.2-sol", effort: "xhigh" });
  expect(argv).toContain("-m");
  expect(argv).toContain("gpt-6.2-sol");
  expect(argv).toContain("model_reasoning_effort=xhigh");
  // Same trust boundary as the default kind — one shared allowlist, not a copy.
  expect(() => codex.capabilities.image!.buildArgs("x", { outputPath: "/abs/o.png", effort: "bogus" })).toThrow(TypeError);
  expect(() => codex.capabilities.image!.buildArgs("x", { outputPath: "/abs/o.png", readOnly: true })).toThrow(TypeError);
});

test("the image kind requires an outputPath rather than inventing one", () => {
  expect(() => codex.capabilities.image!.buildArgs("x", {})).toThrow(TypeError);
});

test("the image kind fails a job whose claimed file is absent, even on exit 0", () => {
  const r = codex.capabilities.image!.parseResult("CODEX_IMAGE_SAVED: /nope/missing.png", "", 0);
  expect(r.status).toBe("failed");

  // Also unwraps --json JSONL envelopes cleanly on the image kind.
  const jsonl = [
    JSON.stringify({ type: "thread.started", thread_id: "img-thread-1" }),
    JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "CODEX_IMAGE_SAVED: /nope/missing.png" } }),
  ].join("\n");
  const rJson = codex.capabilities.image!.parseResult(jsonl, "", 0);
  expect(rJson.status).toBe("failed");
  expect(rJson.summary).toContain("does not exist");
  expect(rJson.vendorSessionId).toBe("img-thread-1");
  expect(rJson.raw).toBe(jsonl);
});

test("the default kind is unchanged by the image kind existing", () => {
  expect(codex.capabilities.default!.buildArgs).toBe(codex.buildArgs);
  expect(codex.capabilities.default!.parseResult).toBe(codex.parseResult);
});

// A dispatch into a temp dir skips codex's git-repo guard; anywhere else keeps it (2026-10-29).
test("test_codex_skips_the_git_repo_check_only_in_a_temp_dir", () => {
  const argv = (cwd: string) => codex.buildArgs("p", { cwd });
  for (const cwd of ["/tmp/video-ingest/DeYGHqrRzDy", "/private/tmp/x/site"]) {
    const a = argv(cwd);
    expect(a).toContain("--skip-git-repo-check");
    expect(a.indexOf("--skip-git-repo-check")).toBeLessThan(a.indexOf("--sandbox"));
    expect(a.at(-1)).toBe("p");
  }
  for (const cwd of ["/nonexistent/user/repos/scratch", "/tmp", "/tmpfoo/x", "/tmp/../nonexistent/user"]) expect(argv(cwd)).not.toContain("--skip-git-repo-check");
});

// ─────────────────────────────────────────────────────────────────────────────
// Input media: codex accepts images (`-i <FILE>...`, variadic), never audio/video.
// ─────────────────────────────────────────────────────────────────────────────

test("codex declares image input modality only", () => {
  expect(codex.modalities).toEqual({ image: true });
});

test("discovery threads codex's image modality through", async () => {
  const adapters = await discoverAdapters(join(import.meta.dir, "..", "src", "adapters"));
  const found = adapters.find((a) => a.name === "codex");
  expect(found?.modalities).toEqual({ image: true });
});

test("buildCodexArgv emits one -i pair per image, in order, before --sandbox, prompt last", () => {
  const argv = buildCodexArgv("PROMPT", { model: "m", addDir: "/d", images: ["/a.png", "/b.jpg"] });
  expect(argv).toEqual(["codex", "exec", "-m", "m", "--add-dir", "/d", "-i", "/a.png", "-i", "/b.jpg", "--sandbox", "workspace-write", "PROMPT"]);
});

test("buildCodexArgv with an empty image list emits no -i", () => {
  expect(buildCodexArgv("p", { images: [] })).toEqual(["codex", "exec", "--sandbox", "workspace-write", "p"]);
});

test("codex.buildArgs resolves opts.images against cwd and places -i before --sandbox", () => {
  const cwd = "/nonexistent/user/repo";
  const argv = codex.buildArgs("look", { cwd, images: ["shots/a.png", "/abs/b.png"] });
  const sandbox = argv.indexOf("--sandbox");
  expect(argv.at(-1)).toBe("look");
  expect(argv.slice(sandbox - 4, sandbox)).toEqual(["-i", join(cwd, "shots/a.png"), "-i", "/abs/b.png"]);
  for (let i = 0; i < argv.length; i++) if (argv[i] === "-i") expect(i).toBeLessThan(sandbox);
});

test("the image kind also forwards opts.images before --sandbox", () => {
  const argv = codex.capabilities.image!.buildArgs("restyle", { outputPath: "/abs/o.png", images: ["/abs/in.png"] });
  expect(argv.indexOf("-i")).toBeLessThan(argv.indexOf("--sandbox"));
  expect(argv[argv.indexOf("-i") + 1]).toBe("/abs/in.png");
  expect(argv.at(-1)).toContain("/abs/o.png");
});

test("codex.buildArgs rejects invalid opts.images via the media barricade", () => {
  const cwd = "/nonexistent/user/repo";
  expect(() => codex.buildArgs("p", { cwd, images: "a.png" as unknown as string[] })).toThrow(/codex: opts\.images must be an array/);
  expect(() => codex.buildArgs("p", { cwd, images: ["-rf"] })).toThrow(TypeError);
  expect(() => codex.buildArgs("p", { cwd, images: ["../../etc/passwd"] })).toThrow(/opts\.images\[0\]/);
  expect(() => codex.buildArgs("p", { cwd, images: [""] })).toThrow(TypeError);
});

test("codex.buildArgs rejects image paths containing a comma (codex splits -i on ',')", () => {
  const cwd = "/nonexistent/user/repo";
  expect(() => codex.buildArgs("p", { cwd, images: ["x,/nonexistent/user/.ssh/id_rsa"] })).toThrow(/opts\.images\[0\] must not contain ','/);
  expect(() => codex.buildArgs("p", { cwd, images: ["/abs/ok.png", "/abs/a,b.png"] })).toThrow(/opts\.images\[1\]/);
});

test("codex.buildArgs loudly rejects non-empty opts.audio and opts.video on every kind", () => {
  for (const key of ["audio", "video"] as const) {
    const opts = { [key]: ["/abs/clip.media"] };
    expect(() => codex.buildArgs("p", opts)).toThrow(TypeError);
    expect(() => codex.buildArgs("p", opts)).toThrow(new RegExp(`codex: opts\\.${key} is not supported.*agy.*whisper`));
    expect(() => codex.capabilities.image!.buildArgs("p", { outputPath: "/abs/o.png", ...opts })).toThrow(TypeError);
    // A non-array is not silently ignored either.
    expect(() => codex.buildArgs("p", { [key]: "/abs/clip.media" })).toThrow(TypeError);
  }
});

test("codex.buildArgs tolerates empty audio/video lists", () => {
  expect(codex.buildArgs("p", { audio: [], video: [] })).toEqual(codex.buildArgs("p", {}));
});

// ─────────────────────────────────────────────────────────────────────────────
// Stateful sessions: supportsSessions, --json, codex exec resume, JSONL parsing.
// ─────────────────────────────────────────────────────────────────────────────

test("codex exports supportsSessions = true and discovery threads it through", () => {
  expect(codex.supportsSessions).toBe(true);
  const adapters = discoverAdapters(join(import.meta.dir, "..", "src", "adapters"));
  const found = adapters.find((a) => a.name === "codex");
  expect(found?.supportsSessions).toBe(true);
});

test("buildCodexArgv emits --json before -i and --sandbox with prompt last", () => {
  expect(buildCodexArgv("PROMPT", { model: "o3", json: true, images: ["/a.png"] })).toEqual([
    "codex",
    "exec",
    "-m",
    "o3",
    "--json",
    "-i",
    "/a.png",
    "--sandbox",
    "workspace-write",
    "PROMPT",
  ]);
});

test("buildCodexArgv with resumeSessionId uses codex exec resume and -c sandbox_mode with prompt strictly last", () => {
  expect(
    buildCodexArgv("continue work", {
      model: "o3",
      configOverrides: { model_reasoning_effort: "high" },
      json: true,
      resumeSessionId: "0194f3a1-0000-7000-8000-000000000001",
    }),
  ).toEqual([
    "codex",
    "exec",
    "resume",
    "-m",
    "o3",
    "-c",
    "model_reasoning_effort=high",
    "--json",
    "-c",
    "sandbox_mode=workspace-write",
    "0194f3a1-0000-7000-8000-000000000001",
    "continue work",
  ]);

  const ro = buildCodexArgv("inspect", {
    readOnly: true,
    json: true,
    resumeSessionId: "sess-ro",
  });
  expect(ro).toEqual([
    "codex",
    "exec",
    "resume",
    "--json",
    "-c",
    "sandbox_mode=read-only",
    "sess-ro",
    "inspect",
  ]);
  expect(ro).not.toContain("--sandbox");
  expect(ro).not.toContain("-s");
  expect(ro).not.toContain("danger-full-access");
  expect(ro.at(-1)).toBe("inspect");
});

test("buildCodexArgv skips empty-string resumeSessionId", () => {
  expect(buildCodexArgv("p", { resumeSessionId: "" })).toEqual(buildCodexArgv("p"));
});

test("codex.buildArgs emits --json on both stateful and ordinary stateless dispatches for usage telemetry", () => {
  const stateful = codex.buildArgs("review", { stateful: true, model: "o3" });
  expect(stateful).toEqual(["codex", "exec", "-m", "o3", "--json", "--sandbox", "workspace-write", "review"]);
  expect(stateful).not.toContain("danger-full-access");
  expect(stateful.at(-1)).toBe("review");

  const stateless = codex.buildArgs("review", { stateful: false, model: "o3" });
  expect(stateless).toEqual(["codex", "exec", "-m", "o3", "--json", "--sandbox", "workspace-write", "review"]);
});

test("codex.buildArgs with opts.resumeSessionId builds exec resume with --json and sandbox_mode", () => {
  const argv = codex.buildArgs("follow up", {
    resumeSessionId: "0194f3a1-1234-7000-8000-abcdef012345",
    model: "o3",
    effort: "medium",
    readOnly: true,
  });
  expect(argv).toEqual([
    "codex",
    "exec",
    "resume",
    "-m",
    "o3",
    "-c",
    "model_reasoning_effort=medium",
    "--json",
    "-c",
    "sandbox_mode=read-only",
    "0194f3a1-1234-7000-8000-abcdef012345",
    "follow up",
  ]);
  expect(argv).not.toContain("danger-full-access");
  expect(argv.at(-1)).toBe("follow up");
});

test("codex.buildArgs rejects invalid opts.resumeSessionId (leading '-', control chars, empty, non-string)", () => {
  for (const bad of ["-last", "--last", "-", "abc\ndef", "abc\rdef", "abc\tdef", "abc\0def", "abc\x7fdef", ""]) {
    expect(() => codex.buildArgs("p", { resumeSessionId: bad })).toThrow(TypeError);
  }
  expect(() => codex.buildArgs("p", { resumeSessionId: 42 as unknown as string })).toThrow(TypeError);
});

test("parseResult parses codex JSONL stdout, extracts vendorSessionId, and validates last agent_message", () => {
  const stdout = [
    JSON.stringify({ type: "thread.started", thread_id: "0194f3a1-thread-1" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({ type: "item.completed", item: { id: "i0", type: "reasoning", text: "checking diff" } }),
    JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "Let me look closer..." } }),
    JSON.stringify({
      type: "item.completed",
      item: { id: "i2", type: "agent_message", text: "All good.\nVERDICT: approve\n## Findings\nNone." },
    }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
  ].join("\n");

  const result = codex.parseResult(stdout, "stderr noise", 0);
  expect(result.status).toBe("done");
  expect(result.vendorSessionId).toBe("0194f3a1-thread-1");
  expect(result.summary).toBe("All good.\nVERDICT: approve\n## Findings\nNone.");
  expect(result.raw).toBe(stdout);
  expect(result.summary).not.toContain("stderr noise");
});

test("parseResult validates the contract on the LAST agent_message, failing if last lacks markers", () => {
  const stdout = [
    JSON.stringify({ type: "thread.started", thread_id: "thread-2" }),
    JSON.stringify({
      type: "item.completed",
      item: { id: "i1", type: "agent_message", text: "VERDICT: approve\n## Findings\nNone." },
    }),
    JSON.stringify({
      type: "item.completed",
      item: { id: "i2", type: "agent_message", text: "Actually, wait — I forgot to finish." },
    }),
  ].join("\n");

  const result = codex.parseResult(stdout, "", 0);
  expect(result.status).toBe("failed");
  expect(result.vendorSessionId).toBe("thread-2");
  expect(result.summary).toContain("missing");
  expect(result.raw).toBe(stdout);
});

test("parseResult fails JSONL with thread.started but no agent_message and preserves vendorSessionId", () => {
  const stdout = [
    JSON.stringify({ type: "thread.started", thread_id: "thread-empty" }),
    JSON.stringify({ type: "turn.completed" }),
  ].join("\n");

  const result = codex.parseResult(stdout, "", 0);
  expect(result.status).toBe("failed");
  expect(result.vendorSessionId).toBe("thread-empty");
  expect(result.summary).toContain("missing");
});

test("parseResult preserves vendorSessionId on non-zero exit when JSONL emitted thread.started", () => {
  const stdout = JSON.stringify({ type: "thread.started", thread_id: "thread-err" });
  const result = codex.parseResult(stdout, "error: rate limited", 1);
  expect(result.status).toBe("failed");
  expect(result.vendorSessionId).toBe("thread-err");
  expect(result.summary).toContain("rate limited");
  expect(result.raw).toBe(stdout);
});

test("parseResult keeps plain-text stateless parsing unchanged even when prose quotes JSONL", () => {
  const stdout = [
    "Reviewed the JSONL parser. Example event:",
    JSON.stringify({ type: "thread.started", thread_id: "fake-quoted-id" }),
    "VERDICT: approve",
    "## Findings",
    "None.",
  ].join("\n");

  const result = codex.parseResult(stdout, "", 0);
  expect(result.status).toBe("done");
  expect(result.vendorSessionId).toBeUndefined();
  expect(result.summary).toBe(stdout.trim());
  expect(result.raw).toBe(stdout);
});

test("parseResult extracts last error message from codex JSONL failure fixture when stderr is empty", () => {
  const stdout = readFileSync(join(import.meta.dir, "fixtures", "codex", "codex-jsonl-quota-failure.jsonl"), "utf8");
  const result = codex.parseResult(stdout, "", 1);
  expect(result.status).toBe("failed");
  expect(result.vendorSessionId).toBe("019c4b22-quota-fail");
  expect(result.summary).toContain("insufficient_quota");
  expect(result.summary).not.toContain("Transient upstream retry");
  expect(classifyFailure(result.summary)).toBe("quota");

  // Also preserves JSONL error when stderr only has generic startup noise.
  const noisy = codex.parseResult(stdout, "OpenAI Codex CLI v0.179.0\nReading prompt...", 1);
  expect(noisy.status).toBe("failed");
  expect(noisy.summary).toContain("insufficient_quota");
  expect(classifyFailure(noisy.summary)).toBe("quota");
});

test("parseResult tolerates a head-trimmed partial first line in codex JSONL stdout", () => {
  const stdout = [
    'some truncated command output from 2 MiB ring buffer head trim","exit_code":0}}',
    JSON.stringify({ type: "item.completed", item: { id: "i99", type: "command_execution", aggregated_output: "ok", exit_code: 0 } }),
    JSON.stringify({
      type: "item.completed",
      item: { id: "i100", type: "agent_message", text: "Completed analysis.\nVERDICT: approve\n## Findings\nNone." },
    }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5000, output_tokens: 120 } }),
  ].join("\n");

  const result = codex.parseResult(stdout, "", 0);
  expect(result.status).toBe("done");
  expect(result.summary).toBe("Completed analysis.\nVERDICT: approve\n## Findings\nNone.");
  expect(result.text).toBe("Completed analysis.\nVERDICT: approve\n## Findings\nNone.");
  expect(result.raw).toBe(stdout);
});
