// 升级暂停记录（`~/.ans/.upgrade-pause.json`）的共享读取与字段校验。
// CLI 和 MCP daemon 都读这个文件：形状只认这一份。

import { readFileSync } from "node:fs";
import { ansUpgradePausePath } from "./ans-paths.js";

/** 一份构建的标识、版本、commit 和构建时间；缺的部分留 null，不补字符串。 */
export interface BuildStamp {
  /** `0.2.0+cbefccab`；这份构建没打标就是 null。 */
  buildId: string | null;
  version: string | null;
  commit: string | null;
  /** 构建时间；这份构建没记就是 null。 */
  builtAt: string | null;
}

/** `ans upgrade wait` 写完收尾后写下的暂停记录。 */
export interface PauseRecord {
  version: 1;
  gateId: string;
  gateOpenedAt: string | null;
  drainedAt: string;
  from: BuildStamp;
}

export function isBuildStamp(value: unknown): value is BuildStamp {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.buildId !== null && typeof record.buildId !== "string") return false;
  for (const key of ["version", "commit", "builtAt"]) {
    if (record[key] !== null && typeof record[key] !== "string") return false;
  }
  return true;
}

/** 读暂停记录；读不到或形状不对就当没有。 */
export function readUpgradePauseRecord(env: NodeJS.ProcessEnv = process.env): PauseRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(ansUpgradePausePath(env), "utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) return undefined;
  if (typeof record.gateId !== "string" || typeof record.drainedAt !== "string") return undefined;
  if (!isBuildStamp(record.from)) return undefined;
  return {
    version: 1,
    gateId: record.gateId,
    gateOpenedAt: typeof record.gateOpenedAt === "string" ? record.gateOpenedAt : null,
    drainedAt: record.drainedAt,
    from: record.from,
  };
}
