import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Exercise the old shell recipe across the actual CLI exit boundary.
for (const status of ["failed", "done"]) {
  test(`wait && notify misses a ${status} job in a native conversation`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "sdd-wake-"));
    const marker = join(dir, "attempt");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        switch (new URL(req.url).pathname) {
          case "/v1/health":
            return Response.json({ ok: true, instanceId: "test", apiVersion: "v1", version: "test", services: [], endpoints: [] });
          case "/v1/jobs/wait":
            return Response.json({
              ok: true, message: "finished", done: ["j1"], stillRunning: [], unknown: [],
              results: [{ jobId: "j1", adapter: "plain", kind: "default", status, summary: "finished", artifacts: [], logPath: "" }],
            });
          default:
            return new Response(null, { status: 404 });
        }
      },
    });
    try {
      writeFileSync(join(dir, "omni"), `#!/bin/sh
echo attempted > "$MARKER"
if [ "$OMNI_CONV_TOKEN" = fake-origin ] && [ "$2" = msg.send ] && [ "$4" = conv:test ] && [ "$6" = nudge ]; then
  echo "a conversation's agent does not wake itself" >&2
  exit 3
fi
exit 0
`, { mode: 0o700 });
      const child = Bun.spawn([
        "/bin/sh", "-c",
        '"$1" "$2" wait --url "$3" j1 && omni call msg.send --to conv:test --delivery nudge --body finished',
        "recipe", process.execPath, join(import.meta.dir, "../src/cli/sdd.ts"), server.url.href,
      ], {
        env: { PATH: dir, MARKER: marker, OMNI_CONV_TOKEN: "fake-origin" },
        stderr: "pipe", stdout: "pipe",
      });
      const [exit, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(exit).toBe(status === "failed" ? 1 : 3);
      expect(existsSync(marker)).toBe(status === "done");
      if (status === "done") expect(error).toContain("a conversation's agent does not wake itself");
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
