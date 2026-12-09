// Host-startup engine assembly: the one copy the CLI and MCP share.
//
// #975: `apps/cli/src/db.ts` and `apps/mcp/src/server.ts` each hand-wired the
// same startup — DB path + owner-only permissions, the active domain, the
// credential seam, the request budget, teardown — and had already drifted: the
// CLI passed `active.name` while MCP passed `active.declaredName`, so an
// undeclared domain meant two different engines. One function here, so a host
// entry cannot pick the wiring half-right.

import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ensureOwnerOnlyDb,
  hostDomainsDirs,
  registerTeardown,
  resolveSearchCredentials,
  type CredentialFileContents,
} from "@anysearch-cli/store";
import { resolveActiveDomain } from "@anysearch-cli/store/local-service";
import { createEngine, resolveDbPath, type CompositionResult } from "./composition";
import { captureHostEnv, type HostEnv } from "./host-env";

export interface HostEngineOptions {
  /** One frozen environment per assembly. */
  host: HostEnv;
  /** `durable` opens ANS_DB_PATH; `memory` keeps the engine off disk. */
  db: "durable" | "memory";
  /** The domain TOML chain; omitted keeps the kernel's env/CWD chain. */
  domainsDirs?: string[];
  /**
   * The caller's one parse of the user credential file. Passed, this engine
   * never reads the file again and the caller reports its fault once (#301);
   * omitted, the seam rereads it before each search (#714).
   */
  credentialsFile?: CredentialFileContents;
  /** The domain to build for. Omitted means no domain filtering. */
  domain?: string;
  /**
   * False says `domain` is the caller's convention default, not something the
   * operator named; a missing `default.toml` then keeps the no-filtering
   * fallback instead of stopping the command (#306).
   */
  domainDeclared?: boolean;
  /** This engine's per-request deadline in ms. Omitted keeps the 4s default. */
  requestTimeoutMs?: number;
  /** Upper bound applied to `requestTimeoutMs`. Omitted keeps the eval ceiling. */
  requestTimeoutCapMs?: number;
}

/**
 * Build one engine from a frozen host. Both DB modes register their native
 * handles for the exit path — an in-memory database still owns a native handle,
 * so the CLI's drain and the MCP server's (#976) must close it the same way.
 */
export function createHostEngine(opts: HostEngineOptions): CompositionResult {
  const { host } = opts;
  const dbPath = opts.db === "durable" ? resolveDbPath(host.env) : undefined;
  // Owner-only permissions (dir 0700, file 0600) — CWE-732 mitigation, and it
  // must run before SQLite creates the file. The explicit env keeps assembly on
  // the frozen host: this helper reads process.env by default (#710).
  if (dbPath !== undefined) ensureOwnerOnlyDb(dbPath, host.env);
  const result = createEngine(opts.domain, {
    host,
    ...(dbPath !== undefined ? { dbPath } : {}),
    ...(opts.domainsDirs !== undefined ? { domainsDirs: opts.domainsDirs } : {}),
    searchCredentials: (env) =>
      resolveSearchCredentials(env, { credentialsFile: opts.credentialsFile }),
    ...(opts.domainDeclared !== undefined ? { domainDeclared: opts.domainDeclared } : {}),
    ...(opts.requestTimeoutMs !== undefined ? { requestTimeoutMs: opts.requestTimeoutMs } : {}),
    ...(opts.requestTimeoutCapMs !== undefined ? { requestTimeoutCapMs: opts.requestTimeoutCapMs } : {}),
  });
  registerTeardown(() => {
    (result.store as { close?: () => void }).close?.();
    result.observation.close();
  });
  return result;
}

/**
 * Engine for "whatever domain is in effect", with the #306 rule applied: a name
 * the operator declared must resolve, while the `default` convention falling
 * back stays legal. The name is always `active.name` (never the declared-only
 * spelling), so `ans search` and MCP also load `domains/default.toml` when
 * nobody declared a domain (#975).
 *
 * Two call shapes: a host entry passes its frozen `host` (and optionally the
 * CLI's domains chain); the maintenance commands, which have no host of their
 * own, call it with no arguments and the boundary constructor captures one.
 */
export function createEngineForActiveDomain(): CompositionResult;
export function createEngineForActiveDomain(
  opts: Omit<HostEngineOptions, "domain" | "domainDeclared" | "db"> & { db?: "durable" },
): CompositionResult;
export function createEngineForActiveDomain(
  opts?: Omit<HostEngineOptions, "domain" | "domainDeclared" | "db"> & { db?: "durable" },
): CompositionResult {
  const host = opts?.host ?? captureHostEnv();
  const active = resolveActiveDomain(host.env);
  return createHostEngine({
    ...(opts ?? {}),
    host,
    // The zero-argument shape is how the CLI maintenance commands build their
    // engine. They have no host entry to hand in a chain, so keep the chain
    // the CLI used before #975: kernel is inlined into each host bundle, which
    // makes import.meta.url the host's own file (the repo checkout under tsx),
    // exactly what hostDomainsDirs walks from.
    ...(opts === undefined ? { domainsDirs: hostDomainsChain(host) } : {}),
    db: opts?.db ?? "durable",
    domain: active.name,
    domainDeclared: active.declared,
  });
}

function hostDomainsChain(host: HostEnv): string[] {
  // dev runs under tsx and the published bundle is ESM, so import.meta.url is
  // the only source; keep the __dirname branch for a CJS-inline build.
  const self = typeof __dirname !== "undefined" ? __dirname : dirname(fileURLToPath(import.meta.url));
  return hostDomainsDirs(self, host.env, host.cwd);
}
