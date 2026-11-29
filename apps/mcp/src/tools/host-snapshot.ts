import type { HostEnv } from "@anysearch-cli/kernel";

/**
 * The host snapshot a production engine always carries. The process fallback
 * exists only for hand-built test doubles that cast a partial CompositionResult;
 * no production path can reach it.
 */
export function hostSnapshot(eng: { host?: HostEnv }): { env: NodeJS.ProcessEnv; cwd: string } {
  return {
    env: eng.host?.env ?? process.env,
    cwd: eng.host?.cwd ?? process.cwd(),
  };
}
