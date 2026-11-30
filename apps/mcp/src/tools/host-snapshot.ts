import { captureHostEnv, type HostEnv } from "@anysearch-cli/kernel";

/**
 * Production always uses `eng.host`; hand-built test doubles may omit it.
 * The fallback is a frozen capture of the current process, not a live view:
 * a test that rotates the process environment between calls still sees each
 * call's value, and both branches return the same HostEnv shape.
 */
export function hostSnapshot(eng: { host?: HostEnv }): HostEnv {
  return eng.host ?? captureHostEnv();
}
