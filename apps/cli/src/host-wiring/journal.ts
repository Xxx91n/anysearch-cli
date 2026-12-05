// 操作日志：接入/修复/移除共用一份 journal，落盘在目标同 scope
// 的目录下（项目级 → <项目>/.ans/host-wiring/；用户级 → ~/.ans/host-wiring/）。
// 规则是新目录在就用新的、否则用旧的，只读一边（旧的那份在 <项目>/.anysearch
// 或 ~/.anysearch-cli 下的 host-wiring）。两边同时存在时以新目录为准，旧 journal
// 里的 planned/partial 记录就看不到了。
// 一行一个 JSON，append-only：一次操作按 planned → partial →
// done 追加多行（同 id），读的时候按 id 取最后一行。它同时干三件事：
//   1. 恢复依据：每个目标文件写前备份（backups/<entry-id>/ 下），原文字节不动；
//   2. 中断诊断：最后一条不是 done → 报哪些文件没写/没验证，repair 能续；
//   3. 冲突基线：每个单元记录「上次我们写入的规范化内容」，用户后来改过就是
//      当前 != 基线 → 保留现场，不盲目套旧备份。

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { ansProjectWiringDir, ansUserWiringDirFor, resolveConfigHome } from "@anysearch-cli/store";
import { hostFilePath, type HostDef } from "./hosts.js";

export type HostOp = "connect" | "repair" | "remove";
export type EntryStatus = "planned" | "partial" | "done";

export type CheckLayer = "process" | "session";
export type CheckState = "ok" | "failed";

/** 验证层的人话名字；status 渲染和 doctor 翻译共用一份，别各抄一张表。 */
export const CHECK_LAYER_LABELS: Record<CheckLayer, string> = {
  session: "会话层",
  process: "进程层",
};

/** 验证结论 detail 的拆行规则；status 预览和 doctor 取首行都走这里。 */
export function checkDetailLines(check: JournalCheck): string[] {
  return check.detail.split(/\r?\n/);
}

/** 验证结论里第一条非空 detail 行；stderr 原文可能以空行开头。 */
export function checkDetailFirstLine(check: JournalCheck): string {
  return checkDetailLines(check).find((line) => line.trim().length > 0) ?? "";
}

/** 上次实测之后又改过接线：旧 checks 不再作数。status 和 doctor 共用这一句。 */
export const STALE_CHECKS_REASON = "上次实测之后又有接线改动，旧结论不作数";

/**
 * 装完验证的一层结论。它只记账，不参与恢复判定：entry.status 与 repair 的
 * 方向仍只看配置层和文件事实；没跑的层压根不写，旧账本也不用迁移。
 */
export interface JournalCheck {
  layer: CheckLayer;
  state: CheckState;
  /** 给人看的结论；失败时带原始 stderr / 缺的工具名。 */
  detail: string;
  ms: number;
  /** 会话层引用 docs/per-platform-verification.md 的 Verified 行。 */
  provenance?: string;
}

export interface JournalFileRecord {
  /** 目标文件绝对路径。 */
  path: string;
  scope: "project" | "user";
  /** 写前备份的绝对路径（原文件不存在时没有备份）。 */
  backup?: string;
  /** 写前内容 sha256（十六进制，短版）。 */
  beforeHash?: string;
  /** 写后内容 sha256。 */
  afterHash?: string;
  /** 这次写没写这个文件。 */
  written: boolean;
  /** 文件已达到计划目标：写过并验证通过，或计划里本来就没有要动的单元。 */
  verified: boolean;
}

export interface JournalEntry {
  id: string;
  ts: string;
  op: HostOp;
  host: string;
  status: EntryStatus;
  files: JournalFileRecord[];
  /** 每个 unit 上次我们写入的规范化内容（冲突检测基线）。 */
  units?: Record<string, string>;
  /** 进程层 / 会话层的验证结论；没跑的层没有这一项。 */
  checks?: JournalCheck[];
  /** 整次探测的环境限制；不是某一层的结论，所以挂在 entry 上只存一份。 */
  limitation?: string;
  /** 这次一层都没跑的原因（如 instruction 宿主）；status 离线也要能读到。 */
  skipped?: string;
}

