// Design: --json 契约只加字段、不改名 — action / reason 冻结，note 只给人看、
// 不算契约，不加 schemaVersion；加值等于契约变更。
// format 枚举新增 markdown 是契约加宽：只加值，不改名、不删值；
// 不认识这个值的 --json 消费者要自己兜。
// currentText / currentCanonical / baselineCanonical
// 永不进文档——可能带着别的工具的键和用户手写的值；要前后差异只给
// beforeHash / afterHash / backup。dry-run 不给 backup，afterHash 按计划后的
// 文本算；status 是只读快照，只给 beforeHash。
// command 是可省略字段：拿不到可复现命令时（Windows 参数含 %、直接调库没传
// argv）整个字段不给，不拿占位命令冒充。退出码只表达「做到 / 证明不了 / 用法」：
// status 离线读到的上次实测 failed 也退 1，不因为没现跑就装绿。

import type { HostOp, JournalCheck } from "./journal.js";
import { shortHash } from "./journal.js";
import type { FilePlan, HostPlan, UnitActionKind } from "./plan.js";
import { HOST_REASONS, type HostReason } from "./reasons.js";
import { PKG_VERSION } from "../version.js";

export { HOST_REASONS, type HostReason };

export type HostAction = "connect" | "repair" | "remove" | "status";

export interface HostJsonUnit {
  id: string;
  action: UnitActionKind;
  reason?: HostReason;
  /** 只给人看，不进契约。 */
  note: string;
}

export interface HostJsonFile {
  path: string;
  scope: "project" | "user";
  format: "jsonc" | "toml" | "markdown";
  /** 盘上现在有没有；dry-run 不预演删除，计划动作看 units[].action。 */
  exists: boolean;
  /** 原文消息，不压成布尔（压了就丢了「为什么」）。 */
  readFailed?: string;
  /** 解析失败的原文消息。 */
  unsafe?: string;
  reason?: HostReason;
  beforeHash?: string;
  afterHash?: string;
  /** 真跑才有：这个文件这次到底写没写。 */
  written?: boolean;
  /** 真跑且写了已有文件才有；dry-run 与新建文件不给。 */
  backup?: string;
  /** status 查全部时标出这一条属于哪个宿主；其他命令不设。 */
  host?: string;
  units: HostJsonUnit[];
}

export interface HostJsonSummary {
  files: number;
  units: number;
  add: number;
  replace: number;
  remove: number;
  unchanged: number;
  "n/a": number;
  conflict: number;
  blocked: number;
}

export interface HostStatusInstallBlock {
  commands: Array<{ bin: string; found: boolean }>;
  missing: string[];
}

export interface HostStatusInterruption {
  op: HostOp;
  ts: string;
  /** 中断时还没写的文件路径。 */
  files: string[];
  /** 写了但这次没验证过的文件路径；没有就不出现。 */
  unverified?: string[];
  /** 账本说写过、但现在磁盘上已经不在的文件路径；没有就不出现。 */
  missing?: string[];
}

export interface HostStatusWiringHost {
  host: string;
  conflict: boolean;
  /** 注册表本身坏了；跟用户配置冲突分开报。 */
  registryProblem?: string;
  interrupted?: HostStatusInterruption;
}

export interface HostStatusWiringBlock {
  hosts: HostStatusWiringHost[];
}

export interface HostStatusCapabilityBlock {
  env: Array<{ key: string; set: boolean }>;
  provider: { configured: boolean; source?: string };
  model: { configured: boolean; source?: string };
}

/** 宿主验证结论：本次实测或上次结论；没跑过就如实说未验证。 */
export interface HostStatusVerificationBlock {
  state: "ok" | "failed" | "unchecked";
  detail: string;
  checkedAt?: string;
  checks?: JournalCheck[];
  limitation?: string;
}

export interface HostStatusHostEntry {
  host: string;
  files: HostJsonFile[];
  verification?: HostStatusVerificationBlock;
}

/** JSON 只带安全结论；checks.detail 可能含 stderr 原文，不进文档。 */
export type HostJsonVerificationBlock = Omit<HostStatusVerificationBlock, "checks">;

export interface HostJsonStatusHostEntry extends Omit<HostStatusHostEntry, "verification"> {
  verification?: HostJsonVerificationBlock;
}

/** status 先算出来的结构（四块 + 按宿主分组）。 */
export interface HostStatusReport {
  install: HostStatusInstallBlock;
  wiring: HostStatusWiringBlock;
  capability: HostStatusCapabilityBlock;
  verification: HostStatusVerificationBlock;
  hosts: HostStatusHostEntry[];
  /** 有注册表坏行时给脚本单独判断；健康时省略。 */
  registryProblem?: string;
}

export interface HostJsonBase {
  product: "ans";
  version: string;
  generatedAt: string;
  /**
   * 实际调用的命令（参数按当前平台 shell 规则加引号）。拿不到可复现命令时
   * 省略字段（Windows 带 `%`、直接调库没传 argv），不给会跑偏的占位命令。
   */
  command?: string;
  action: HostAction;
  /** 单宿主时给 id；status 查全部时为 null。 */
  host: string | null;
  projectRoot: string;
  dryRun: boolean;
  exitCode: number;
  summary: HostJsonSummary;
  files: HostJsonFile[];
  nextSteps: string[];
}

export interface HostJson extends HostJsonBase {
  /**
   * status 才有的四块与按宿主分组。verification 离线也在：退码会跟着上次实测
   * 结论走，脚本得能看到是哪家、什么原因；checks 原文照旧剥掉。
   */
  install?: HostStatusInstallBlock;
  wiring?: HostStatusWiringBlock;
  capability?: HostStatusCapabilityBlock;
  hosts?: HostJsonStatusHostEntry[];
  verification?: HostJsonVerificationBlock;
  registryProblem?: string;
}

