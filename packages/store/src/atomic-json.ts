// Builtins-only atomic JSON writer shared by local discovery registries.
//
// Design: write to a unique sibling temp file (`wx`, mode 0600) and rename
// into place, always unlinking the temp path in finally — avoids colliding
// with concurrent writers or a fixed `.tmp` sibling while staying free of
// store/native dependencies.
import { randomBytes } from "node:crypto";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Unique hidden temp path beside `filePath` (pid + random suffix). */
export function uniqueTempBeside(filePath: string): string {
  return join(
    dirname(filePath),
    "." + basename(filePath) + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp",
  );
}

/** Write JSON atomically to `filePath` (mode 0600 on POSIX; cleans up on error). */
export function writeJsonAtomic(filePath: string, value: unknown): void {
  const tmp = uniqueTempBeside(filePath);
  try {
    writeFileSync(tmp, JSON.stringify(value) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(tmp, filePath);
  } finally {
    try { unlinkSync(tmp); } catch { /* renamed or never created */ }
  }
}
