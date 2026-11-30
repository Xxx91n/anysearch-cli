import { captureHostEnv, type HostEnv } from "@anysearch-cli/kernel";

/** Production always carries `host`; a cast test double may omit it and read the live env. */
export function hostSnapshot(eng: { host: HostEnv }): HostEnv {
  return eng.host ?? captureHostEnv();
}
