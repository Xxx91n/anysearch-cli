// Shared entry-point check for executable scripts: resolve paths so a symlinked
// invoke path still runs the script's main logic.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// Design: native realpath throws on mapped/SUBST drives on Windows — fall back
// to the lexical path instead of misreading the script as a plain import.
function resolved(value) {
  try {
    return fs.realpathSync.native(value);
  } catch {
    return path.resolve(value);
  }
}

/** True when this module URL is the script Node was asked to run. */
export function isEntryPoint(moduleUrl) {
  if (!process.argv[1]) return false;
  let selfPath;
  try {
    selfPath = fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
  const self = resolved(selfPath);
  const entry = resolved(process.argv[1]);
  return process.platform === "win32" ? self.toLowerCase() === entry.toLowerCase() : self === entry;
}
