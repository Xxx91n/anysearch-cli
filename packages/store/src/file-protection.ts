// Owner-only access on the platform's own terms: POSIX mode bits on POSIX, a
// parsed DACL on Windows. One implementation for the credential file
// (fail-closed), the database files and the installation token (best-effort).
// The directory form `(OI)(CI)(F)` is what lets later SQLite sidecars inherit.
// See docs/research/windows-acl-owner-only.md.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { chmodSync, existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join, resolve, toNamespacedPath } from "node:path";

export type ProtectionTarget = "file" | "directory";

export interface OwnerOnlyOptions {
  /**
   * Accept a child that inherits its boundary from a protected root: the ACEs
   * carry `ID`, and the child's own DACL need not be protected (`P`). A root
   * itself must still be protected.
   */
  allowInherited?: boolean;
}

export type OwnerOnlyResult = { ok: true } | { ok: false; reason: string };

/** Read an unknown thrown value as a message (used by db-perms, local-service and user-root-permissions). */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Test seam for branches that cannot be produced deterministically on every
 * host. Production leaves every field unset.
 *
 * - `run`: the ACL tools are unusable (missing, no ACL support, no right).
 * - `verify`: another process widened the file between publish and the check.
 * - `readSddl`: feed the parser a hand-written DACL without touching disk.
 */
export const fileProtectionSeam: {
  run?: (file: string, args: string[]) => string;
  verify?: (path: string, platform: NodeJS.Platform) => void;
  readSddl?: (path: string) => string;
} = {};

const SYSTEM_SID = "S-1-5-18";
const ADMINISTRATORS_SID = "S-1-5-32-544";

const DEFAULT_WINDOWS_ROOT = "C:\\Windows";

/** A usable Windows root, or null: drive-absolute, no `..` segment. */
function legalWindowsRoot(candidate: string): string | null {
  const trimmed = candidate.trim();
  if (!/^[A-Za-z]:\\/.test(trimmed)) return null;
  if (trimmed.split(/[\\/]/).includes("..")) return null;
  // A bare root keeps its separator: stripping it leaves `C:`, which join()
  // would read as drive-relative (`C:System32\...`).
  const withoutTrailing = trimmed.replace(/\\+$/, "");
  return /^[A-Za-z]:$/.test(withoutTrailing) ? withoutTrailing + "\\" : withoutTrailing;
}

/**
 * `%SystemRoot%` / `%windir%`, but only when the value is a drive-absolute path
 * with no `..` segment — a UNC share or a traversal would let another machine
 * (or a sibling directory) supply the binary. A broken SystemRoot must not
 * shadow a good windir, so both are tried. Anything else falls back to
 * `C:\Windows`, where the real tools live.
 */
export function systemRootDir(env: NodeJS.ProcessEnv = process.env): string {
  return legalWindowsRoot(env.SystemRoot ?? "") ?? legalWindowsRoot(env.windir ?? "") ?? DEFAULT_WINDOWS_ROOT;
}

/** A System32 tool by absolute path — a PATH entry must never impersonate icacls. */
export function system32Tool(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(systemRootDir(env), "System32", name);
}

function runTool(file: string, args: string[]): string {
  if (fileProtectionSeam.run) return fileProtectionSeam.run(file, args);
  return execFileSync(file, args, {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 1024 * 1024,
    // 15s would stack across whoami + two icacls per root on a hung network
    // path; 5s matches the repo's other external calls.
    timeout: 5_000,
    killSignal: "SIGKILL",
  });
}

let cachedSid: string | undefined;

/**
 * The current account's SID, read from whoami. Cached for the process.
 */
export function currentUserSid(): string {
  if (cachedSid) return cachedSid;
  const raw = runTool(system32Tool("whoami.exe"), ["/user", "/fo", "csv", "/nh"]).trim();
  // "\"domain\\user\",\"S-1-5-21-...\"" - the CSV second field is the SID.
  const fields = raw.split('","').map((s) => s.replace(/^"|"$/g, ""));
  const sid = fields[1] ?? "";
  if (!/^S-\d+(-\d+)+$/.test(sid)) {
    throw new Error("cannot determine the current Windows account SID (whoami said: " + raw.slice(0, 80) + ")");
  }
  cachedSid = sid;
  return sid;
}

/** Trustees an owner-only DACL may name: this account, Administrators, SYSTEM. */
function allowedWindowsTrustees(subject: string): Set<string> {
  return new Set([subject.toUpperCase(), "LA", "BA", "SY"]);
}

