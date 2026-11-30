import type { CompositionResult, HostEnv } from "@anysearch-cli/kernel";

/**
 * Production always uses `eng.host`, which CompositionResult requires. A
 * hand-built test double may omit it; that fallback hands back the live
 * process environment, not a snapshot.
 */
export function hostSnapshot(eng: CompositionResult): { env: NodeJS.ProcessEnv; cwd: string; home?: string } {
  const host = eng.host as HostEnv | undefined;
  return {
    env: host?.env ?? process.env,
    cwd: host?.cwd ?? process.cwd(),
    ...(host ? { home: host.home } : {}),
  };
}
