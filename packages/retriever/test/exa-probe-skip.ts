// The Exa free-quota online probe skips external quota walls and throttles
// instead of failing the lane; 5xx and connection faults stay red. Kept in
// test land so the offline suite can pin the decision.
import { classifyProviderError, RATE_LIMIT_TEXT } from "../src/contract";

const RATE_LIMIT_RE = new RegExp(RATE_LIMIT_TEXT, "i");
const HTTP_5XX_RE = /HTTP 5[0-9][0-9]/;
const STATUS_5XX_RE = /\bstatus(?:Code)?\s*(?:[:=]\s*)?5\d{2}\b/i;
const STATUS_429_RE = /\bstatus(?:Code)?\s*(?:[:=]\s*)?429\b/i;
const NETWORK_FAULT_RE = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|timed? ?out|socket hang up/i;

export function shouldSkipExaProbeError(text: string): boolean {
  const cls = classifyProviderError(text);
  if (cls === "free-quota-exhausted" || cls === "quota-exhausted") return true;
  if (cls !== "transient") return false;
  if (HTTP_5XX_RE.test(text) || STATUS_5XX_RE.test(text) || NETWORK_FAULT_RE.test(text)) return false;
  return /HTTP 429/.test(text) || STATUS_429_RE.test(text) || RATE_LIMIT_RE.test(text);
}
