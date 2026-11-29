import type { CompositionResult, HostEnv } from "@anysearch-cli/kernel";

/**
 * The host snapshot a production engine always carries. A hand-built test
 * double may cast a partial CompositionResult; that runtime-only fallback keeps
 * its assertions working without reopening the production type.
 */
export function hostSnapshot(eng: CompositionResult): { env: NodeJS.ProcessEnv; cwd: string; home?: string } {
  const host = eng.host as HostEnv | undefined;
  return {
    env: host?.env ?? process.env,
    cwd: host?.cwd ?? process.cwd(),
    ...(host ? { home: host.home } : {}),
  };
}
