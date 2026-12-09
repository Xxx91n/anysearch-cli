// Design: host-wiring 内部用的命令拼装——调用方拿到的要么是能直接复制的命令，要么是
// 一句说清为什么拼不出来的提示。这里不 import run.ts 或 render.ts。
// TODO(后续): doctor/host.ts 还手写 6 处同样的命令且不带 --project，下一步收进来。

import { samePath } from "@anysearch-cli/store";
import type { HostOp } from "./journal.js";
import { quoteForTargetShell, unsafeArgForShell } from "../install-layout.js";

/**
 * 一条 ans host 子命令的两种说法，一次算出来：
 * - command：能直接复制执行；项目路径含 cmd 会展开的 `%` 时没有。
 * - hint：人话兜底；没有 command 时说明在目标项目里跑、为什么拼不出来。
 * shortcut: 省不省 --project 只看进程当前目录和 projectRoot 是不是同一处；
 * 省掉时假定用户就在当前目录里粘，换到别的目录再跑会落到别的项目。
 */
export function hostCommandParts(
  verb: HostOp | "preview" | "status",
  hostId: string,
  opts: { projectRoot: string; extra?: readonly string[] },
): { command?: string; hint: string } {
  const base = [`ans host ${verb} ${hostId}`, ...(opts.extra ?? [])].join(" ");
  if (samePath(opts.projectRoot, process.cwd())) return { command: base, hint: base };
  if (unsafeArgForShell(opts.projectRoot)) {
    return { hint: `${base}（在目标项目里跑；项目路径含 %，没法拼成可直接复制的命令）` };
  }
  const command = `${base} --project ${quoteForTargetShell(opts.projectRoot)}`;
  return { command, hint: command };
}

/** status 的下一步：进程层失败时必须带 deep，否则重跑不到同一层。 */
export function repairParts(hostId: string, opts: { projectRoot: string; deep?: boolean }) {
  return hostCommandParts("repair", hostId, {
    projectRoot: opts.projectRoot,
    extra: opts.deep ? ["--verify=deep"] : [],
  });
}
