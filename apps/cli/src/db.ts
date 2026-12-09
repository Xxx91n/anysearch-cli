// The CLI's domains-dir chain.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { hostDomainsDirs } from "@anysearch-cli/store";

// The tail (repo-root vs package copy, and the source-checkout guard) lives in
// store's hostDomainsDirs.
export function domainSearchDirs(env: NodeJS.ProcessEnv, cwd: string): string[] {
  // dev runs under tsx and the published bundle is ESM, so import.meta.url is
  // the only source; keep the __dirname branch for a CJS-inline build.
  const self = typeof __dirname !== "undefined" ? __dirname : dirname(fileURLToPath(import.meta.url));
  return hostDomainsDirs(self, env, cwd);
}
