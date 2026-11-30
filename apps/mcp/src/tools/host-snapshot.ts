import { captureHostEnv, type HostEnv } from "@anysearch-cli/kernel";

/** Production passes the engine's frozen host; a runtime test double may omit it. */
export interface HostSnapshotSource {
  host?: HostEnv;
}

/**
 * The host a tool call must use. A production engine always carries one; the
 * optional shape is for hand-built test doubles, which need a per-call snapshot
 * so environment rotation stays visible. Production returns the frozen host.
 */
export function hostSnapshot(eng: HostSnapshotSource): HostEnv {
  return eng.host ?? captureHostEnv();
}