/** Read the ACE flags field as two-letter tokens (`OICI` -> OI, CI; `ID` -> ID). */
function aceFlagTokens(raw: string): string[] {
  return raw.toUpperCase().match(/[A-Z]{2}/g) ?? [];
}

/** `D:PAI(...)`: `P` is the single-letter "protected DACL" flag. */
function daclIsProtected(raw: string): boolean {
  return raw.toUpperCase().includes("P");
}

/**
 * Lock `path` down to this account. Windows replaces the DACL with a protected
 * one naming only this account, SYSTEM and Administrators; POSIX sets the mode
 * bit. Returns a structured reason instead of throwing so the caller decides
 * whether a failure is fatal (credentials) or a warning (database, token).
 */
export function applyOwnerOnly(
  path: string,
  target: ProtectionTarget,
  platform: NodeJS.Platform = process.platform,
): OwnerOnlyResult {
  try {
    if (platform !== "win32") {
      chmodSync(path, target === "directory" ? 0o700 : 0o600);
      return { ok: true };
    }
    const sid = currentUserSid();
    const perm = target === "directory" ? "(OI)(CI)(F)" : "(F)";
    const pathArg = toNamespacedPath(resolve(path));
    // /reset cannot be combined with other icacls operations (it reports
    // "Invalid parameter /inheritance:r"), so drop stale explicit ACEs first.
    try {
      runTool(system32Tool("icacls.exe"), [pathArg, "/reset"]);
    } catch (error) {
      // If /reset could not run, a stale explicit ACE may survive and the
      // verification below would fail for a reason the user cannot act on.
      return { ok: false, reason: errorText(error) };
    }
    const args = [
      pathArg,
      "/inheritance:r",
      // After /reset + /inheritance:r the only ACEs left are the ones granted
      // below; a stale broad explicit ACE was already dropped by /reset.
      "/grant:r", "*" + sid + ":" + perm,
      "/grant:r", "*" + SYSTEM_SID + ":" + perm,
      "/grant:r", "*" + ADMINISTRATORS_SID + ":" + perm,
    ];
    runTool(system32Tool("icacls.exe"), args);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: errorText(error) };
  }
}

interface ParsedAces {
  /** The DACL flags field (between `D:` and the first ACE). */
  flags: string;
  aces: { type: string; flags: string; trustee: string }[];
}

function parseAces(sddl: string): ParsedAces {
  const body = sddl.slice(2); // drop "D:"
  const firstParen = body.indexOf("(");
  const flags = firstParen < 0 ? body : body.slice(0, firstParen);
  const aces: ParsedAces["aces"] = [];
  for (const match of body.matchAll(/\(([^)]*)\)/g)) {
    // SDDL ACE field order: type;flags;rights;object_guid;inherit_object_guid;trustee
    const parts = match[1]!.split(";");
    aces.push({
      type: (parts[0] ?? "").toUpperCase(),
      flags: (parts[1] ?? "").toUpperCase(),
      trustee: (parts[5] ?? "").toUpperCase(),
    });
  }
  return { flags: flags.toUpperCase(), aces };
}

/** Read the file's DACL as SDDL text via `icacls /save` (writes UTF-16LE). */
function readWindowsSddl(path: string): string {
  if (fileProtectionSeam.readSddl) return fileProtectionSeam.readSddl(path);
  const target = toNamespacedPath(resolve(path));
  const tmp = join(
    // /save writes the DACL into the output file we name (its second argument);
    // put it in the OS temp dir so nothing lands beside the credential.
    tmpdir(),
    "ans-acl-" + process.pid + "-" + randomBytes(6).toString("hex") + ".acl",
  );
  try {
    runTool(system32Tool("icacls.exe"), [target, "/save", tmp]);
    if (!existsSync(tmp)) throw new Error("icacls /save produced no output");
    const text = readFileSync(tmp).toString("utf16le");
    const line = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith("D:"))
      .pop();
    if (!line) throw new Error("icacls /save reported no DACL");
    return line;
  } finally {
    try { unlinkSync(tmp); } catch { /* temp cleanup only */ }
  }
}

