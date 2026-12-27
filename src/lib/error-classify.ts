/**
 * Pure failure classifier — maps a failed job's summary/stderr to a stable
 * machine-readable `ErrorCode` so callers and auto-fallback routers can react
 * deterministically instead of regex-scraping human text.
 */
import type { ErrorCode } from "../types.ts";

// A successful CLI may print a login prompt instead of quota windows.
// Bare numeric status codes only carry meaning on an error path.
export function isAuthFailure(text: string, failed = true): boolean {
  return /\bauth_required\b|\b(?:please|must|need to) (?:sign[ -]?in|log[ -]?in)\b|\b(?:not|isn't) (?:currently )?(?:logged|signed) in\b|\b(?:not authenticated|missing (?:login|credentials)|no (?:login|credentials)(?: found)?|login missing|signed out|logged out|(?:login|sign[ -]?in|auth(?:entication)?) (?:required|failed|failure|expired)|unauthorized|unauthenticated|invalid api key)\b|api[_ ]key.*not set/i.test(text)
    || /"(?:loggedIn|authenticated|signedIn)"\s*:\s*false\b/i.test(text)
    || (failed && /\b(?:401|403|authentication)\b/i.test(text));
}

export function classifyFailure(summary: string, stderr = ""): ErrorCode {
  const combined = `${summary}\n${stderr}`;

  if (/\btimed out\b/i.test(summary)) return "timeout";
  if (/\bcancelled\b|\bterminated by signal\b/i.test(summary)) return "cancelled";
  if (/^spawn error:/i.test(summary)) return "spawn_error";
  if (/\bmissing\b.*\bmarker\b|missing the required contract|silent-misparse/i.test(summary)) {
    return "contract_missing";
  }
  if (/QUOTA_EXHAUSTED|quota\s+(exhausted|exceeded|wall|limit)|budget exceeded|insufficient[_ ]quota|spend[_ ]control/i.test(combined)) {
    return "quota";
  }
  if (/\b429\b|rate[ _-]?limit|too many requests/i.test(combined)) {
    return "rate_limit";
  }
  if (/\b401\b|\b403\b|unauthorized|unauthenticated|not logged in|invalid api key|api[_ ]key.*not set|authentication failed/i.test(combined)) {
    return "auth";
  }
  if (/unknown model|invalid model|model.*not found|unsupported model/i.test(combined)) {
    return "invalid_model";
  }
  if (/\b(502|503|504)\b|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|socket hang up|overloaded/i.test(combined)) {
    return "transient";
  }
  return "unknown";
}
