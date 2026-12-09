// Design: 人读文本集中在这里，机器契约留在 report.ts。这里只拼字符串、不写
// stdout，也不 import run.ts；这样文案怎么改都不会碰到 JSON 信封。

import type { HostPlan, PlanMode, UnitActionKind } from "./plan.js";
import { planConflictUnits } from "./plan.js";
import { CHECK_LAYER_LABELS, checkDetailFirstLine, checkDetailLines, type HostOp, type JournalCheck, type JournalEntry } from "./journal.js";
import type { HostStatusCapabilityBlock, HostStatusVerificationBlock } from "./report.js";
import type { StatusView } from "./status.js";
import { repairParts } from "./commands.js";

/** 单元动作的记号：+ 新增 / ~ 更新 / - 移除 / = 不动 / · 无事 / ! 冲突。 */
export function actionMark(action: UnitActionKind): string {
  return action === "add" ? "+"
    : action === "replace" ? "~"
    : action === "remove" ? "-"
    : action === "unchanged" ? "="
    : action === "n/a" ? "·"
    : "!";
}

/** 状态记号：在位 ✓、缺 ·，其余（~ 老版本、! 冲突/阻塞）沿用动作记号。 */
const STATUS_MARK: Partial<Record<UnitActionKind, string>> = { unchanged: "✓", add: "·" };

export function statusMark(action: UnitActionKind): string {
  return STATUS_MARK[action] ?? actionMark(action);
}

/** 计划 → 预览文本（记号见 actionMark）。 */
export function renderPlan(plan: HostPlan, mode: PlanMode): string[] {
  const lines: string[] = [];
  for (const file of plan.files) {
    // 移除方向不会新建文件，「将新建」只对写入方向成立。
    const absent = file.exists ? "" : mode === "remove" ? "（不存在）" : "（不存在，将新建）";
    lines.push(`文件 ${file.absPath}${absent}`);
    for (const unit of file.units) {
      lines.push(`  ${actionMark(unit.action)} ${unit.unit.id}：${unit.note}`);
    }
  }
  return lines;
}

/** 操作方向的人话标签。preview 就是 connect 的预览，共用「接入」。 */
export function opLabelOf(op: HostOp | "preview"): string {
  if (op === "preview" || op === "connect") return "接入";
  return op === "repair" ? "修复" : "移除";
}

export const FOREIGN_KEPT_PHRASE = "没有我们的条目（上面点名的是别人的，保留）";
export const UNTOUCHED_PHRASE = { "dry-run": "本次一个字节都没写", real: "文件一个都没动" } as const;
export const INTERRUPTION_PHRASE = { "dry-run": "中断也没续上（上面那条）", real: "中断没续上，所以不退 0" } as const;

/** 收尾验证不过的结论句：dry-run 和真跑共用一句，省得一边改一处忘一处。 */
export function closeoutFailedLine(prefix: string): string {
  return `${prefix}上次没做完的操作没法安全收尾——现状跟那条记录对不上，看上面 ! 的行；没把没验证的记成完成。`;
}

/** 拦路的冲突/阻塞，一行一条。 */
function conflictLines(plan: HostPlan): string[] {
  return planConflictUnits(plan).map(({ file, unit }) => `  ! ${file.absPath} → ${unit.unit.id}：${unit.note}`);
}

/** 移除时点名「同名但不是本工具的」条目：退 0 不等于什么都没发生，不能只说幂等。 */
export function foreignKeptLines(plan: HostPlan): string[] {
  return plan.files.flatMap((file) => file.units
    .filter((unit) => unit.action === "n/a" && unit.ownership === "none")
    .map((unit) => `  · ${file.absPath} → ${unit.unit.id}：${unit.note}`));
}

/** 写前现场跟计划对不上：三种原因共用同一句尾巴，别一边改一边漏。 */
export function preWriteConflictLine(absPath: string, reason: string): string {
  return `  ! ${absPath}：${reason}——保留现场不覆盖，重新跑一次本命令再试\n`;
}

/** 写前重读没过：前缀只说这件事，尾巴由调用点补；停不停由调用方决定。 */
export function preWriteBlockedLine(absPath: string, reason: string, tail = ""): string {
  return `  ! ${absPath}：写前重读失败——${reason}${tail}\n`;
}

/**
 * 早退 / 冲突时被一起放弃的写入、删除；不点名，人会以为只差冲突那一条。
 * 调用方只传还没落盘的文件：中途停下时，已经写成的前序文件不能再说成放弃。
 * hint 是修法句子：冲突早退和写前重读停下的下一步不一样。
 */
export function abandonedBlock(files: HostPlan["files"], hint: string): string[] {
  const lines = files.flatMap((file) => file.units
    .filter((unit) => unit.action === "add" || unit.action === "replace" || unit.action === "remove")
    .map((unit) => `  ${actionMark(unit.action)} ${file.absPath} → ${unit.unit.id}：${unit.note}`));
  if (lines.length === 0) return [];
  return [`这次一起放弃的改动（${hint}）：`, ...lines];
}

/**
 * 冲突/阻塞的早退报告（非 dry-run：计划没打印过，冲突要在这里列）。
 * foreignKept 由调用方算好：同一份移除名单既在这里点名，也用于后面的结论句。
 */
export function renderBlocked(
  plan: HostPlan,
  op: HostOp | "preview",
  foreignKept: readonly string[],
): string[] {
  return [
    `发现问题，这次${opLabelOf(op)}没有动任何文件（先处理下面这些再来）：`,
    ...conflictLines(plan),
    ...foreignKept,
    ...abandonedBlock(plan.files, "冲突处理完再跑一次"),
  ];
}

const DETAIL_PREVIEW_LINES = 3;
const DETAIL_PREVIEW_CHARS = 300;

