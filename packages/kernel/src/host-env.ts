// The environment one assembly sees, captured once at the host boundary.
// Assembly code reads `host.env`; it must not read process.env itself. A
// captured snapshot is frozen so a later mutation cannot leak into a search
// that has already resolved its credentials.

import { homedir, userInfo } from "node:os";

export interface HostEnv {
  /** The environment this assembly sees. Frozen; later process.env writes do not reach it. */
  readonly env: NodeJS.ProcessEnv;
  /** The base directory for project-relative paths. */
  readonly cwd: string;
  /** The user config root. Invariant: env.USERPROFILE and env.HOME both equal it. */
  readonly home: string;
}

/** The non-empty home name in env, trimmed; existence is not checked here. */
export function envHome(env: NodeJS.ProcessEnv): string | undefined {
  return (env.USERPROFILE ?? "").trim() || (env.HOME ?? "").trim() || undefined;
}

/**
 * Pure constructor for tests and hosts that already parsed their environment.
 * It never reads process.env or the filesystem. An empty or whitespace-only
 * home value is treated as absent; with neither name set this throws instead
 * of inventing one. `captureHostEnv` supplies the OS account home as the
 * explicit fallback.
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
 * it; CLI/MCP startup paths call it, and MCP's test-double fallback may too.
 * When neither HOME nor USERPROFILE names a real directory (unset, empty, or
 * whitespace-only), the OS account home is the fallback. `os.homedir()` is not
 * enough there: on Windows it reads USERPROFILE and errors on whitespace, so
 * ask the account database instead. The snapshot pins that home into both
 * names; `host.home` is never invented by `makeHostEnv` itself.
 */
export function captureHostEnv(): HostEnv {
  return makeHostEnv({
    env: process.env,
    cwd: process.cwd(),
    home: envHome(process.env) ?? accountHome(),
  });
}

function accountHome(): string {
  try {
    return userInfo().homedir;
  } catch {
    return homedir();
  }
}
