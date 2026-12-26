// Shared entry-point check for executable scripts: resolve paths so a symlinked
// invoke path still runs the script's main logic.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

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
  const self = resolved(fileURLToPath(moduleUrl));
  const entry = resolved(path.resolve(process.argv[1]));
  return process.platform === "win32" ? self.toLowerCase() === entry.toLowerCase() : self === entry;
}
