// Discovery record for a shared MCP HTTP daemon, one per Active Domain (#1122).
//
// Design: `~/.ans/mcp/<domain>.json` is the only discovery path — a record is
// usable only when it names this host, a loopback URL, the requested domain,
// and a pid that is not proven dead (`pidIsAlive` keeps an unconfirmable pid).
// Builtins only, so the future stdio bridge can read discovery without SQLite.
import { randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { ansHomeDir, ansMcpServerRegistryPath } from "./ans-paths.js";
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

const MCP_SERVER_LOCK_STARTUP_GRACE_MS = 15_000;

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
    const path = ansMcpServerRegistryPath(env, domain);
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parseMcpServerRegistry(raw, domain);
  } catch {
    return null;
  }
}

function uniqueTempBeside(path: string): string {
  return join(dirname(path), "." + basename(path) + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp");
}

function ensureDiscoveryDir(path: string, env: NodeJS.ProcessEnv): string {
  const dir = dirname(path);
  const override = env.ANS_MCP_SERVER_REGISTRY?.trim();
  if (!override) {
    const home = ansHomeDir(env);
    if (!existsSync(home)) mkdirSync(home, { recursive: true, mode: 0o700 });
    try { ensureUserRootProtected(env); } catch { /* best effort */ }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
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
  const path = ansMcpServerRegistryPath(env, entry.domain);
  const dir = ensureDiscoveryDir(path, env);
  const tmp = uniqueTempBeside(path);
  try {
    const record: McpServerRegistryEntry = { ...entry, version: MCP_SERVER_REGISTRY_VERSION, url: origin };
    writeFileSync(tmp, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    try { unlinkSync(tmp); } catch { /* renamed or never created */ }
  }
  return path;
}

/** Remove this process's own record; a corrupt file or another pid's record stays. */
export function clearMcpServerRegistry(env: NodeJS.ProcessEnv = process.env, domain = "default"): void {
  const path = ansMcpServerRegistryPath(env, domain);
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    if (!("pid" in raw)) return;
    const pid = raw.pid;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return;
    if (pid !== process.pid) return;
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

function lockBlocksStarter(path: string, opts: McpServerLockOptions): boolean {
  const existing = readLockRecord(path);
  if (!existing) return false;
  if (existing.host !== hostname() || !pidIsAlive(existing.pid)) return false;
  if (opts.stalePid !== undefined && existing.pid === opts.stalePid) return false;
  const age = Date.now() - Date.parse(existing.startedAt);
  // A live lock older than the startup grace belongs to a wedged or reused pid.
  return !(Number.isFinite(age) && age >= MCP_SERVER_LOCK_STARTUP_GRACE_MS);
}

/**
 * Acquire the per-domain singleton lock beside the discovery file.
 *
 * Design: an atomic hard link of a fully written temp file (falling back to
 * exclusive create) leaves exactly one holder on concurrent starts — a lock
 * whose pid is not proven dead on this host is held; a dead, other-host or
 * corrupt lock is replaced. Returns false when another holder (or a takeover
 * race) won.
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
    const tmp = uniqueTempBeside(path);
    let won = false;
    try {
      writeFileSync(tmp, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
      try {
        linkSync(tmp, path);
        won = true;
      } catch (error) {
        if (errorCode(error) === "EEXIST") {
          if (lockBlocksStarter(path, opts)) return false;
          try { unlinkSync(path); } catch { /* raced with another starter */ }
          continue;
        }
        // Filesystems without hard links: fall back to exclusive create.
        try {
          writeFileSync(path, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
          won = true;
        } catch (fallbackError) {
          if (errorCode(fallbackError) !== "EEXIST") throw fallbackError;
          if (lockBlocksStarter(path, opts)) return false;
          try { unlinkSync(path); } catch { /* raced with another starter */ }
          continue;
        }
      }
    } finally {
      try { unlinkSync(tmp); } catch { /* linked or never created */ }
    }
    if (won) {
      const verify = readLockRecord(path);
      return verify?.instanceId === record.instanceId;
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
