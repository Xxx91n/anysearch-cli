// Design: --json 契约只加字段、不改名 — action / reason 冻结，note 只给人看、
// 不算契约，不加 schemaVersion；加值等于契约变更。
// currentText / currentCanonical / baselineCanonical
// 永不进文档——可能带着别的工具的键和用户手写的值；要前后差异只给
// beforeHash / afterHash / backup。dry-run 不给 backup，afterHash 按计划后的
// 文本算；status 是只读快照，只给 beforeHash。

import type { HostOp } from "./journal.js";
import { shortHash } from "./journal.js";
import type { FilePlan, UnitActionKind } from "./plan.js";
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
  format: "jsonc" | "toml";
  exists: boolean;
  /** 原文消息，不压成布尔（压了就丢了「为什么」）。 */
  readFailed?: string;
  /** 解析失败的原文消息。 */
  unsafe?: string;
  reason?: HostReason;
  beforeHash?: string;
  afterHash?: string;
  /** dry-run 算不出计划后文本时的可辨信号（不是假哈希）。 */
  afterHashUnavailable?: string;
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
}

export interface HostStatusWiringHost {
  host: string;
  conflict: boolean;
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

/** 宿主层永远 unchecked；detail 说清还差什么，不冒充跑过。 */
export interface HostStatusVerificationBlock {
  state: "unchecked";
  detail: string;
}

export interface HostStatusHostEntry {
  host: string;
  files: HostJsonFile[];
}

/** status 先算出来的结构（四块 + 按宿主分组）。 */
export interface HostStatusReport {
  install: HostStatusInstallBlock;
  wiring: HostStatusWiringBlock;
  capability: HostStatusCapabilityBlock;
  verification: HostStatusVerificationBlock;
  hosts: HostStatusHostEntry[];
}

export interface HostJsonBase {
  product: "ans";
  version: string;
  generatedAt: string;
  command: string;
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
  /** status 才有的四块与按宿主分组；离线时省略 verification（不是 null）。 */
  install?: HostStatusInstallBlock;
  wiring?: HostStatusWiringBlock;
  capability?: HostStatusCapabilityBlock;
  hosts?: HostStatusHostEntry[];
}

/** 拼一个文件条目；原文只换算成哈希，不进文档。 */
export function fileToJson(
  file: FilePlan,
  facts: {
    beforeText: string | null;
    afterText: string | null;
    afterHashUnavailable?: string;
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
    ...(facts.afterHashUnavailable !== undefined ? { afterHashUnavailable: facts.afterHashUnavailable } : {}),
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
  command: string;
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
  command: string;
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

export function statusJson(input: {
  command: string;
  host: string | null;
  projectRoot: string;
  exitCode: number;
  files: HostJsonFile[];
  nextSteps: string[];
  report: HostStatusReport;
}): HostJson {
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
    // 离线没有 verification 证据：字段省略，等 --live 落地再加。
    hosts: input.report.hosts,
  };
}
