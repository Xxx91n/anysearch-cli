// Design: 一个文件的落盘事务全在这里——写前重读、备份、编辑/删除、原子写、
// 写后核对。出错时坏在哪一步由本文件如实报出；跨文件回滚不在职责内。

import { chmodSync, existsSync, mkdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicRename } from "../fs-atomic.js";
import { writeJsoncPath, appendJsoncItem, removeJsoncPath, removeJsoncItem, findOurItems, readJsoncPath } from "./jsonc-edit.js";
import {
  setTomlNamedTable, appendTomlArrayTable, removeTomlNamedTable, removeTomlArrayTable,
  findOurArrayTables, codexHookSegmentIsOurs, canonicalJson, readTomlNamedTable,
} from "./toml-edit.js";
import {
  isEmptySlotValue, canonicalWholeFile, candidateCanonicalOf,
  type HostPlan, type PlanMode, type UnitPlan,
} from "./plan.js";
import type { HostFileDef, UnitDef } from "./hosts.js";
import { backupFile, shortHash, wiringRoot, type HostOp, type JournalFileRecord } from "./journal.js";
import { actionMark, preWriteBlockedLine, preWriteConflictLine } from "./render.js";
import type { HostWriteSeam } from "./run-types.js";

/** 新建文件的起始文本：JSON 空对象、TOML 空串、markdown 也空串（整文件随后整份写入）。 */
function emptyTextFor(format: HostFileDef["format"]): string {
  switch (format) {
    case "jsonc": return "{}";
    case "toml": return "";
    case "markdown": return "";
  }
}

