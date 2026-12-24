// The Exa free-quota online probe skips external quota walls and throttles
// instead of failing the lane; 5xx and connection faults stay red. Kept in
// test land so the offline suite can pin the decision.
import { classifyProviderError, HTTP_5XX_TEXT, NETWORK_FAULT_TEXT, RATE_LIMIT_TEXT, STATUS_CODE_TEXT } from "../src/contract";

const RATE_LIMIT_RE = new RegExp(RATE_LIMIT_TEXT, "i");
const HTTP_5XX_RE = new RegExp(HTTP_5XX_TEXT);
const NETWORK_FAULT_RE = new RegExp(NETWORK_FAULT_TEXT, "i");
const STATUS_CODE_RE = new RegExp(STATUS_CODE_TEXT, "gi");

export function shouldSkipExaProbeError(text: string): boolean {
  const cls = classifyProviderError(text);
  if (cls === "free-quota-exhausted" || cls === "quota-exhausted") return true;
  if (cls !== "transient") return false;
  const codes = [...text.matchAll(STATUS_CODE_RE)].map((m) => m[1]);
  const is5xx = HTTP_5XX_RE.test(text) || codes.some((code) => code.startsWith("5"));
  if (is5xx || NETWORK_FAULT_RE.test(text)) return false;
  return /HTTP 429/.test(text) || codes.includes("429") || RATE_LIMIT_RE.test(text);
}
