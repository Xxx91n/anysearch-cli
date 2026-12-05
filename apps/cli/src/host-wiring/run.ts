// 编排：读现状 → 算差异 → 预览/备份 → 应用本工具条目 → 写后验证
// → 记录操作结果。一条龙跑完，中途任何一步失败都如实报告，不输出「总成功」。
// 铁律：
//   - 遇到冲突或解析不安全的文件：整体退出，一个字节不写（先报告再动手）。
//   - 每个文件写前备份原文；journal 先落 planned 再写，写一个记一个——中断
//     之后 status 能查到、repair 能续上。
//   - 接线写入和默认 status 不读密钥；只有 status --live 会读用户凭据文件。
//   - 写完重读验证：条目在不在、内容对不对，验证结果进 journal。

import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { resolveConfigHome, resolveLlmConfig } from "@anysearch-cli/store";
import { getHost, hostLocation, hostRegistryProblem, hostRootProblem, listHostIds, binOnPath, type HostDef, type HostFileDef, type UnitDef } from "./hosts.js";
import {
  fileToJson, operationJson, statusJson,
  type HostJsonFile, type HostStatusCapabilityBlock, type HostStatusHostEntry,
  type HostStatusInstallBlock, type HostStatusInterruption, type HostStatusReport, type HostStatusVerificationBlock,
  type HostStatusWiringHost,
} from "./report.js";
import { PRODUCT_COMMANDS, quoteForTargetShell, unsafeArgForShell } from "../install-layout.js";
import { writeJsoncPath, appendJsoncItem, removeJsoncPath, removeJsoncItem, findOurItems, readJsoncPath } from "./jsonc-edit.js";
import {
  setTomlNamedTable, appendTomlArrayTable, removeTomlNamedTable, removeTomlArrayTable,
  findOurArrayTables, codexHookSegmentIsOurs, canonicalJson, readTomlNamedTable,
} from "./toml-edit.js";
import {
  computePlan, planConflictUnits, planHasConflicts, planHasWrites, isEmptySlotValue,
  canonicalWholeFile, candidateCanonicalOf,
  type HostPlan, type PlanMode, type UnitActionKind, type UnitPlan,
} from "./plan.js";
import {
  appendEntry, BACKUP_DIR_NAME, backupFile, checkDetailFirstLine, checkDetailLines, CHECK_LAYER_LABELS,
  currentChecksForHost, probeInterruptedForHost, pruneBackups, shortHash, STALE_CHECKS_REASON, wiringRoot,
  type CheckLayer, type JournalCheck, type JournalEntry, type HostOp, type JournalFileRecord,
} from "./journal.js";
import { verifyHost, type VerifyHostResult, type VerifyIo } from "./verify/index.js";
import { atomicRename, type RenameSeam } from "../fs-atomic.js";

export interface HostRunOptions {
  stdout?: (text: string) => void;
  /** 用法错（未知宿主、目录不存在）走这里，不混进人话正文。 */
  stderr?: (text: string) => void;
  projectRoot?: string;
  home?: string;
  /** 能力层探测用的环境（测试注入；不传用真实 env）。 */
  env?: NodeJS.ProcessEnv;
  /** 只算会改什么：不写文件、不落日志（preview 恒为 true）。 */
  dryRun?: boolean;
  /** stdout 只出一份 JSON 文档；人话全走 stderr。 */
  json?: boolean;
  /** 实际调用的命令（含参数），只写进 JSON 的 command 字段。 */
  command?: string;
  /** 写盘的可注入点（测试用；不传时行为不变）。 */
  write?: HostWriteSeam;
  /** 装完验证层级；默认 session（配置层 + 会话层），deep 再加进程层。 */
  verify?: HostVerifyLevel;
  /** 探针注入（测试用）；false 关掉探针，只做配置层验证。 */
  verifyIo?: VerifyIo | false;
}

/** 写盘的可注入点：写临时文件、写前重读、rename 本身。 */
export interface HostWriteSeam {
  /** 替换写临时文件那一步（默认 writeFileSync）。注入的函数必须真的写到给定路径：
   *  后面的 chmod 和 rename 照旧作用在它上面，不写就会在 rename 处失败。 */
  writeFile?: (path: string, content: string) => void;
  /** 写前重读之前调用；测试在这里改盘，模拟计划算完后别人保存过文件。 */
  beforeWrite?: (absPath: string) => void;
  /** 透传 atomicRename 的重试接缝（默认走 atomicRename 的有界重试和 setRenameSeam）。 */
  rename?: Partial<RenameSeam>;
}

export type HostVerifyLevel = "config" | "session" | "deep";

export interface HostRunResult {
  code: number;
  plan?: HostPlan;
}

