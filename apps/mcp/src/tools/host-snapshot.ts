import { captureHostEnv, type HostEnv } from "@anysearch-cli/kernel";

/**
 * The host a tool call must use. Production engines always carry `host`; a
 * hand-built test double may omit it on purpose, and then this reads the live
 * process environment per call (not a snapshot), so rotation stays visible.
 */
export function hostSnapshot(eng: { host?: HostEnv }): HostEnv {
  return eng.host ?? captureHostEnv();
}
