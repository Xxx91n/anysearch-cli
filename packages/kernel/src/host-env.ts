// The environment one assembly sees, captured once at the host boundary.
// Assembly code reads `host.env`; it must not read process.env itself. A
// captured snapshot is frozen so a later mutation cannot leak into a search
// that has already resolved its credentials.

import { resolveConfigHome } from "@anysearch-cli/store";

export interface HostEnv {
  /** The environment this assembly sees. Frozen; later process.env writes do not reach it. */
  readonly env: NodeJS.ProcessEnv;
  /** The base directory for project-relative paths. */
  readonly cwd: string;
  /** The user config root. Invariant: env.USERPROFILE and env.HOME both equal it. */
  readonly home: string;
}

/** The home name in env, trimmed; empty counts as absent. One rule for every caller. */
export function envHome(env: NodeJS.ProcessEnv): string | undefined {
  return (env.USERPROFILE ?? "").trim() || (env.HOME ?? "").trim() || undefined;
}

/**
 * Pure constructor for tests and hosts that already parsed their environment.
 * It never reads process.env or the filesystem. An empty or whitespace-only
 * home value is treated as absent; if neither name has a value, that is an
 * error rather than a fallback to the developer's home directory.
 */
export function makeHostEnv(input: { env: NodeJS.ProcessEnv; cwd: string; home?: string }): HostEnv {
  const env: NodeJS.ProcessEnv = { ...input.env };
  const home = (input.home ?? "").trim() || envHome(env);
  if (!home) {
    throw new Error("HostEnv requires home: name HOME/USERPROFILE in env or pass home explicitly");
  }
  // One home for every consumer: the credential resolver reads either name.
  env.HOME = home;
  env.USERPROFILE = home;
  return Object.freeze({ env: Object.freeze(env), cwd: input.cwd, home });
}

/**
 * The one boundary constructor. Reads the global environment once and freezes
 * it; CLI command entries and the MCP startup path are the only callers.
 * `resolveConfigHome` falls back to `os.homedir()` when neither HOME nor
 * USERPROFILE is set, so the snapshot pins that home and writes it into both
 * names; `host.home` is never invented by `makeHostEnv` itself.
 */
export function captureHostEnv(): HostEnv {
  return makeHostEnv({
    env: process.env,
    cwd: process.cwd(),
    home: resolveConfigHome(undefined, process.env),
  });
}
