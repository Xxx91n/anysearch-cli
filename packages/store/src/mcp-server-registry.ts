// Discovery record for a shared MCP HTTP daemon, one per Active Domain (#1122).
//
// Design: `~/.ans/mcp/<domain>.json` is the only discovery path; a record is
// usable only for this host, a loopback URL, the requested domain, and a pid
// not proven dead. Builtins only so callers avoid loading SQLite.
import { randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { ansHomeDir, ansMcpServerRegistryPath } from "./ans-paths.js";
import { assertDomainName } from "./domain-name.js";
import { loopbackUrl } from "./loopback.js";
import { pidIsAlive } from "./process-liveness.js";
import { ensureUserRootProtected } from "./user-root-permissions.js";

const MCP_SERVER_REGISTRY_VERSION = 1;

export interface McpServerLockRecord {
  pid: number;
  host: string;
  startedAt: string;
  instanceId: string;
}

export interface McpServerLockOptions {
  /** Discovery record pid whose /health probe failed, so its lock is stale. */
  stalePid?: number;
}

export interface McpServerRegistryEntry {
  version: 1;
  url: string;
  pid: number;
  startedAt: string;
  buildId: string | null;
  domain: string;
  host: string;
  instanceId: string;
}

function asIsoString(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

function parseMcpServerRegistry(raw: unknown, domain: string): McpServerRegistryEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== MCP_SERVER_REGISTRY_VERSION) return null;
  const url = typeof record.url === "string" ? loopbackUrl(record.url) : null;
  if (!url) return null;
  const pid = record.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  const startedAt = asIsoString(record.startedAt);
  if (startedAt === null) return null;
  const buildIdValue = record.buildId;
  if (!(buildIdValue === null || typeof buildIdValue === "string")) return null;
  if (record.domain !== domain) return null;
  const hostValue = record.host;
  if (typeof hostValue !== "string" || hostValue !== hostname()) return null;
  const instanceValue = record.instanceId;
  if (typeof instanceValue !== "string" || instanceValue.length === 0) return null;
  if (!pidIsAlive(pid)) return null;
  return {
    version: MCP_SERVER_REGISTRY_VERSION,
    url,
    pid,
    startedAt,
    buildId: buildIdValue,
    domain,
    host: hostValue,
    instanceId: instanceValue,
  };
}

/**
 * Read one domain's discovery record without creating anything or contacting
 * the daemon. Corrupt, mismatched-host, dead-owner or non-loopback records all
 * read as null; only a pid probe that cannot classify the owner keeps it.
 */
export function readMcpServerRegistry(
  env: NodeJS.ProcessEnv = process.env,
  domain = "default",
): McpServerRegistryEntry | null {
  try {
    const canonical = assertDomainName(domain);
    const path = ansMcpServerRegistryPath(env, canonical);
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parseMcpServerRegistry(raw, canonical);
  } catch {
    return null;
  }
}

function uniqueTempBeside(path: string): string {
  return join(dirname(path), "." + basename(path) + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp");
}

function ensureDiscoveryDir(path: string, env: NodeJS.ProcessEnv): void {
  const dir = dirname(path);
  const override = env.ANS_MCP_SERVER_REGISTRY?.trim();
  if (!override) {
    const home = ansHomeDir(env);
    if (!existsSync(home)) mkdirSync(home, { recursive: true, mode: 0o700 });
    try { ensureUserRootProtected(env); } catch { /* best effort */ }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/**
 * Write the discovery record atomically. Throws when the write fails; the
 * daemon catches the error, warns once, and keeps serving.
 *
 * Design: a unique temp file (pid + random) renamed into place — mode 0600 on
 * POSIX; Windows inherits the owner-only ACL from the protected `~/.ans` root.
 */
export function writeMcpServerRegistry(entry: McpServerRegistryEntry, env: NodeJS.ProcessEnv = process.env): string {
  const origin = loopbackUrl(entry.url);
  if (!origin) throw new Error("MCP server registry only accepts a loopback http(s) URL");
  const canonical = assertDomainName(entry.domain);
  const path = ansMcpServerRegistryPath(env, canonical);
  ensureDiscoveryDir(path, env);
  const tmp = uniqueTempBeside(path);
  try {
    const record: McpServerRegistryEntry = { ...entry, version: MCP_SERVER_REGISTRY_VERSION, url: origin, domain: canonical };
    writeFileSync(tmp, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    try { unlinkSync(tmp); } catch { /* renamed or never created */ }
  }
  return path;
}

/** Read the per-domain lock record without creating or changing it. */
export function readMcpServerLock(
  env: NodeJS.ProcessEnv = process.env,
  domain = "default",
): McpServerLockRecord | null {
  try {
    const canonical = assertDomainName(domain);
    return readLockRecord(lockPathFor(env, canonical));
  } catch {
    return null;
  }
}

/** Remove this process's own record; a corrupt file or another pid's record stays. */
export function clearMcpServerRegistry(env: NodeJS.ProcessEnv = process.env, domain = "default"): void {
  try {
    const canonical = assertDomainName(domain);
    const path = ansMcpServerRegistryPath(env, canonical);
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    if (!("domain" in raw) || raw.domain !== canonical) return;
    if (!("host" in raw) || raw.host !== hostname()) return;
    const identity = parseLockRecord(raw);
    if (!identity || identity.pid !== process.pid) return;
    unlinkSync(path);
  } catch {
    /* already gone or unreadable: nothing to clean up */
  }
}

function lockPathFor(env: NodeJS.ProcessEnv, domain: string): string {
  return ansMcpServerRegistryPath(env, domain) + ".lock";
}

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code;
  return undefined;
}

function parseLockRecord(raw: unknown): McpServerLockRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const pid = record.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  const hostValue = record.host;
  const startedAt = asIsoString(record.startedAt);
  const instanceValue = record.instanceId;
  if (typeof hostValue !== "string" || startedAt === null) return null;
  if (typeof instanceValue !== "string" || instanceValue.length === 0) return null;
  return { pid, host: hostValue, startedAt, instanceId: instanceValue };
}

function readLockRecord(path: string): McpServerLockRecord | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parseLockRecord(raw);
  } catch {
    return null;
  }
}

