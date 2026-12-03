// 编排：读现状 → 算差异 → 预览/备份 → 应用本工具条目 → 写后验证
// → 记录操作结果。一条龙跑完，中途任何一步失败都如实报告，不输出「总成功」。
// 铁律：
//   - 遇到冲突或解析不安全的文件：整体退出，一个字节不写（先报告再动手）。
//   - 每个文件写前备份原文；journal 先落 planned 再写，写一个记一个——中断
//     之后 status 能查到、repair 能续上。
//   - 密钥全程不看：接线不依赖任何 API key 配置。
//   - 写完重读验证：条目在不在、内容对不对，验证结果进 journal。

import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveConfigHome, resolveLlmConfig } from "@anysearch-cli/store";
import { getHost, hostLocation, listHostIds, binOnPath, type HostDef, type UnitDef } from "./hosts.js";
import { PRODUCT_COMMANDS } from "../install-layout.js";
import { writeJsoncPath, appendJsoncItem, removeJsoncPath, removeJsoncItem, findOurItems, readJsoncPath } from "./jsonc-edit.js";
import {
  setTomlNamedTable, appendTomlArrayTable, removeTomlNamedTable, removeTomlArrayTable,
  findOurArrayTables, codexHookSegmentIsOurs, canonicalJson, readTomlNamedTable,
} from "./toml-edit.js";
import {
  computePlan, planConflictUnits, planHasConflicts, planHasWrites, isEmptySlotValue,
  type HostPlan, type PlanMode, type UnitActionKind, type UnitPlan,
} from "./plan.js";
import {
  appendEntry, backupFile, probeInterruptedForHost, shortHash, wiringRoot,
  type CheckLayer, type JournalCheck, type JournalEntry, type HostOp, type JournalFileRecord,
} from "./journal.js";
import { verifyHost, type VerifyIo } from "./verify/index.js";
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
  /** 写盘的可注入点（测试用；不传时行为不变）。 */
  write?: HostWriteSeam;
  /** 装完验证层级；默认 session（配置层 + 会话层），deep 再加进程层。 */
  verify?: HostVerifyLevel;
  /** 探针注入（测试用）；false 关掉探针，只做配置层验证。 */
  verifyIo?: VerifyIo | false;
}

/** 写盘的可注入点：写临时文件、写前竞态、rename 本身。 */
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

/** 单元应用（返回新文本或失败信息）。action 只有三种写动作。 */
function applyUnit(
  text: string,
  unit: UnitPlan,
  action: "add" | "replace" | "remove",
  format: "jsonc" | "toml",
): { ok: true; text: string } | { ok: false; message: string } {
  const u = unit.unit;
  try {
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
  // 注入的 rename 也走 atomicRename：有界重试和 setRenameSeam 都还在。
  atomicRename(tmp, absPath, seam.rename ?? {});
}

/**
 * 写后验证：重读文件，逐单元核对。期望 canonical === expected（remove 时期望
 * undefined = 我们的条目不在了）。
 */
function verifyFile(
  file: HostPlan["files"][number],
  expectedById: Map<string, string | undefined>,
): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  let text: string;
  try {
    text = readFileSync(file.absPath, "utf8");
  } catch (e) {
    return { ok: false, problems: [`读不回来：${(e as Error).message}`] };
  }
  for (const unit of file.file.units) {
    if (!expectedById.has(unit.id)) continue; // 该单元没参与本次写入，不查
    const expected = expectedById.get(unit.id);
    const probe = presenceCanonical(text, unit);
    if (probe.message) { problems.push(`${unit.id}：${probe.message}`); continue; }
    if (probe.canonical !== expected) {
      problems.push(`${unit.id}：写后内容跟预期对不上`);
    }
  }
  return { ok: problems.length === 0, problems };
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
    return { message: "unknown unit type" };
  } catch (e) {
    return { message: (e as Error).message };
  }
}

function candidateCanonicalOf(unit: UnitDef): string {
  return canonicalJson(unit.candidate);
}

