// Builtins-only atomic JSON temp-file helpers shared by local discovery registries.
//
// Design: serialize and validate JSON before touching disk, cap the sibling
// temp prefix to 120 UTF-8 bytes so long domain names cannot hit ENAMETOOLONG,
// create with `wx` (mode 0600), and only unlink in finally when EEXIST did not
// prove another writer already owned that path.
import { randomBytes } from "node:crypto";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const MAX_TEMP_PREFIX_BYTES = 120;

function trimUtf8Prefix(text: string, maxBytes: number = MAX_TEMP_PREFIX_BYTES): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const len = Buffer.byteLength(ch, "utf8");
    if (bytes + len > maxBytes) break;
    out += ch;
    bytes += len;
  }
  return out;
}

/** Extract the string errno `code` from an unknown error, if present. */
export function errorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

/** Unique hidden temp path beside `filePath` (UTF-8-capped prefix + pid + random suffix). */
export function uniqueTempBeside(filePath: string): string {
  const prefix = trimUtf8Prefix(basename(filePath));
  return join(
    dirname(filePath),
    "." + prefix + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp",
  );
}

/**
 * Write JSON exclusively (`wx`, mode 0600) to `tmpPath`, run `use`, and unlink
 * `tmpPath` in finally unless `EEXIST` proved another writer owned it.
 */
export function withJsonTempPath<T>(
  tmpPath: string,
  value: unknown,
  use: (tmp: string, serialized: string) => T,
): T {
  const serialized = JSON.stringify(value);
  if (typeof serialized !== "string") {
    throw new TypeError("value is not JSON-serializable");
  }
  let ownTemp = true;
  try {
    try {
      writeFileSync(tmpPath, serialized + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    } catch (error) {
      if (errorCode(error) === "EEXIST") ownTemp = false;
      throw error;
    }
    return use(tmpPath, serialized);
  } finally {
    if (ownTemp) {
      try { unlinkSync(tmpPath); } catch { /* renamed, linked, or never created */ }
    }
  }
}

/** Create a unique sibling JSON temp file for `filePath`, run `use`, and always clean up. */
export function withJsonTempFile<T>(
  filePath: string,
  value: unknown,
  use: (tmp: string, serialized: string) => T,
): T {
  return withJsonTempPath(uniqueTempBeside(filePath), value, use);
}

/** Write JSON atomically to `filePath` (mode 0600 on POSIX; cleans up on error). */
export function writeJsonAtomic(filePath: string, value: unknown): void {
  withJsonTempFile(filePath, value, (tmp) => {
    renameSync(tmp, filePath);
  });
}
