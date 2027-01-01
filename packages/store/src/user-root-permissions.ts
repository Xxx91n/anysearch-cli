// One owner-only, inheritable DACL on each existing user root is the primary
// boundary: SQLite's `-wal` / `-shm` / `-journal` are created later, by name, and
// inherit it. The pass is expensive, so its outcome is cached in
// `<root>/.permissions.json`; the hot path reads that file and spawns nothing.
// A healthy record is re-verified after a week in case the root was widened
// outside `ans`. See docs/research/windows-acl-owner-only.md.

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { ansHomeDir, samePath } from "./ans-paths.js";
import { applyOwnerOnly, currentUserSid, errorText, verifyOwnerOnly, type OwnerOnlyResult } from "./file-protection.js";

/** Where the pass records its outcome, inside the root it protects. */
const PERMISSIONS_RECORD_FILENAME = ".permissions.json";

const RECORD_VERSION = 2;
/** A failed pass is not retried on every command; doctor quotes this window too. */
export const FAILURE_RETRY_MS = 24 * 60 * 60 * 1000;
/** A healthy record is re-verified after this long, in case the root was widened. */
const HEALTHY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface PermissionsRecord {
  version: typeof RECORD_VERSION;
  platform: NodeJS.Platform;
  /**
   * The OS account that wrote the record, as `userInfo().username` (no domain on
   * Windows): a home shared by two same-named accounts in different domains is
   * NOT distinguished.
   */
  user: string;
  /** The machine that wrote the record; catches one home shared across machines. */
  host: string;
  roots: string[];
  ok: boolean;
  reason?: string;
  at: string;
}

export interface UserRootProtectionResult {
  ok: boolean;
  reason?: string;
  /** True when there was no user root to protect yet (fresh install). */
  missingRoot?: boolean;
  /** True when this call actually wrote the permission-failure warning. */
  warned?: boolean;
}

function permissionsRecordPath(home: string): string {
  return join(home, PERMISSIONS_RECORD_FILENAME);
}

function currentOsUser(): string {
  try {
    return userInfo().username;
  } catch {
    return "";
  }
}

function currentOsHost(): string {
  try {
    return hostname();
  } catch {
    return "";
  }
}

/** True when the record was written by this account, on this machine and platform, and is fresh. */
export function permissionsRecordUsable(record: PermissionsRecord): boolean {
  const age = Date.now() - Date.parse(record.at);
  return record.platform === process.platform &&
    record.user !== "" && record.user === currentOsUser() &&
    record.host !== "" && record.host === currentOsHost() &&
    Number.isFinite(age) && age >= 0 && age < HEALTHY_TTL_MS;
}

/** True when a record's `roots` covers every root we need to trust right now. */
export function permissionsRecordCovers(record: PermissionsRecord, roots: string[]): boolean {
  return roots.every((root) => record.roots.some((recorded) => samePath(recorded, root)));
}

export function readPermissionsRecord(home: string): PermissionsRecord | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(permissionsRecordPath(home), "utf8"));
    if (!raw || typeof raw !== "object") return undefined;
    const record = raw as Partial<PermissionsRecord>;
    if (
      record.version !== RECORD_VERSION ||
      typeof record.platform !== "string" ||
      typeof record.user !== "string" ||
      typeof record.host !== "string" ||
      typeof record.at !== "string" ||
      typeof record.ok !== "boolean" ||
      !Array.isArray(record.roots) ||
      !record.roots.every((root) => typeof root === "string")
    ) {
      return undefined;
    }
    return record as PermissionsRecord;
  } catch {
    return undefined;
  }
}

function writePermissionsRecord(home: string, record: PermissionsRecord): void {
  const target = permissionsRecordPath(home);
  const tmp = join(home, PERMISSIONS_RECORD_FILENAME + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp");
  try {
    writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, target);
  } finally {
    try { unlinkSync(tmp); } catch { /* already renamed or never created */ }
  }
}

/** Every user root that exists right now: `~/.ans`. */
export function existingUserRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  return [ansHomeDir(env)].filter((dir) => existsSync(dir));
}

const rootWarnings = new Set<string>();

function warnRootOnce(warn: (message: string) => void, key: string, message: string): boolean {
  if (rootWarnings.has(key)) return false;
  rootWarnings.add(key);
  warn(message.endsWith("\n") ? message : message + "\n");
  return true;
}

function applyWindowsRoots(roots: string[]): OwnerOnlyResult {
  for (const root of roots) {
    const applied = applyOwnerOnly(root, "directory", "win32");
    if (!applied.ok) return { ok: false, reason: root + ": " + applied.reason };
    // applyOwnerOnly already resolved and cached the SID; a second currentUserSid()
    // here cannot throw, so verify with it directly.
    const verified = verifyOwnerOnly(root, currentUserSid(), {}, "win32");
    if (!verified.ok) return { ok: false, reason: root + ": " + verified.reason };
  }
  return { ok: true };
}

