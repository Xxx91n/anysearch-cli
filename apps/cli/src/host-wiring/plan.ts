// 差异计算：读现状 → 对照候选 → 每单元给出动作。
// 动作语义（大白话）：
//   add       还没有我们的条目，准备加
//   replace   有我们的老条目，准备换成新候选（仅当条目仍是基线内容）
//   unchanged 已经是想要的形态，什么都不动（幂等）
//   conflict  槽位里有东西但不是我们的（或我们写过后被改过、混着别人的）→ 保留现场，不写
//   n/a       没有我们的条目可动（移除时的幂等空操作；foreign 也走这里，但会单独点名）
// 文件解析不安全（语法错）→ 该文件整体 blocked，一个字节不写。
// 归属只看内容里的 command（接线证明，见 ownership.ts）；基线是 journal 里上次
// 我们写入的规范化内容（写入证明，见 journal.ts）——它只决定 connect 敢不敢原地
// replace，不决定 remove 敢不敢删。整文件单元例外：没有 command 可认，移除时
// 原文等于候选或基线才删。

import { existsSync, readFileSync } from "node:fs";
import { HOSTS, hostFilePath, type HostDef, type HostFileDef, type UnitDef } from "./hosts.js";
import type { JsoncPath } from "./jsonc-edit.js";
import { readJsoncPath, findOurItems, parseJsonc, hookEntryIsMixed } from "./jsonc-edit.js";
import { readTomlNamedTable, findOurArrayTables, codexHookSegmentIsOurs, codexHookSegmentIsMixed, canonicalJson, parseTomlSafe } from "./toml-edit.js";
import { baselineEntryFor, wiringRoot } from "./journal.js";
import type { HostReason } from "./reasons.js";
import { classifyOwnership, type OwnershipState } from "./ownership.js";

export type UnitActionKind = "add" | "replace" | "remove" | "unchanged" | "n/a" | "conflict" | "blocked";

/**
 * 整文件的 canonical：行尾归一后的原文，`\r\n` → `\n`。
 * Design: 不复用 canonicalJson——整文件是文本不是 JSON，复用会把基线变成带引号
 * 的 JSON 串；不归一的话 Windows 上被 checkout 过的规则档会被判成用户改过。
 * plan 侧和写后验证侧都走这一个函数，两边结论才不会分叉。
 */
