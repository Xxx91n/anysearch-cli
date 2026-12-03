// 归属判定：内容里认不认得出本工具。键名只回答「看哪个位置」（槽位），
// 不回答「这块是谁的」。归属看两样证明：内容里的 command（接线证明，本文件）
// 和 journal 里我们写过的基线（写入证明，见 journal.ts）。
// 依据：command 首段认得出本产品的接线 bin（派生自 PRODUCT_COMMANDS），或由
// node/npx/pnpm dlx/bunx 等解释器直接启动 @anysearch-cli/ 包入口。
//
// Design: 只认 command、不认 args — 包名拆在 args 里（如 command: "npx",
// args: ["-y", "@anysearch-cli/mcp"]）故意不认；按 args 认会把别人提到 anysearch
// 的手写条目当成自己的删掉。

import { PRODUCT_COMMANDS, PRODUCT_SCOPE, MANAGED_PACKAGE_SEGMENT_PATTERN } from "../install-layout.js";
import { escapeRegex } from "../regex-escape.js";

const WIN_EXT = "(?:\\.(?:cmd|exe|bat|ps1))?";

/** 命令首段：支持裸名、无空格路径，或用成对引号包住的含空格路径（不引入捕获组）。 */
function leadingCommand(nameExpr: string): string {
  return `(?:(?:[^\\s"'/\\\\]*[/\\\\])*${nameExpr}|"(?:[^"/\\\\]*[/\\\\])*${nameExpr}"|'(?:[^'/\\\\]*[/\\\\])*${nameExpr}')`;
}

// 接线 bin、包 scope 与包名段正则都从 install-layout 派生，跟产品清单共用同一份真源。
// 按长度降序排，防止将来出现公共前缀命令名时短分支抢先匹配。
const WIRING_BINS = PRODUCT_COMMANDS.filter((name) => name !== "ans")
  .sort((a, b) => b.length - a.length);
const PACKAGE_SCOPE = escapeRegex(PRODUCT_SCOPE);

const OUR_BIN_NAME = `(?:${WIRING_BINS.map(escapeRegex).join("|")})${WIN_EXT}`;
const PKG_RUNNER = `(?:${leadingCommand(`(?:npx|bunx)${WIN_EXT}`)}|${leadingCommand(`pnpm${WIN_EXT}`)}\\s+dlx)`;
// MANAGED_PACKAGE_SEGMENT_PATTERN 本身是正则字符类源码（见 install-layout.ts），故意不套 escapeRegex。
const PKG_SPEC = `${PACKAGE_SCOPE}\\/${MANAGED_PACKAGE_SEGMENT_PATTERN}(?:@[^\\s"']+)?`;
const NODE_RUNTIME = leadingCommand(`node${WIN_EXT}`);
const PKG_ENTRY_CORE = `[/\\\\]${PACKAGE_SCOPE}[/\\\\]${MANAGED_PACKAGE_SEGMENT_PATTERN}[/\\\\]`;
const ENTRY_EXT = `\\.[cm]?js`;

/**
 * command 字段的归属信号：
 *   1) 命令首段是本产品接线 bin（裸名、无空格路径或带引号路径，支持 Windows 后缀），后跟空白或行尾；
 *   2) 包执行器（npx / bunx / pnpm dlx）直接跑本作用域下的包（允许 @version 后缀）；
 *   3) node 直接跑本作用域包内的 JS 入口文件（兼容正反斜杠与带引号路径）。
 * 这样 npm i -g @anysearch-cli/cli、docker run -v /opt/@anysearch-cli/...、
 * sh -c 'ls /data/@anysearch-cli'、node -e "...@anysearch-cli/..." 都不会被误判成本工具。
 */