/** journal 与备份的存放根目录。 */
export function wiringRoot(scope: "project" | "user", projectRoot: string, home: string = resolveConfigHome()): string {
  return scope === "project" ? ansProjectWiringDir(projectRoot) : ansUserWiringDirFor(home);
}

function journalPath(root: string): string {
  return join(root, "journal.jsonl");
}

/** 读全部条目（同 id 取最后一行），坏行跳过并如实返回跳过数。 */
export function readJournal(root: string): { entries: JournalEntry[]; skipped: number } {
  const file = journalPath(root);
  if (!existsSync(file)) return { entries: [], skipped: 0 };
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return { entries: [], skipped: 0 };
  }
  const entries = new Map<string, JournalEntry>();
  let skipped = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as JournalEntry;
      entries.set(entry.id, entry);
    } catch {
      skipped++;
    }
  }
  return { entries: [...entries.values()], skipped };
}

/** 追加一行（append-only；写坏一行不影响已有行）。 */
export function appendEntry(root: string, entry: JournalEntry): void {
  mkdirSync(root, { recursive: true });
  const file = journalPath(root);
  // checks.detail 可能带 stderr 原文（token、URL、用户路径），跟备份一样只给
  // 当前用户读写。已有文件先收紧再追加，别让这一行在 chmod 之前露出去；
  // 新建文件直接以 0600 建，Windows 上 chmod 是空操作，别让它挡住记账。
  if (existsSync(file)) {
    try { chmodSync(file, 0o600); } catch { /* 收紧失败不阻断写入 */ }
  }
  writeFileSync(file, JSON.stringify(entry) + "\n", { flag: "a", mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* 兜底 */ }
}

function hostJournalRoots(host: HostDef, projectRoot: string, home: string): Set<string> {
  return new Set(host.files.map((file) => wiringRoot(file.scope, projectRoot, home)));
}

/** 该宿主跨 scope 的最近一条记录。 */
function lastEntryForHost(
  host: HostDef,
  projectRoot: string,
  home: string = resolveConfigHome(),
): JournalEntry | null {
  let latest: JournalEntry | null = null;
  for (const root of hostJournalRoots(host, projectRoot, home)) {
    const { entries } = readJournal(root);
    for (const entry of entries) {
      if (entry.host === host.id && (latest === null || entry.ts > latest.ts)) latest = entry;
    }
  }
  return latest;
}

/** 该宿主最近一次能说明验证状态的记录：带 checks 的实测，或只带 skipped 的跳过原因；
 *  后来既无 checks 也无 skipped 的普通记录不会把它盖掉。 */
function lastChecksEntryForHost(
  host: HostDef,
  projectRoot: string,
  home: string = resolveConfigHome(),
): JournalEntry | null {
  let latest: JournalEntry | null = null;
  for (const root of hostJournalRoots(host, projectRoot, home)) {
    const { entries } = readJournal(root);
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if (entry.host !== host.id) continue;
      const hasChecks = entry.checks !== undefined && entry.checks.length > 0;
      if (!hasChecks && !entry.skipped) continue;
      if (latest === null || entry.ts > latest.ts) latest = entry;
      break;
    }
  }
  return latest;
}

/**
 * 该宿主最近一次带 checks 的结论，以及它有没有被后来的接线改动盖过。
 * status 和 doctor 都靠这一条判断「旧结论还作不作数」，别各写一遍。
 */
export interface HostCheckHistory {
  entry: JournalEntry;
  stale: boolean;
}

export function currentChecksForHost(
  host: HostDef,
  projectRoot: string,
  home: string = resolveConfigHome(),
): HostCheckHistory | null {
  const entry = lastChecksEntryForHost(host, projectRoot, home);
  if (!entry) return null;
  const latest = lastEntryForHost(host, projectRoot, home);
  return { entry, stale: latest !== null && latest.id !== entry.id };
}

