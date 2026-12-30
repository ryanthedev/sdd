/**
 * Shared constants, error class, and recursive detector for the removed
 * `readOnly` feature.
 *
 * Any request or stored configuration carrying `readOnly` fails closed before
 * routing, spend, or spawn so obsolete callers can never silently run with
 * native write permissions.
 */

export const READ_ONLY_REMOVED_CODE = "read_only_removed" as const;

export const READ_ONLY_REMOVED_MESSAGE =
  "readOnly mode has been removed; native harness permissions now apply.";

export const READ_ONLY_REMOVED_SESSION_MESSAGE =
  "This stored session was created with obsolete readOnly mode, which has been removed; " +
  "native harness permissions now apply. Start a new session instead.";

export function readOnlyProfileError(profileName: string, configPath: string): string {
  return (
    `profile "${profileName}" in ${configPath} sets obsolete "readOnly", which has been removed; ` +
    "native harness permissions now apply."
  );
}

export class ReadOnlyRemovedError extends Error {
  readonly code = READ_ONLY_REMOVED_CODE;
  constructor(message: string = READ_ONLY_REMOVED_MESSAGE) {
    super(message);
    this.name = "ReadOnlyRemovedError";
  }
}

/**
 * True if `value` or any nested object/array contains an own `"readOnly"` key
 * (whether true, false, or any other value). Cycle-safe.
 */
export function containsReadOnlyKey(value: unknown, seen = new WeakSet<object>()): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsReadOnlyKey(item, seen)) return true;
    }
    return false;
  }
  if (Object.hasOwn(value, "readOnly")) return true;
  for (const v of Object.values(value)) {
    if (containsReadOnlyKey(v, seen)) return true;
  }
  return false;
}
