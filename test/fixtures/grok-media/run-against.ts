/**
 * Test-only entry for assets/grok-media.ts: the one way to point it at another
 * server. Usage: run-against.ts <JSON overrides of the real target> <script args...>
 */
import { run, XAI, type XaiTarget } from "../../../assets/grok-media.ts";

export interface Overrides extends Partial<Omit<XaiTarget, "toPng">> {
  baseUrl: string;
  /** "missing": this bun has no Bun.Image. "broken": converting fails. */
  png?: "missing" | "broken";
}

const [json = "", ...args] = process.argv.slice(2);
const { png, ...target }: Overrides = JSON.parse(json);
if (new URL(target.baseUrl).hostname !== "127.0.0.1") throw new Error("tests may only talk to 127.0.0.1");
const toPng: Pick<XaiTarget, "toPng"> =
  png === "missing" ? { toPng: undefined } : png === "broken" ? { toPng: () => Promise.reject(new Error("bad picture")) } : {};
process.exit(await run(args, { ...XAI, ...target, ...toPng }));