function verifyWindowsSddl(
  sddl: string,
  subject: string,
  target: ProtectionTarget,
  allowInherited: boolean,
): OwnerOnlyResult {
  const { flags, aces } = parseAces(sddl);
  if (!allowInherited && !daclIsProtected(flags)) {
    return { ok: false, reason: "its Windows DACL still inherits permissions from the parent folder (" + sddl + ")" };
  }
  const allowed = allowedWindowsTrustees(subject);
  if (aces.length === 0) return { ok: false, reason: "its Windows DACL allows nobody (" + sddl + ")" };
  for (const ace of aces) {
    const tokens = aceFlagTokens(ace.flags);
    const inherited = tokens.includes("ID");
    if (inherited && !allowInherited) {
      return { ok: false, reason: "its Windows DACL contains an inherited entry for " + ace.trustee + " (" + sddl + ")" };
    }
    if (ace.type !== "A") {
      return { ok: false, reason: "its Windows DACL contains a non-allow entry (" + ace.type + ") for " + ace.trustee + " (" + sddl + ")" };
    }
    if (!allowed.has(ace.trustee)) {
      return { ok: false, reason: "its Windows DACL still allows " + ace.trustee + " (" + sddl + ")" };
    }
    // A directory must pass its boundary to children. An inherited ACE already
    // carries whatever the root set, so this requirement is for the root itself.
    if (!inherited && target === "directory" && !(tokens.includes("OI") && tokens.includes("CI"))) {
      return { ok: false, reason: "its Windows DACL does not inherit to new children (missing OI/CI) (" + sddl + ")" };
    }
    if (!inherited && target === "file" && (tokens.includes("OI") || tokens.includes("CI"))) {
      return { ok: false, reason: "its Windows DACL carries directory inheritance flags on a file (" + sddl + ")" };
    }
  }
  // Keep the owner able to use the file at all. `LA` is only this account when
  // it is the built-in Administrator (SID ends in -500); otherwise a DACL with
  // just SY + BA + LA does not grant the ordinary user anything.
  if (!aces.some((a) => a.trustee === subject.toUpperCase() || (a.trustee === "LA" && /-500$/.test(subject)))) {
    return { ok: false, reason: "its Windows DACL does not grant this account access (" + sddl + ")" };
  }
  return { ok: true };
}

/**
 * Verify `path` is readable only by `subject`, using the platform's own notion
 * of access control. Returns a structured reason instead of throwing.
 */
export function verifyOwnerOnly(
  path: string,
  subject: string,
  opts: OwnerOnlyOptions = {},
  platform: NodeJS.Platform = process.platform,
): OwnerOnlyResult {
  try {
    if (fileProtectionSeam.verify) {
      // The seam replaces the ACL check, matching the credential contract: a
      // stub that throws means "not owner-only".
      fileProtectionSeam.verify(path, platform);
      return { ok: true };
    }
    const st = statSync(path);
    const isDirectory = st.isDirectory();
    if (platform === "win32") {
      // Read the DACL only, not the owner. Inside a protected root the directory
      // is the boundary; outside one (a custom ANS_DB_PATH / ANS_PROJECT_DB) only
      // this ACL applies, and the owner can rewrite that DACL, so this is not a
      // hard boundary there. POSIX checks uid because its mode bits do not carry
      // ownership.
      return verifyWindowsSddl(readWindowsSddl(path), subject, isDirectory ? "directory" : "file", opts.allowInherited === true);
    }
    if (isDirectory) {
      const mode = st.mode & 0o777;
      if (mode !== 0o700) return { ok: false, reason: "its POSIX mode is " + mode.toString(8) + ", expected 700" };
      if (typeof process.getuid === "function" && process.getuid() !== undefined && st.uid !== process.getuid()) {
        return { ok: false, reason: "it is owned by another account (uid " + st.uid + ")" };
      }
      return { ok: true };
    }
    if (!st.isFile()) return { ok: false, reason: "it is not a regular file" };
    const mode = st.mode & 0o777;
    if (mode !== 0o600) return { ok: false, reason: "its POSIX mode is " + mode.toString(8) + ", expected 600" };
    if (typeof process.getuid === "function" && process.getuid() !== undefined && st.uid !== process.getuid()) {
      return { ok: false, reason: "it is owned by another account (uid " + st.uid + ")" };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: errorText(error) };
  }
}

const warned = new Set<string>();

/** One visible warning per key per process; best-effort paths must not flood. */
export function warnOwnerOnlyOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  process.stderr.write(message.endsWith("\n") ? message : message + "\n");
}

/** Tests only: forget cached SID and warning dedupe between cases. */
export function resetFileProtectionForTest(): void {
  cachedSid = undefined;
  warned.clear();
}