const ANS_COMMAND_PATTERNS: readonly RegExp[] = [
  // 本产品接线 bin 首段：ans-mcp、/usr/local/bin/ans-mcp --stdio、"/Program Files/ans-mcp.cmd"
  new RegExp(`^\\s*${leadingCommand(OUR_BIN_NAME)}(?=\\s|$)`),
  // 包执行器直接启动：npx -y @anysearch-cli/mcp、pnpm.cmd dlx @anysearch-cli/mcp、"C:\...\npx.cmd" -y @anysearch-cli/mcp
  new RegExp(`^\\s*${PKG_RUNNER}(?:\\s+(?:-y|--yes))*\\s+(?:${PKG_SPEC}|"${PKG_SPEC}"|'${PKG_SPEC}')(?=\\s|$)`),
  // node 直接启动包内入口文件（含 Windows 反斜杠和带引号含空格解释器路径）
  new RegExp(
    `^\\s*${NODE_RUNTIME}\\s+(?:[^\\s"']*${PKG_ENTRY_CORE}[^\\s"']+${ENTRY_EXT}|"[^"]*${PKG_ENTRY_CORE}[^"]+${ENTRY_EXT}"|'[^']*${PKG_ENTRY_CORE}[^']+${ENTRY_EXT}')(?=\\s|$)`,
  ),
];

function isOurCommand(command: unknown): boolean {
  return typeof command === "string" && ANS_COMMAND_PATTERNS.some((re) => re.test(command));
}

/** 槽位里的内容算谁的：全是我们的 / 混着别人的 / 一个都认不出。 */
export type OwnershipState = "ours" | "mixed" | "none";

function countCommand(command: unknown, counts: { ours: number; theirs: number }): void {
  if (isOurCommand(command)) counts.ours++;
  else counts.theirs++;
}

function inspectHookList(hooks: readonly unknown[], counts: { ours: number; theirs: number }): void {
  for (const child of hooks) {
    if (child === null || typeof child !== "object" || Array.isArray(child)) continue;
    countCommand((child as Record<string, unknown>).command, counts);
  }
}

/** 检查单条钩子条目（自身的 command 和/或 hooks[] 子项），不钻进同级无关字段。 */
function inspectHookItem(item: unknown, counts: { ours: number; theirs: number }): void {
  if (item === null || typeof item !== "object" || Array.isArray(item)) return;
  const record = item as Record<string, unknown>;
  const hasCommand = Object.prototype.hasOwnProperty.call(record, "command");
  const hooks = Array.isArray(record.hooks) ? record.hooks : null;
  if (hasCommand) countCommand(record.command, counts);
  if (hooks) inspectHookList(hooks, counts);
  if (!hasCommand && !hooks) {
    // 钩子数组里既没写 command 也没包 hooks[] 的外部条目（例如 url/prompt 钩子），
    // 计入别人的条目，免得跟我们的条目混在一起时被整条删掉。
    counts.theirs++;
  }
}

function verdictFrom(counts: { ours: number; theirs: number }): OwnershipState {
  if (counts.ours === 0) return "none";
  return counts.theirs === 0 ? "ours" : "mixed";
}

/** 单层 hooks[] 数组判定（给 Codex [[hooks.X]] 的 hooks 字段用）。 */
export function classifyHookList(hooks: unknown): OwnershipState {
  if (!Array.isArray(hooks)) return "none";
  const counts = { ours: 0, theirs: 0 };
  inspectHookList(hooks, counts);
  return verdictFrom(counts);
}

/**
 * 单条钩子条目判定（给 json-hook-array 用）：只看条目自己的 command 和单层
 * hooks[].command，不把其他无关字段当事件映射往下扫。
 */
export function classifyHookEntry(entry: unknown): OwnershipState {
  const counts = { ours: 0, theirs: 0 };
  inspectHookItem(entry, counts);
  return verdictFrom(counts);
}

/**
 * 内容判定：一个槽位里的值算谁的。
 * MCP 条目和钩子条目只看自身的 command / hooks[]（不扫 headers / meta / args / env）；
 * antigravity 命名钩子映射（顶层无 command / hooks）往里走各事件数组再逐项判。
 */
export function classifyOwnership(value: unknown): OwnershipState {
  const counts = { ours: 0, theirs: 0 };
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(record, "command") || Array.isArray(record.hooks)) {
      inspectHookItem(record, counts);
    } else {
      for (const child of Object.values(record)) {
        if (Array.isArray(child)) {
          for (const item of child) inspectHookItem(item, counts);
        }
      }
    }
  }
  return verdictFrom(counts);
}
