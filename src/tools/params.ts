import { z } from "zod";
import { isJsonObject } from "../lib/json-schema.ts";

// Zod records silently omit __proto__. Reject it before parsing the record.
export const dispatchParams = z.preprocess(
  (value) => isJsonObject(value) && Object.hasOwn(value, "__proto__") ? null : value,
  z.record(z.string(), z.unknown()),
).optional().describe("Nested adapter parameters matching the selected capability's paramSchema.");
