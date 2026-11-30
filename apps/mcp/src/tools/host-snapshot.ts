import { captureHostEnv, type HostEnv } from "@anysearch-cli/kernel";

/**
 * The host a tool call must use. Requiring `host` keeps a new tool call from
 * silently reading the live environment. Hand-built test doubles cast past this
 * type and get a per-call capture, so their environment rotation stays visible.
 */
export function hostSnapshot(eng: { host: HostEnv }): HostEnv {
  return eng.host ?? captureHostEnv();
}
