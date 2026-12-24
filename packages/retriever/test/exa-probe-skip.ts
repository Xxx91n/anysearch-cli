// The Exa free-quota online probe skips external quota walls and throttles
// instead of failing the lane; 5xx and connection faults stay red. Kept in
// test land so the offline suite can pin the decision.
import { classifyProviderError, isRateLimitError } from "../src/contract";

export function shouldSkipExaProbeError(text: string): boolean {
  const cls = classifyProviderError(text);
  if (cls === "free-quota-exhausted" || cls === "quota-exhausted") return true;
  return cls === "transient" && isRateLimitError(text);
}
