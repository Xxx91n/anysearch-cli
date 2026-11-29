// Shared helper: engine backed by the durable anysearch DB.
// ANS_DB_PATH overrides; default ~/.ans/anysearch.db via kernel resolveDbPath.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { captureHostEnv, createEngine, resolveDbPath, type CompositionResult, type HostEnv } from "@anysearch-cli/kernel";
import { hostDomainsDirs, ensureOwnerOnlyDb, resolveSearchCredentials, type CredentialFileContents, type ResolvedSearchCredentials } from "@anysearch-cli/store";
import { resolveActiveDomain } from "@anysearch-cli/store/local-service";

// The CLI's domains-dir chain. The tail (repo-root vs package copy, and the
// source-checkout guard) lives in store's hostDomainsDirs.
export function domainSearchDirs(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string[] {
  // dev runs under tsx and the published bundle is ESM, so import.meta.url is
  // the only source; keep the __dirname branch for a CJS-inline build.
  const self = typeof __dirname !== "undefined" ? __dirname : dirname(fileURLToPath(import.meta.url));
  return hostDomainsDirs(self, env, cwd);
}

// Teardown registry lives in ./teardown (pure leaf).
import { registerTeardown } from "./teardown";

/**
 * Engine for the command that just wants "whatever domain is in effect", with
 * the #306 rule applied: a name the operator declared must resolve, while the
 * `default` convention falling back stays legal. One spelling, so a new command
 * cannot pick up the rule half-right.
 */
export function createEngineForActiveDomain(): CompositionResult {
  const host = captureHostEnv();
  const active = resolveActiveDomain(host.env);
  return createPersistentEngine(active.name, { host, domainDeclared: active.declared });
}

/**
 * The search-credential seam for an engine built from the caller's one parse of
 * the user credential file: env first, then that parse, and the file is never
 * read a second time (#301). Both product assembly points use it, so "which
 * keys does this engine see" is answered in one place.
 */
export function searchCredentialSeam(
  credentialsFile?: CredentialFileContents,
): (env?: NodeJS.ProcessEnv) => ResolvedSearchCredentials {
  return (env) => resolveSearchCredentials(env, { credentialsFile });
}

export function createPersistentEngine(
  domain?: string,
  // #306: `domainDeclared: false` says the name is the caller's convention
  // default, so a missing TOML keeps the old no-filtering fallback instead of
  // stopping the command. Omitted means the name is a real declaration.
  opts?: {
    /** #710: one frozen environment per assembly; omitted captures the current process. */
    host?: HostEnv;
    domainDeclared?: boolean;
    /**
     * Design: the caller's one parse of the user credential file, handed in
     * so this engine's search arms never read the file themselves — that caller
     * hands the same parse to its other resolver too, and reports the fault once.
     * Omitted means this engine parses the file, as it always has.
     */
    credentialsFile?: CredentialFileContents;
    /**
     * This engine's per-request deadline in ms. `ans search` passes one from
     * `--deadline` (#649) or `ANS_EVAL_REQUEST_TIMEOUT_MS`; `ans chat` passes
     * `PROGRAM_REQUEST_TIMEOUT_MS` (#654); omitted means the 4s default.
     */
    requestTimeoutMs?: number;
    /**
     * Upper bound applied to `requestTimeoutMs`. Omitted keeps the composition
     * root's eval ceiling (15s); `--deadline` passes its own 60s ceiling.
     */
    requestTimeoutCapMs?: number;
  },
): CompositionResult {
  const host = opts?.host ?? captureHostEnv();
  const dbPath = resolveDbPath(host.env);
  // Owner-only permissions (dir 0700, file 0600) — CWE-732 mitigation.
  // #129 moved `ans chat` onto this store, which made the wider default umask
  // a real exposure on a shared host. The shared helper is called BEFORE
  // createEngine so SQLite never creates files with the umask mode.
  ensureOwnerOnlyDb(dbPath);
  // #301: search keys may live in the user credential file, not only in the
  // process env — a GUI host inherits no shell env, so resolving here is what
  // makes "enter the key once" actually reach the real search clients.
  const credentialsFile = opts?.credentialsFile;
  const result = createEngine(domain, {
    host,
    dbPath,
    domainsDirs: domainSearchDirs(host.env, host.cwd),
    searchCredentials: searchCredentialSeam(credentialsFile),
    ...(opts?.domainDeclared !== undefined ? { domainDeclared: opts.domainDeclared } : {}),
    ...(opts?.requestTimeoutMs !== undefined ? { requestTimeoutMs: opts.requestTimeoutMs } : {}),
    ...(opts?.requestTimeoutCapMs !== undefined ? { requestTimeoutCapMs: opts.requestTimeoutCapMs } : {}),
  });
  registerTeardown(() => {
    (result.store as { close?: () => void }).close?.();
    result.observation.close();
  });
  return result;
}
