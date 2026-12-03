// 机器契约：`ans host ... --json` 的文档形状与拼装。
//
// Design: 稳定性承诺 — 只加字段、不改名；`action` / `reason` 枚举冻结；`note`
// 只给人看，不算契约；不加 `schemaVersion`（本仓零先例；真到要改字段名时再上
// `formatVersion: 2`）。`currentText` / `currentCanonical` / `baselineCanonical`
// 永远不进文档——可能带着别的工具的键和用户手写的值；要前后差异只给
// `beforeHash` / `afterHash` / `backup`。dry-run 不给 `backup`，`afterHash`
// 按计划后的文本算；status 是只读快照，只给 `beforeHash`。

import type { HostOp } from "./journal.js";
import { shortHash } from "./journal.js";
import type { FilePlan, UnitActionKind } from "./plan.js";

declare const __PACKAGE_VERSION__: string | undefined;
const PRODUCT_VERSION: string =
  typeof __PACKAGE_VERSION__ === "string" && __PACKAGE_VERSION__ ? __PACKAGE_VERSION__ : "0.0.0";

/** 七个原因值冻结；机器按它分支，加值就是契约变更。 */
export const HOST_REASONS = [
  "foreign",
  "modified",
  "mixed-group",
  "duplicate",
  "unreadable",
  "syntax-error",
  "parent-not-table",
] as const;

export type HostReason = (typeof HOST_REASONS)[number];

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
  exists: boolean;
  /** 原文消息，不压成布尔（压了就丢了「为什么」）。 */
  readFailed?: string;
  unsafe?: string;
  reason?: HostReason;
  beforeHash?: string;
  afterHash?: string;
  /** 真跑且写了已有文件才有；dry-run 与新建文件不给。 */
  backup?: string;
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
  /** 离线时省略（不是 null）；`--live` 落地后才有值。 */
  verification?: HostStatusVerificationBlock;
}

export interface HostJson {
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
  /** status 才有的四块结构与按宿主分组。 */
  install?: HostStatusInstallBlock;
  wiring?: HostStatusWiringBlock;
  capability?: HostStatusCapabilityBlock;
  verification?: HostStatusVerificationBlock;
  hosts?: HostStatusHostEntry[];
}

/** 拼一个文件条目；原文只换算成哈希，不进文档。 */
export function fileToJson(
  file: FilePlan,
  facts: { beforeText: string | null; afterText: string | null; backup?: string },
): HostJsonFile {
  return {
    path: file.absPath,
    scope: file.file.scope,
    format: file.file.format,
    exists: file.exists,
    ...(file.readFailed !== undefined ? { readFailed: file.readFailed } : {}),
    ...(file.unsafe !== undefined ? { unsafe: file.unsafe } : {}),
    ...(file.reason !== undefined ? { reason: file.reason } : {}),
    ...(facts.beforeText !== null ? { beforeHash: shortHash(facts.beforeText) } : {}),
    ...(facts.afterText !== null ? { afterHash: shortHash(facts.afterText) } : {}),
    ...(facts.backup !== undefined ? { backup: facts.backup } : {}),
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
  return {
    product: "ans",
    version: PRODUCT_VERSION,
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

export function statusJson(input: {
  host: string | null;
  projectRoot: string;
  exitCode: number;
  files: HostJsonFile[];
  nextSteps: string[];
  install: HostStatusInstallBlock;
  wiring: HostStatusWiringBlock;
  capability: HostStatusCapabilityBlock;
  /** 离线 / --verify=config 时不传：字段省略，不是 null。 */
  verification?: HostStatusVerificationBlock;
  hosts: HostStatusHostEntry[];
}): HostJson {
  return {
    product: "ans",
    version: PRODUCT_VERSION,
    generatedAt: new Date().toISOString(),
    command: "ans host status",
    action: "status",
    host: input.host,
    projectRoot: input.projectRoot,
    dryRun: false,
    exitCode: input.exitCode,
    summary: summarizeFiles(input.files),
    files: input.files,
    nextSteps: input.nextSteps,
    install: input.install,
    wiring: input.wiring,
    capability: input.capability,
    ...(input.verification ? { verification: input.verification } : {}),
    hosts: input.hosts,
  };
}
