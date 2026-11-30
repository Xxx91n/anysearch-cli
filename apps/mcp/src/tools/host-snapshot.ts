import { captureHostEnv, type CompositionResult, type HostEnv } from "@anysearch-cli/kernel";

/**
 * Typed callers pass a CompositionResult, whose host is required. A runtime
 * test double that omitted it (after `as unknown as CompositionResult`) gets a
 * frozen capture of the current process. Call this per call when that fallback
 * must observe environment rotation; production returns the same frozen host.
 */
export function hostSnapshot(eng: CompositionResult): HostEnv {
  return eng.host ?? captureHostEnv();
}
