import { isProxy } from "node:util/types";

const MAX_BYTES = 64 * 1024;
const MAX_DEPTH = 64;

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !isProxy(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
    !Array.isArray(value)
  );
}

/** Check the entire payload, including values not covered by schema keywords.
 * Count encoded bytes incrementally so cycles and shared subtrees stay bounded. */
function checkPayload(value: unknown): string | null {
  let remaining = MAX_BYTES;
  const ancestors = new Set<object>();
  const oversized = `JSON payload exceeds ${MAX_BYTES} bytes`;

  function consume(bytes: number): string | null {
    remaining -= bytes;
    return remaining < 0 ? oversized : null;
  }

  function stringSize(text: string): string | null {
    if (text.length > remaining) return oversized;
    if (text.includes("\0")) return "NUL byte in JSON";
    return consume(Buffer.byteLength(JSON.stringify(text)));
  }

  function visit(item: unknown): string | null {
    if (typeof item === "string") return stringSize(item);
    if (item === null || typeof item === "boolean" || Number.isFinite(item)) {
      return consume(JSON.stringify(item).length);
    }
    if (typeof item !== "object" || isProxy(item)) return "expected plain JSON";
    if (ancestors.has(item)) return "circular JSON";
    if (ancestors.size >= MAX_DEPTH) return "JSON nesting too deep";
    const array = Array.isArray(item);
    if (array ? Object.getPrototypeOf(item) !== Array.prototype : !isJsonObject(item)) return "expected plain JSON";
    if (consume(2)) return oversized;
    const keys = Reflect.ownKeys(item);
    if (array && keys.length !== item.length + 1) return "expected dense JSON array";
    ancestors.add(item);
    let index = 0;
    for (const key of keys) {
      if (array && key === "length") continue;
      if (typeof key !== "string" || (array && key !== String(index))) return "invalid JSON key";
      if (key === "__proto__" || key === "prototype" || key === "constructor") return `forbidden JSON key ${key}`;
      if (index++ && consume(1)) return oversized;
      if (!array) {
        const error = stringSize(key) ?? consume(1);
        if (error) return error;
      }
      const desc = Object.getOwnPropertyDescriptor(item, key);
      if (!desc?.enumerable || !("value" in desc)) return "expected plain JSON data properties";
      const error = visit(desc.value);
      if (error) return error;
    }
    ancestors.delete(item);
    return null;
  }
  return visit(value);
}

/** Apply caller payload limits once, before checking schema constraints. */
export function validateParams(value: unknown, schema: Record<string, unknown>, path = "$"): string | null {
  const error = checkPayload(value);
  return error ? `${path}: ${error}` : validateJsonSchema(value, schema, path);
}

/** Omitted params still need to satisfy any required capability fields. */
export function validateDispatchParams(params: unknown, schema: Record<string, unknown> | undefined): string | null {
  if (params === undefined && schema === undefined) return null;
  const value = params === undefined ? {} : params;
  if (!isJsonObject(value)) return "params must be a plain JSON object";
  const error = validateParams(value, schema ?? {}, "$.params");
  if (error) return error;
  return schema === undefined ? "this capability does not declare a paramSchema" : null;
}

function matchesJsonType(value: unknown, typeName: string): boolean {
  switch (typeName) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isJsonObject(value);
    default:
      return true;
  }
}

export function validateJsonSchema(value: unknown, schema: Record<string, unknown>, path = "$"): string | null {
  if ("const" in schema && !Object.is(value, schema.const)) {
    return `${path}: expected constant ${JSON.stringify(schema.const)}`;
  }
  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some((e) => Object.is(e, value) || JSON.stringify(e) === JSON.stringify(value))
  ) {
    return `${path}: value must be one of ${JSON.stringify(schema.enum)}`;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type)
      ? schema.type.filter((t): t is string => typeof t === "string")
      : typeof schema.type === "string"
        ? [schema.type]
        : [];
    if (types.length > 0 && !types.some((t) => matchesJsonType(value, t))) {
      return `${path}: expected type ${types.join(" | ")}`;
    }
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      return `${path}: string shorter than minLength ${schema.minLength}`;
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      return `${path}: string longer than maxLength ${schema.maxLength}`;
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return `${path}: number ${value} < minimum ${schema.minimum}`;
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return `${path}: number ${value} > maximum ${schema.maximum}`;
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return `${path}: array shorter than minItems ${schema.minItems}`;
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return `${path}: array longer than maxItems ${schema.maxItems}`;
    }
    if (isJsonObject(schema.items)) {
      const itemSchema = schema.items;
      for (let i = 0; i < value.length; i++) {
        const err = validateJsonSchema(value[i], itemSchema, `${path}[${i}]`);
        if (err) return err;
      }
    }
  }
  if (isJsonObject(value)) {
    if (Array.isArray(schema.required)) {
      const missing = schema.required.filter((k): k is string => typeof k === "string" && !Object.hasOwn(value, k));
      if (missing.length > 0) {
        return `${path}: missing required field(s): ${missing.join(", ")}`;
      }
    }
    const props = isJsonObject(schema.properties) ? schema.properties : undefined;
    if (props) {
      for (const [k, propSchema] of Object.entries(props)) {
        if (!Object.hasOwn(value, k)) continue;
        if (isJsonObject(propSchema)) {
          const err = validateJsonSchema(value[k], propSchema, `${path}.${k}`);
          if (err) return err;
        }
      }
    }
    if (schema.additionalProperties === false) {
      const extras = Object.keys(value).filter((k) => !props || !Object.hasOwn(props, k));
      if (extras.length > 0) return `${path}: unexpected property(ies): ${extras.join(", ")}`;
    }
  }
  return null;
}