/**
 * 冲突基线用：该宿主在该目标文件上、按 unit 合并后的写入记录。
 * remove 的 done 行故意不带 units（条目删光了，没有「我们写的内容」可言），
 * 但基线不能跟着清零——不然再接入时全部单元都会被当成「没有我们写过的
 * 记录」报冲突，正常的再次接入被卡死。所以基线从最近一次 connect/repair
 * 的记录里回溯；targetPath 防止宿主换根后借用旧根的基线。
 * 每行只记自己写对/没动的单元：中断的 partial 可能只带一部分，按 unit 跨
 * entry 合并，没写到的单元才不会丢基线、被误判成别人写的。某次写盘后验证
 * 失败的行（written 且 !verified）是反向证据：这行没记的单元这次没写对，
 * 不能从更早的账本里借一条旧基线回来。
 */
export function baselineEntryFor(
  root: string,
  host: string,
  targetPath: string,
  unitIds: readonly string[],
): (JournalEntry & { units: Record<string, string>; lastWriteUnverified?: boolean }) | null {
  const { entries } = readJournal(root);
  const ours = entries.filter((e) =>
    e.host === host
    && e.units !== undefined
    && e.files.some((file) => file.path === targetPath));
  if (ours.length === 0) return null;
  const units: Record<string, string> = {};
  for (const entry of ours) {
    // remove 行按设计就不带 units（条目删光了），不能把它的空表当成「全都没写对」；
    // 只有写入方向且写后没验证过的行才是反向证据。
    const unverifiedWrite = entry.op !== "remove" && entry.files.some((file) =>
      file.path === targetPath && file.written && !file.verified);
    if (unverifiedWrite) {
      for (const id of unitIds) delete units[id];
    }
    Object.assign(units, entry.units ?? {});
  }
  // 最近一次真正写这个文件的行没验证过：这是「我们自己写的、但不知道写成了什么」
  // 的证据，repair 只凭这条才肯重写认得出本工具、又没有基线的内容。
  let lastWriteUnverified = false;
  for (const entry of entries) {
    if (entry.host !== host || entry.op === "remove") continue;
    const file = entry.files.find((record) => record.path === targetPath);
    if (file?.written) lastWriteUnverified = !file.verified;
  }
  return {
    ...ours[ours.length - 1]!, units,
    ...(lastWriteUnverified ? { lastWriteUnverified: true } : {}),
  };
}

/** 从已读的 entry 里找最后一条没做完的操作（status != done）。 */
function interruptedFromEntries(
  entries: JournalEntry[],
  host: string,
  targetPath: string,
): JournalEntry | null {
  const ours = entries.filter((e) =>
    e.host === host
    && e.files.some((file) => file.path === targetPath));
  if (ours.length === 0) return null;
  const last = ours[ours.length - 1];
  return last.status !== "done" ? last : null;
}

/**
 * 该宿主在当前目标路径里最近一次没做完的操作。只看宿主注册的目录，跟计划方向
 * 无关，所以算计划之前就能探；env 决定用户级宿主的实际根。同一个 journal 根只读一次。
 */