function clipDetailLine(line: string): string {
  return line.length > DETAIL_PREVIEW_CHARS ? `${line.slice(0, DETAIL_PREVIEW_CHARS)}…` : line;
}

/** 中断记录那一行提示：有活要干时写完的新记录会把它收掉，没活干就只能先跑 repair。
 *  dry-run 和真跑共用这一句——同一份现场不给两种说法。 */
export function interruptionNotice(
  pending: JournalEntry,
  hostId: string,
  writes: boolean,
  projectRoot: string,
): string {
  return writes
    ? `发现上次 ${pending.op} 没做完（${pending.ts} 开始的那次）；本次写完会记一条新记录，把那次的收尾一起补掉。\n`
    : `发现上次 ${pending.op} 没做完（${pending.ts} 开始的那次）——先跑 ${repairParts(hostId, { projectRoot }).hint} 收尾。\n`;
}

/**
 * 验证结论的人话：成功也印 detail 和 provenance，不藏进 --verbose。
 * detail 可能带 stderr 原文（token、URL、用户路径），终端/CI 日志只印前几行
 * 和前几百字；完整内容留在 0600 的 journal 里。
 */
export function renderVerifyChecks(checks: JournalCheck[], limitation?: string): string[] {
  if (checks.length === 0) return [];
  const lines = ["装完验证（探针跑的是当前这份产品）："];
  for (const check of checks) {
    lines.push(`  ${check.state === "ok" ? "✓" : "!"} ${CHECK_LAYER_LABELS[check.layer]}（${check.ms}ms）`);
    const detailLines = checkDetailLines(check);
    for (const raw of detailLines.slice(0, DETAIL_PREVIEW_LINES)) {
      lines.push(`     ${clipDetailLine(raw)}`);
    }
    if (detailLines.length > DETAIL_PREVIEW_LINES) {
      lines.push("     （完整内容见 journal 的 checks.detail）");
    }
    if (check.provenance) lines.push(`     来源：${check.provenance}`);
  }
  if (limitation) lines.push(`     注意：${limitation}`);
  return lines;
}

/** 能力层的 provider / model 文案：两处共用一份，别一边改一边漏。 */
export function capabilityLabel(block: HostStatusCapabilityBlock["provider"]): string {
  if (!block.configured) return "未配置";
  if (block.source) return `已配置（${block.source} 层）`;
  return "已配置（来源未知）";
}

export function statusVerificationLine(
  hostId: string,
  block: HostStatusVerificationBlock,
  live: boolean,
): string {
  if (!block.checks || block.checks.length === 0) {
    return `[宿主验证] ${hostId}：未验证——${block.detail}`;
  }
  const checks = block.checks.map((check) => {
    const detail = clipDetailLine(checkDetailFirstLine(check));
    const provenanceText = check.provenance ? `；来源：${check.provenance}` : "";
    return `${CHECK_LAYER_LABELS[check.layer]} ${check.state === "ok" ? "通过" : "失败"}（${check.ms}ms）${detail ? `：${detail}` : ""}${provenanceText}`;
  }).join("；");
  const limitation = block.limitation ? `；注意：${block.limitation}` : "";
  return `[宿主验证] ${hostId}：${live ? "本次实测" : "上次实测"} ${block.checkedAt ?? ""}；${checks}${limitation}`;
}

/** status 视图 → 人读文本；只拼字符串，退出码和 JSON 信封由 status.ts 管。 */
export function renderStatusHuman(view: StatusView): string {
  const lines: string[] = [];
  const { install, capability } = view;
  lines.push("[安装] 完整安装的接线命令（PATH 探测，只找文件不执行）：");
  if (install.missing.length === 0) {
    lines.push(`  ✓ 全部就位（${install.commands.length} 个 bin 都能找到）`);
  } else {
    lines.push(`  未找到：${install.missing.join("、")}（安装层不完整——不影响下面各层，如实分开说，也不改退出码）`);
  }

  for (const item of view.hosts) {
    lines.push(`[接线] ${item.id}（${item.title}，${item.location}）：`);
    if (item.wiring.registryProblem) {
      lines.push(`  ! 注册表问题：${item.wiring.registryProblem}`);
      continue;
    }
    if (item.interruption) {
      const iv = item.interruption.view;
      lines.push(`  ! 上次 ${iv.op} 中断（${iv.ts}）：${item.interruption.reason}——先跑 ${repairParts(item.id, { projectRoot: view.projectRoot }).hint} 续上`);
    }
    for (const file of item.entry.files) {
      for (const unit of file.units) {
        lines.push(`  ${statusMark(unit.action)} ${file.path} → ${unit.id}：${
          unit.action === "unchanged" ? "在位（内容就是想要的）" : unit.note}`);
      }
    }
  }

  lines.push("[能力] 模型能力（独立于接线，缺配置不阻断接入；只看设没设，不显示值）：");
  for (const item of capability.env) {
    lines.push(`  · ${item.key}：${item.set ? "已设置" : "未设置"}`);
  }
  lines.push(`  · 模型 provider：${capabilityLabel(capability.provider)}`);
  lines.push(`  · 模型 model：${capabilityLabel(capability.model)}`);
  if (view.live) {
    lines.push(view.registryProblems.size > 0
      ? "  · --live 通常会读取用户凭据文件；这次注册表有问题，已经在读之前停下"
      : "  · --live 会读取用户凭据文件，用来检查模型能力；只报告设没设，不显示密钥值");
  } else {
    lines.push("  · 默认离线只看设没设，不读密钥值；接线命令全程不读密钥值");
  }

  for (const item of view.hosts) {
    lines.push(statusVerificationLine(item.id, item.entry.verification, view.live));
  }
  for (const step of view.verificationSteps) lines.push(`下一步：${step}`);
  return lines.join("\n");
}
