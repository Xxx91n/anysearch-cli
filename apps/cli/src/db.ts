// The CLI's host-domain chain and the thin engine shell over it.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  captureHostEnv,
  createEngineForActiveDomain,
  type CompositionResult,
  type HostEngineOptions,
  type HostEnv,
} from "@anysearch-cli/kernel";
import { hostDomainsDirs } from "@anysearch-cli/store";

// The tail (repo-root vs package copy, and the source-checkout guard) lives in
// store's hostDomainsDirs.
export function domainSearchDirs(env: NodeJS.ProcessEnv, cwd: string): string[] {
  // dev runs under tsx and the published bundle is ESM, so import.meta.url is
  // the only source; keep the __dirname branch for a CJS-inline build.
  const self = typeof __dirname !== "undefined" ? __dirname : dirname(fileURLToPath(import.meta.url));
  return hostDomainsDirs(self, env, cwd);
}

// Design: the CLI's engine for the active domain over its own domains chain;
// the kernel owns the startup wiring. A caller that already froze a host passes
// it in, so one command keeps one environment snapshot.
export function createCliEngineForActiveDomain(
  opts: Pick<HostEngineOptions, "requestTimeoutMs" | "requestTimeoutCapMs"> & { host?: HostEnv } = {},
): CompositionResult {
  const { host: provided, ...deadline } = opts;
  const host = provided ?? captureHostEnv();
  return createEngineForActiveDomain({
    host,
    domainsDirs: domainSearchDirs(host.env, host.cwd),
    ...deadline,
  });
}