/** 单元应用（返回新文本或失败信息）。action 只有三种写动作。 */
function applyUnit(
  text: string,
  unit: UnitPlan,
  action: "add" | "replace" | "remove",
  format: HostFileDef["format"],
): { ok: true; text: string } | { ok: false; message: string } {
  const u = unit.unit;
  try {
    if (format === "markdown") {
      if (u.type !== "whole-file") return { ok: false, message: "markdown 文件里只支持整文件单元" };
      // 整份文件就是候选内容：新增和替换都直接覆盖。移除在写循环里被
      // isFileRemoval 接走删文件，不会走到这里。
      return { ok: true, text: u.candidate };
    }
    if (format === "jsonc") {
      if (u.type === "json-key") {
        if (action === "remove") {
          const r = removeJsoncPath(text, u.path);
          return r.ok ? { ok: true, text: r.text } : { ok: false, message: r.error.message };
        }
        const r = writeJsoncPath(text, u.path, u.candidate);
        return r.ok ? { ok: true, text: r.text } : { ok: false, message: r.error.message };
      }
      if (u.type === "json-hook-array") {
        if (action === "remove") {
          // 删光我们的条目（从后往前，下标不漂移）。
          let current = text;
          for (;;) {
            const ours = findOurItems(current, u.path);
            if (ours === null || !Array.isArray(ours) || ours.length === 0) break;
            const r = removeJsoncItem(current, u.path, ours[ours.length - 1]);
            if (!r.ok) return { ok: false, message: r.error.message };
            current = r.text;
          }
          // 删完剩空数组壳 → 连键一起收走（空 hooks 数组没有意义；里面还有
          // 别人的条目就原样保留，不碰）。
          const probe = readJsoncPath(current, u.path);
          if (probe.ok && Array.isArray(probe.value) && probe.value.length === 0) {
            const r = removeJsoncPath(current, u.path);
            if (!r.ok) return { ok: false, message: r.error.message };
            current = r.text;
          }
          return { ok: true, text: current };
        }
        if (action === "replace") {
          const ours = findOurItems(text, u.path);
          if (ours === null || !Array.isArray(ours) || ours.length !== 1) {
            return { ok: false, message: "替换时没找到唯一一条我们的条目" };
          }
          const removed = removeJsoncItem(text, u.path, ours[0]);
          if (!removed.ok) return { ok: false, message: removed.error.message };
          const r = appendJsoncItem(removed.text, u.path, u.candidate);
          return r.ok ? { ok: true, text: r.text } : { ok: false, message: r.error.message };
        }
        const r = appendJsoncItem(text, u.path, u.candidate);
        return r.ok ? { ok: true, text: r.text } : { ok: false, message: r.error.message };
      }
      return { ok: false, message: "unknown jsonc unit type" };
    }
    // TOML。
    if (u.type === "toml-named-table") {
      const r = action === "remove"
        ? removeTomlNamedTable(text, u.name)
        : setTomlNamedTable(text, u.name, u.candidate);
      return r.ok ? { ok: true, text: r.text } : { ok: false, message: r.error.message };
    }
    if (u.type === "toml-array-table") {
      if (action === "remove" || action === "replace") {
        // 删当前我们的段（canonical 匹配；replace 时可能有零段或一段）。
        const ours = findOurArrayTables(text, u.name, codexHookSegmentIsOurs);
        if (ours !== null && !Array.isArray(ours)) {
          return { ok: false, message: ours.message };
        }
        let current = text;
        if (Array.isArray(ours)) {
          for (const seg of ours) {
            const r = removeTomlArrayTable(current, u.name, seg.values);
            if (!r.ok) return { ok: false, message: r.error.message };
            current = r.text;
          }
        }
        if (action === "remove") return { ok: true, text: current };
        const added = appendTomlArrayTable(current, u.name, u.candidate);
        return added.ok ? { ok: true, text: added.text } : { ok: false, message: added.error.message };
      }
      const r = appendTomlArrayTable(text, u.name, u.candidate);
      return r.ok ? { ok: true, text: r.text } : { ok: false, message: r.error.message };
    }
    return { ok: false, message: "unknown toml unit type" };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

/** 会写盘的三种动作；其余动作（unchanged / n/a / conflict / blocked）一律不算要动。 */
function isWriteAction(action: UnitPlan["action"]): action is "add" | "replace" | "remove" {
  return action === "add" || action === "replace" || action === "remove";
}

/** 本次方向真正会动文件的单元（add/replace 或 remove）。 */
export function actingUnitsOf(file: HostPlan["files"][number], mode: PlanMode): UnitPlan[] {
  return file.units.filter((u) => {
    if (!isWriteAction(u.action)) return false;
    return mode === "remove" ? u.action === "remove" : u.action !== "remove";
  });
}

/** 写循环只会拿到 actingUnitsOf 过滤后的单元；走到这里还不是写动作就是内部错误，不能默认删。 */
function writeActionOf(unit: UnitPlan): "add" | "replace" | "remove" {
  if (!isWriteAction(unit.action)) {
    throw new Error(`writeActionOf: ${unit.action} 不是写动作（${unit.unit.id}）`);
  }
  return unit.action;
}

/** 这次方向是不是把整份文件删掉（instruction 宿主的规则档）。 */
export function isFileRemoval(file: HostPlan["files"][number], mode: PlanMode): boolean {
  if (mode !== "remove") return false;
  const acting = actingUnitsOf(file, mode);
  return acting.length > 0 && acting.every((unit) => unit.unit.type === "whole-file");
}

/** 删完文件顺手收走空目录；目录里还有别的文件就留着，别动别人的东西。 */
function removeEmptyParent(absPath: string): void {
  try {
    rmdirSync(dirname(absPath));
  } catch {
    // 非空、本来就不在或没权限：留着，删文件本身已经到位。
  }
}

/** unchanged 的单元已经等于候选，可以直接算「我们写过的」。
 *  remove 方向的计划只有 remove / n/a，不会有 unchanged，调用方也不用再传方向。 */
export function unchangedBaselines(plan: HostPlan): Record<string, string> {
  const units: Record<string, string> = {};
  for (const file of plan.files) {
    for (const unit of file.units) {
      if (unit.action === "unchanged") units[unit.unit.id] = candidateCanonicalOf(unit.unit);
    }
  }
  return units;
}

/** 本次会动的单元写到盘上后应有的 canonical（remove 时期望 undefined = 条目不在）。 */
export function expectedCanonicals(units: UnitPlan[], mode: PlanMode): Map<string, string | undefined> {
  const expected = new Map<string, string | undefined>();
  for (const unit of units) {
    expected.set(unit.unit.id, mode === "remove" ? undefined : candidateCanonicalOf(unit.unit));
  }
  return expected;
}

/**
 * 按计划把本次要动的单元依次应用到原文上，得到「计划后文本」（dry-run 的
 * afterHash 用）。文件本来不存在且没有写入 → null。
 */
export function plannedAfterText(file: HostPlan["files"][number], mode: PlanMode): string | null {
  // 整文件移除的计划后状态是「文件不在」，没有文本可算——这不是编辑失败。
  if (isFileRemoval(file, mode)) return null;
  const acting = actingUnitsOf(file, mode);
  if (file.currentText === null && acting.length === 0) return null;
  let text = file.currentText ?? emptyTextFor(file.file.format);
  for (const unit of acting) {
    const action = writeActionOf(unit);
    const applied = applyUnit(text, unit, action, file.file.format);
    // 算不出计划后文本就不给 afterHash（字段省略），不编一个等于 beforeHash 的假哈希。
    if (!applied.ok) return null;
    text = applied.text;
  }
  return text;
}

/** rename 已经把文件换成新内容、异常发生在改名完成之后：不能再报成「写盘失败」。 */
class RenameLandedError extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause });
    this.name = "RenameLandedError";
  }
}