export function canonicalWholeFile(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

export interface UnitPlan {
  unit: UnitDef;
  action: UnitActionKind;
  /** 内容判定（json-key / toml-named-table）：槽位里的东西算谁的；hook 单元不设。 */
  ownership?: OwnershipState;
  /** 为什么是这个动作（机器读）；没有可解释的原因时不给。 */
  reason?: HostReason;
  /** 人话说明（预览/报告直接用）。 */
  note: string;
}

export interface FilePlan {
  file: HostFileDef;
  absPath: string;
  exists: boolean;
  /** 文件当前原文；不存在或读失败 → null。读失败 ≠ 不存在，见 readFailed。 */
  currentText: string | null;
  /** 文件在但读不出来（权限/被锁）——按不安全处理，绝不当成新建。 */
  readFailed?: string;
  /** 解析不安全（语法错）→ 该文件所有单元 blocked。 */
  unsafe?: string;
  /** 文件级原因（unreadable / syntax-error 是文件事实，单元上仍复制一份）。 */
  reason?: HostReason;
  units: UnitPlan[];
}

export interface HostPlan {
  host: HostDef;
  projectRoot: string;
  home: string;
  files: FilePlan[];
}

/**
 * 把「当前内容 vs 候选 vs 基线」归类。归属已经由调用方判过：foreign / mixed
 * 不进这里（connect 直接冲突，remove 直接保留）。
 */
type DifferenceState = "missing" | "unchanged" | "stale-ours" | "unrecorded" | "modified";

function classifyDifference(
  currentCanonical: string | undefined,
  candidateCanonical: string,
  baselineCanonical: string | undefined,
): DifferenceState {
  if (currentCanonical === undefined) return "missing";
  if (currentCanonical === candidateCanonical) return "unchanged";
  if (baselineCanonical === undefined) return "unrecorded";
  if (currentCanonical === baselineCanonical) return "stale-ours";
  return "modified";
}

interface ConnectDecisionOptions {
  /** 整文件单元（规则档）：证据也是文件级的，不自动重写。 */
  wholeFile?: boolean;
  /** 当前命令的方向：只有 repair 放行自家未验证写入的重写。必填，别让它藏进默认值。 */
  mode: PlanMode;
  /** 账本里最近一次写这个文件是 written 但 !verified，且当前内容认得出本工具、没有基线。 */
  ownUnverifiedWrite?: boolean;
}

/** 「自家写后没验证」的前提句：connect / repair 两个分支只拼各自的尾巴。 */
const OWN_UNVERIFIED_WRITE_PREFIX = "这个文件上次我们写过但验证没通过——";

/** connect / repair 对一个单元的决定：动作 + 原因 + 给人看的一句话。 */
function connectDecision(
  state: DifferenceState,
  { wholeFile = false, mode, ownUnverifiedWrite = false }: ConnectDecisionOptions,
): { action: UnitActionKind; reason?: HostReason; note: string } {
  switch (state) {
    case "missing": return { action: "add", note: "还没有我们的条目，准备新增" };
    case "unchanged": return { action: "unchanged", note: "已是想要的形态，不动（幂等）" };
    case "stale-ours": return { action: "replace", note: "是我们上次写的老版本，准备更新为新候选" };
    // 认得本工具但没基线，和「基线对不上」是同一类事实：都不是我们上次写的那份。
    // 整文件没有 command 可认，说「认得出命令」就是假话，按「文件已存在」说。
    case "unrecorded": {
      if (ownUnverifiedWrite) {
        // 账本证据是文件级的：只能证明「这个文件上次我们写过、没验证通过」，
        // 不能证明同一文件里每个认得出本工具的单元都是自己写的。
        if (wholeFile) {
          return {
            action: "conflict", reason: "modified",
            note: "整个文件上次是我们写的、但没通过验证——不自动覆盖；删掉文件或改成候选内容后再跑 ans host repair <宿主>",
          };
        }
        return mode === "repair"
          ? {
            action: "replace",
            note: `${OWN_UNVERIFIED_WRITE_PREFIX}同文件里认得出本工具、又没有基线的内容会一起重写（原文件在备份里）`,
          }
          : {
            action: "conflict", reason: "modified",
            note: `${OWN_UNVERIFIED_WRITE_PREFIX}保留现场，不覆盖（跑 ans host repair <宿主> 重写）`,
          };
      }
      return {
        action: "conflict", reason: "modified",
        note: wholeFile
          ? "文件已存在，内容既不是候选也没有写入记录——保留现场，不覆盖"
          : "认得出本工具的命令，但没有写入记录（可能是你手写的同名条目）——保留现场，不覆盖",
      };
    }
    case "modified": return {
      action: "conflict", reason: "modified",
      note: wholeFile
        ? "这个文件我们写过后被改过——保留现场，不覆盖"
        : "我们的条目后来被改过——保留现场，不覆盖",
    };
  }
}

export type PlanMode = "connect" | "repair" | "remove";

/** 单元归属判定拿到的「我们的条目」下标或表段（含 canonical）。 */
interface Presence {
  /** 内容判定（json-key / toml-named-table）：槽位里的东西算谁的。 */
  ownership?: OwnershipState;
  /** 我们的条目/键的规范化内容；undefined = 没有我们的东西。 */
  oursCanonical?: string;
  /** 多条我们的条目、夹着别人的命令等：原因 + 人话。 */
  problem?: { reason: HostReason; note: string };
}

/** 读现状失败 → 机器原因 + 人话。 */
interface PresenceError {
  error: string;
  reason: HostReason;
}

/** jsonc / toml 的编辑错误 → 契约原因：parse 是语法坏，shape 是父容器不对。 */
function editErrorReason(error: { reason: "parse" | "shape" }): HostReason {
  return error.reason === "parse" ? "syntax-error" : "parent-not-table";
}

/** TOML 表内容也可能带一个叫 reason 的键：靠值形状区分错误对象。 */
function isTomlEditError(
  value: Record<string, unknown> | { reason: "parse" | "shape"; message: string },
): value is { reason: "parse" | "shape"; message: string } {
  return "reason" in value
    && (value.reason === "parse" || value.reason === "shape")
    && "message" in value
    && typeof value.message === "string";
}

/**
 * 钩子类单元的共尾：有混杂 → mixed-group；恰好一条 → 我们的；多了 → duplicate。
 * JSON 数组和 TOML 数组表只是取 canonical 的方式不同，判定规则只留这一份。
 */
function hookPresence(
  matches: Array<{ canonical: string; mixed: boolean }>,
  notes: { mixed: string; duplicate: (count: number) => string },
): Presence {
  if (matches.length === 0) return {};
  const first = matches[0];
  if (matches.some((match) => match.mixed)) {
    return {
      oursCanonical: first.canonical,
      problem: { reason: "mixed-group", note: notes.mixed },
    };
  }
  if (matches.length === 1) return { oursCanonical: first.canonical };
  return {
    oursCanonical: first.canonical,
    problem: { reason: "duplicate", note: notes.duplicate(matches.length) },
  };
}

/**
 * 槽位里只有空壳（null / {} / []）：没有内容可算谁的，按「没值」处理。
 * Design: 空壳按没值 — 空对象/空表里没有别人的配置可覆盖；当成 foreign 会把
 * 接入挡在「改名、删除或移走」上，还会让中断的 remove 永远收不了尾。
 */
export function isEmptySlotValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value as Record<string, unknown>).length === 0;
  return false;
}

