// 安装层：这一份装的是哪版、装在哪、跑它的 Node 够不够、完整产品的命令齐不齐。
//
// Design: 这一层只吃 identity，不碰 HOME、不读配置、不联网，所以测试直接喂一个
// 造好的上下文就能断言四行，不用为了安装检查起整条 ans doctor。四行顺序就是人
// 读报告里的顺序：版本 → 安装位置 → 运行时 Node → 完整产品的 bin。

import { readFileSync } from "node:fs";
import path from "node:path";
import { describeIdentity } from "../../build-identity";
import type { DiagEntry } from "../../diagnostics";
import { binOnPath } from "../../host-wiring/hosts";
import { PRODUCT_COMMANDS } from "../../install-layout";
import type { DoctorContext } from "./context";

function readNodeFloor(packageRoot: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
      engines?: { node?: unknown };
    };
    const floor = parsed.engines?.node;
    return typeof floor === "string" ? floor : null;
  } catch {
    return null;
  }
}

function parseVersion(value: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** 只认 `>=X.Y.Z` 这种写法；认不出来就返回 null，不猜。 */
function meetsFloor(running: string, floor: string): boolean | null {
  const match = /^>=\s*(\d+)\.(\d+)\.(\d+)/.exec(floor);
  if (!match) return null;
  const actual = parseVersion(running);
  if (!actual) return null;
  const wanted: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let index = 0; index < 3; index += 1) {
    if (actual[index] > wanted[index]) return true;
    if (actual[index] < wanted[index]) return false;
  }
  return true;
}

export function produceInstall(ctx: DoctorContext): DiagEntry[] {
  const { identity } = ctx;
  const entries: DiagEntry[] = [];

  entries.push({
    layer: "install",
    name: "版本",
    // 没打标就是没法核对版本号，报"未检查"比报"可用"诚实。
    state: identity.buildId ? "ready" : "unchecked",
    mode: "offline",
    detail: describeIdentity(identity),
  });

  entries.push({
    layer: "install",
    name: "安装位置",
    state: "ready",
    mode: "offline",
    detail: identity.packageRoot,
  });

  const floor = readNodeFloor(identity.packageRoot);
  const running = process.versions.node;
  const meets = floor ? meetsFloor(running, floor) : null;
  if (meets === null) {
    entries.push({
      layer: "install",
      name: "运行时 Node",
      state: "unchecked",
      mode: "offline",
      detail: floor
        ? `当前 ${running}，包里的 engines.node 写法认不出来：${floor}`
        : `当前 ${running}，包里没有 engines.node，核对不了下限`,
    });
  } else if (meets) {
    entries.push({
      layer: "install",
      name: "运行时 Node",
      state: "ready",
      mode: "offline",
      detail: `${running}，满足 ${floor}`,
    });
  } else {
    entries.push({
      layer: "install",
      name: "运行时 Node",
      state: "failed",
      mode: "offline",
      detail: `${running}，低于包要求的 ${floor}`,
    });
  }

  const missing = PRODUCT_COMMANDS.filter((bin) => !binOnPath(bin));
  if (missing.length === 0) {
    entries.push({
      layer: "install",
      name: "完整产品的 bin",
      state: "ready",
      mode: "offline",
      detail: `${PRODUCT_COMMANDS.length} 个都在 PATH 上`,
    });
  } else {
    entries.push({
      layer: "install",
      name: "完整产品的 bin",
      state: "unconfigured",
      mode: "offline",
      detail: `PATH 上缺 ${missing.join(", ")}；从检出直接跑时正常，装好以后应该都在`,
    });
  }

  return entries;
}
