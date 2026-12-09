// Design: 中断与验证记账住在一起——它们回答的是同一个问题：上一次做到哪、
// 这次还能不能证明。这里单向依赖 apply 的文件事实，不反向被 apply 依赖。

import { existsSync } from "node:fs";
import type { HostDef } from "./hosts.js";
import {
  appendEntry, pruneBackups, wiringRoot,
  type CheckLayer, type JournalCheck, type JournalEntry, type HostOp, type JournalFileRecord,
} from "./journal.js";
import { verifyHost, type VerifyHostResult, type VerifyIo } from "./verify/index.js";
import {
  expectedCanonicals, readFileOutcome, removalAchieved, unchangedBaselines, verifyFile,
} from "./apply.js";
import type { HostPlan } from "./plan.js";
import type { HostVerifyLevel } from "./run-types.js";

export function newEntryId(): string {
  return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 中断记录的收尾判定（只读）：实际重跑一遍写后验证（按中断方向的期望逐单元
 * 比对磁盘现状）。返回整条结论 `ok` 和按绝对路径的逐文件结论 `byPath`；
 * 计划里的每个文件都会有一项，读不回来的记 false。dry-run 和真跑共用这一份，
 * 结论才不会两边不一样。
 */
export function inspectInterruption(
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
  const { ok: verified, byPath } = inspectInterruption(plan, interrupted, out);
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

/** 该文件这次该动却没动：既没写，也没达到目标。 */
function isUnwritten(file: JournalFileRecord): boolean {
  return !file.written && !file.verified;
}

/** 一条中断记录里的三类问题文件；JSON 和人话共用这一份拆分。
 *  「文件不在了」只看当前磁盘：账本里的 written 是历史事实，不因为文件后来被删就改。 */
export function interruptionFiles(pending: JournalEntry): { missing: string[]; unwritten: string[]; unverified: string[] } {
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
export function interruptionReason(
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

/** --verify 的档位 → 要跑的探测层。配置层由写入验证本身承担，不算探测层。 */
export function verifyLayersOf(level: HostVerifyLevel): CheckLayer[] {
  return level === "config" ? [] : level === "deep" ? ["session", "process"] : ["session"];
}

/**
 * 探针跑当前这份产品。探针本身跟 scope 无关（hook bin、ans-mcp 都是宿主级），
 * scope 只回答「这家宿主有没有落文件」；所以只验一次，checks 是宿主级结论，
 * 原样记到每个 scope 的 journal 根里。
 */
export async function runVerifyChecks(
  host: HostDef,
  layers: readonly CheckLayer[],
  io: VerifyIo | false | undefined,
): Promise<VerifyHostResult> {
  const scope = host.files[0]?.scope;
  if (!scope || io === false) return { checks: [] };
  return verifyHost(host.id, scope, layers, io);
}

/** 一次探测带回来的结论：checks、环境限制、没跑的原因。 */
export type VerifyOutcome = Pick<VerifyHostResult, "checks" | "limitation" | "skipped">;

/** journal 行的公共字段；checks / limitation / skipped 只从 VerifyOutcome 来。 */
type JournalBase = Pick<JournalEntry, "id" | "op" | "host" | "status" | "files" | "units">;

/** checks 单独补一行（同 id 或新 id 由 base 决定），不复制调用方的拼装逻辑。 */
export function appendChecksEntry(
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
export function recordVerifyEntry(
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
export function checksAllOk(checks: JournalCheck[]): boolean {
  return checks.every((check) => check.state === "ok");
}

/**
 * 收尾完成后清掉超出保留窗口的旧备份。清理是善后：删不掉就留着下次再清，
 * 不能把一次已经成功的操作改判成失败。
 */
export function pruneOldBackups(roots: ReadonlySet<string>, currentEntryId: string): void {
  for (const root of roots) {
    try {
      pruneBackups(root, currentEntryId);
    } catch {
      // 权限不够之类的清理失败不影响这次操作的结论。
    }
  }
}