/** 槽位里的值 → presence：空壳按没值；认得出本工具的命令才算我们的。 */
function slotPresence(value: unknown): Presence {
  if (isEmptySlotValue(value)) return {};
  const ownership = classifyOwnership(value);
  return ownership === "ours"
    ? { ownership, oursCanonical: canonicalJson(value) }
    : { ownership };
}

function jsonKeyPresence(text: string, path: JsoncPath): Presence | PresenceError {
  const probe = readJsoncPath(text, path);
  if (!probe.ok) return { error: probe.error.message, reason: editErrorReason(probe.error) };
  // 键名只是槽位：内容里认得出本工具的命令才算我们的。
  return slotPresence(probe.value);
}

function jsonHookArrayPresence(text: string, path: JsoncPath): Presence | PresenceError {
  const ours = findOurItems(text, path);
  if (ours === null) return {};
  if (!Array.isArray(ours)) return { error: ours.message, reason: editErrorReason(ours) };
  if (ours.length === 0) return {};
  const values = readJsoncPath(text, path);
  if (!values.ok || !Array.isArray(values.value)) {
    return { error: "array vanished while scanning", reason: "syntax-error" };
  }
  const arrValue = values.value as unknown[];
  // 混合组：组里既有我们的命令也有别人的——删整组会连别人的命令删掉，保留现场。
  return hookPresence(
    ours.map((index) => ({ canonical: canonicalJson(arrValue[index]), mixed: hookEntryIsMixed(arrValue[index]) })),
    {
      mixed: "这条钩子组里还夹着别人的命令（我们只写自己的组）——保留现场，需要人工拆分",
      duplicate: (count) => `发现 ${count} 条归属本工具的条目（我们从不写两条），需要人工处理`,
    },
  );
}

function tomlNamedPresence(text: string, name: string): Presence | PresenceError {
  // 先做 shape 检查：父键（如 mcp_servers）若已存在且不是表 → 没法安全落座。
  const guard = parseTomlSafe(text);
  if (!guard.ok) return { error: guard.error.message, reason: editErrorReason(guard.error) };
  const seg = readTomlNamedTable(text, name);
  if (seg === undefined) {
    // 父键类型检查：mcp_servers.anysearch 的父 mcp_servers。
    const parentKey = name.split(".").slice(0, -1).join(".");
    if (parentKey) {
      const parent = guard.value[parentKey];
      if (parent !== undefined && (parent === null || typeof parent !== "object" || Array.isArray(parent))) {
        return {
          error: `键 "${parentKey}" 已存在但不是表，没法安全落座 [${name}]`,
          reason: "parent-not-table",
        };
      }
    }
    return {};
  }
  if (isTomlEditError(seg)) return { error: seg.message, reason: editErrorReason(seg) };
  // 空表壳按「没值」处理；表名只是槽位，内容里认得出本工具的命令才算我们的。
  return slotPresence(seg);
}

