// Shared entry-point check for executable scripts, so a symlinked invoke path
// still runs the script's main logic.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** True when this module URL is the script Node was asked to run. */
export function isEntryPoint(moduleUrl) {
  if (!process.argv[1]) return false;
  try {
    const self = fs.realpathSync.native(fileURLToPath(moduleUrl));
    const entry = fs.realpathSync.native(path.resolve(process.argv[1]));
    return process.platform === "win32" ? self.toLowerCase() === entry.toLowerCase() : self === entry;
  } catch {
    return false;
  }
}