// Design: a live holder on this host blocks a starter — only the pid from a
// failed /health discovery probe is stale enough to pass the live-pid check.
function lockBlocksStarter(existing: McpServerLockRecord | null, opts: McpServerLockOptions): boolean {
  if (!existing) return false;
  if (existing.host !== hostname() || !pidIsAlive(existing.pid)) return false;
  if (opts.stalePid !== undefined && existing.pid === opts.stalePid) return false;
  return true;
}

const HARD_LINK_UNSUPPORTED: Record<string, true> = {
  EPERM: true,
  ENOTSUP: true,
  EOPNOTSUPP: true,
  ENOSYS: true,
  EXDEV: true,
  EINVAL: true,
};

/** Atomic exclusive publish: hard-link a full temp file, else exclusive create. */
function createExclusiveRecord(path: string, record: McpServerLockRecord): "created" | "exists" {
  const tmp = uniqueTempBeside(path);
  try {
    writeFileSync(tmp, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    try {
      linkSync(tmp, path);
      return "created";
    } catch (error) {
      const code = errorCode(error);
      if (code === "EEXIST") return "exists";
      if (!code || HARD_LINK_UNSUPPORTED[code] !== true) throw error;
    }
    // Filesystems without hard links: fall back to exclusive create.
    try {
      writeFileSync(path, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
      return "created";
    } catch (fallbackError) {
      if (errorCode(fallbackError) === "EEXIST") return "exists";
      throw fallbackError;
    }
  } finally {
    try { unlinkSync(tmp); } catch { /* linked or never created */ }
  }
}

function reaperPathFor(path: string): string {
  return path + ".reap";
}

const REAPER_MAX_AGE_MS = 10_000;

/** Serialize stale-lock removal so two starters cannot both think they won. */
function acquireLockReaper(path: string, record: McpServerLockRecord): boolean {
  const reaper = reaperPathFor(path);
  const claim: McpServerLockRecord = { ...record, startedAt: new Date().toISOString() };
  for (let attempt = 0; attempt < 2; attempt++) {
    if (createExclusiveRecord(reaper, claim) === "created") return true;
    const existing = readLockRecord(reaper);
    const age = existing ? Date.now() - Date.parse(existing.startedAt) : NaN;
    const fresh = existing && existing.host === hostname() && pidIsAlive(existing.pid) &&
      age >= 0 && age < REAPER_MAX_AGE_MS;
    if (fresh) return false;
    try { unlinkSync(reaper); } catch { /* raced with another starter */ }
  }
  return false;
}

function releaseLockReaper(path: string, record: McpServerLockRecord): void {
  const reaper = reaperPathFor(path);
  const existing = readLockRecord(reaper);
  if (!existing) return;
  if (existing.pid !== record.pid || existing.instanceId !== record.instanceId) return;
  try { unlinkSync(reaper); } catch { /* already gone */ }
}

/**
 * Acquire the per-domain singleton lock beside the discovery file.
 *
 * Design: publish with an exclusive hard link (or `wx` create). A live lock on
 * this host blocks a starter; a dead, other-host or corrupt lock is replaced
 * under a short-lived `.reap` claim so only one starter replaces it.
 */
export function acquireMcpServerLock(
  record: McpServerLockRecord,
  env: NodeJS.ProcessEnv = process.env,
  domain = "default",
  opts: McpServerLockOptions = {},
): boolean {
  const path = lockPathFor(env, domain);
  ensureDiscoveryDir(path, env);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (createExclusiveRecord(path, record) === "created") {
      const verify = readLockRecord(path);
      if (verify?.instanceId === record.instanceId) return true;
      // Lost a verify race: remove only this process's own record, if it is
      // still ours, before reporting failure.
      releaseMcpServerLock(record, env, domain);
      return false;
    }
    if (lockBlocksStarter(readLockRecord(path), opts)) return false;
    if (!acquireLockReaper(path, record)) return false;
    try {
      // Re-check under the reaper claim: another starter may have replaced
      // the stale lock with a live one while we were waiting.
      if (lockBlocksStarter(readLockRecord(path), opts)) return false;
      try { unlinkSync(path); } catch { /* already removed */ }
    } finally {
      releaseLockReaper(path, record);
    }
  }
  return false;
}

/** Release the lock only when its pid and instanceId are still this holder's. */
export function releaseMcpServerLock(
  record: McpServerLockRecord,
  env: NodeJS.ProcessEnv = process.env,
  domain = "default",
): void {
  const path = lockPathFor(env, domain);
  const existing = readLockRecord(path);
  if (!existing) return;
  if (existing.pid !== record.pid || existing.instanceId !== record.instanceId) return;
  try { unlinkSync(path); } catch { /* already gone */ }
}