function verifyPosixHome(home: string, fix: boolean): OwnerOnlyResult {
  // Only `--fix-permissions` rewrites an existing root; the automatic pass
  // reports a pre-existing mode and leaves it alone.
  if (fix) {
    try {
      chmodSync(home, 0o700);
    } catch (error) {
      return { ok: false, reason: errorText(error) };
    }
  }
  return verifyOwnerOnly(home, "", {}, process.platform);
}

/**
 * Apply and verify the owner-only boundary on every existing user root.
 *
 * - Windows: an inheritable `(OI)(CI)(F)` DACL naming this account, SYSTEM and
 *   Administrators.
 * - POSIX: report a root that is not 0700 without rewriting it; `force` (what
 *   `ans doctor --fix-permissions` passes) chmods it back to 0700 and ignores the
 *   cache on both platforms.
 *
 * Never throws: the callers are best-effort (database, token) or a diagnostic
 * (`ans doctor`), and a failed pass is recorded with its reason.
 */
export function ensureUserRootProtected(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = (message) => process.stderr.write(message),
  opts: { force?: boolean } = {},
): UserRootProtectionResult {
  const home = ansHomeDir(env);
  if (!existsSync(home)) {
    return { ok: false, reason: "用户根还不存在", missingRoot: true };
  }
  const roots = existingUserRoots(env);
  // POSIX only verifies the current root.
  const coveredRoots = process.platform === "win32" ? roots : [home];
  const previous = readPermissionsRecord(home);
  // permissionsRecordUsable already checks that `at` parses and that the age is
  // inside the healthy window; don't parse/compare it a second time here.
  const usable = previous !== undefined && permissionsRecordUsable(previous);
  if (!opts.force && previous && usable) {
    const age = Date.now() - Date.parse(previous.at);
    // A fresh failure is not retried on every command; it is retried after a day.
    if (!previous.ok && age >= 0 && age < FAILURE_RETRY_MS) {
      const warned = warnRootOnce(warn, "root:" + home,
        "[anysearch] 用户根 " + home + " 之前没能收紧权限（" + (previous.reason ?? "未知原因") + "），" +
        FAILURE_RETRY_MS / (60 * 60 * 1000) + " 小时内不重试。同机其他账户可能读到或改写里面的数据库和令牌。");
      return { ok: false, ...(warned ? { warned: true } : {}), ...(previous.reason ? { reason: previous.reason } : {}) };
    }
    const coversAll = permissionsRecordCovers(previous, coveredRoots);
    if (previous.ok && coversAll) {
      return { ok: true };
    }
  }

  const outcome = process.platform === "win32" ? applyWindowsRoots(roots) : verifyPosixHome(home, opts.force === true);
  const record: PermissionsRecord = {
    version: RECORD_VERSION,
    platform: process.platform,
    user: currentOsUser(),
    host: currentOsHost(),
    roots: coveredRoots,
    ok: outcome.ok,
    ...(outcome.ok ? {} : { reason: outcome.reason }),
    at: new Date().toISOString(),
  };
  try {
    writePermissionsRecord(home, record);
  } catch (error) {
    warnRootOnce(warn, "record:" + home,
      "[anysearch] 用户根权限记录写不进去（" + errorText(error) + "）；不影响使用，下次运行会再查一遍。");
  }
  let warned = false;
  if (!outcome.ok) {
    warned = warnRootOnce(warn, "root:" + home,
      "[anysearch] 用户根 " + home + " 没能收紧权限（" + outcome.reason + "）。" +
      "同机其他账户可能读到或改写里面的数据库和令牌。");
  }
  return { ok: outcome.ok, ...(warned ? { warned: true } : {}), ...(outcome.ok ? {} : { reason: outcome.reason }) };
}

/**
 * Ensure the parent directory for a local discovery file exists (0700 on POSIX).
 * Unless the caller passed a custom path override, create and protect `~/.ans`
 * first so the file inherits the owner-only boundary on Windows too.
 */
export function ensureProtectedParentDir(filePath: string, env: NodeJS.ProcessEnv, overridden: boolean): void {
  if (!overridden) {
    const home = ansHomeDir(env);
    if (!existsSync(home)) mkdirSync(home, { recursive: true, mode: 0o700 });
    try { ensureUserRootProtected(env); } catch { /* best effort */ }
  }
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
}

/** Tests only: forget warning dedupe between cases. */
export function resetUserRootProtectionForTest(): void {
  rootWarnings.clear();
}
