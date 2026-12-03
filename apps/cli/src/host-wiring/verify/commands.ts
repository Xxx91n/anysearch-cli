// 探针起的是「刚写的这份产品」，不是 PATH 上的同名命令。包根用现有安装身份
// 判定的那一份；bin 的落点从产品 package.json 的 bin 映射读，别在这里再抄一遍
// 文件名。读不到映射就把原因带回去，别猜一个路径再让 existsSync 报错。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { errorText } from "../../error-text.js";

export type ProductBin = { ok: true; path: string } | { ok: false; detail: string };

/** 产品里某条命令的绝对落点。 */
export function productBin(root: string, command: string): ProductBin {
  let parsed: { bin?: unknown };
  try {
    parsed = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { bin?: unknown };
  } catch (error) {
    return { ok: false, detail: `读不了 ${root}/package.json：${errorText(error)}` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, detail: `${root}/package.json 不是对象` };
  }
  if (typeof parsed.bin !== "object" || parsed.bin === null || Array.isArray(parsed.bin)) {
    return { ok: false, detail: `${root}/package.json 没有可用的 bin 映射` };
  }
  const rel = (parsed.bin as Record<string, unknown>)[command];
  if (typeof rel !== "string" || rel.length === 0) {
    return { ok: false, detail: `${root}/package.json 里没有 ${command} 这条 bin` };
  }
  return { ok: true, path: join(root, rel) };
}
