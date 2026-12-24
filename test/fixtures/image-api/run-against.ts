/**
 * Test-only entry for assets/image-api.ts: the one way to point it at another
 * server. Usage: run-against.ts <loopback base url> <timeout ms> <max reply bytes> <script args...>
 */
import { run } from "../../../assets/image-api.ts";

const [baseUrl = "", timeoutMs = "", maxReplyBytes = "", ...args] = process.argv.slice(2);
if (new URL(baseUrl).hostname !== "127.0.0.1") throw new Error("tests may only talk to 127.0.0.1");
process.exit(await run(args, { baseUrl, timeoutMs: Number(timeoutMs), maxReplyBytes: Number(maxReplyBytes) }));
