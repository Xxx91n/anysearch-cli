import type { CompositionResult, HostEnv } from "@anysearch-cli/kernel";

/**
 * Production always uses `eng.host`, which CompositionResult requires. A
 * hand-built test double may omit it; that fallback deliberately hands back
 * the live process environment, not a snapshot, and exists only so those
 * tests keep their current assertions.
 */
export function hostSnapshot(eng: CompositionResult): { env: NodeJS.ProcessEnv; cwd: string; home?: string } {
  // The cast states the runtime-only test-double gap; production's host is required.
  const host = eng.host as HostEnv | undefined;
  return {
    env: host?.env ?? process.env,
    cwd: host?.cwd ?? process.cwd(),
    ...(host ? { home: host.home } : {}),
  };
}
