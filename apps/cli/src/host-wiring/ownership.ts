// 归属判定：内容里认不认得出本工具。键名只回答「看哪个位置」（槽位），
// 不回答「这块是谁的」。归属看两样证明：内容里的 command（接线证明，本文件）
// 和 journal 里我们写过的基线（写入证明，见 journal.ts）。
// 依据：command 里认得出我们的 bin（bin 名可含连字符，如 ans-hook-session-start），
// 或 CodeBuddy 文档形态 command 里的 @anysearch-cli/ 包路径。
//
// Design: 只认 command、不认 args — 包名写在 args 里（npx -y @anysearch-cli/mcp）
// 明确定为认不出；按 args 认会把手写条目里提到 anysearch 的别人的条目当成自己的
// 删掉（#789 拍板，hook 那边 #434 已经踩过这个坑）。

/** command 字段的归属信号：本工具 bin 或本工具包路径。 */
export const ANS_COMMAND_RE = /(?:ans-hook-[a-z0-9-]+|ans-mcp|ans-plugin-server|@anysearch-cli\/)/;

/** 槽位里的内容算谁的：全是我们的 / 混着别人的 / 一个都认不出。 */
export type OwnershipState = "ours" | "mixed" | "none";

/**
 * 内容判定：一个槽位里的值算谁的。
 * 递归找 command 字段——MCP 条目只有一层；antigravity 命名钩子多两层
 * （事件 → 条目数组 → hooks[] → command），全部认得出才是 ours。
 * 只认 command、不认 args，理由见文件头的 Design 注释。
 */
export function classifyOwnership(value: unknown): OwnershipState {
  let ours = 0;
  let theirs = 0;
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (node === null || typeof node !== "object") return;
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      if (key === "command") {
        if (typeof child === "string" && ANS_COMMAND_RE.test(child)) ours++;
        else theirs++;
        continue;
      }
      visit(child);
    }
  };
  visit(value);
  if (ours === 0) return "none";
  return theirs === 0 ? "ours" : "mixed";
}
