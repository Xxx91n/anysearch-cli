// 归属判定：内容里认不认得出本工具。键名只回答「看哪个位置」（槽位），
// 不回答「这块是谁的」。归属看两样证明：内容里的 command（接线证明，本文件）
// 和 journal 里我们写过的基线（写入证明，见 journal.ts）。
// 依据：command 里认得出我们的 bin（bin 名可含连字符，如 ans-hook-session-start），
// 或 CodeBuddy 文档形态 command 里的 @anysearch-cli/ 包路径。
//
// Design: 只认 command、不认 args — 包名写在 args 里（如 npx -y @anysearch-cli/mcp）
// 故意不认；按 args 认会把别人提到 anysearch 的手写条目当成自己的删掉。

const OUR_BIN_NAME = "(?:ans-hook-[a-z0-9-]+|ans-mcp|ans-plugin-server)(?:\\.(?:cmd|exe|bat|ps1))?";

/**
 * command 字段的归属信号：
 *   1) 命令首段是本工具的 bin（裸名、无空格路径或带引号路径，允许 Windows 可执行后缀），
 *      后紧跟空白或行尾；
 *   2) 或行首/空白/引号/路径分隔后出现 @anysearch-cli/ 包路径（CodeBuddy 文档形态）。
 * 无引号分支不允许空格，防止 /usr/bin/docker run ghcr.io/someone/ans-mcp、
 * ./wrapper.sh /path/to/ans-mcp、bash run-ans-mcp.sh 等多词命令绕过边界。
 */
const ANS_COMMAND_RE = new RegExp(
  [
    // 裸名或无空格路径作为命令首段：ans-mcp、/usr/local/bin/ans-mcp --stdio、C:\Users\me\ans-mcp.cmd
    `^\\s*(?:[^\\s"'/\\\\]*[/\\\\])*${OUR_BIN_NAME}(?=\\s|$)`,
    // 带引号路径作为命令首段（路径带空格时必须加引号）："/Program Files/ans-mcp.cmd" --stdio
    `^\\s*(["'])(?:[^"'/\\\\]*[/\\\\])*${OUR_BIN_NAME}\\1(?=\\s|$)`,
    // command 里直接带本工具包路径：npx -y @anysearch-cli/mcp、node "$(npm root -g)/@anysearch-cli/..."
    `(?:^|[\\s"'/\\\\])@anysearch-cli\\/`,
  ].join("|"),
);

/** 槽位里的内容算谁的：全是我们的 / 混着别人的 / 一个都认不出。 */
export type OwnershipState = "ours" | "mixed" | "none";

function countCommand(command: unknown, counts: { ours: number; theirs: number }): void {
  if (typeof command === "string" && ANS_COMMAND_RE.test(command)) counts.ours++;
  else counts.theirs++;
}

/** 检查单条钩子条目（自身的 command 和/或 hooks[] 子项），不钻进同级无关字段。 */
function inspectHookItem(item: unknown, counts: { ours: number; theirs: number }): void {
  if (item === null || typeof item !== "object" || Array.isArray(item)) return;
  const record = item as Record<string, unknown>;
  const hasCommand = Object.prototype.hasOwnProperty.call(record, "command");
  const hooks = Array.isArray(record.hooks) ? record.hooks : null;
  if (hasCommand) countCommand(record.command, counts);
  if (hooks) {
    for (const child of hooks) {
      if (child === null || typeof child !== "object" || Array.isArray(child)) continue;
      countCommand((child as Record<string, unknown>).command, counts);
    }
  }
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

/**
 * 单条钩子条目判定（给 json-hook-array 和 toml-array-table 用）：只看条目自己的
 * command 和单层 hooks[].command，不把其他无关字段当事件映射往下扫。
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
