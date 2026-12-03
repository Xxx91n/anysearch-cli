// 用户根的权限修复：--fix-permissions 时显式重跑一遍权限 pass。
//
// Design: 「查」和「改」分开——修复只在这里改一次，数据层读的是它写下的记录
//（用户根里的 `.permissions.json`）。进度和失败原因都走 stderr（--json 的第一行必须是 JSON），
// 结果经 ctx.repair 进数据层。

import { ensureUserRootProtected } from "@anysearch-cli/store";
import type { DoctorContext } from "./context";

export interface PermissionFixResult {
  /** 没收紧成功的原因；缺省表示成功，或者用户根还不存在（不算失败）。 */
  failure?: string;
}

export function runPermissionFix(ctx: Pick<DoctorContext, "env">): PermissionFixResult {
  const result = ensureUserRootProtected(ctx.env, (message) => process.stderr.write(message), { force: true });
  if (result.ok || result.missingRoot) return {};
  const failure = result.reason ?? "未知原因";
  process.stderr.write("权限收紧没有成功：" + failure + "\n");
  return { failure };
}
