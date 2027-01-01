// 写本地发现文件用的临时文件工具（只用 Node 内置模块）。
//
// Design: 先序列化并校验 JSON 再建临时文件，临时名前缀限 120 UTF-8 字节防
// ENAMETOOLONG，wx 0600 独占建文件，仅在非 EEXIST 时清理 — 避免写出非法
// JSON、撑爆文件名上限或误删并发写入方的临时文件。
import { randomBytes } from "node:crypto";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const MAX_TEMP_PREFIX_BYTES = 120;

function trimUtf8Prefix(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= MAX_TEMP_PREFIX_BYTES) return text;
  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const len = Buffer.byteLength(ch, "utf8");
    if (bytes + len > MAX_TEMP_PREFIX_BYTES) break;
    out += ch;
    bytes += len;
  }
  return out;
}

/** 读错误对象上的字符串 errno `code`。 */
export function errorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

/** 在 `filePath` 同目录生成唯一隐藏临时路径（前缀限 120 UTF-8 字节，空时兜底 "tmp"）。 */
export function uniqueTempBeside(filePath: string): string {
  const prefix = trimUtf8Prefix(basename(filePath)) || "tmp";
  return join(
    dirname(filePath),
    "." + prefix + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp",
  );
}

/** 把 JSON 以 `wx` + `0600` 写入 `tmpPath`，跑完 `use` 后删掉自己建的临时文件（撞 `EEXIST` 不删）。 */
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

/** 在 `filePath` 旁建唯一临时 JSON 文件，执行 `use` 并清理自己建的临时文件。 */
export function withJsonTempFile<T>(
  filePath: string,
  value: unknown,
  use: (tmp: string, serialized: string) => T,
): T {
  return withJsonTempPath(uniqueTempBeside(filePath), value, use);
}

/** 原子写 JSON 到 `filePath`（POSIX 0600，失败时清理自己建的临时文件）。 */
export function writeJsonAtomic(filePath: string, value: unknown): void {
  withJsonTempFile(filePath, value, (tmp) => {
    renameSync(tmp, filePath);
  });
}
