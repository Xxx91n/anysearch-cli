import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";

/** 记录本轮读过的文件；用完后自动恢复 node:fs 的 ESM 绑定。 */
export function observeCredentialReads(t: TestContext): string[] {
  const original = fs.readFileSync;
  const reads: string[] = [];
  t.mock.method(fs, "readFileSync", ((path: fs.PathOrFileDescriptor, options?: unknown) => {
    reads.push(String(path));
    return Reflect.apply(original, fs, [path, options]);
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return reads;
}