function tomlArrayTablePresence(text: string, name: string): Presence | PresenceError {
  const ours = findOurArrayTables(text, name, codexHookSegmentIsOurs);
  if (ours === null) return {};
  if (!Array.isArray(ours)) return { error: ours.message, reason: editErrorReason(ours) };
  if (ours.length === 0) return {};
  // 混合段：hooks[] 里既有我们的命令也有别人的——删整段会连别人的命令删掉。
  return hookPresence(
    ours.map((seg) => ({ canonical: canonicalJson(seg.values), mixed: codexHookSegmentIsMixed(seg.values) })),
    {
      mixed: "这段 hooks 里还夹着别人的命令（我们只写自己的段）——保留现场，需要人工拆分",
      duplicate: (count) => `发现 ${count} 段归属本工具的 [[${name}]]，我们从不写两段，需要人工处理`,
    },
  );
}

function presenceFor(text: string, unit: UnitDef): Presence | PresenceError {
  switch (unit.type) {
    case "json-key": return jsonKeyPresence(text, unit.path);
    case "json-hook-array": return jsonHookArrayPresence(text, unit.path);
    case "toml-named-table": return tomlNamedPresence(text, unit.name);
    case "toml-array-table": return tomlArrayTablePresence(text, unit.name);
    // 整份文件都是我们的：没有槽位，也没有「别人的命令」可认，原文本身就是归属证明。
    case "whole-file": return { oursCanonical: canonicalWholeFile(text) };
  }
}

/** 单元的候选 canonical：整文件按文本归一，其余按结构排序。 */
export function candidateCanonicalOf(unit: UnitDef): string {
  return unit.type === "whole-file" ? canonicalWholeFile(unit.candidate) : canonicalJson(unit.candidate);
}

/**
 * 槽位里的东西不是我们的：mixed 两个方向都保留现场报冲突；foreign 在接入方向
 * 挡路（冲突），在移除方向保留、单独点名（n/a）。
 */
function ownershipVerdict(unit: UnitDef, ownership: "mixed" | "none", mode: PlanMode): UnitPlan {
  if (ownership === "mixed") {
    return {
      unit, action: "conflict", ownership, reason: "mixed-group",
      note: mode === "remove"
        ? "条目里既有本工具的命令，也有别人的命令——整条删会连别人的一起删掉，保留现场，需要人工拆分"
        : "条目里既有本工具的命令，也有别人的命令——整条覆盖会连别人的一起改掉，保留现场，需要人工拆分",
    };
  }
  return {
    unit,
    action: mode === "remove" ? "n/a" : "conflict",
    ownership,
    reason: "foreign",
    note: mode === "remove"
      ? "同名但不是本工具的条目，保留不动；要清掉请手动编辑"
      : "同名但不是本工具的条目，需要人工处理（改名、删除或移走后再接入）",
  };
}

/** 按格式做解析守卫：markdown 是纯文本，不解析；另两种坏在哪原样回。 */
function parseFailureOf(format: HostFileDef["format"], text: string): string | undefined {
  switch (format) {
    case "markdown": return undefined;
    case "jsonc": {
      const parsed = parseJsonc(text);
      return parsed.ok ? undefined : parsed.error.message;
    }
    case "toml": {
      const parsed = parseTomlSafe(text);
      return parsed.ok ? undefined : parsed.error.message;
    }
    default: {
      // 加新格式时在这里编译报错，别让它悄悄按「不用解析」放过去。
      const unhandled: never = format;
      return unhandled;
    }
  }
}

/**
 * 删整份规则档前查：还有别的宿主行指着同一个路径吗？删了会把别人的接线一起弄坏。
 * 按绝对路径比（hostFilePath 是计划和 journal 共用的唯一拼法）；坏 root 的行
 * 自己会被 hostRootProblem 拦，这里跳过，不让一条坏数据把整份计划带崩。
 */
function hostsSharingPath(
  host: HostDef,
  absPath: string,
  opts: { projectRoot: string; home: string; env: NodeJS.ProcessEnv },
): string[] {
  const sharing = new Set<string>();
  for (const other of Object.values(HOSTS)) {
    if (other.id === host.id) continue;
    for (const file of other.files) {
      try {
        if (hostFilePath(file, opts.projectRoot, opts.home, opts.env) === absPath) {
          sharing.add(other.id);
          break;
        }
      } catch {
        // 路径都算不出来的行不是这次 remove 的障碍。
      }
    }
  }
  return [...sharing];
}

/**
 * 计算（预览用）计划。mode 决定 remove 语义；connect/repair 差异语义一致。
 * repairOwnWrites：当前命令是 repair 时传 true——中断续收会按原操作方向传 mode，
 * 但「自家写后没验证」的重写仍然只在 repair 里放行。
 */
