// The CLI's host-domain chain and the thin engine shell over it.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  captureHostEnv,
  createEngineForActiveDomain,
  type CompositionResult,
  type HostEngineOptions,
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

// Design: maintenance commands get the engine for the active domain over the
// CLI's own domains chain; the kernel owns the startup wiring.
export function createCliEngineForActiveDomain(
  deadline?: Pick<HostEngineOptions, "requestTimeoutMs" | "requestTimeoutCapMs">,
): CompositionResult {
  const host = captureHostEnv();
  return createEngineForActiveDomain({
    host,
    domainsDirs: domainSearchDirs(host.env, host.cwd),
    ...deadline,
  });
}
