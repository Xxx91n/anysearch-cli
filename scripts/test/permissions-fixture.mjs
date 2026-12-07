// File-only permission fixtures: make a file unreadable or read-only, prove the
// platform actually enforces it, and hand back a restore function. Only EACCES
// and EPERM mean "permissions did this"; anything else is a real failure.
//
// Directories are not handled here: readFileSync on a directory throws EISDIR,
// so check-skills.test.mjs keeps its own readdir-based probe for directories.
import { chmodSync, readFileSync, writeFileSync } from "node:fs";

function isPermissionError(error) {
  const code = error?.code;
  return code === "EACCES" || code === "EPERM";
}

function restorePermissions(file) {
  try {
    chmodSync(file, 0o644);
  } catch (error) {
    if (!isPermissionError(error) && error?.code !== "ENOENT") throw error;
  }
}

/** Make a file unreadable; returns a restore function, or null when the platform did not enforce it. */
export function makeUnreadable(t, file) {
  try {
    chmodSync(file, 0o000);
  } catch (error) {
    if (!isPermissionError(error)) throw error;
    t.skip("cannot change file permissions here");
    return null;
  }
  try {
    readFileSync(file);
  } catch (error) {
    if (!isPermissionError(error)) {
      restorePermissions(file);
      throw error;
    }
    return () => restorePermissions(file);
  }
  restorePermissions(file);
  t.skip("this machine does not enforce file permissions");
  return null;
}

/** Make a file readable but not writable; returns a restore function, or null when the platform did not enforce it. */
export function makeReadOnly(t, file) {
  const original = readFileSync(file, "utf8");
  try {
    chmodSync(file, 0o444);
  } catch (error) {
    if (!isPermissionError(error)) throw error;
    t.skip("cannot change file permissions here");
    return null;
  }
  try {
    writeFileSync(file, original);
  } catch (error) {
    if (!isPermissionError(error)) {
      restorePermissions(file);
      throw error;
    }
    return () => {
      restorePermissions(file);
      writeFileSync(file, original);
    };
  }
  restorePermissions(file);
  t.skip("this machine does not enforce file permissions");
  return null;
}
