// 探针起的是「刚写的这份产品」，不是 PATH 上的同名命令。所以先找产品根，再
// 走 <根>/bin/<bin>，命令行固定 process.execPath + 那个 .cjs。
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PRODUCT_MCP_BIN = "bin/ans-mcp.cjs";

/**
 * 从本模块的位置往上找产品根（同时有 package.json 和 bin/ans-mcp.cjs 的那层）。
 * 源码跑（src/host-wiring/verify）和打包后（dist/index.js）深度不一样，所以
 * 不写死 `..` 的层数。找不到 → undefined，让调用方把「产品不在」写成失败。
 */
export function findProductRoot(start: string = dirname(fileURLToPath(import.meta.url))): string | undefined {
  let dir = resolve(start);
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, "package.json")) && existsSync(join(dir, PRODUCT_MCP_BIN))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** 产品里某个 bin 的绝对路径。 */
export function productBin(root: string, bin: string): string {
  return join(root, "bin", bin);
}