/**
 * 改名是不是真的完成了，以及我们的 tmp 还在不在。
 * Design: 只看「tmp 没了 + 目标字节就是这份」— 异常可能是改名完成之后才抛的；
 * 只看目标存在会被旧目标冒充成功，只看 tmp 没了会把别人删了 tmp 当成搬完。
 */
function renameLanded(tmp: string, absPath: string, content: string): boolean {
  if (existsSync(tmp)) return false;
  try {
    return readFileSync(absPath, "utf8") === content;
  } catch {
    return false;
  }
}

/**
 * 原子写盘：同目录 tmp + rename（Windows 争用走有界重试）。
 * 权限三条：tmp 先给 0o600（仅当前用户）；已有目标文件的 mode 原样继承
 * （POSIX 上 rename 不继承权限，明改）；备份写入时同样给 0o600。这样别的
 * MCP 条目里可能带的密钥不会被一次接入放宽成全世界可读。
 */
function writeAtomic(absPath: string, content: string, entryId: string, seam: HostWriteSeam = {}): void {
  mkdirSync(dirname(absPath), { recursive: true });
  const base = absPath.split(/[\\/]/).pop() ?? "file";
  const tmp = join(dirname(absPath), `.${base}.tmp-anshost-${entryId}`);
  let renamed = false;
  try {
    (seam.writeFile ?? ((path: string, text: string) => writeFileSync(path, text, "utf8")))(tmp, content);
    try {
      chmodSync(tmp, 0o600);
      // 已有目标文件的权限原样继承；新文件就用 0o600。
      try {
        const mode = statSync(absPath).mode & 0o777;
        chmodSync(tmp, mode);
      } catch {
        // 目标不存在（新建）→ 保持 0o600。
      }
    } catch {
      // chmod 不可用（个别平台）→ 不阻断写入，权限尽量收紧。
    }
    try {
      // 注入的 rename 也走 atomicRename：有界重试和 setRenameSeam 都还在。
      atomicRename(tmp, absPath, seam.rename ?? {});
      renamed = true;
    } catch (error) {
      // 改名报错不一定是没改成：注入的接缝或平台层可能在换名完成之后才抛。
      // 目标已经是新内容、tmp 也没了，才算改名完成——交给调用方如实归因。
      if (!renameLanded(tmp, absPath, content)) throw error;
      renamed = true;
      throw new RenameLandedError(error as Error);
    }
  } finally {
    // 失败路径不留没人认领的 tmp：rename 没成（或写 tmp 本身就失败）就删。
    if (!renamed) {
      try { unlinkSync(tmp); } catch { /* 本来就没建出来，或已经被删 */ }
    }
  }
}

export interface FileVerifyResult {
  ok: boolean;
  problems: string[];
  failedIds: Set<string>;
}

/**
 * 写后验证：逐单元核对。默认重读文件；收尾那边已经读过一次，传 knownText
 * 就直接用那份内容、不再读盘。读失败统一说「文件在，但读不回来」并带上原因。
 */
