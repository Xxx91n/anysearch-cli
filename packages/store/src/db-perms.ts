// Tighten SQLite store files to owner-only permissions.
//
// Windows: inside a healthy user root, the root's inheritable DACL is the
// boundary and this does nothing. When the root pass cannot protect the DB (no
// root yet, or the pass failed) or the DB lives at a custom path, the main DB
// and any sidecars present get a file ACL once per process; an already-existing
// custom DB is verified once per process and warned about, never rewritten. A
// failure only warns (what `.permissions.json` records is the root-pass result,
// not a DB-file failure). POSIX: chmod each file 0600 and its sidecars 0600.

import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { ansHomeDir, isPathInside, legacyHomeDirs } from "./ans-paths.js";
import { applyOwnerOnly, currentUserSid, errorText, verifyOwnerOnly, warnOwnerOnlyOnce } from "./file-protection.js";
import { SQLITE_SIDECAR_SUFFIXES } from "./migration-backup.js";
import { ensureUserRootProtected } from "./user-root-permissions.js";

// A custom-path DB has no record to read, so verify each path at most once per
// process instead of spawning whoami/icacls on every open.
const verifiedCustomDbPaths = new Set<string>();

/** Tests only: forget the per-process custom-DB verification memo between cases. */
export function resetDbPermsForTest(): void {
  verifiedCustomDbPaths.clear();
}

function warnDbOnce(path: string, reason: string): void {
  warnOwnerOnlyOnce("db:" + path,
    "[anysearch] 数据库文件 " + path + " 没能收紧权限（" + reason + "）；同机其他账户可能读得到它。");
}

/**
 * Ensure the directory and DB file for `dbPath` are owner-only.
 *
 * Call this BEFORE the store opens the SQLite client: SQLite creates the main
 * file (and later its sidecars) itself, so tightening after `createEngine` leaves
 * a window where the file exists with the umask mode.
 */
export function ensureOwnerOnlyDb(dbPath: string, env: NodeJS.ProcessEnv = process.env): void {
  // A memory database has no file and no directory to protect.
  if (dbPath === ":memory:") return;
  const dir = dirname(dbPath);
  const userRoot = ansHomeDir(env);
  // A legacy root (~/.anysearch) is still a user root: the DB may be living
  // there while the new one does not exist yet (`pathInUse`), and the decision
  // protects both.
  const userRoots = [userRoot, ...legacyHomeDirs(env)];
  const insideRoot = userRoots.some((root) => isPathInside(dbPath, root));
  const rootExisted = existsSync(userRoot);
  const dirExisted = existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!dirExisted) {
    try { chmodSync(dir, 0o700); } catch { /* Windows ACL path, or not ours */ }
  }

  // The root's boundary is the primary fix. On Windows always make sure it has
  // run (a healthy record is a cheap file read, no subprocess). On POSIX only
  // when this call created the root: pre-existing modes are reported by
  // `ans doctor --fix-permissions`, not rewritten here.
  let rootUnprotected = false;
  if (insideRoot && (process.platform === "win32" || !rootExisted)) {
    const protection = ensureUserRootProtected(env);
    // Missing root or a failed pass both mean the root DACL does not cover this
    // DB; fall through and give the file its own ACL instead of trusting the root.
    rootUnprotected = protection.missingRoot === true || !protection.ok;
  }

  if (process.platform === "win32") {
    if (insideRoot && !rootUnprotected) {
      // The root's inheritable DACL covers this DB and every sidecar SQLite
      // creates later.
      return;
    }
    // Custom path, or an inside-root DB whose root pass could not protect it
    // (no root yet, or the pass failed): a root DACL cannot cover it, so fall
    // through to a file ACL below. Set the ACL once per process (or when this
    // call creates the file). Never touch the operator's directory.
    const created = !existsSync(dbPath);
    const unprotectedRoot = insideRoot && rootUnprotected;
    // Sidecars present now are covered once; later ones follow the directory
    // (the decision's "custom path" limit).
    const protectDbFiles = (): void => {
      const applied = applyOwnerOnly(dbPath, "file");
      if (!applied.ok) warnDbOnce(dbPath, applied.reason);
      for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
        const sidecar = dbPath + suffix;
        if (!existsSync(sidecar)) continue;
        const appliedSidecar = applyOwnerOnly(sidecar, "file");
        if (!appliedSidecar.ok) warnDbOnce(sidecar, appliedSidecar.reason);
      }
    };
    try {
      if (created) {
        closeSync(openSync(dbPath, "a", 0o600));
        verifiedCustomDbPaths.add(dbPath);
        protectDbFiles();
      } else if (unprotectedRoot && !verifiedCustomDbPaths.has(dbPath)) {
        // The DB lives under a root we could not tighten. Set the file ACL once
        // per process so a long-failing root does not cost icacls on every open;
        // later sidecars still inherit the root, as with any custom path.
        verifiedCustomDbPaths.add(dbPath);
        protectDbFiles();
      } else if (!unprotectedRoot && !verifiedCustomDbPaths.has(dbPath)) {
        // A pre-existing custom DB is never rewritten (only a DB this call
        // creates gets an ACL); verify it once per process so an unprotected one
        // is not silent, and allow inherited-but-safe DACLs.
        verifiedCustomDbPaths.add(dbPath);
        try {
          const verified = verifyOwnerOnly(dbPath, currentUserSid(), { allowInherited: true }, "win32");
          if (!verified.ok) warnDbOnce(dbPath, verified.reason);
        } catch (error) {
          warnDbOnce(dbPath, errorText(error));
        }
      }
    } catch (error) {
      warnDbOnce(dbPath, errorText(error));
    }
    return;
  }

  // POSIX: the mode bits are the boundary. Keep the existing 0600 contract, and
  // cover `-journal` as well as `-wal` / `-shm`.
  try {
    if (!existsSync(dbPath)) closeSync(openSync(dbPath, "a", 0o600));
    chmodSync(dbPath, 0o600);
  } catch { /* best-effort */ }
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    const sidecar = dbPath + suffix;
    try { if (existsSync(sidecar)) chmodSync(sidecar, 0o600); } catch { /* best-effort */ }
  }
}
