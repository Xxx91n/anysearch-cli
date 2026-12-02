// 探针起的是「刚写的这份产品」，不是 PATH 上的同名命令。包根用现有安装身份
// 判定的那一份；bin 的落点从产品 package.json 的 bin 映射读，别在这里再抄一遍
// 文件名。
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** 产品里某条命令的绝对落点。读不到映射时按完整产品的默认布局兜底。 */
export function productBin(root: string, command: string): string {
  try {
    const parsed = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      bin?: Record<string, unknown> | string;
    };
    if (typeof parsed.bin === "object" && parsed.bin !== null) {
      const rel = parsed.bin[command];
      if (typeof rel === "string" && rel) return join(root, rel);
    }
  } catch {
    // 包清单读不了就按下一行的默认布局。
  }
  return join(root, "bin", command + ".cjs");
}