export function probeInterruptedForHost(
  host: HostDef,
  projectRoot: string,
  home: string,
  env: NodeJS.ProcessEnv,
): JournalEntry | null {
  const targetsByRoot = new Map<string, string[]>();
  for (const file of host.files) {
    const root = wiringRoot(file.scope, projectRoot, home);
    const targets = targetsByRoot.get(root) ?? [];
    targets.push(hostFilePath(file, projectRoot, home, env));
    targetsByRoot.set(root, targets);
  }
  for (const [root, targets] of targetsByRoot) {
    const { entries } = readJournal(root);
    for (const targetPath of targets) {
      const hit = interruptedFromEntries(entries, host.id, targetPath);
      if (hit) return hit;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 备份与哈希
// ---------------------------------------------------------------------------

export function shortHash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}

/** 备份目录名：<wiring 根>/backups/<entryId>/<文件>.bak；写、扫、认、文案共用。 */
export const BACKUP_DIR_NAME = "backups";

/**
 * 写前备份：把原文复制到 backups/<entry-id>/<序号-文件名>.bak，原文件一个
 * 字节不动。返回备份绝对路径；原文件不存在 → undefined（新建的文件本来就没有
 * 「写前状态」可恢复）。
 */
export function backupFile(root: string, entryId: string, targetPath: string, original: string): string | undefined {
  const backupDir = join(root, BACKUP_DIR_NAME, entryId);
  mkdirSync(backupDir, { recursive: true });
  // 文件名带序号防同目录多文件撞名（.codex/config.toml 之类有目录层）。
  const flat = targetPath.replace(/[\\/:*?"<>|]/g, "_");
  const backupPath = join(backupDir, flat + ".bak");
  mkdirSync(dirname(backupPath), { recursive: true });
  writeFileSync(backupPath, original, "utf8");
  try {
    // 备份里是整份配置（可能带别的工具的密钥）——默认仅当前用户可读写。
    chmodSync(backupPath, 0o600);
  } catch {
    // chmod 不可用的平台不阻断，权限尽量收紧。
  }
  return backupPath;
}

/** 保留最近几代；改窗口就是改产品策略，测试里钉着 20。 */
export const BACKUP_KEEP_GENERATIONS = 20;

/**
 * 备份文件归哪一代：看路径形状 .../backups/<entryId>/<文件>.bak。
 * Design: 不比绝对根 — 项目或 home 搬过家以后旧账本里还是旧根，按前缀比会把旧代
 * 全判成别人的，一轮清空窗口。
 */
function backupOwnerId(backupPath: string): string | undefined {
  const dir = dirname(backupPath);
  if (basename(dirname(dir)) !== BACKUP_DIR_NAME) return undefined;
  return basename(dir);
}

/**
 * 备份清理：只动 <root>/backups/<entryId>/ 这一层，删收尾完成、出了窗口、不是
 * 这次的、也没被别的账本行指着的旧代。
 * Design: 中断中的永远不删 — repair 还要靠它；账本里没有的目录和散落文件不碰 —
 * 宁可多留一代，也不猜哪份是别人的。
 */
export function pruneBackups(root: string, currentEntryId: string): void {
  const backupsDir = join(root, BACKUP_DIR_NAME);
  if (!existsSync(backupsDir)) return;
  const { entries } = readJournal(root);
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  // dirent 对符号链接和 Windows junction 都报 isDirectory=false，所以这里只留下真目录。
  const dirsPresent = new Set(
    readdirSync(backupsDir, { withFileTypes: true })
      .filter((dirent) => dirent.isDirectory())
      .map((dirent) => dirent.name),
  );
  const referenced = new Set<string>();
  for (const entry of entries) {
    for (const file of entry.files) {
      if (!file.backup) continue;
      const owner = backupOwnerId(file.backup);
      if (owner && owner !== entry.id) referenced.add(owner);
    }
  }
  // 窗口只数本根里真有备份目录的 done 代；别的 scope 和纯探针记录不占代数。
  const generations = entries
    .filter((entry) => entry.status === "done" && dirsPresent.has(entry.id))
    .sort((a, b) => a.ts.localeCompare(b.ts));
  const keptIds = new Set(
    generations.slice(Math.max(0, generations.length - BACKUP_KEEP_GENERATIONS)).map((entry) => entry.id),
  );
  keptIds.add(currentEntryId);

  for (const name of dirsPresent) {
    const entry = byId.get(name);
    if (!entry) continue;
    if (entry.status !== "done" || keptIds.has(entry.id) || referenced.has(entry.id)) continue;
    try {
      rmSync(join(backupsDir, name), { recursive: true, force: true });
    } catch {
      // 删不掉（被占用/没权限）就下一轮再试，别挡住别的代。
    }
  }
}