/** 拼一个文件条目；原文只换算成哈希，不进文档。 */
export function fileToJson(
  file: FilePlan,
  facts: {
    beforeText: string | null;
    afterText: string | null;
    written?: boolean;
    backup?: string;
    exists?: boolean;
    host?: string;
  },
): HostJsonFile {
  return {
    path: file.absPath,
    scope: file.file.scope,
    format: file.file.format,
    exists: facts.exists ?? file.exists,
    ...(file.readFailed !== undefined ? { readFailed: file.readFailed } : {}),
    ...(file.unsafe !== undefined ? { unsafe: file.unsafe } : {}),
    ...(file.reason !== undefined ? { reason: file.reason } : {}),
    ...(facts.beforeText !== null ? { beforeHash: shortHash(facts.beforeText) } : {}),
    ...(facts.afterText !== null ? { afterHash: shortHash(facts.afterText) } : {}),
    ...(facts.written !== undefined ? { written: facts.written } : {}),
    ...(facts.backup !== undefined ? { backup: facts.backup } : {}),
    ...(facts.host !== undefined ? { host: facts.host } : {}),
    units: file.units.map((unit) => ({
      id: unit.unit.id,
      action: unit.action,
      ...(unit.reason !== undefined ? { reason: unit.reason } : {}),
      note: unit.note,
    })),
  };
}

export interface OperationFilesFacts {
  dryRun: boolean;
  afterTexts: ReadonlyMap<string, string>;
  plannedTexts: ReadonlyMap<string, string | null>;
  removedPaths: ReadonlySet<string>;
  observedExists: ReadonlyMap<string, boolean>;
  backups: ReadonlyMap<string, string>;
}

/** 操作结果 → JSON 文件条目。调用方只给事实，字段规则留在这里一份。 */
export function operationFiles(plan: HostPlan, facts: OperationFilesFacts): HostJsonFile[] {
  return plan.files.map((file) => {
    const wrote = facts.afterTexts.has(file.absPath);
    const deleted = facts.removedPaths.has(file.absPath);
    // exists 只说「盘上现在有没有」：dry-run 不预演删除，计划动作看 units[].action。
    let exists = facts.observedExists.get(file.absPath) ?? file.exists;
    if (wrote) exists = true;
    else if (deleted) exists = false;
    // 真跑只认真实写过的文件；dry-run 才按计划后文本算。没写到的文件不给
    // afterHash——退了 1、盘上什么都没变，不能让脚本以为改动已经落盘。
    let afterText: string | null = null;
    if (wrote) afterText = facts.afterTexts.get(file.absPath) ?? null;
    else if (facts.dryRun) afterText = facts.plannedTexts.get(file.absPath) ?? null;
    return fileToJson(file, {
      beforeText: file.currentText,
      afterText,
      exists,
      ...(facts.dryRun ? {} : { written: wrote || deleted }),
      ...((wrote || deleted) && facts.backups.has(file.absPath) ? { backup: facts.backups.get(file.absPath) } : {}),
    });
  });
}

export function summarizeFiles(files: HostJsonFile[]): HostJsonSummary {
  const summary: HostJsonSummary = {
    files: files.length,
    units: 0,
    add: 0,
    replace: 0,
    remove: 0,
    unchanged: 0,
    "n/a": 0,
    conflict: 0,
    blocked: 0,
  };
  for (const file of files) {
    for (const unit of file.units) {
      summary.units++;
      summary[unit.action]++;
    }
  }
  return summary;
}

/** 两个信封共用的字段；status 再加自己的块。 */
function envelope(input: {
  command?: string;
  action: HostAction;
  host: string | null;
  projectRoot: string;
  dryRun: boolean;
  exitCode: number;
  files: HostJsonFile[];
  nextSteps: string[];
}): HostJsonBase {
  return {
    product: "ans",
    version: PKG_VERSION,
    generatedAt: new Date().toISOString(),
    command: input.command,
    action: input.action,
    host: input.host,
    projectRoot: input.projectRoot,
    dryRun: input.dryRun,
    exitCode: input.exitCode,
    summary: summarizeFiles(input.files),
    files: input.files,
    nextSteps: input.nextSteps,
  };
}

export function operationJson(input: {
  command?: string;
  action: Exclude<HostAction, "status">;
  host: string;
  projectRoot: string;
  dryRun: boolean;
  exitCode: number;
  files: HostJsonFile[];
  nextSteps: string[];
}): HostJson {
  return envelope(input);
}

function verificationJson(block: HostStatusVerificationBlock): HostJsonVerificationBlock {
  const { checks, ...safe } = block;
  return safe;
}

export function statusJson(input: {
  command?: string;
  host: string | null;
  projectRoot: string;
  exitCode: number;
  files: HostJsonFile[];
  nextSteps: string[];
  report: HostStatusReport;
}): HostJson {
  const hosts: HostJsonStatusHostEntry[] = input.report.hosts.map((entry) => {
    const { verification, ...rest } = entry;
    return {
      ...rest,
      ...(verification ? { verification: verificationJson(verification) } : {}),
    };
  });
  return {
    ...envelope({
      command: input.command,
      action: "status",
      host: input.host,
      projectRoot: input.projectRoot,
      dryRun: false,
      exitCode: input.exitCode,
      files: input.files,
      nextSteps: input.nextSteps,
    }),
    install: input.report.install,
    wiring: input.report.wiring,
    capability: input.report.capability,
    verification: verificationJson(input.report.verification),
    ...(input.report.registryProblem ? { registryProblem: input.report.registryProblem } : {}),
    hosts,
  };
}