export function verifyFile(
  file: HostPlan["files"][number],
  expectedById: Map<string, string | undefined>,
  knownText?: string,
): FileVerifyResult {
  const problems: string[] = [];
  const failedIds = new Set<string>();
  let text: string;
  if (knownText !== undefined) {
    text = knownText;
  } else {
    try {
      text = readFileSync(file.absPath, "utf8");
    } catch (e) {
      return { ok: false, problems: [`文件在，但读不回来（${(e as Error).message}）`], failedIds: new Set(expectedById.keys()) };
    }
  }
  for (const unit of file.file.units) {
    if (!expectedById.has(unit.id)) continue; // 该单元没参与本次写入，不查
    const expected = expectedById.get(unit.id);
    const probe = presenceCanonical(text, unit);
    if (probe.message) { failedIds.add(unit.id); problems.push(`${unit.id}：${probe.message}`); continue; }
    if (probe.canonical !== expected) {
      failedIds.add(unit.id);
      problems.push(`${unit.id}：写后内容跟预期对不上`);
    }
  }
  return { ok: problems.length === 0, problems, failedIds };
}

/** 整文件移除的写后验证：目标就是「文件不在」，不在才算过。 */
function verifyRemovedFile(file: HostPlan["files"][number]): FileVerifyResult {
  const failedIds = new Set(file.file.units.map((unit) => unit.id));
  const read = readFileOutcome(file.absPath);
  if (!read.ok && read.missing) return { ok: true, problems: [], failedIds: new Set() };
  if (read.ok) return { ok: false, problems: ["文件还在，没删掉"], failedIds };
  return { ok: false, problems: [`文件读不回来（${read.message}），删没删不确认`], failedIds };
}

/** 一个单元当前「我们的条目」canonical（验证用；没有 → undefined）。 */
function presenceCanonical(text: string, unit: UnitDef): { canonical?: string; message?: string } {
  try {
    if (unit.type === "json-key") {
      const probe = readJsoncPath(text, unit.path);
      if (!probe.ok) return { message: probe.error.message };
      // 跟计划用同一份「槽位里有没有内容」：空壳按没值算，收尾判定才不会两边不一致。
      return { canonical: isEmptySlotValue(probe.value) ? undefined : canonicalJson(probe.value) };
    }
    if (unit.type === "json-hook-array") {
      const ours = findOurItems(text, unit.path);
      if (ours === null) return { canonical: undefined };
      if (!Array.isArray(ours)) return { message: ours.message };
      if (ours.length === 0) return { canonical: undefined };
      const arr = readJsoncPath(text, unit.path);
      if (!arr.ok || !Array.isArray(arr.value)) return { message: "hooks 数组读不回来了" };
      const arrValue = arr.value as unknown[];
      return { canonical: ours.length === 1 ? canonicalJson(arrValue[ours[0]]) : canonicalJson(ours.map((i) => arrValue[i])) };
    }
    if (unit.type === "toml-named-table") {
      const seg = readTomlNamedTable(text, unit.name);
      if (seg === undefined) return { canonical: undefined };
      if ("reason" in seg) return { message: String(seg.message) };
      return { canonical: isEmptySlotValue(seg) ? undefined : canonicalJson(seg) };
    }
    if (unit.type === "toml-array-table") {
      const ours = findOurArrayTables(text, unit.name, codexHookSegmentIsOurs);
      if (ours === null) return { canonical: undefined };
      if (!Array.isArray(ours)) return { message: ours.message };
      if (ours.length === 0) return { canonical: undefined };
      return { canonical: ours.length === 1 ? canonicalJson(ours[0].values) : canonicalJson(ours.map((o) => o.values)) };
    }
    // 整文件跟计划走同一个 canonical：CRLF 归一后再比，Windows 上不会假阳。
    if (unit.type === "whole-file") {
      return { canonical: canonicalWholeFile(text) };
    }
    return { message: "unknown unit type" };
  } catch (e) {
    return { message: (e as Error).message };
  }
}

type FileReadOutcome = { ok: true; text: string } | { ok: false; missing: boolean; message: string };

/** 读一次就分清「不在」和「在但读不回来」（ENOENT / 路径中间不是目录都算不在），
 *  不先 stat 再 read，免得中间文件被删。读失败带上底层 message 方便排查。 */
export function readFileOutcome(absPath: string): FileReadOutcome {
  try {
    return { ok: true, text: readFileSync(absPath, "utf8") };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : undefined;
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, missing: code === "ENOENT" || code === "ENOTDIR", message };
  }
}