/** 读文件；读不出来返回 null（区别于「不存在」——写前比对和收尾都靠它）。 */
function readFileSyncSafe(absPath: string): string | null {
  try {
    return readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
}

/**
 * 中断记录的收尾判定（只读）：实际重跑一遍写后验证（按中断方向的期望逐单元
 * 比对磁盘现状）。全过 = true。dry-run 和真跑共用这一份，结论才不会两边不一样。
 */
function verifyInterruptedRecord(
  plan: HostPlan,
  interrupted: JournalEntry,
  out: (text: string) => void,
): boolean {
  const mode = interrupted.op;
  let verified = true;
  for (const file of plan.files) {
    // remove 方向的目标就是「我们的条目不在」：文件整个没了已经算到位，不能反过来
    // 报「证明不了」——那样 repair 每次都退 1，中断记录永远收不掉。
    if (readFileSyncSafe(file.absPath) === null) {
      if (mode === "remove") continue;
      if (file.file.scope === "project") {
        out(`  ! ${file.absPath}：文件不见了，没法确认上次的 ${mode} 已经到位\n`);
        return false;
      }
    }
    // 期望 = 该单元达到中断方向的目标状态（connect 方向就是候选内容；remove
    // 方向就是我们的条目不在）。foreign 本来就不是我们的，留着不动不算没做完。
    const expectedById = new Map<string, string | undefined>();
    for (const unit of file.units) {
      if (mode === "remove" && unit.ownership === "none") continue;
      expectedById.set(unit.unit.id, mode === "remove" ? undefined : candidateCanonicalOf(unit.unit));
    }
    const check = verifyFile(file, expectedById);
    if (!check.ok) {
      verified = false;
      for (const problem of check.problems) out(`  ! ${file.absPath}：${problem}\n`);
    }
  }
  return verified;
}

/**
 * 收尾一条已中断的记录（文件其实都写完了、幂等路径用）：当前计划是按中断
 * 记录的原始方向刚重读磁盘算出来的——每个单元都达到 unchanged/n/a（即该在
 * 都在、该删的都没了）才会走到这里。收尾前实际重跑一遍收尾判定，全过才补一条
 * done 行——不是把「没验证过」的记录直接标成已验证。返回 true = 收尾成功。
 */
function closeInterruptedRecord(
  plan: HostPlan,
  interrupted: JournalEntry,
  projectRoot: string,
  home: string,
  out: (text: string) => void,
): boolean {
  const verified = verifyInterruptedRecord(plan, interrupted, out);
  // 补 done 行（沿用中断记录的 id；verified 按实际重验结果写）。
  const roots = new Set(plan.files.map((f) => wiringRoot(f.file.scope, projectRoot, home)));
  for (const root of roots) {
    appendEntry(root, {
      ...interrupted,
      status: verified ? "done" : "partial",
      ts: new Date().toISOString(),
      files: interrupted.files.map((f) => ({ ...f, written: true, verified })),
    });
  }
  return verified;
}

/** 中断记录那一行提示：有活要干时写完的新记录会把它收掉，没活干就只能先跑 repair。
 *  dry-run 和真跑共用这一句——同一份现场不给两种说法。 */
function interruptionNotice(pending: JournalEntry, hostId: string, writes: boolean): string {
  return writes
    ? `发现上次 ${pending.op} 没做完（${pending.ts} 开始的那次）；本次写完会记一条新记录，把那次的收尾一起补掉。\n`
    : `发现上次 ${pending.op} 没做完（${pending.ts} 开始的那次）——先跑 ans host repair ${hostId} 收尾。\n`;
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

/**
 * 整体退出时被一起放弃的写入/删除。一个字节都不写，那些改动也跟着作废——
 * 不点名，人就会以为只差冲突那一条。
 */
function abandonedLines(plan: HostPlan): string[] {
  const abandoned = plan.files.flatMap((file) => file.units
    .filter((unit) => unit.action === "add" || unit.action === "replace" || unit.action === "remove")
    .map((unit) => ({ file, unit })));
  if (abandoned.length === 0) return [];
  return [
    "这次一起放弃的改动（冲突处理完再跑一次）：",
    ...abandoned.map(({ file, unit }) => `  ${actionMark(unit.action)} ${file.absPath} → ${unit.unit.id}：${unit.note}`),
  ];
}

/** 冲突/阻塞的早退报告（非 dry-run：计划没打印过，冲突要在这里列）。 */
function renderBlocked(plan: HostPlan, op: HostOp | "preview"): string[] {
  return [
    `发现问题，这次${opLabelOf(op)}没有动任何文件（先处理下面这些再来）：`,
    ...conflictLines(plan),
    ...abandonedLines(plan),
  ];
}

const LAYER_LABEL: Record<CheckLayer, string> = { session: "会话层", process: "进程层" };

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
): Promise<JournalCheck[]> {
  const scope = host.files[0]?.scope;
  if (!scope || layers.length === 0 || io === false) return [];
  return verifyHost(host.id, scope, layers, io ?? {});
}

const DETAIL_PREVIEW_LINES = 3;
const DETAIL_PREVIEW_CHARS = 300;

/**
 * 验证结论的人话：成功也印 detail 和 provenance，不藏进 --verbose。
 * detail 可能带 stderr 原文（token、URL、用户路径），终端/CI 日志只印前几行
 * 和前几百字；完整内容留在 0600 的 journal 里。
 */
function renderVerifyChecks(checks: JournalCheck[], limitation?: string): string[] {
  if (checks.length === 0) return [];
  const lines = ["装完验证（探针跑的是当前这份产品）："];
  for (const check of checks) {
    lines.push(`  ${check.state === "ok" ? "✓" : "!"} ${LAYER_LABEL[check.layer]}（${check.ms}ms）`);
    const detailLines = check.detail.split(/\r?\n/);
    for (const raw of detailLines.slice(0, DETAIL_PREVIEW_LINES)) {
      lines.push(`     ${raw.length > DETAIL_PREVIEW_CHARS ? `${raw.slice(0, DETAIL_PREVIEW_CHARS)}…` : raw}`);
    }
    if (detailLines.length > DETAIL_PREVIEW_LINES) {
      lines.push("     （完整内容见 journal 的 checks.detail）");
    }
    if (check.provenance) lines.push(`     来源：${check.provenance}`);
  }
  if (limitation) lines.push(`     注意：${limitation}`);
  return lines;
}

/** checks 单独补一行（同 id 或新 id 由 base 决定），不复制调用方的拼装逻辑。 */
function appendChecksEntry(
  roots: ReadonlySet<string>,
  base: Omit<JournalEntry, "ts" | "checks">,
  checks: JournalCheck[],
): void {
  if (checks.length === 0) return;
  const entry: JournalEntry = { ...base, ts: new Date().toISOString(), checks };
  for (const root of roots) appendEntry(root, entry);
}

/** 没有写入的幂等路径：checks 另起一条 done 记录，不改基线（units 空）。 */
function recordVerifyEntry(
  op: HostOp,
  hostId: string,
  roots: ReadonlySet<string>,
  checks: JournalCheck[],
  limitation?: string,
): void {
  appendChecksEntry(roots, {
    id: newEntryId(), op, host: hostId, status: "done", files: [],
    ...(limitation ? { limitation } : {}),
  }, checks);
}

/** 任一层 failed 或超时（超时本身由 verify 模块记 failed）都不退 0。 */
function checksAllOk(checks: JournalCheck[]): boolean {
  return checks.every((check) => check.state === "ok");
}

export async function runHostOperation(
  op: HostOp | "preview",
  hostId: string,
  opts: HostRunOptions = {},
): Promise<HostRunResult> {
  const out = opts.stdout ?? ((text: string) => process.stdout.write(text));
  const err = opts.stderr ?? ((text: string) => process.stderr.write(text));
  const projectRoot = opts.projectRoot ?? process.cwd();
  const home = opts.home ?? resolveConfigHome();
  const host = getHost(hostId);
  if (!host) {
    err(`没有这个宿主：${hostId}（可用：${listHostIds().join("、")}）\n`);
    return { code: 2 };
  }
  if (!existsSync(projectRoot)) {
    err(`项目目录不存在：${projectRoot}\n`);
    return { code: 2 };
  }
  // Design: `preview` 不是第四个方向，就是 `connect --dry-run`。`PlanMode` 只认
  // connect/repair/remove，所以这里把 preview 折成 connect，再由 dryRun 关掉写；
  // 以后加方向改这一处，别在别处再判一次 "preview"。
  const mode: PlanMode = op === "preview" ? "connect" : op;
  const dryRun = op === "preview" || opts.dryRun === true;
  // 每个操作都先看一眼有没有没续上的中断记录：repair 用它决定续收方向，其余操作
  // 只拿它出结论——宿主有中断时 preview / connect / remove 不能说「无需改动」退 0
  // （status 对同一份现场退 1，脚本就撞出两种答案）。探的是宿主自己的目录，跟计划
  // 方向无关，所以这里不用先算一份计划。
  const pendingInterruption = probeInterruptedForHost(host, projectRoot, home);
  // repair 续收：按中断记录的原始操作方向算计划（不能把中断的移除又接回去）；
  // 没有中断记录时才按 connect 方向修「缺/老」。
  // 下面各分支的顺序就是结论：interruptedBefore 只有 repair 会非空，跟
  // pendingInterruption 那条分支天然互斥。
  const interruptedBefore = op === "repair" ? pendingInterruption : null;
  const effectiveMode: PlanMode = op === "repair" && interruptedBefore ? interruptedBefore.op : mode;
  const plan = computePlan(host, effectiveMode, { projectRoot, home });
  // 先算结论，再定退出码：拦住的东西、要做的改动、移除时保留的别人条目都从同一份计划来。
  const blocked = planHasConflicts(plan);
  const writes = planHasWrites(plan, effectiveMode);
  const foreignKept = effectiveMode === "remove" ? foreignKeptLines(plan) : [];
  const verifyLevel = opts.verify ?? "session";
  const verifyLayers = verifyLayersOf(verifyLevel);
  // 计划里每个 scope 各有一条 journal/备份根；验证条目也写到同一批根里。
  const roots = new Set(plan.files.map((f) => wiringRoot(f.file.scope, projectRoot, home)));

  // ---- 预览 / --dry-run：算完就出结论，一个字节不写、日志不落 ----
  if (dryRun) {
    out(`预览（${opLabelOf(op)}）——宿主 ${host.id}（${host.title}，${hostLocation(host)}），项目 ${projectRoot}，本次不会写任何文件：\n`);
    if (interruptedBefore) {
      out(`发现上次 ${interruptedBefore.op} 没做完（${interruptedBefore.ts} 开始的那次）；本次按当前文件现状续收。\n`);
    } else if (pendingInterruption) {
      out(interruptionNotice(pendingInterruption, host.id, writes));
    }
    for (const line of renderPlan(plan, effectiveMode)) out(line + "\n");
    if (blocked) {
      // 计划里已经把每个单元（含 + / -）列全了；dry-run 本来就不写，「一起放弃」没意义。
      out(`结论：上面 ! 的冲突/阻塞要先处理；${UNTOUCHED_PHRASE["dry-run"]}。\n`);
      return { code: 1, plan };
    }
    if (!writes && interruptedBefore) {
      // 真跑到幂等分支会先做一遍收尾判定（可能打 ! 行、可能退 1）；dry-run 的
      // 结论得跟真跑一致，不能同一份现场一边说「会收尾」一边说「无需改动」。
      if (!verifyInterruptedRecord(plan, interruptedBefore, out)) {
        out(`${closeoutFailedLine("结论：")}${UNTOUCHED_PHRASE["dry-run"]}。\n`);
        return { code: 1, plan };
      }
      out("结论：上次没做完的操作已验证到位；文件不用改，真跑只会补一条收尾日志（dry-run 不写）。\n");
      return { code: 0, plan };
    }
    if (!writes && pendingInterruption) {
      // renderPlan 上面已经逐单元把别人条目点名了；结论句同步说明保留，不重复刷列表行。
      const lead = foreignKept.length > 0 ? FOREIGN_KEPT_PHRASE : "没有要改的条目";
      out(`结论：${lead}，${INTERRUPTION_PHRASE["dry-run"]}；${UNTOUCHED_PHRASE["dry-run"]}。\n`);
      return { code: 1, plan };
    }
    if (writes) {
      out(`结论：会改上面这些；${UNTOUCHED_PHRASE["dry-run"]}。\n`);
    } else if (foreignKept.length > 0) {
      out(`结论：${FOREIGN_KEPT_PHRASE}；${UNTOUCHED_PHRASE["dry-run"]}。\n`);
    } else {
      out(effectiveMode === "remove"
        ? `结论：没有我们的条目，无需移除（幂等）；${UNTOUCHED_PHRASE["dry-run"]}。\n`
        : `结论：已经是想要的形态，${opLabelOf(op)}无需改动（幂等）；${UNTOUCHED_PHRASE["dry-run"]}。\n`);
    }
    return { code: 0, plan };
  }

  // ---- 冲突/不安全：先报告，整体退出，一个字节不写 ----
  if (blocked) {
    for (const line of renderBlocked(plan, op)) out(line + "\n");
    return { code: 1, plan };
  }

  // repair 续收的是一次 remove 时，没有接线可验；显式带了 --verify 就说清为
  // 什么跳过，不能悄悄把请求丢掉。
  if (opts.verify !== undefined && effectiveMode === "remove") {
    out("装完验证：这次续收的是移除，没有接线可验，跳过探测。\n");
  }

  // 探针 → 结论打印固定在这里；记账由调用方决定记到哪条 entry。
  const probeAndReport = async (): Promise<{ checks: JournalCheck[]; limitation?: string }> => {
    const raw = effectiveMode === "remove" ? [] : await runVerifyChecks(host, verifyLayers, opts.verifyIo);
    // 限制是整次探测的环境事实，挪到 entry 级；别再给每条 check 复制一份。
    const limitation = raw.find((check) => check.limitation)?.limitation;
    const checks = limitation ? raw.map(({ limitation: _drop, ...check }) => check) : raw;
    for (const line of renderVerifyChecks(checks, limitation)) out(line + "\n");
    return { checks, limitation };
  };

  // ---- 幂等：没有要写的东西 ----
  if (!writes) {
    // Design: 配置层没活干不等于宿主能用 — connect / repair 仍然重跑选定的探测层；
    // remove 方向（含 repair 续收 remove）不验，线都拔了，探针没有意义。
    // Design: 幂等路径的 checks 另起一条 done 记录 — 不碰配置写入的基线（units 空），
    // 也不把「重跑探测」伪装成一次新的文件操作。
    const finishIdempotent = async (): Promise<HostRunResult> => {
      const { checks, limitation } = await probeAndReport();
      recordVerifyEntry(op, host.id, roots, checks, limitation);
      return { code: checksAllOk(checks) ? 0 : 1, plan };
    };
    // 文件已全部到位时也要收尾可能存在的中断记录（验证现状 + 补 done 行），
    // 否则 status 会永远催修复。没有中断就是纯幂等。
    if (interruptedBefore) {
      const closed = closeInterruptedRecord(plan, interruptedBefore, projectRoot, home, out);
      if (closed) {
        // 移除方向收尾时，没删的 foreign 条目也点名——跟 remove 的结论一个口径。
        for (const line of foreignKept) out(line + "\n");
        out(`修复 ${host.id}：上次没做完的操作已验证到位，日志收尾完成（没有需要改动的条目，${UNTOUCHED_PHRASE.real}）。\n`);
        return finishIdempotent();
      }
      // 收尾没验过就是证明不了：不退 0，也不掉进「幂等」话术（那是假绿）。
      out(`${closeoutFailedLine(`修复 ${host.id}：`)}${UNTOUCHED_PHRASE.real}。\n`);
      return { code: 1, plan };
    }
    // 接线本身没活干，但上次的操作没收尾：这也不是「结束了」，跟 dry-run 一样退 1。
    // 移除撞上别人的同名条目时照样点名保留，不让用户只看到「文件没动」以为清干净了。
    if (pendingInterruption) {
      for (const line of foreignKept) out(line + "\n");
      out(interruptionNotice(pendingInterruption, host.id, false));
      out(foreignKept.length > 0
        ? `${opLabelOf(op)} ${host.id}：${FOREIGN_KEPT_PHRASE}，${INTERRUPTION_PHRASE.real}；${UNTOUCHED_PHRASE.real}。\n`
        : `${opLabelOf(op)} ${host.id}：没有需要改动的条目，${UNTOUCHED_PHRASE.real}；${INTERRUPTION_PHRASE.real}。\n`);
      return { code: 1, plan };
    }
    // 移除撞上别人的同名条目：foreign 本来就不是我们的，退 0，但必须单独点名，
    // 不能只说「幂等」让人以为清干净了。
    for (const line of foreignKept) out(line + "\n");
    out(foreignKept.length > 0
      ? `${opLabelOf(op)} ${host.id}：${FOREIGN_KEPT_PHRASE}；${UNTOUCHED_PHRASE.real}。\n`
      : `${opLabelOf(op)} ${host.id}：没有需要改动的条目（幂等），${UNTOUCHED_PHRASE.real}。\n`);
    return finishIdempotent();
  }

  // ---- 写阶段 ----
  const entryId = newEntryId();
  const ts = new Date().toISOString();
  // 文件记录基于计划完整列表（不是只含已写文件）：中断时 status 才能准确报
  // 「哪个文件没写」，已完成项的备份路径也保留。
  const fileRecords: JournalFileRecord[] = plan.files.map((f) => ({
    path: f.absPath, scope: f.file.scope,
    backup: undefined, beforeHash: undefined, afterHash: undefined,
    written: false, verified: false,
  }));
  const unitsAfter: Record<string, string> = {};
  const opLabel = opLabelOf(op);

  // journal 先落 planned（中断可诊断的第一步）。
  const plannedEntry: JournalEntry = {
    id: entryId, ts, op, host: host.id, status: "planned",
    files: plan.files.map((f) => ({
      path: f.absPath, scope: f.file.scope,
      backup: undefined, beforeHash: undefined, afterHash: undefined,
      written: false, verified: false,
    })),
    units: {},
  };
  for (const root of roots) appendEntry(root, plannedEntry);

  if (pendingInterruption) {
    out(interruptionNotice(pendingInterruption, host.id, true));
  }

  out(`${opLabel} ${host.id}——改动如下（写前已备份原文）：\n`);
  let failed = false;
  for (const file of plan.files) {
    const actingUnits = file.units.filter((u) =>
      effectiveMode === "remove" ? u.action === "remove" : u.action === "add" || u.action === "replace",
    );
    if (actingUnits.length === 0) continue;
    let currentText = file.currentText ?? (file.file.format === "jsonc" ? "{}" : "");
    // 注入点放在写前重读之前：这里改盘要能被下面的比对抓住。
    opts.write?.beforeWrite?.(file.absPath);
    // 写前重读比对：计划读取后文件被宿主/编辑器保存过，继续写会拿旧副本盖
    // 掉新内容。比对不一致 → 保留现场报冲突，绝不覆盖。
    if (file.exists) {
      const now = readFileSyncSafe(file.absPath);
      if (now === null) {
        out(`  ! ${file.absPath}：写前重读失败——文件可能被锁/权限变了，这个文件不动\n`);
        failed = true;
        break;
      }
      if (file.currentText !== null && now !== file.currentText) {
        out(`  ! ${file.absPath}：写前发现内容变了（计划读取后有人保存过）——保留现场不覆盖，重新跑一次本命令再试\n`);
        failed = true;
        break;
      }
    }
    // 备份（原文件存在时）。
    let backupPath: string | undefined;
    if (file.exists && file.currentText !== null) {
      const root = wiringRoot(file.file.scope, projectRoot, home);
      backupPath = backupFile(root, entryId, file.absPath, file.currentText);
      const record = fileRecords.find((r) => r.path === file.absPath);
      if (record) record.backup = backupPath;
    }
    // 逐单元应用。
    for (const unit of actingUnits) {
      const action = unit.action === "add" || unit.action === "replace" ? unit.action : "remove";
      const applied = applyUnit(currentText, unit, action as "add" | "replace" | "remove", file.file.format);
      if (!applied.ok) {
        out(`  ! ${file.absPath} → ${unit.unit.id}：编辑失败，这一步停了——${applied.message}\n`);
        failed = true;
        break;
      }
      currentText = applied.text;
      const mark = actionMark(action);
      out(`  ${mark} ${unit.unit.id}：${unit.note}\n`);
      // 已写单元的基线即时入账：中断后 partial 行里也有这部分记录，续修时
      // 归因（你改过 vs 没有写入记录）才准。
      if (effectiveMode !== "remove") unitsAfter[unit.unit.id] = candidateCanonicalOf(unit.unit);
    }
    if (failed) break;
    // 原子写盘。
    try {
      writeAtomic(file.absPath, currentText, entryId, opts.write);
    } catch (e) {
      out(`  ! ${file.absPath}：写盘失败——${(e as Error).message}\n`);
      failed = true;
      break;
    }
    // journal：该文件写完（partial 行）——按路径更新既有记录，未写文件仍在列表里。
    const record = fileRecords.find((r) => r.path === file.absPath);
    if (record) {
      record.backup = backupPath;
      record.beforeHash = file.currentText === null ? undefined : shortHash(file.currentText);
      record.afterHash = shortHash(currentText);
      record.written = true;
      record.verified = false;
    }
    for (const root of roots) {
      appendEntry(root, { ...plannedEntry, status: "partial", files: [...fileRecords], units: { ...unitsAfter } });
    }
  }

  if (failed) {
    out(`${opLabel} 中途失败：有文件没写完。运行 ans host status ${host.id} 查看中断位置；备份和已写文件都有记录，修复可以继续。\n`);
    return { code: 1, plan };
  }

  // ---- 写后验证 ----
  let verified = true;
  for (const file of plan.files) {
    const actingUnits = file.units.filter((u) =>
      effectiveMode === "remove" ? u.action === "remove" : u.action === "add" || u.action === "replace",
    );
    if (actingUnits.length === 0) continue;
    const expectedById = new Map<string, string | undefined>();
    for (const u of actingUnits) {
      expectedById.set(u.unit.id, effectiveMode === "remove" ? undefined : candidateCanonicalOf(u.unit));
    }
    const check = verifyFile(file, expectedById);
    const record = fileRecords.find((r) => r.path === file.absPath);
    if (check.ok) {
      if (record) record.verified = true;
      out(`  ✓ ${file.absPath}：写后验证通过\n`);
    } else {
      verified = false;
      for (const problem of check.problems) out(`  ! ${file.absPath}：${problem}\n`);
    }
  }

  // journal 收尾先落 done：探针最长 60 秒，不能让它把「配置已经写完」拖成
  // 一条中断记录，让下次 status 误报「有文件写了但没验证」。
  // 基线记全单元（不只本次动过的）：unchanged 的单元也记下来，下次用户改动时
  // 归因才准（是「你改过」而不是「没有写入记录」）。
  if (effectiveMode !== "remove") {
    for (const file of plan.files) {
      for (const unit of file.units) {
        unitsAfter[unit.unit.id] = candidateCanonicalOf(unit.unit);
      }
    }
  }
  const finalEntry: JournalEntry = {
    ...plannedEntry, status: verified ? "done" : "partial",
    files: [...fileRecords], units: effectiveMode === "remove" ? {} : { ...unitsAfter },
  };
  for (const root of roots) appendEntry(root, finalEntry);

  // ---- 装完验证：配置层之外再跑探针 ----
  // checks 只记账，不参与上面的恢复判定；remove 方向没有要验的接线。
  // 单独补一行（同 id）：探针没跑完/进程被杀时，done 记录已经在盘上。
  const probe = await probeAndReport();
  const checks = probe.checks;
  appendChecksEntry(roots, { ...finalEntry, ...(probe.limitation ? { limitation: probe.limitation } : {}) }, checks);

  // 写路径里没删的 foreign 条目也要点名：不然「移除完成」会让人以为清干净了。
  for (const line of foreignKept) out(line + "\n");

  // ---- 收尾 ----
  if (verified && checksAllOk(checks)) {
    out(`${opLabel}完成。备份在 host-wiring\\backups\\${entryId}\\ 下。\n`);
    if (op !== "remove") {
      out("待办（配置写入不代表宿主已生效）：\n");
      for (const todo of host.todoAfterConnect) out(`  - ${todo}\n`);
    } else {
      out("移除只摘了本工具在宿主配置里的条目；资料、对话、账目和凭据都没动。\n");
    }
  } else if (!verified) {
    out(`${opLabel}写完但验证没全过：条目内容跟预期对不上，看上面 ! 的行；备份在，可修复。\n`);
  } else {
    out(`${opLabel}写完，但装完验证没全过：配置已经落盘，看上面 ! 的行；修好后再跑 ans host ${op} ${host.id} --verify=${verifyLevel}。\n`);
  }
  return { code: verified && checksAllOk(checks) ? 0 : 1, plan };
}

// ---------------------------------------------------------------------------
// status：分层报告（安装 / 接线 / 宿主验证 / 能力）
// ---------------------------------------------------------------------------

export function runHostStatus(
  hostIds: string[],
  opts: HostRunOptions = {},
): HostRunResult {
  const out = opts.stdout ?? ((text: string) => process.stdout.write(text));
  const err = opts.stderr ?? ((text: string) => process.stderr.write(text));
  const projectRoot = opts.projectRoot ?? process.cwd();
  const home = opts.home ?? resolveConfigHome();
  const lines: string[] = [];
  // 只有接线层需要人动手的才算退 1：冲突/阻塞，以及没续上的中断记录（status 打
  // 了 ! 就该让 `ans host status && ...` 停下来）。安装层缺 bin 是环境信息——
  // 报告里说清，但不改退出码，也不用 ! 占同一个记号。
  let attention = false;
  if (!existsSync(projectRoot)) {
    err(`项目目录不存在：${projectRoot}\n`);
    return { code: 2 };
  }

  // 安装层：接线命令是不是当前完整安装提供的（只找文件，不执行进程）。
  lines.push("[安装] 完整安装的接线命令（PATH 探测，只找文件不执行）：");
  const missing = PRODUCT_COMMANDS.filter((b) => !binOnPath(b));
  if (missing.length === 0) {
    lines.push(`  ✓ 全部就位（${PRODUCT_COMMANDS.length} 个 bin 都能找到）`);
  } else {
    lines.push(`  未找到：${missing.join("、")}（安装层不完整——不影响下面各层，如实分开说，也不改退出码）`);
  }

  // 用法错在打报告之前整体退：先把宿主 id 全校验一遍，免得循环里退 2 时把前面
  // 已经攒下的 attention（冲突/中断）连着报告一起丢掉。
  const hosts = hostIds.map((hostId) => {
    const host = getHost(hostId);
    if (!host) {
      err(`没有这个宿主：${hostId}（可用：${listHostIds().join("、")}）\n`);
      return null;
    }
    return host;
  });
  if (hosts.some((h) => h === null)) return { code: 2 };

  // 接线层 + 宿主验证层。
  for (const host of hosts as HostDef[]) {
    const plan = computePlan(host, "connect", { projectRoot, home });
    if (planHasConflicts(plan)) {
      attention = true;
    }
    lines.push(`[接线] ${host.id}（${host.title}，${hostLocation(host)}）：`);
    const interrupted = probeInterruptedForHost(host, projectRoot, home);
    if (interrupted) {
      attention = true;
      const unwritten = interrupted.files.filter((f) => !f.written).map((f) => f.path);
      lines.push(`  ! 上次 ${interrupted.op} 中断（${interrupted.ts}）：${
        unwritten.length > 0 ? unwritten.join("、") + " 没写" : "有文件写了但没验证"
      }——先跑 ans host repair ${host.id} 续上`);
    }
    for (const file of plan.files) {
      for (const unit of file.units) {
        lines.push(`  ${statusMark(unit.action)} ${file.absPath} → ${unit.unit.id}：${
          unit.action === "unchanged" ? "在位（内容就是想要的）" : unit.note}`);
      }
    }
    lines.push("  [宿主验证] 未验证——本工具只证明配置写入；宿主真实执行见各专文记录，不冒充跑过");
  }

  // 能力层：模型能力独立标未配置——只看「设了没」，不读值本身；
  // 缺配置不阻断接入，两层各说各的。
  const env = opts.env ?? process.env;
  lines.push("[能力] 模型能力（独立于接线，缺配置不阻断接入；只看设没设，不显示值）：");
  const envKeys = ["ANS_LLM_API_KEY", "ANYSEARCH_API_KEY", "EXA_API_KEY", "TAVILY_API_KEY"];
  for (const key of envKeys) {
    lines.push(`  · ${key}：${env[key] && String(env[key]).length > 0 ? "已设置" : "未设置"}`);
  }
  const llm = resolveLlmConfig({ cwd: projectRoot, home, env, warn: () => {} });
  lines.push(`  · 模型 provider：${llm.provider ? `已配置（${llm.sources.provider ?? "?"} 层）` : "未配置"}`);
  lines.push(`  · 模型 model：${llm.model ? `已配置（${llm.sources.model ?? "?"} 层）` : "未配置"}`);
  lines.push("  · 密钥本身一个都不看：接线命令全程不读密钥值；这里只报设没设");

  out(lines.join("\n") + "\n");
  return { code: attention ? 1 : 0 };
}