export function computePlan(
  host: HostDef,
  mode: PlanMode,
  opts: { projectRoot: string; home: string; env: NodeJS.ProcessEnv; repairOwnWrites?: boolean },
): HostPlan {
  const { projectRoot, home, env } = opts;
  const decisionMode: PlanMode = opts.repairOwnWrites ? "repair" : mode;
  const plan: HostPlan = { host, projectRoot, home, files: [] };
  for (const file of host.files) {
    const absPath = hostFilePath(file, projectRoot, home, env);
    const exists = existsSync(absPath);
    let currentText: string | null = null;
    let readFailed: string | undefined;
    if (exists) {
      try {
        currentText = readFileSync(absPath, "utf8");
      } catch (e) {
        // 读失败 ≠ 文件不存在：按现状当新建会覆盖原配置，这里必须拦下。
        readFailed = (e as Error).message;
        currentText = null;
      }
    }
    // journal 基线（同 scope 的 wiring root）：按 unit 跨 entry 合并；remove 的
    // done 行不带 units，不贡献也不清掉更早的基线。unitIds 让「写过但没验证」
    // 的行只清本文件里的单元。
    const root = wiringRoot(file.scope, opts.projectRoot, home);
    const last = baselineEntryFor(root, host.id, absPath, file.units.map((unit) => unit.id));
    const baselines = last?.units ?? {};
    const filePlan: FilePlan = { file, absPath, exists, currentText, units: [] };
    // 读失败：按不安全处理（绝不当成新建，避免覆盖原配置）。
    if (readFailed) {
      filePlan.readFailed = readFailed;
      filePlan.reason = "unreadable";
      for (const unit of file.units) {
        filePlan.units.push({
          unit, action: "blocked", reason: "unreadable",
          note: `文件在但读不出来（${readFailed}）——怕覆盖你的配置，这个文件不动，先解决读取问题`,
        });
      }
      plan.files.push(filePlan);
      continue;
    }
    // 解析安全检查：语法错 → 该文件整体 blocked。unsafe 存解析器原文，
    // 不压成固定中文句子（机器要能读到「坏在哪」）。markdown 是纯文本，不解析。
    const parseFailure = currentText === null ? undefined : parseFailureOf(file.format, currentText);
    if (parseFailure !== undefined) {
      filePlan.unsafe = parseFailure;
      filePlan.reason = "syntax-error";
      for (const unit of file.units) {
        filePlan.units.push({
          unit, action: "blocked", reason: "syntax-error",
          note: `语法解析失败（${parseFailure}）——该文件不动，先修好语法再说`,
        });
      }
      plan.files.push(filePlan);
      continue;
    }
    for (const unit of file.units) {
      const candidateCanonical = candidateCanonicalOf(unit);
      let presence: Presence | PresenceError = {};
      if (currentText !== null) {
        presence = presenceFor(currentText, unit);
      }
      const baselineCanonical = baselines[unit.id];
      if ("error" in presence) {
        filePlan.units.push({ unit, action: "conflict", reason: presence.reason, note: presence.error });
        continue;
      }
      // 命名槽位撞上别人的条目（foreign）或混着别人的条目（mixed）先拦：接入一律冲突，移除保留或冲突。
      // json-hook-array / toml-array-table 不设 ownership——数组里别人的独立项是正常共存，
      // 至于单条混杂（mixed）或找到多条本工具条目，都在下面走 presence.problem 报冲突。
      if (presence.ownership === "mixed" || presence.ownership === "none") {
        filePlan.units.push(ownershipVerdict(unit, presence.ownership, mode));
        continue;
      }
      if (presence.problem) {
        filePlan.units.push({
          unit, action: "conflict",
          reason: presence.problem.reason,
          note: presence.problem.note,
        });
        continue;
      }
      if (mode === "remove") {
        // 整文件单元的移除就是删文件：内容等于候选（或上次写过的基线）才敢删，
        // 有人改过就保留现场；别的宿主行还指着同一路径时整次 remove 停住，
        // 删了会连它们的接线一起弄坏。
        if (unit.type === "whole-file") {
          if (!exists || currentText === null) {
            filePlan.units.push({ unit, action: "n/a", note: "文件本来就不在，无事可做（幂等）" });
            continue;
          }
          const sharing = hostsSharingPath(host, absPath, { projectRoot, home, env });
          if (sharing.length > 0) {
            filePlan.units.push({
              unit, action: "blocked",
              note: `还有宿主 ${sharing.join("、")} 的行指着同一个文件——删了会弄坏它们的接线，这次不删`,
            });
            continue;
          }
          const current = canonicalWholeFile(currentText);
          if (current === candidateCanonical) {
            filePlan.units.push({ unit, action: "remove", note: "内容就是候选，删除文件" });
          } else if (baselineCanonical !== undefined && current === baselineCanonical) {
            filePlan.units.push({ unit, action: "remove", note: "内容还是上次我们写的版本，删除文件" });
          } else {
            filePlan.units.push({
              unit, action: "conflict", reason: "modified",
              note: "文件内容既不是候选也不是上次我们写的版本——保留现场，不删",
            });
          }
          continue;
        }
        // 移除只认接线证明：内容里认得出本工具的命令才敢删；槽位空着 → 幂等。
        if (presence.oursCanonical === undefined) {
          filePlan.units.push({ unit, action: "n/a", note: "没有我们的条目，无事可做（幂等）" });
        } else {
          // 规则表：内容等于候选就按 remove 走、reason 不给——没有「为什么不是候选」可解释。
          const sameAsCandidate = presence.oursCanonical === candidateCanonical;
          const modified = !sameAsCandidate
            && baselineCanonical !== undefined && presence.oursCanonical !== baselineCanonical;
          const noRecord = !sameAsCandidate && baselineCanonical === undefined;
          filePlan.units.push({
            unit, action: "remove", ownership: presence.ownership,
            reason: modified || noRecord ? "modified" : undefined,
            note: sameAsCandidate
              ? "条目就是候选内容，按接线证明移除，原内容在备份里"
              : modified
                ? "条目跟上次我们写的不一样（你改过），仍按接线证明移除，原内容在备份里"
                : noRecord
                  ? "认得出本工具的命令，但没有写入记录（可能是你手写的同名条目），仍按接线证明移除，原内容在备份里"
                  : "按接线证明移除本工具条目",
          });
        }
        continue;
      }
      // connect / repair：差异语义一致（这条分支上 repair 只补「缺」和更新「老」；冲突只报不修。
      // 中断的 remove 会让 run.ts 传 remove 进来，于是走上面 mode === "remove" 那条分支）。
      const state = classifyDifference(presence.oursCanonical, candidateCanonical, baselineCanonical);
      // Design: repair 只认账本证据（written 但 !verified），不再拿 afterHash 卡 —
      // afterHash 记的是计划写进去的字节，验证失败时盘上可能已经被宿主改写或用户手改；
      // 卡 hash 会把「写后没验证」的现场永远留在死路里。重写前先备份原内容。
      const ownUnverifiedWrite = state === "unrecorded" && last?.lastWriteUnverified === true;
      const decision = connectDecision(state, {
        wholeFile: unit.type === "whole-file",
        mode: decisionMode,
        ownUnverifiedWrite,
      });
      filePlan.units.push({
        unit,
        action: decision.action,
        ownership: presence.ownership,
        reason: decision.reason,
        note: decision.note,
      });
    }
    plan.files.push(filePlan);
  }
  return plan;
}

/** 计划里有没有会动文件的单元（预览/幂等判断用）。 */
export function planHasWrites(plan: HostPlan, mode: PlanMode): boolean {
  return plan.files.some((f) => f.units.some((u) =>
    mode === "remove" ? u.action === "remove" : u.action === "add" || u.action === "replace",
  ));
}

/** 冲突/不安全 = 槽位被别人占了、我们的条目没有记录或被人改过、文件读不了或解析不了；一律保留现场，不覆盖。 */
function isConflictUnit(unit: UnitPlan): boolean {
  return unit.action === "conflict" || unit.action === "blocked";
}

/** 计划里所有冲突/不安全的单元，带上它属于哪个文件（报错行要用路径）。 */
export function planConflictUnits(plan: HostPlan): { file: FilePlan; unit: UnitPlan }[] {
  return plan.files.flatMap((file) => file.units.filter(isConflictUnit).map((unit) => ({ file, unit })));
}

/** 计划里有没有冲突/不安全（要先报告、不能直接写）。 */
export function planHasConflicts(plan: HostPlan): boolean {
  return plan.files.some((file) => file.units.some(isConflictUnit));
}