/** 文件不在，是否已经算到位：remove 的目标就是「没有我们的东西」——普通宿主的
 *  条目不在，instruction 宿主的整份规则档被删掉了。写到一半时文件还在，会走
 *  下面的逐单元验证，不会拿「不在」蒙混过去。 */
export function removalAchieved(op: HostOp, present: boolean): boolean {
  return op === "remove" && !present;
}

export interface FileWriteInput {
  file: HostPlan["files"][number];
  mode: PlanMode;
  entryId: string;
  projectRoot: string;
  home: string;
  seam?: HostWriteSeam;
  /** 这个文件在账本里的记录；本函数按步骤就地更新，没写完的文件保持原样。 */
  record: JournalFileRecord;
  /** 当前已确认的单元基线；记录方向不是 remove 时，验证通过的单元会写进来。 */
  unitsAfter: Record<string, string>;
  recordUnits: boolean;
  out: (text: string) => void;
  /** 备份后、删除后、写完验证后各调一次：调用方据此落 partial 账本。 */
  onProgress: () => void;
}

export type FileWriteOutcome =
  | { kind: "no-work" }
  | { kind: "written"; path: string; text?: string; backup?: string; removed: boolean; check: FileVerifyResult }
  | {
    kind: "stopped";
    reason: "pre-write" | "post-rename";
    path: string;
    text?: string;
    backup?: string;
    check?: FileVerifyResult;
    observedExists?: boolean;
  }
  | { kind: "failed"; path: string; backup?: string };

/**
 * 一个文件的落盘事务。四种结果：
 * - no-work：这个方向没有要动的单元；
 * - written：写完（或删完）并已做写后核对；
 * - stopped：写前现场对不上，或改名完成后才报错——调用方要停下后面的文件；
 * - failed：编辑/删除/写盘失败。
 * 账本更新和 onProgress 的时序在这里保住，调用方只做汇总和退出码。
 */
