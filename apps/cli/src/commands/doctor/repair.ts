// 用户根的权限修复：--fix-permissions 时显式重跑一遍权限 pass。
//
// Design: 「查」和「改」分开——修复只在这里改一次，数据层读的是它写下的记录
//（用户根里的 `.permissions.json`）。store 把失败警告写到注进来的 stderr；同进程的
// 去重可能已经吞掉那句，这里只在它没写时补一行，保证失败始终能在 stderr 看到。
// 结果只把原因交给数据层（--json 的第一行必须是 JSON）。

import { ensureUserRootProtected } from "@anysearch-cli/store";
import type { DoctorContext } from "./context";

export interface PermissionFixResult {
  /** 没收紧成功的原因；缺省表示成功，或者用户根还不存在（不算失败）。 */
  failure?: string;
}

export function runPermissionFix(
  ctx: Pick<DoctorContext, "env">,
  fix: typeof ensureUserRootProtected = ensureUserRootProtected,
  stderr: { write(message: string): unknown } = process.stderr,
): PermissionFixResult {
  const result = fix(ctx.env, (message) => stderr.write(message), { force: true });
  if (result.ok || result.missingRoot) return {};
  const failure = result.reason ?? "未知原因";
  // 只在 store 没写「没能收紧权限」那句时补行；别的警告（比如记录写不进去）不算。
  if (result.warned !== true) stderr.write("权限收紧没有成功：" + failure + "\n");
  return { failure };
}
