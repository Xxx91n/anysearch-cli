// 升级暂停记录（`~/.ans/.upgrade-pause.json`）的共享读取与字段校验。
// CLI 和 MCP daemon 都要判断升级是否还在暂停：形状只认这一份，避免两处各写一遍。

import { readFileSync } from "node:fs";
import { ansUpgradePausePath } from "./ans-paths";

/** 一份构建的标识、版本、commit 和构建时间；缺的部分留 null。 */
export interface UpgradeBuildStamp {
  buildId: string | null;
  version: string | null;
  commit: string | null;
  builtAt: string | null;
}

/** `ans upgrade wait` 写完收尾后写下的暂停记录。 */
export interface UpgradePauseRecord {
  version: 1;
  gateId: string;
  gateOpenedAt: string | null;
  drainedAt: string;
  from: UpgradeBuildStamp;
}

export function isBuildStamp(value: unknown): value is UpgradeBuildStamp {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.buildId !== null && typeof record.buildId !== "string") return false;
  for (const key of ["version", "commit", "builtAt"]) {
    if (record[key] !== null && typeof record[key] !== "string") return false;
  }
  return true;
}

/**
 * 读暂停记录。没有、坏了、形状不对，一律当作「没有」：读不出来的最坏结果是让人
 * 重走一遍 `ans upgrade wait`，比让 `ans upgrade status` 跟着挂掉好。
 */
export function readUpgradePauseRecord(env: NodeJS.ProcessEnv = process.env): UpgradePauseRecord | undefined {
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