export function writeOneFile(input: FileWriteInput): FileWriteOutcome {
  const { file, mode, entryId, projectRoot, home, seam, record, unitsAfter, recordUnits, out, onProgress } = input;
  const actingUnits = actingUnitsOf(file, mode);
  if (actingUnits.length === 0) return { kind: "no-work" };
  let currentText = file.currentText ?? emptyTextFor(file.file.format);
  // 注入点放在写前重读之前：这里改盘要能被下面的比对抓住。
  seam?.beforeWrite?.(file.absPath);
  // Design: 每个文件写前都重读一次，不管计划时它在不在 — 计划读取后文件被
  // 宿主/编辑器保存过，继续写会拿旧副本盖掉新内容；计划时不在、写前出现的
  // 文件更糟：候选是照空文件算的，写下去就是静默覆盖。不一样就保留现场。
  const now = readFileOutcome(file.absPath);
  let observedExists: boolean | undefined;
  let preWriteProblem: string | undefined;
  if (now.ok) {
    if (!file.exists) {
      observedExists = true;
      preWriteProblem = preWriteConflictLine(file.absPath, "写前发现文件出现了（计划时还没有）");
    } else if (file.currentText !== null && now.text !== file.currentText) {
      preWriteProblem = preWriteConflictLine(file.absPath, "写前发现内容变了（计划读取后有人保存过）");
    }
  } else if (!now.missing) {
    // 读失败不一定是「锁/权限变了」：计划时没有的路径现在读不出来，是出现了
    // 一个读不了的东西（权限 0000、目录）。补一次存在性判断，把话说准；两种都停。
    if (!file.exists && existsSync(file.absPath)) {
      observedExists = true;
      preWriteProblem = preWriteConflictLine(file.absPath, `写前发现文件出现了（计划时还没有），但读不出来（${now.message}）`);
    } else if (file.exists) {
      preWriteProblem = preWriteBlockedLine(file.absPath, `文件可能被锁/权限变了（${now.message}）`, "，这个文件不动");
    } else {
      preWriteProblem = preWriteBlockedLine(file.absPath, `计划时没有，现在也读不出来（${now.message}）`);
    }
  } else if (file.exists) {
    observedExists = false;
    preWriteProblem = preWriteBlockedLine(file.absPath, "文件已经不在");
  }
  // 计划时不在、写前还是不在：照写不误（下面是新建）。
  if (preWriteProblem) {
    out(preWriteProblem);
    return {
      kind: "stopped", reason: "pre-write", path: file.absPath,
      ...(observedExists !== undefined ? { observedExists } : {}),
    };
  }
  // 备份（原文件存在时）。
  let backupPath: string | undefined;
  if (file.exists && file.currentText !== null) {
    const root = wiringRoot(file.file.scope, projectRoot, home);
    backupPath = backupFile(root, entryId, file.absPath, file.currentText);
    if (backupPath) {
      record.backup = backupPath;
      // 备份已经落盘就先进 journal：后面编辑/写盘失败也不会留下没人认领的备份。
      onProgress();
    }
  }
  // 整文件移除：删文件本身，不是把内容编辑成空；删完顺手收走空目录。
  if (isFileRemoval(file, mode)) {
    try {
      unlinkSync(file.absPath);
    } catch (e) {
      out(`  ! ${file.absPath}：删除失败——${(e as Error).message}\n`);
      return { kind: "failed", path: file.absPath, ...(backupPath ? { backup: backupPath } : {}) };
    }
    removeEmptyParent(file.absPath);
    for (const unit of actingUnits) out(`  ${actionMark("remove")} ${unit.unit.id}：${unit.note}\n`);
    record.beforeHash = file.currentText === null ? undefined : shortHash(file.currentText);
    record.written = true;
    const check = verifyRemovedFile(file);
    record.verified = check.ok;
    onProgress();
    return {
      kind: "written", path: file.absPath, removed: true, check,
      ...(backupPath ? { backup: backupPath } : {}),
    };
  }
  // 逐单元应用。
  for (const unit of actingUnits) {
    const action = writeActionOf(unit);
    const applied = applyUnit(currentText, unit, action, file.file.format);
    if (!applied.ok) {
      out(`  ! ${file.absPath} → ${unit.unit.id}：编辑失败，这一步停了——${applied.message}\n`);
      return { kind: "failed", path: file.absPath, ...(backupPath ? { backup: backupPath } : {}) };
    }
    currentText = applied.text;
    out(`  ${actionMark(action)} ${unit.unit.id}：${unit.note}\n`);
  }
  // 原子写盘。
  let postRename = false;
  try {
    writeAtomic(file.absPath, currentText, entryId, seam);
  } catch (e) {
    if (e instanceof RenameLandedError) {
      // Design: 改名完成之后报错就停下，不装作成功 — 文件字节是对的，但过错在
      // 哪儿还不知道；后面的文件先不写，这个文件按已写记账，重跑本命令可以续。
      out(`  ! ${file.absPath}：新内容已经写进文件了，但收尾时报错——${e.message}；查完这个错再跑一次本命令\n`);
      postRename = true;
    } else {
      out(`  ! ${file.absPath}：写盘失败——${(e as Error).message}\n`);
      return { kind: "failed", path: file.absPath, ...(backupPath ? { backup: backupPath } : {}) };
    }
  }
  // journal：该文件写完——按路径更新既有记录，未写文件仍在列表里。
  record.backup = backupPath;
  record.beforeHash = file.currentText === null ? undefined : shortHash(file.currentText);
  record.afterHash = shortHash(currentText);
  record.written = true;
  // 每写完一个文件就重读验证：进程死在收尾前，partial 行里也只留下真验证过的
  // 单元基线，下一轮不会把没写对的候选当成「我们写过的」。
  const earlyCheck = verifyFile(file, expectedCanonicals(actingUnits, mode));
  record.verified = earlyCheck.ok;
  if (recordUnits) {
    // 整文件有失败也保留同文件里验证通过的单元（失败的那些才不进基线）。
    for (const unit of actingUnits) {
      if (!earlyCheck.failedIds.has(unit.unit.id)) unitsAfter[unit.unit.id] = candidateCanonicalOf(unit.unit);
    }
  }
  onProgress();
  const base = {
    path: file.absPath,
    text: currentText,
    check: earlyCheck,
    ...(backupPath ? { backup: backupPath } : {}),
  };
  return postRename
    ? { kind: "stopped", reason: "post-rename", ...base }
    : { kind: "written", removed: false, ...base };
}
