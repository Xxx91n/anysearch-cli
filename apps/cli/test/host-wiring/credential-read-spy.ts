import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";

/** 记录观察窗口内的所有文件读取；调用方按路径后缀筛选凭据文件。 */
export function observeCredentialReads(t: TestContext): string[] {
  const original = fs.readFileSync;
  const reads: string[] = [];
  const spy = t.mock.method(fs, "readFileSync", ((path: fs.PathOrFileDescriptor, options?: unknown) => {
    reads.push(String(path));
    return Reflect.apply(original, fs, [path, options]);
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
  });
  return reads;
}