function newEntryId(): string {
  return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 单元动作的记号：+ 新增 / ~ 更新 / - 移除 / = 不动 / · 无事 / ! 冲突。 */
function actionMark(action: UnitActionKind): string {
  return action === "add" ? "+"
    : action === "replace" ? "~"
    : action === "remove" ? "-"
    : action === "unchanged" ? "="
    : action === "n/a" ? "·"
    : "!";
}

/** 状态记号：在位 ✓、缺 ·，其余（~ 老版本、! 冲突/阻塞）沿用动作记号。 */
const STATUS_MARK: Partial<Record<UnitActionKind, string>> = { unchanged: "✓", add: "·" };

function statusMark(action: UnitActionKind): string {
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

/** 本次方向真正会动文件的单元（add/replace 或 remove）。 */
function actingUnitsOf(file: HostPlan["files"][number], mode: PlanMode): UnitPlan[] {
  return file.units.filter((u) =>
    mode === "remove" ? u.action === "remove" : u.action === "add" || u.action === "replace",
  );
}

/** 这次方向是不是把整份文件删掉（instruction 宿主的规则档）。 */
function isFileRemoval(file: HostPlan["files"][number], mode: PlanMode): boolean {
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
function unchangedBaselines(plan: HostPlan): Record<string, string> {
  const units: Record<string, string> = {};
  for (const file of plan.files) {
    for (const unit of file.units) {
      if (unit.action === "unchanged") units[unit.unit.id] = candidateCanonicalOf(unit.unit);
    }
  }
  return units;
}

/** 本次会动的单元写到盘上后应有的 canonical（remove 时期望 undefined = 条目不在）。 */
function expectedCanonicals(units: UnitPlan[], mode: PlanMode): Map<string, string | undefined> {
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
function plannedAfterText(file: HostPlan["files"][number], mode: PlanMode): string | null {
  // 整文件移除的计划后状态是「文件不在」，没有文本可算——这不是编辑失败。
  if (isFileRemoval(file, mode)) return null;
  const acting = actingUnitsOf(file, mode);
  if (file.currentText === null && acting.length === 0) return null;
  let text = file.currentText ?? emptyTextFor(file.file.format);
  for (const unit of acting) {
    const action = unit.action === "add" || unit.action === "replace" ? unit.action : "remove";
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

interface FileVerifyResult {
  ok: boolean;
  problems: string[];
  failedIds: Set<string>;
}

/**
 * 写后验证：逐单元核对。默认重读文件；收尾那边已经读过一次，传 knownText
 * 就直接用那份内容、不再读盘。读失败统一说「文件在，但读不回来」并带上原因。
 */
function verifyFile(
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
function readFileOutcome(absPath: string): FileReadOutcome {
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
function removalAchieved(op: HostOp, present: boolean): boolean {
  return op === "remove" && !present;
}

/**
 * 中断记录的收尾判定（只读）：实际重跑一遍写后验证（按中断方向的期望逐单元
 * 比对磁盘现状）。返回整条结论 `ok` 和按绝对路径的逐文件结论 `byPath`；
 * 计划里的每个文件都会有一项，读不回来的记 false。dry-run 和真跑共用这一份，
 * 结论才不会两边不一样。
 */
function verifyInterruptedRecord(
  plan: HostPlan,
  interrupted: JournalEntry,
  out: (text: string) => void,
): { ok: boolean; byPath: Map<string, boolean> } {
  const mode = interrupted.op;
  const byPath = new Map<string, boolean>();
  let verified = true;
  for (const file of plan.files) {
    // 读一次就拿到内容，也一并知道「不在」还是「在但读不回来」；校验直接用这份内容。
    const read = readFileOutcome(file.absPath);
    if (!read.ok) {
      // remove 方向的目标就是「我们的条目不在」：文件整个没了已经算到位，不能反过来
      // 报「证明不了」——那样 repair 每次都退 1，中断记录永远收不掉。
      if (removalAchieved(mode, !read.missing)) {
        byPath.set(file.absPath, true);
        continue;
      }
      byPath.set(file.absPath, false);
      verified = false;
      const why = read.missing ? "文件不见了" : `文件在，但读不回来（${read.message}）`;
      out(`  ! ${file.absPath}：${why}，没法确认上次的 ${mode} 已经到位\n`);
      continue;
    }
    // 期望 = 该单元达到中断方向的目标状态（connect 方向就是候选内容；remove
    // 方向就是我们的条目不在）。foreign 本来就不是我们的，留着不动不算没做完。
    const expectedUnits = mode === "remove"
      ? file.units.filter((unit) => unit.ownership !== "none")
      : file.units;
    const check = verifyFile(file, expectedCanonicals(expectedUnits, mode), read.text);
    byPath.set(file.absPath, check.ok);
    if (!check.ok) {
      verified = false;
      for (const problem of check.problems) out(`  ! ${file.absPath}：${problem}\n`);
    }
  }
  return { ok: verified, byPath };
}

/**
 * 收尾一条已中断的记录（文件其实都写完了、幂等路径用）：当前计划是按中断
 * 记录的原始方向刚重读磁盘算出来的——每个单元都达到 unchanged/n/a（即该在
 * 都在、该删的都没了）才会走到这里。收尾前实际重跑一遍收尾判定，全过才补一条
 * done 行——不是把「没验证过」的记录直接标成已验证。返回 true = 收尾成功。
 */
export function closeInterruptedRecord(
  plan: HostPlan,
  interrupted: JournalEntry,
  projectRoot: string,
  home: string,
  out: (text: string) => void,
): boolean {
  const { ok: verified, byPath } = verifyInterruptedRecord(plan, interrupted, out);
  // 收尾行按这次重读的事实重算基线：只记 unchanged 的单元，不把中断行里的
  // 部分基线（或没验证过的候选）固化成「我们上次写的就是这个」。
  const units = unchangedBaselines(plan);
  // 补 done 行（沿用中断记录的 id；verified 按实际重验结果写）。
  const roots = new Set(plan.files.map((f) => wiringRoot(f.file.scope, projectRoot, home)));
  for (const root of roots) {
    appendEntry(root, {
      ...interrupted,
      status: verified ? "done" : "partial",
      ts: new Date().toISOString(),
      // 保留文件自己的 written；计划内的文件都有这次的结论，只有不在计划里的
      // 老路径才退回记录里的旧值。
      files: interrupted.files.map((f) => ({ ...f, verified: byPath.get(f.path) ?? f.verified })),
      units,
    });
  }
  return verified;
}

/** 两个路径是不是同一个目录：先按真实路径比（macOS 的 tmpdir 是 /var 软链）。 */
function sameDirectory(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

/**
 * 一条 ans host 子命令的两种说法，一次算出来：
 * - command：能直接复制执行；项目路径含 cmd 会展开的 `%` 时没有。
 * - hint：人话兜底；没有 command 时说明在目标项目里跑、为什么拼不出来。
 */
function hostCommandParts(
  verb: string,
  hostId: string,
  opts: { projectRoot: string; extra?: readonly string[] },
): { command?: string; hint: string } {
  const base = [`ans host ${verb} ${hostId}`, ...(opts.extra ?? [])].join(" ");
  if (sameDirectory(opts.projectRoot, process.cwd())) return { command: base, hint: base };
  if (unsafeArgForShell(opts.projectRoot)) {
    return { hint: `${base}（在目标项目里跑；项目路径含 %，没法拼成可直接复制的命令）` };
  }
  const command = `${base} --project ${quoteForTargetShell(opts.projectRoot)}`;
  return { command, hint: command };
}

function hostCommandHint(
  verb: string,
  hostId: string,
  opts: { projectRoot: string; extra?: readonly string[] },
): string {
  return hostCommandParts(verb, hostId, opts).hint;
}

/** status 的下一步：进程层失败时必须带 deep，否则重跑不到同一层。 */
function repairParts(hostId: string, opts: { projectRoot: string; deep?: boolean }) {
  return hostCommandParts("repair", hostId, {
    projectRoot: opts.projectRoot,
    extra: opts.deep ? ["--verify=deep"] : [],
  });
}

function repairCommand(hostId: string, opts: { projectRoot: string; deep?: boolean }): string | undefined {
  return repairParts(hostId, opts).command;
}

function repairHint(hostId: string, opts: { projectRoot: string; deep?: boolean }): string {
  return repairParts(hostId, opts).hint;
}

/** 中断记录那一行提示：有活要干时写完的新记录会把它收掉，没活干就只能先跑 repair。
 *  dry-run 和真跑共用这一句——同一份现场不给两种说法。 */
function interruptionNotice(
  pending: JournalEntry,
  hostId: string,
  writes: boolean,
  projectRoot: string,
): string {
  return writes
    ? `发现上次 ${pending.op} 没做完（${pending.ts} 开始的那次）；本次写完会记一条新记录，把那次的收尾一起补掉。\n`
    : `发现上次 ${pending.op} 没做完（${pending.ts} 开始的那次）——先跑 ${repairHint(hostId, { projectRoot })} 收尾。\n`;
}

/** 该文件这次该动却没动：既没写，也没达到目标。 */
function isUnwritten(file: JournalFileRecord): boolean {
  return !file.written && !file.verified;
}

/** 一条中断记录里的三类问题文件；JSON 和人话共用这一份拆分。
 *  「文件不在了」只看当前磁盘：账本里的 written 是历史事实，不因为文件后来被删就改。 */
function interruptionFiles(pending: JournalEntry): { missing: string[]; unwritten: string[]; unverified: string[] } {
  const missing: string[] = [];
  const unwritten: string[] = [];
  const unverified: string[] = [];
  for (const file of pending.files) {
    const present = existsSync(file.path);
    if (removalAchieved(pending.op, present)) continue;
    if (file.written && !present) {
      missing.push(file.path);
      continue;
    }
    if (isUnwritten(file)) unwritten.push(file.path);
    else if (file.written && !file.verified) unverified.push(file.path);
  }
  return { missing, unwritten, unverified };
}

/** 中断原因的人话：没写/没删、写了没验证/没删干净、文件不在了，都点名。 */
function interruptionReason(
  op: HostOp,
  files: { missing: string[]; unwritten: string[]; unverified: string[] },
): string {
  const parts: string[] = [];
  if (files.missing.length > 0) parts.push(`${files.missing.join("、")} 文件不在了`);
  if (files.unwritten.length > 0) {
    parts.push(`${files.unwritten.join("、")} ${op === "remove" ? "的条目没删" : "没写"}`);
  }
  if (files.unverified.length > 0) {
    parts.push(`${files.unverified.join("、")} ${op === "remove" ? "的条目没删干净" : "写了但没验证"}`);
  }
  if (parts.length > 0) return parts.join("；");
  return op === "remove"
    ? "该删的条目都已经不在了，只差收尾记录"
    : "文件都写完并验证过了，只差收尾记录";
}

// ---------------------------------------------------------------------------
// 主入口：connect / repair / remove / preview
// ---------------------------------------------------------------------------

/** 操作方向的人话标签。preview 就是 connect 的预览，共用「接入」。 */
function opLabelOf(op: HostOp | "preview"): string {
  if (op === "preview" || op === "connect") return "接入";
  return op === "repair" ? "修复" : "移除";
}

const FOREIGN_KEPT_PHRASE = "没有我们的条目（上面点名的是别人的，保留）";
const UNTOUCHED_PHRASE = { "dry-run": "本次一个字节都没写", real: "文件一个都没动" } as const;
const INTERRUPTION_PHRASE = { "dry-run": "中断也没续上（上面那条）", real: "中断没续上，所以不退 0" } as const;

/** 收尾验证不过的结论句：dry-run 和真跑共用一句，省得一边改一处忘一处。 */
function closeoutFailedLine(prefix: string): string {
  return `${prefix}上次没做完的操作没法安全收尾——现状跟那条记录对不上，看上面 ! 的行；没把没验证的记成完成。`;
}

/** 拦路的冲突/阻塞，一行一条。 */
function conflictLines(plan: HostPlan): string[] {
  return planConflictUnits(plan).map(({ file, unit }) => `  ! ${file.absPath} → ${unit.unit.id}：${unit.note}`);
}

/** 移除时点名「同名但不是本工具的」条目：退 0 不等于什么都没发生，不能只说幂等。 */
function foreignKeptLines(plan: HostPlan): string[] {
  return plan.files.flatMap((file) => file.units
    .filter((unit) => unit.action === "n/a" && unit.ownership === "none")
    .map((unit) => `  · ${file.absPath} → ${unit.unit.id}：${unit.note}`));
}

/** 写前现场跟计划对不上：三种原因共用同一句尾巴，别一边改一边漏。 */
function preWriteConflictLine(absPath: string, reason: string): string {
  return `  ! ${absPath}：${reason}——保留现场不覆盖，重新跑一次本命令再试\n`;
}

/** 写前重读没过：前缀只说这件事，尾巴由调用点补；停不停由调用方决定。 */
function preWriteBlockedLine(absPath: string, reason: string, tail = ""): string {
  return `  ! ${absPath}：写前重读失败——${reason}${tail}\n`;
}

/**
 * 早退 / 冲突时被一起放弃的写入、删除；不点名，人会以为只差冲突那一条。
 * 调用方只传还没落盘的文件：中途停下时，已经写成的前序文件不能再说成放弃。
 * hint 是修法句子：冲突早退和写前重读停下的下一步不一样。
 */
function abandonedBlock(files: HostPlan["files"], hint: string): string[] {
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
function renderBlocked(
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

/** --verify 的档位 → 要跑的探测层。配置层由写入验证本身承担，不算探测层。 */
function verifyLayersOf(level: HostVerifyLevel): CheckLayer[] {
  return level === "config" ? [] : level === "deep" ? ["session", "process"] : ["session"];
}

/**
 * 探针跑当前这份产品。探针本身跟 scope 无关（hook bin、ans-mcp 都是宿主级），
 * scope 只回答「这家宿主有没有落文件」；所以只验一次，checks 是宿主级结论，
 * 原样记到每个 scope 的 journal 根里。
 */
async function runVerifyChecks(
  host: HostDef,
  layers: readonly CheckLayer[],
  io: VerifyIo | false | undefined,
): Promise<VerifyHostResult> {
  const scope = host.files[0]?.scope;
  if (!scope || io === false) return { checks: [] };
  return verifyHost(host.id, scope, layers, io);
}

const DETAIL_PREVIEW_LINES = 3;
const DETAIL_PREVIEW_CHARS = 300;

function clipDetailLine(line: string): string {
  return line.length > DETAIL_PREVIEW_CHARS ? `${line.slice(0, DETAIL_PREVIEW_CHARS)}…` : line;
}

/**
 * 验证结论的人话：成功也印 detail 和 provenance，不藏进 --verbose。
 * detail 可能带 stderr 原文（token、URL、用户路径），终端/CI 日志只印前几行
 * 和前几百字；完整内容留在 0600 的 journal 里。
 */
function renderVerifyChecks(checks: JournalCheck[], limitation?: string): string[] {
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

/** 一次探测带回来的结论：checks、环境限制、没跑的原因。 */
type VerifyOutcome = Pick<VerifyHostResult, "checks" | "limitation" | "skipped">;

/** journal 行的公共字段；checks / limitation / skipped 只从 VerifyOutcome 来。 */
type JournalBase = Pick<JournalEntry, "id" | "op" | "host" | "status" | "files" | "units">;

/** checks 单独补一行（同 id 或新 id 由 base 决定），不复制调用方的拼装逻辑。 */
function appendChecksEntry(
  roots: ReadonlySet<string>,
  base: JournalBase,
  outcome: VerifyOutcome,
): void {
  // 一层都没跑但知道为什么（instruction 宿主）也要落一行，status 离线才读得到。
  if (outcome.checks.length === 0 && !outcome.skipped) return;
  const entry: JournalEntry = {
    id: base.id,
    ts: new Date().toISOString(),
    op: base.op,
    host: base.host,
    status: base.status,
    files: base.files,
    ...(base.units ? { units: base.units } : {}),
    // 没跑的层没有 checks 这一项，跟 JournalEntry 的注释保持一致。
    ...(outcome.checks.length > 0 ? { checks: outcome.checks } : {}),
    ...(outcome.limitation ? { limitation: outcome.limitation } : {}),
    ...(outcome.skipped ? { skipped: outcome.skipped } : {}),
  };
  for (const root of roots) appendEntry(root, entry);
}

/** 没有写入的幂等路径：checks 另起一条 done 记录，不改基线（units 空）。 */
function recordVerifyEntry(
  op: HostOp,
  hostId: string,
  roots: ReadonlySet<string>,
  outcome: VerifyOutcome,
): void {
  appendChecksEntry(roots, {
    id: newEntryId(), op, host: hostId, status: "done", files: [],
  }, outcome);
}

/** 任一层 failed 或超时（超时本身由 verify 模块记 failed）都不退 0。 */
function checksAllOk(checks: JournalCheck[]): boolean {
  return checks.every((check) => check.state === "ok");
}

/**
 * 收尾完成后清掉超出保留窗口的旧备份。清理是善后：删不掉就留着下次再清，
 * 不能把一次已经成功的操作改判成失败。
 */
function pruneOldBackups(roots: ReadonlySet<string>, currentEntryId: string): void {
  for (const root of roots) {
    try {
      pruneBackups(root, currentEntryId);
    } catch {
      // 权限不够之类的清理失败不影响这次操作的结论。
    }
  }
}

export async function runHostOperation(
  op: HostOp | "preview",
  hostId: string,
  opts: HostRunOptions = {},
): Promise<HostRunResult> {
  const out = opts.stdout ?? ((text: string) => process.stdout.write(text));
  const err = opts.stderr ?? ((text: string) => process.stderr.write(text));
  const projectRoot = opts.projectRoot ?? process.cwd();
  const env = opts.env ?? process.env;
  const home = opts.home ?? resolveConfigHome(undefined, env);
  const host = getHost(hostId);
  if (!host) {
    err(`没有这个宿主：${hostId}（可用：${listHostIds().join("、")}）\n`);
    return { code: 2 };
  }
  if (!existsSync(projectRoot)) {
    err(`项目目录不存在：${projectRoot}\n`);
    return { code: 2 };
  }
  const rootProblem = hostRootProblem(host, env);
  if (rootProblem) {
    err(`${rootProblem}\n`);
    return { code: 2 };
  }
  // Design: `preview` 不是第四个方向，就是 `connect --dry-run`。`PlanMode` 只认
  // connect/repair/remove，所以这里把 preview 折成 connect，再由 dryRun 关掉写；
  // 以后加方向改这一处，别在别处再判一次 "preview"。
  const mode: PlanMode = op === "preview" ? "connect" : op;
  const dryRun = op === "preview" || opts.dryRun === true;
  // 先查注册表：坏行不读中断记录、不算计划，后面直接退 1。
  const registryProblem = hostRegistryProblem(host, env);
  // 正常操作都先看一眼有没有没续上的中断记录：repair 用它决定续收方向，其余操作
  // 只拿它出结论——宿主有中断时 preview / connect / remove 不能说「无需改动」退 0
  // （status 对同一份现场退 1，脚本就撞出两种答案）。探的是宿主自己的目录，跟计划
  // 方向无关，所以这里不用先算一份计划。
  const pendingInterruption = registryProblem === null ? probeInterruptedForHost(host, projectRoot, home, env) : null;
  // repair 续收：按中断记录的原始操作方向算计划（不能把中断的移除又接回去）；
  // 没有中断记录时才按 connect 方向修「缺/老」。
  // 下面各分支的顺序就是结论：interruptedBefore 只有 repair 会非空，跟
  // pendingInterruption 那条分支天然互斥。
  const interruptedBefore = op === "repair" ? pendingInterruption : null;
  const effectiveMode: PlanMode = op === "repair" && interruptedBefore ? interruptedBefore.op : mode;
  // 坏行给一份空计划：--json 不能把注定不写的单元当成要做的改动吐出去。
  const plan: HostPlan = registryProblem === null
    ? computePlan(host, effectiveMode, { projectRoot, home, env, repairOwnWrites: op === "repair" })
    : { host, projectRoot, home, files: [] };
  // 先算结论，再定退出码：拦住的东西、要做的改动、移除时保留的别人条目都从同一份计划来。
  const blocked = planHasConflicts(plan);
  const writes = planHasWrites(plan, effectiveMode);
  const foreignKept = effectiveMode === "remove" ? foreignKeptLines(plan) : [];
  const verifyLevel = opts.verify ?? "session";
  const verifyLayers = verifyLayersOf(verifyLevel);
  // 计划里每个 scope 各有一条 journal/备份根；验证条目也写到同一批根里。
  const roots = new Set(plan.files.map((f) => wiringRoot(f.file.scope, projectRoot, home)));

  // --json：stdout 只留一份文档，人话一律改走 stderr。真跑只认实际写过的文件；
  // 只有 dry-run 才给没落盘的文件按计划后文本算 afterHash。
  const human = opts.json ? err : out;
  const afterTexts = new Map<string, string>();
  const backups = new Map<string, string>();
  // 真跑删掉的整文件（规则档）：JSON 的 exists 要据此报 false。
  const removedPaths = new Set<string>();
  // 写前重读看到的存在性（计划之后盘上又变了）：JSON 的 exists 要按这个覆盖。
  const observedExists = new Map<string, boolean>();
  // dry-run 的计划后文本只算一次：guard 和 afterHash 共用，n 个文件不再重放两遍。
  const plannedTexts = new Map<string, string | null>();
  if (dryRun) {
    for (const file of plan.files) plannedTexts.set(file.absPath, plannedAfterText(file, effectiveMode));
  }
  const finish = (code: number, nextSteps: string[] = []): HostRunResult => {
    if (opts.json) {
      const files: HostJsonFile[] = plan.files.map((file) => {
        const wrote = afterTexts.has(file.absPath);
        const deleted = removedPaths.has(file.absPath);
        // exists 只说「盘上现在有没有」：dry-run 不预演删除，计划动作看 units[].action。
        let exists = observedExists.get(file.absPath) ?? file.exists;
        if (wrote) exists = true;
        else if (deleted) exists = false;
        // 真跑只认真实写过的文件；dry-run 才按计划后文本算。没写到的文件不给
        // afterHash——退了 1、盘上什么都没变，不能让脚本以为改动已经落盘。
        let afterText: string | null = null;
        if (wrote) afterText = afterTexts.get(file.absPath) ?? null;
        else if (dryRun) afterText = plannedTexts.get(file.absPath) ?? null;
        return fileToJson(file, {
          beforeText: file.currentText,
          afterText,
          exists,
          ...(dryRun ? {} : { written: wrote || deleted }),
          ...((wrote || deleted) && backups.has(file.absPath) ? { backup: backups.get(file.absPath) } : {}),
        });
      });
      out(JSON.stringify(operationJson({
        // 直接调库的测试没给 argv：字段省略，不给会跑偏的占位命令。
        command: opts.command,
        action: op === "preview" ? "connect" : op,
        host: host.id,
        projectRoot,
        dryRun,
        exitCode: code,
        files,
        nextSteps,
      }), null, 2) + "\n");
    }
    return { code, plan };
  };
  // nextSteps 只放能直接跑的命令；散文待办留在人话（stderr）。
  const repairStep = repairCommand(host.id, { projectRoot });
  const repairSteps = repairStep ? [repairStep] : [];

  // ---- 注册表坏数据：先拦下，别把「根本没写」算成「无需改动」 ----
  // Design: 坏行退 1（不是 2）——用法没错，只是证明不了目标状态。
  if (registryProblem) {
    human(`${registryProblem}这次什么都没改。\n`);
    return finish(1);
  }

  // ---- 预览 / --dry-run：算完就出结论，一个字节不写、日志不落 ----
  if (dryRun) {
    // 计划后的内容算不出来 = 我们自己的编辑逻辑出问题：不能假装预览成功。
    const broken = plan.files.filter((file) =>
      actingUnitsOf(file, effectiveMode).length > 0
      && !isFileRemoval(file, effectiveMode)
      && plannedTexts.get(file.absPath) === null);
    if (broken.length > 0) {
      for (const file of broken) {
        human(`  ! ${file.absPath}：计划后的内容算不出来（内部编辑失败）——这次不算预览成功\n`);
      }
      return finish(1, repairSteps);
    }
    human(`预览（${opLabelOf(op)}）——宿主 ${host.id}（${host.title}，${hostLocation(host, env)}），项目 ${projectRoot}，本次不会写任何文件：\n`);
    if (interruptedBefore) {
      human(`发现上次 ${interruptedBefore.op} 没做完（${interruptedBefore.ts} 开始的那次）；本次按当前文件现状续收。\n`);
    } else if (pendingInterruption) {
      human(interruptionNotice(pendingInterruption, host.id, writes, projectRoot));
    }
    for (const line of renderPlan(plan, effectiveMode)) human(line + "\n");
    if (blocked) {
      // 计划里已经把每个单元（含 + / -）列全了；dry-run 本来就不写，「一起放弃」没意义。
      human(`结论：上面 ! 的冲突/阻塞要先处理；${UNTOUCHED_PHRASE["dry-run"]}。\n`);
      return finish(1);
    }
    if (!writes && interruptedBefore) {
      // 真跑到幂等分支会先做一遍收尾判定（可能打 ! 行、可能退 1）；dry-run 的
      // 结论得跟真跑一致，不能同一份现场一边说「会收尾」一边说「无需改动」。
      if (!verifyInterruptedRecord(plan, interruptedBefore, human).ok) {
        human(`${closeoutFailedLine("结论：")}${UNTOUCHED_PHRASE["dry-run"]}。\n`);
        return finish(1, repairSteps);
      }
      human("结论：上次没做完的操作已验证到位；文件不用改，真跑只会补一条收尾日志（dry-run 不写）。\n");
      return finish(0);
    }
    if (!writes && pendingInterruption) {
      // renderPlan 上面已经逐单元把别人条目点名了；结论句同步说明保留，不重复刷列表行。
      const lead = foreignKept.length > 0 ? FOREIGN_KEPT_PHRASE : "没有要改的条目";
      human(`结论：${lead}，${INTERRUPTION_PHRASE["dry-run"]}；${UNTOUCHED_PHRASE["dry-run"]}。\n`);
      return finish(1, repairSteps);
    }
    if (writes) {
      human(`结论：会改上面这些；${UNTOUCHED_PHRASE["dry-run"]}。\n`);
    } else if (foreignKept.length > 0) {
      human(`结论：${FOREIGN_KEPT_PHRASE}；${UNTOUCHED_PHRASE["dry-run"]}。\n`);
    } else {
      human(effectiveMode === "remove"
        ? `结论：没有我们的条目，无需移除（幂等）；${UNTOUCHED_PHRASE["dry-run"]}。\n`
        : `结论：已经是想要的形态，${opLabelOf(op)}无需改动（幂等）；${UNTOUCHED_PHRASE["dry-run"]}。\n`);
    }
    return finish(0);
  }

  // ---- 冲突/不安全：先报告，整体退出，一个字节不写 ----
  if (blocked) {
    for (const line of renderBlocked(plan, op, foreignKept)) human(line + "\n");
    return finish(1);
  }

  // repair 续收的是一次 remove 时，没有接线可验；显式带了 --verify 就说清为
  // 什么跳过，不能悄悄把请求丢掉。
  if (opts.verify !== undefined && effectiveMode === "remove") {
    human("装完验证：这次续收的是移除，没有接线可验，跳过探测。\n");
  }

  // 探针 → 结论打印固定在这里；记账由调用方决定记到哪条 entry。
  const probeAndReport = async (): Promise<VerifyHostResult> => {
    const result = effectiveMode === "remove"
      ? { checks: [] }
      : await runVerifyChecks(host, verifyLayers, opts.verifyIo);
    // 跳过与否由 verifyHost 判定并带回来；这里只打印，不再按 tier 猜一次。
    if (result.skipped) human(`装完验证：${result.skipped}，跳过探测。\n`);
    for (const line of renderVerifyChecks(result.checks, result.limitation)) human(line + "\n");
    return result;
  };

  // ---- 幂等：没有要写的东西 ----
  if (!writes) {
    // Design: 配置层没活干不等于宿主能用 — connect / repair 仍然重跑选定的探测层；
    // remove 方向（含 repair 续收 remove）不验，线都拔了，探针没有意义。
    // Design: 幂等路径的 checks 另起一条 done 记录 — 不碰配置写入的基线（units 空），
    // 也不把「重跑探测」伪装成一次新的文件操作。
    const finishIdempotent = async (): Promise<HostRunResult> => {
      const outcome = await probeAndReport();
      recordVerifyEntry(effectiveMode, host.id, roots, outcome);
      return finish(checksAllOk(outcome.checks) ? 0 : 1);
    };
    // 文件已全部到位时也要收尾可能存在的中断记录（验证现状 + 补 done 行），
    // 否则 status 会永远催修复。没有中断就是纯幂等。
    if (interruptedBefore) {
      const closed = closeInterruptedRecord(plan, interruptedBefore, projectRoot, home, human);
      if (closed) {
        // 收尾补的是 done 行：顺手把超出保留窗口的旧备份收走。
        pruneOldBackups(roots, interruptedBefore.id);
        // 移除方向收尾时，没删的 foreign 条目也点名——跟 remove 的结论一个口径。
        for (const line of foreignKept) human(line + "\n");
        human(`修复 ${host.id}：上次没做完的操作已验证到位，日志收尾完成（没有需要改动的条目，${UNTOUCHED_PHRASE.real}）。\n`);
        return finishIdempotent();
      }
      // 收尾没验过就是证明不了：不退 0，也不掉进「幂等」话术（那是假绿）。
      human(`${closeoutFailedLine(`修复 ${host.id}：`)}${UNTOUCHED_PHRASE.real}。\n`);
      return finish(1, repairSteps);
    }
    // 接线本身没活干，但上次的操作没收尾：这也不是「结束了」，跟 dry-run 一样退 1。
    // 移除撞上别人的同名条目时照样点名保留，不让用户只看到「文件没动」以为清干净了。
    if (pendingInterruption) {
      for (const line of foreignKept) human(line + "\n");
      human(interruptionNotice(pendingInterruption, host.id, false, projectRoot));
      human(foreignKept.length > 0
        ? `${opLabelOf(op)} ${host.id}：${FOREIGN_KEPT_PHRASE}，${INTERRUPTION_PHRASE.real}；${UNTOUCHED_PHRASE.real}。\n`
        : `${opLabelOf(op)} ${host.id}：没有需要改动的条目，${UNTOUCHED_PHRASE.real}；${INTERRUPTION_PHRASE.real}。\n`);
      return finish(1, repairSteps);
    }
    // 移除撞上别人的同名条目：foreign 本来就不是我们的，退 0，但必须单独点名，
    // 不能只说「幂等」让人以为清干净了。
    for (const line of foreignKept) human(line + "\n");
    human(foreignKept.length > 0
      ? `${opLabelOf(op)} ${host.id}：${FOREIGN_KEPT_PHRASE}；${UNTOUCHED_PHRASE.real}。\n`
      : `${opLabelOf(op)} ${host.id}：没有需要改动的条目（幂等），${UNTOUCHED_PHRASE.real}。\n`);
    return finishIdempotent();
  }

  // ---- 写阶段 ----
  const entryId = newEntryId();
  const ts = new Date().toISOString();
  // 文件记录基于计划完整列表（不是只含已写文件）：中断时 status 才能准确报
  // 「哪个文件没写」，已完成项的备份路径也保留。没有单元要动的文件本来就到位，
  // 先记 verified，status 才不会把「不用动」说成「没写」。
  const fileRecords: JournalFileRecord[] = plan.files.map((f) => ({
    path: f.absPath, scope: f.file.scope,
    backup: undefined, beforeHash: undefined, afterHash: undefined,
    written: false, verified: actingUnitsOf(f, effectiveMode).length === 0,
  }));
  const unitsAfter = unchangedBaselines(plan);
  // remove 方向没有基线可记（条目删光了）。
  const recordsUnits = effectiveMode !== "remove";
  // 每个写过的文件的写后验证结果：收尾报告复用，不再重读一遍。
  const earlyChecks = new Map<string, FileVerifyResult>();
  const opLabel = opLabelOf(op);

  // journal 先落 planned（中断可诊断的第一步）。文件记录复用上面那份：
  // 没有单元要动的文件已经带着 verified，别在这里再手写一份 false。
  const plannedEntry: JournalEntry = {
    id: entryId, ts, op: effectiveMode, host: host.id, status: "planned",
    files: fileRecords,
    units: {},
  };
  for (const root of roots) appendEntry(root, plannedEntry);

  // 写一个文件记一条 partial：备份一建出来就入账（失败也不留没人认领的备份），
  // units 只放已经确认的（unchanged 或本次验证通过的）。
  const appendPartial = (): void => {
    for (const root of roots) {
      appendEntry(root, {
        ...plannedEntry, status: "partial", files: [...fileRecords],
        units: recordsUnits ? { ...unitsAfter } : {},
      });
    }
  };

  if (pendingInterruption) {
    human(interruptionNotice(pendingInterruption, host.id, true, projectRoot));
  }

  human(`${opLabel} ${host.id}——改动如下（每个文件写前先备份原文）：\n`);
  let failed = false;
  // 停下的原因，收尾要说真话：写前检查没过 / 改名完成之后才报错；其余失败走默认那句。
  let stop:
    | { kind: "pre-write"; path: string; remaining: HostPlan["files"] }
    | { kind: "post-rename"; path: string; remaining: HostPlan["files"] }
    | undefined;
  for (const [index, file] of plan.files.entries()) {
    const actingUnits = actingUnitsOf(file, effectiveMode);
    if (actingUnits.length === 0) continue;
    let currentText = file.currentText ?? emptyTextFor(file.file.format);
    // 注入点放在写前重读之前：这里改盘要能被下面的比对抓住。
    opts.write?.beforeWrite?.(file.absPath);
    // Design: 每个文件写前都重读一次，不管计划时它在不在 — 计划读取后文件被
    // 宿主/编辑器保存过，继续写会拿旧副本盖掉新内容；计划时不在、写前出现的
    // 文件更糟：候选是照空文件算的，写下去就是静默覆盖。不一样就保留现场。
    const now = readFileOutcome(file.absPath);
    let preWriteProblem: string | undefined;
    if (now.ok) {
      if (!file.exists) {
        observedExists.set(file.absPath, true);
        preWriteProblem = preWriteConflictLine(file.absPath, "写前发现文件出现了（计划时还没有）");
      } else if (file.currentText !== null && now.text !== file.currentText) {
        preWriteProblem = preWriteConflictLine(file.absPath, "写前发现内容变了（计划读取后有人保存过）");
      }
    } else if (!now.missing) {
      // 读失败不一定是「锁/权限变了」：计划时没有的路径现在读不出来，是出现了
      // 一个读不了的东西（权限 0000、目录）。补一次存在性判断，把话说准；两种都停。
      if (!file.exists && existsSync(file.absPath)) {
        observedExists.set(file.absPath, true);
        preWriteProblem = preWriteConflictLine(file.absPath, `写前发现文件出现了（计划时还没有），但读不出来（${now.message}）`);
      } else if (file.exists) {
        preWriteProblem = preWriteBlockedLine(file.absPath, `文件可能被锁/权限变了（${now.message}）`, "，这个文件不动");
      } else {
        preWriteProblem = preWriteBlockedLine(file.absPath, `计划时没有，现在也读不出来（${now.message}）`);
      }
    } else if (file.exists) {
      observedExists.set(file.absPath, false);
      preWriteProblem = preWriteBlockedLine(file.absPath, "文件已经不在");
    }
    // 计划时不在、写前还是不在：照写不误（下面是新建）。
    if (preWriteProblem) {
      human(preWriteProblem);
      failed = true;
      stop = { kind: "pre-write", path: file.absPath, remaining: plan.files.slice(index) };
      break;
    }
    // 备份（原文件存在时）。
    let backupPath: string | undefined;
    if (file.exists && file.currentText !== null) {
      const root = wiringRoot(file.file.scope, projectRoot, home);
      backupPath = backupFile(root, entryId, file.absPath, file.currentText);
      if (backupPath) backups.set(file.absPath, backupPath);
      const record = fileRecords.find((r) => r.path === file.absPath);
      if (record) record.backup = backupPath;
      // 备份已经落盘就先进 journal：后面编辑/写盘失败也不会留下没人认领的备份。
      if (backupPath) appendPartial();
    }
    // 整文件移除：删文件本身，不是把内容编辑成空；删完顺手收走空目录。
    if (isFileRemoval(file, effectiveMode)) {
      try {
        unlinkSync(file.absPath);
      } catch (e) {
        human(`  ! ${file.absPath}：删除失败——${(e as Error).message}\n`);
        failed = true;
        break;
      }
      removeEmptyParent(file.absPath);
      removedPaths.add(file.absPath);
      for (const unit of actingUnits) human(`  ${actionMark("remove")} ${unit.unit.id}：${unit.note}\n`);
      const record = fileRecords.find((r) => r.path === file.absPath);
      if (record) {
        record.beforeHash = file.currentText === null ? undefined : shortHash(file.currentText);
        record.written = true;
      }
      const earlyCheck = verifyRemovedFile(file);
      earlyChecks.set(file.absPath, earlyCheck);
      if (record) record.verified = earlyCheck.ok;
      appendPartial();
      continue;
    }
    // 逐单元应用。
    for (const unit of actingUnits) {
      const action = unit.action === "add" || unit.action === "replace" ? unit.action : "remove";
      const applied = applyUnit(currentText, unit, action as "add" | "replace" | "remove", file.file.format);
      if (!applied.ok) {
        human(`  ! ${file.absPath} → ${unit.unit.id}：编辑失败，这一步停了——${applied.message}\n`);
        failed = true;
        break;
      }
      currentText = applied.text;
      const mark = actionMark(action);
      human(`  ${mark} ${unit.unit.id}：${unit.note}\n`);
    }
    if (failed) break;
    // 原子写盘。
    try {
      writeAtomic(file.absPath, currentText, entryId, opts.write);
    } catch (e) {
      if (e instanceof RenameLandedError) {
        // Design: 改名完成之后报错就停下，不装作成功 — 文件字节是对的，但过错在
        // 哪儿还不知道；后面的文件先不写，这个文件按已写记账，重跑本命令可以续。
        human(`  ! ${file.absPath}：新内容已经写进文件了，但收尾时报错——${e.message}；查完这个错再跑一次本命令\n`);
        stop = { kind: "post-rename", path: file.absPath, remaining: plan.files.slice(index + 1) };
        failed = true;
      } else {
        human(`  ! ${file.absPath}：写盘失败——${(e as Error).message}\n`);
        failed = true;
        break;
      }
    }
    afterTexts.set(file.absPath, currentText);
    // journal：该文件写完（partial 行）——按路径更新既有记录，未写文件仍在列表里。
    const record = fileRecords.find((r) => r.path === file.absPath);
    if (record) {
      record.backup = backupPath;
      record.beforeHash = file.currentText === null ? undefined : shortHash(file.currentText);
      record.afterHash = shortHash(currentText);
      record.written = true;
      record.verified = false;
    }
    // 每写完一个文件就重读验证：进程死在收尾前，partial 行里也只留下真验证过的
    // 单元基线，下一轮不会把没写对的候选当成「我们写过的」。
    const earlyCheck = verifyFile(file, expectedCanonicals(actingUnits, effectiveMode));
    earlyChecks.set(file.absPath, earlyCheck);
    if (record) record.verified = earlyCheck.ok;
    if (recordsUnits) {
      // 整文件有失败也保留同文件里验证通过的单元（失败的那些才不进基线）。
      for (const unit of actingUnits) {
        if (!earlyCheck.failedIds.has(unit.unit.id)) unitsAfter[unit.unit.id] = candidateCanonicalOf(unit.unit);
      }
    }
    appendPartial();
    if (stop) break;
  }

  if (failed) {
    let line: string;
    if (stop?.kind === "pre-write") {
      // 早退时点名被一起放弃的改动：不能让人以为只差上面那一条。
      for (const one of abandonedBlock(stop.remaining, "处理完上面这条再跑一次")) human(one + "\n");
      line = `${opLabel} 停在写前重读：${stop.path} 没动，这次不再往下写；重新跑一次本命令会按当前磁盘重新算。\n`;
    } else if (stop?.kind === "post-rename") {
      for (const one of abandonedBlock(stop.remaining, "查完上面这个错再跑一次")) human(one + "\n");
      line = `${opLabel} 写到一半停了：${stop.path} 已经写成新内容，收尾时报错。查完这个错再跑一次本命令（或 ${repairHint(host.id, { projectRoot })}）就能续上。\n`;
    } else {
      line = `${opLabel} 中途失败：有文件没写完。运行 ${hostCommandHint("status", host.id, { projectRoot })} 查看中断位置；备份和已写文件都有记录，修复可以继续。\n`;
    }
    human(line);
    return finish(1, repairSteps);
  }

  // ---- 写后验证 ----
  let verified = true;
  for (const file of plan.files) {
    const actingUnits = actingUnitsOf(file, effectiveMode);
    if (actingUnits.length === 0) continue;
    // 文件写完时就重读过；写循环对每个有动作的文件都存了一份结果。
    // 真缺了也不能静默当通过：降级成诚实的失败结论。
    const check = earlyChecks.get(file.absPath);
    if (!check) {
      verified = false;
      human(`  ! ${file.absPath}：没拿到写后验证结果——这次不算验证通过\n`);
      continue;
    }
    const record = fileRecords.find((r) => r.path === file.absPath);
    if (check.ok) {
      if (record) record.verified = true;
      human(isFileRemoval(file, effectiveMode)
        ? `  ✓ ${file.absPath}：文件已删除\n`
        : `  ✓ ${file.absPath}：写后验证通过\n`);
    } else {
      verified = false;
      for (const problem of check.problems) human(`  ! ${file.absPath}：${problem}\n`);
    }
  }

  // journal 收尾先落 done：探针最长 60 秒，不能让它把「配置已经写完」拖成
  // 一条中断记录，让下次 status 误报「有文件写了但没验证」。
  // units 只在上面按「unchanged / 验证通过」入账，这里不再把全量候选补进去。
  const finalEntry: JournalEntry = {
    ...plannedEntry, status: verified ? "done" : "partial",
    files: [...fileRecords], units: recordsUnits ? { ...unitsAfter } : {},
  };
  for (const root of roots) appendEntry(root, finalEntry);
  // 收尾是 done 才清旧代：中断/没验证通过的这一代不在可删范围里，留着 repair 用。
  if (finalEntry.status === "done") pruneOldBackups(roots, entryId);

  // ---- 装完验证：配置层之外再跑探针 ----
  // checks 只记账，不参与上面的恢复判定；remove 方向没有要验的接线。
  // 单独补一行（同 id）：探针没跑完/进程被杀时，done 记录已经在盘上。
  const outcome = await probeAndReport();
  appendChecksEntry(roots, finalEntry, outcome);

  // 写路径里没删的 foreign 条目也要点名：不然「移除完成」会让人以为清干净了。
  for (const line of foreignKept) human(line + "\n");

  // ---- 收尾 ----
  if (verified && checksAllOk(outcome.checks)) {
    human(`${opLabel}完成。备份在 host-wiring\\${BACKUP_DIR_NAME}\\${entryId}\\ 下。\n`);
    if (op !== "remove") {
      human("待办（配置写入不代表宿主已生效）：\n");
      for (const todo of host.todoAfterConnect) human(`  - ${todo}\n`);
    } else if (removedPaths.size > 0) {
      human("移除删掉了本工具写的规则档文件；资料、对话、账目和凭据都没动。\n");
    } else {
      human("移除只摘了本工具在宿主配置里的条目；资料、对话、账目和凭据都没动。\n");
    }
    return finish(0);
  }
  if (!verified) {
    human(removedPaths.size > 0
      ? `${opLabel}删完但验证没全过：文件还在或删没删不确认，看上面 ! 的行；备份在，可修复。\n`
      : `${opLabel}写完但验证没全过：条目内容跟预期对不上，看上面 ! 的行；备份在，可修复。\n`);
    return finish(1, repairSteps);
  }
  human(`${opLabel}写完，但装完验证没全过：配置已经落盘，看上面 ! 的行；修好后再跑 ${hostCommandHint(op, host.id, { projectRoot, extra: [`--verify=${verifyLevel}`] })}。\n`);
  return finish(1);
}

// ---------------------------------------------------------------------------
// status：先算结构（安装 / 接线 / 能力 / 宿主验证），再渲染人话
// ---------------------------------------------------------------------------

/** 能力层的 provider / model 文案：两处共用一份，别一边改一边漏。 */
function capabilityLabel(block: HostStatusCapabilityBlock["provider"]): string {
  if (!block.configured) return "未配置";
  if (block.source) return `已配置（${block.source} 层）`;
  return "已配置（来源未知）";
}

export interface HostStatusResult {
  code: number;
  /** 用法错（退 2）时没有报告：stdout 不产出文档。 */
  report?: HostStatusReport;
}

type HostStatusMode = "offline" | "live";

interface StatusContext {
  projectRoot: string;
  home: string;
  env: NodeJS.ProcessEnv;
  hosts: HostDef[];
  registryProblems: Map<string, string>;
}

/** 先把用法和注册表查完；live 路径在跑探针前也走这里。 */
function statusContext(hostIds: string[], opts: HostRunOptions): StatusContext | null {
  const err = opts.stderr ?? ((text: string) => process.stderr.write(text));
  const projectRoot = opts.projectRoot ?? process.cwd();
  const env = opts.env ?? process.env;
  const home = opts.home ?? resolveConfigHome(undefined, env);
  if (!existsSync(projectRoot)) {
    err(`项目目录不存在：${projectRoot}\n`);
    return null;
  }
  const hosts: HostDef[] = [];
  for (const hostId of hostIds) {
    const host = getHost(hostId);
    if (!host) {
      err(`没有这个宿主：${hostId}（可用：${listHostIds().join("、")}）\n`);
      return null;
    }
    hosts.push(host);
  }
  for (const host of hosts) {
    const problem = hostRootProblem(host, env);
    if (problem) {
      err(`${problem}\n`);
      return null;
    }
  }
  const registryProblems = new Map<string, string>();
  for (const host of hosts) {
    const problem = hostRegistryProblem(host, env);
    if (problem) registryProblems.set(host.id, problem);
  }
  return { projectRoot, home, env, hosts, registryProblems };
}

function uncheckedVerification(detail?: string): HostStatusVerificationBlock {
  return {
    state: "unchecked",
    detail: detail ?? "本工具只证明配置写入；宿主真实执行见各专文记录，不冒充跑过",
  };
}

function verificationFromChecks(
  outcome: VerifyOutcome,
  checkedAt: string,
  live: boolean,
): HostStatusVerificationBlock {
  // 空 checks 是「没验过」，不是「通过」；跳过原因和通用话术只在这里定一次。
  if (outcome.checks.length === 0) {
    return uncheckedVerification(outcome.skipped ?? (live ? "本次没有可验证的接线层" : undefined));
  }
  const ok = checksAllOk(outcome.checks);
  return {
    state: ok ? "ok" : "failed",
    detail: live ? (ok ? "本次实测通过" : "本次实测没全过") : (ok ? "上次实测通过" : "上次实测没全过"),
    checkedAt,
    checks: outcome.checks,
    ...(outcome.limitation ? { limitation: outcome.limitation } : {}),
  };
}

function verificationFromEntry(entry: JournalEntry | null): HostStatusVerificationBlock {
  return verificationFromChecks({
    checks: entry?.checks ?? [],
    limitation: entry?.limitation,
    skipped: entry?.skipped,
  }, entry?.ts ?? "", false);
}

function verificationFromLive(
  result: VerifyHostResult | undefined,
  checkedAt: string,
): HostStatusVerificationBlock {
  return verificationFromChecks({
    checks: result?.checks ?? [],
    limitation: result?.limitation,
    skipped: result?.skipped,
  }, checkedAt, true);
}

function verificationFromHistory(
  host: HostDef,
  projectRoot: string,
  home: string,
): HostStatusVerificationBlock {
  const history = currentChecksForHost(host, projectRoot, home);
  if (!history) return verificationFromEntry(null);
  if (history.stale) {
    return uncheckedVerification(STALE_CHECKS_REASON);
  }
  return verificationFromEntry(history.entry);
}

function aggregateVerification(
  blocks: HostStatusVerificationBlock[],
  live: boolean,
): HostStatusVerificationBlock {
  const checked = blocks.filter((block) => block.checks && block.checks.length > 0);
  if (checked.length === 0) {
    return uncheckedVerification(blocks.length > 0 ? `${blocks.length} 个宿主未验证` : undefined);
  }
  const uncheckedCount = blocks.length - checked.length;
  const failed = checked.some((block) => block.state === "failed");
  const checkedAt = checked.map((block) => block.checkedAt).filter((ts): ts is string => Boolean(ts)).sort().at(-1);
  const limitations = [...new Set(checked.map((block) => block.limitation).filter((text): text is string => Boolean(text)))];
  let state: HostStatusVerificationBlock["state"] = "ok";
  let detail = live ? "本次实测全部通过" : "上次实测全部通过";
  if (failed) {
    state = "failed";
    detail = `有宿主实测没全过${uncheckedCount > 0 ? `；${uncheckedCount} 个宿主未验证` : ""}`;
  } else if (uncheckedCount > 0) {
    state = "unchecked";
    detail = `${uncheckedCount} 个宿主未验证`;
  }
  return {
    state,
    detail,
    ...(checkedAt ? { checkedAt } : {}),
    ...(limitations.length > 0 ? { limitation: limitations.join("；") } : {}),
  };
}

function statusVerificationLine(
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

function renderHostStatus(
  context: StatusContext,
  opts: HostRunOptions,
  mode: HostStatusMode,
  liveResults: ReadonlyMap<string, VerifyHostResult>,
): HostStatusResult {
  const out = opts.stdout ?? ((text: string) => process.stdout.write(text));
  const err = opts.stderr ?? ((text: string) => process.stderr.write(text));
  const { projectRoot, home, env, hosts, registryProblems } = context;
  const live = mode === "live";
  // --json：stdout 只留一份文档，人话全走 stderr。
  const human = opts.json ? err : out;
  // 冲突、中断、验证失败都让脚本停下来；安装层缺 bin 仍只是环境信息。
  let attention = registryProblems.size > 0;
  const liveCheckedAt = live ? new Date().toISOString() : "";

  // 安装层：接线命令是不是当前完整安装提供的（只找文件，不执行进程）。
  const commands = PRODUCT_COMMANDS.map((bin) => ({ bin, found: binOnPath(bin, env.PATH) }));
  const install: HostStatusInstallBlock = {
    commands,
    missing: commands.filter((c) => !c.found).map((c) => c.bin),
  };

  // 接线层 + 宿主分组：一次循环把宿主、接线结论、文件条目配成对，渲染时不再
  // 拿 id 回查（查不到就会静默丢一整段输出）。
  type RenderedHost = {
    host: HostDef;
    wiring: HostStatusWiringHost;
    entry: HostStatusHostEntry & { verification: HostStatusVerificationBlock };
    /** 人话原因放这里，不进 --json；wiring.interrupted 才是 JSON 里那份 view。 */
    interruption?: { view: HostStatusInterruption; reason: string };
  };
  const rendered: RenderedHost[] = [];
  const nextSteps: string[] = [];
  /** 只给人话另起一行的验证失败下一步；中断的提示已经印在接线段里。 */
  const verificationSteps: string[] = [];
  for (const host of hosts) {
    const registryProblem = registryProblems.get(host.id);
    if (registryProblem) {
      const verification = uncheckedVerification("注册表坏了，这次没跑验证");
      rendered.push({
        host,
        wiring: { host: host.id, conflict: false, registryProblem },
        entry: { host: host.id, files: [], verification },
      });
      continue;
    }

    const plan = computePlan(host, "connect", { projectRoot, home, env });
    const conflict = planHasConflicts(plan);
    if (conflict) attention = true;
    const interrupted = probeInterruptedForHost(host, projectRoot, home, env);
    let interruption: { view: HostStatusInterruption; reason: string } | undefined;
    if (interrupted) {
      const files = interruptionFiles(interrupted);
      interruption = {
        view: {
          op: interrupted.op,
          ts: interrupted.ts,
          files: files.unwritten,
          ...(files.unverified.length > 0 ? { unverified: files.unverified } : {}),
          ...(files.missing.length > 0 ? { missing: files.missing } : {}),
        },
        reason: interruptionReason(interrupted.op, files),
      };
      attention = true;
      const interruptStep = repairCommand(host.id, { projectRoot });
      if (interruptStep) nextSteps.push(interruptStep);
    }
    let verification: HostStatusVerificationBlock;
    if (live) {
      verification = registryProblems.size > 0
        ? uncheckedVerification("这次没跑：同一批里有注册表坏行")
        : verificationFromLive(liveResults.get(host.id), liveCheckedAt);
    } else {
      verification = verificationFromHistory(host, projectRoot, home);
    }
    // Design: 离线 status 也用上次实测结论定退码 — 红绿要能当结论，而且「上次跑过且
    // 失败」不是「没查」；只有 unchecked（从没跑过/结论已失效）才保持 0。
    if (verification.state === "failed") {
      attention = true;
      // 退 1 就得给一条能直接跑的命令，而且要把失败的那层带上参数：repair 默认只验
      // 会话层，拿裸命令重跑会把进程层的红洗成绿。计划本身有冲突 / 中断时 repair
      // 也修不了，提示已经由冲突行或中断提示给出，这里不重复推。
      if (!conflict && !interruption) {
        const processFailed = verification.checks?.some((check) =>
          check.layer === "process" && check.state === "failed") ?? false;
        const step = repairCommand(host.id, { projectRoot, deep: processFailed });
        if (step) nextSteps.push(step);
        verificationSteps.push(step ?? repairHint(host.id, { projectRoot, deep: processFailed }));
      }
    }
    const entry: HostStatusHostEntry & { verification: HostStatusVerificationBlock } = {
      host: host.id,
      // status 是只读快照：只给 beforeHash，不给 afterHash / backup（没有发生过写入）。
      files: plan.files.map((file) => fileToJson(file, {
        beforeText: file.currentText,
        afterText: null,
        host: host.id,
      })),
      verification,
    };
    if (interruption) {
      rendered.push({
        host,
        wiring: { host: host.id, conflict, interrupted: interruption.view },
        interruption,
        entry,
      });
    } else {
      rendered.push({ host, wiring: { host: host.id, conflict }, entry });
    }
  }

  // 能力层：模型能力独立标未配置——只看「设了没」，不读值本身；
  // 缺配置不阻断接入，两层各说各的。默认离线不读凭据，--live 才读。
  const envKeys = ["ANS_LLM_API_KEY", "ANYSEARCH_API_KEY", "EXA_API_KEY", "TAVILY_API_KEY"];
  const llm = resolveLlmConfig({
    cwd: projectRoot, home, env, warn: () => {},
    credentials: live && registryProblems.size === 0,
  });
  const capability: HostStatusCapabilityBlock = {
    env: envKeys.map((key) => ({ key, set: Boolean(env[key] && String(env[key]).length > 0) })),
    provider: llm.provider
      ? { configured: true, ...(llm.sources.provider ? { source: llm.sources.provider } : {}) }
      : { configured: false },
    model: llm.model
      ? { configured: true, ...(llm.sources.model ? { source: llm.sources.model } : {}) }
      : { configured: false },
  };

  const verification = aggregateVerification(rendered.map((item) => item.entry.verification), live);
  const registryProblem = [...registryProblems.values()].join("\n");
  const code = attention ? 1 : 0;
  const report: HostStatusReport = {
    install,
    wiring: { hosts: rendered.map((item) => item.wiring) },
    capability,
    verification,
    hosts: rendered.map((item) => item.entry),
    ...(registryProblem ? { registryProblem } : {}),
  };

  // ---- 渲染人话 ----
  const lines: string[] = [];
  lines.push("[安装] 完整安装的接线命令（PATH 探测，只找文件不执行）：");
  if (install.missing.length === 0) {
    lines.push(`  ✓ 全部就位（${install.commands.length} 个 bin 都能找到）`);
  } else {
    lines.push(`  未找到：${install.missing.join("、")}（安装层不完整——不影响下面各层，如实分开说，也不改退出码）`);
  }

  for (const item of rendered) {
    const { host, wiring, entry } = item;
    lines.push(`[接线] ${host.id}（${host.title}，${hostLocation(host, env)}）：`);
    if (wiring.registryProblem) {
      lines.push(`  ! 注册表问题：${wiring.registryProblem}`);
      continue;
    }
    if (item.interruption) {
      const view = item.interruption.view;
      lines.push(`  ! 上次 ${view.op} 中断（${view.ts}）：${item.interruption.reason}——先跑 ${repairHint(host.id, { projectRoot })} 续上`);
    }
    for (const file of entry.files) {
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
  if (live) {
    lines.push(registryProblems.size > 0
      ? "  · --live 通常会读取用户凭据文件；这次注册表有问题，已经在读之前停下"
      : "  · --live 会读取用户凭据文件，用来检查模型能力；只报告设没设，不显示密钥值");
  } else {
    lines.push("  · 默认离线只看设没设，不读密钥值；接线命令全程不读密钥值");
  }

  for (const { host, entry } of rendered) {
    lines.push(statusVerificationLine(host.id, entry.verification, live));
  }
  for (const step of verificationSteps) lines.push(`下一步：${step}`);

  human(lines.join("\n") + "\n");
  if (opts.json) {
    out(JSON.stringify(statusJson({
      command: opts.command,
      host: hosts.length === 1 ? hosts[0]?.id ?? null : null,
      projectRoot,
      exitCode: code,
      files: report.hosts.flatMap((entry) => entry.files),
      nextSteps: [...new Set(nextSteps)],
      report,
    }), null, 2) + "\n");
  }
  return { code, report };
}

/** 默认离线：配置层现算，验证层只读上次结论。签名保持同步。 */
export function runHostStatus(
  hostIds: string[],
  opts: HostRunOptions = {},
): HostStatusResult {
  const context = statusContext(hostIds, opts);
  return context ? renderHostStatus(context, opts, "offline", new Map()) : { code: 2 };
}

/** --live：坏行整批跳过，健康宿主并行现跑会话层和进程层，再走同一个渲染器。 */
export async function runHostStatusLive(
  hostIds: string[],
  opts: HostRunOptions = {},
): Promise<HostStatusResult> {
  const context = statusContext(hostIds, opts);
  if (!context) return { code: 2 };
  const liveResults = new Map<string, VerifyHostResult>();
  if (context.registryProblems.size === 0) {
    // 每个宿主各有自己的临时目录和隔离子进程，不写共享状态；并行避免 4×65s 串行等待。
    const results = await Promise.all(context.hosts.map(async (host) => [
      host.id,
      await runVerifyChecks(host, ["session", "process"], opts.verifyIo),
    ] as const));
    for (const [hostId, result] of results) liveResults.set(hostId, result);
  }
  return renderHostStatus(context, opts, "live", liveResults);
}
