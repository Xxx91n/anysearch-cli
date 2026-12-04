// 宿主层：每个宿主的计划 vs 现状，加上装完验证的翻译结果。
//
// Design: cwd、configHome、dbPath 和 env 由命令层传进来，这一层不读 process.cwd()
// 和环境；换版记录从 configHome 算，跟 ctx 用同一个用户根。验证的 ok / failed /
// 没跑只翻成 ready / failed / unchecked，不参与恢复判定，也不改退出码政策；
// 没跑的那些层并进「实际连接」一行，不按层拆条目。

import {
  readLatestClientActivityFile,
  type ClientActivityEvidence,
  type ClientActivityMissing,
} from "@anysearch-cli/store";
import { errorText } from "../../error-text";
import type { DiagEntry } from "../../diagnostics";
import {
  getHost,
  HOST_CLIENT_IDS,
  hostRegistryProblem,
  hostRootProblem,
  listHostIds,
  type HostDef,
} from "../../host-wiring/hosts";
import {
  checkDetailFirstLine,
  CHECK_LAYER_LABELS,
  currentChecksForHost,
  probeInterruptedForHost,
  STALE_CHECKS_REASON,
  type JournalCheck,
  type JournalEntry,
} from "../../host-wiring/journal";
import { computePlan, planConflictUnits, planHasWrites } from "../../host-wiring/plan";
import type { VerifyHostResult } from "../../host-wiring/verify/index";
import { readSwitchHistoryFor } from "../../upgrade-record";
import type { DoctorContext } from "./context";

type HostContext = Pick<DoctorContext, "cwd" | "configHome" | "env" | "db"> & {
  live?: boolean;
  verifyResults?: ReadonlyMap<string, VerifyHostResult>;
  /** --live 命令层已经算过的接线现状；传了就复用，不再读一遍配置和日志。 */
  hostStates?: ReadonlyMap<string, HostWiringState>;
};

/** 一个宿主的接线现状；命令层跑 --live 前也用它判断值不值得起探针。 */
export interface HostWiringState {
  interrupted: JournalEntry | null;
  conflictCount: number;
  pendingWrites: boolean;
  wired: boolean;
}

export function hostConfigProblem(host: HostDef, env: NodeJS.ProcessEnv): string | null {
  return hostRegistryProblem(host, env) ?? hostRootProblem(host, env);
}

export function hostWiringState(
  host: HostDef,
  ctx: Pick<DoctorContext, "cwd" | "configHome" | "env">,
): HostWiringState {
  const plan = computePlan(host, "connect", { projectRoot: ctx.cwd, home: ctx.configHome, env: ctx.env });
  const interrupted = probeInterruptedForHost(host, ctx.cwd, ctx.configHome, ctx.env);
  const conflictCount = planConflictUnits(plan).length;
  const pendingWrites = planHasWrites(plan, "connect");
  return {
    interrupted,
    conflictCount,
    pendingWrites,
    wired: interrupted === null && conflictCount === 0 && !pendingWrites,
  };
}

/**
 * --live 要验谁：配置本身没坏、而且当前已经接好。只在这里判一次；
 * 命令层拿走 targets 起探针，produceHost 复用 states，不再把配置和日志读第二遍。
 */
export function liveVerifyTargets(
  ctx: Pick<DoctorContext, "cwd" | "configHome" | "env">,
): { targets: Array<{ host: HostDef; scope: "project" | "user" }>; states: ReadonlyMap<string, HostWiringState> } {
  const targets: Array<{ host: HostDef; scope: "project" | "user" }> = [];
  const states = new Map<string, HostWiringState>();
  for (const hostId of listHostIds()) {
    const host = getHost(hostId);
    if (!host) continue;
    try {
      if (hostConfigProblem(host, ctx.env)) continue;
      const state = hostWiringState(host, ctx);
      states.set(host.id, state);
      const scope = host.files[0]?.scope;
      if (scope && state.wired) targets.push({ host, scope });
    } catch {
      // 层里会把这家宿主报成失败，这里不重复，也不起探针。
    }
  }
  return { targets, states };
}

function checkSummary(checks: readonly JournalCheck[]): string {
  return checks
    .map((check) => `${CHECK_LAYER_LABELS[check.layer]}${check.state === "ok" ? "通过" : "失败"}`)
    .join("、");
}

function failureDetail(checks: readonly JournalCheck[]): string {
  const failed = checks.find((check) => check.state === "failed");
  if (!failed) return "";
  const detail = checkDetailFirstLine(failed);
  return "：" + (detail.length > 160 ? detail.slice(0, 160) + "…" : detail);
}

/** 这台宿主当前的接线：接好 / 还没接 / 接线坏着（冲突、中断、注册表坏）。 */
type HostConnection = "wired" | "unwired" | "broken";

/**
 * 上次 / 本次的验证结论。没跑或接线改过就空手回来，由调用方写清「为什么」——
 * 空结论绝不能冒充通过。
 */
function translatedChecks(
  host: HostDef,
  ctx: HostContext,
  connection: HostConnection,
  unwiredReason: string,
): {
  checks: JournalCheck[];
  checkedAt?: string;
  mode: "offline" | "live";
  reason?: string;
  limitation?: string;
} {
  if (connection !== "wired") return { checks: [], mode: "live", reason: unwiredReason };
  if (ctx.live) {
    const result = ctx.verifyResults?.get(host.id);
    if (!result || result.checks.length === 0) {
      return {
        checks: [],
        mode: "live",
        reason: result?.skipped ?? "这次没跑装完验证（没有可验证的接线层）",
      };
    }
    return {
      checks: result.checks,
      checkedAt: new Date().toISOString(),
      mode: "live",
      ...(result.limitation ? { limitation: result.limitation } : {}),
    };
  }
  const history = currentChecksForHost(host, ctx.cwd, ctx.configHome);
  if (!history) {
    return { checks: [], mode: "offline", reason: "还没跑过装完验证（--live 才现跑）" };
  }
  if (history.stale) {
    return { checks: [], mode: "offline", reason: STALE_CHECKS_REASON };
  }
  if (history.entry.checks === undefined || history.entry.checks.length === 0) {
    return {
      checks: [],
      mode: "offline",
      reason: history.entry.skipped ?? "还没跑过装完验证（--live 才现跑）",
    };
  }
  return {
    checks: history.entry.checks,
    checkedAt: history.entry.ts,
    mode: "offline",
    ...(history.entry.limitation ? { limitation: history.entry.limitation } : {}),
  };
}

const EVIDENCE_MISSING: Record<ClientActivityMissing, string> = {
  "db-error": "查不到账本",
  "query-error": "账本打得开，但这次查询出错",
  "no-table": "账本里还没有观测表",
  "old-schema": "这个库的观测表缺列（旧库）",
  "bad-row": "账本里有一行记录，但内容读不出来",
  "no-row": "账本里没有这家的调用记录（hook 路径不写 clientId）",
};

/** 逐种说清缺哪一环，别都推给「没写过」。 */
function hostEvidence(
  host: HostDef,
  ctx: HostContext,
): { evidence: ClientActivityEvidence | null; missing: string } {
  const clientId = HOST_CLIENT_IDS[host.id];
  if (!clientId) return { evidence: null, missing: "映射表里没有这家的 clientInfo" };
  if ("error" in ctx.db) {
    return { evidence: null, missing: "库路径没算出来，查不到账本" };
  }
  const lookup = readLatestClientActivityFile(ctx.db.path, clientId);
  return lookup.found
    ? { evidence: lookup, missing: "" }
    : { evidence: null, missing: EVIDENCE_MISSING[lookup.reason] };
}

/** 每条宿主只留一条「实际连接」：验证层和宿主证据都翻译进这一行。 */
function actualConnectionEntry(
  host: HostDef,
  ctx: HostContext,
  connection: HostConnection,
  reason: string,
): DiagEntry {
  const translated = translatedChecks(host, ctx, connection, reason);
  // 账本是全局的：宿主在别的项目里真调过一次也算证据，不要求当前项目正好接好。
  // 但当前接线坏着（冲突 / 中断 / 注册表坏）时，旧证据只能当附注，不能把 failed 盖成 ready。
  const { evidence, missing } = hostEvidence(host, ctx);
  const usableEvidence = connection === "broken" ? null : evidence;
  const evidenceText = usableEvidence
    ? `；账本里最近一次真实调用：${usableEvidence.lastSeen}（${usableEvidence.operation}）`
    : "";
  const caveat = translated.limitation ? `；注意：${translated.limitation}` : "";
  const source = translated.mode === "live" ? "本次实测" : "上次实测";

  if (translated.checks.some((check) => check.state === "failed")) {
    return {
      layer: "host",
      name: `宿主 ${host.id} 实际连接`,
      state: "failed",
      mode: translated.mode,
      detail: `${source}${translated.checkedAt ? " " + translated.checkedAt : ""}：${checkSummary(translated.checks)}${failureDetail(translated.checks)}${evidenceText}${caveat}`,
    };
  }
  if (translated.checks.length > 0) {
    return {
      layer: "host",
      name: `宿主 ${host.id} 实际连接`,
      state: "ready",
      mode: translated.mode,
      detail: `${source}${translated.checkedAt ? " " + translated.checkedAt : ""}：${checkSummary(translated.checks)}全过${evidenceText}${caveat}`,
    };
  }
  if (usableEvidence) {
    return {
      layer: "host",
      name: `宿主 ${host.id} 实际连接`,
      state: "ready",
      mode: "offline",
      detail: `账本里有这家宿主的真实调用：${usableEvidence.lastSeen}（${usableEvidence.operation}，trace ${usableEvidence.traceId}）`,
    };
  }
  const priorEvidence = evidence
    ? `账本里之前有过真实调用：${evidence.lastSeen}（当前接线没弄好，不能算已连接）`
    : "";
  // 接入前的待办只在真接好的宿主上给；没接入/接线坏着时先解决那一件下一步。
  const reminder = connection === "wired" ? `宿主那边还要人做的：${host.todoAfterConnect.join("；")}` : "";
  const detail = [translated.reason ?? "没跑装完验证", missing, priorEvidence, reminder]
    .filter((part) => part.length > 0)
    .join("；");
  return {
    layer: "host",
    name: `宿主 ${host.id} 实际连接`,
    state: "unchecked",
    mode: "live",
    detail,
  };
}

export function produceHost(ctx: HostContext): DiagEntry[] {
  const { configHome } = ctx;
  const entries: DiagEntry[] = [];

  for (const hostId of listHostIds()) {
    const host = getHost(hostId);
    if (!host) continue;
    try {
      // Design: 注册表或环境根不对都判 failed，不能落进「配置在位」，也不能起探针。
      const problem = hostConfigProblem(host, ctx.env);
      if (problem) {
        entries.push({
          layer: "host",
          name: `宿主 ${host.id} 配置`,
          state: "failed",
          mode: "offline",
          detail: problem,
        });
        entries.push(actualConnectionEntry(host, ctx, "broken", "配置没接好，装完验证没跑"));
      } else {
        const state = ctx.hostStates?.get(host.id) ?? hostWiringState(host, ctx);
        const { interrupted, conflictCount, pendingWrites, wired } = state;
        let unwiredReason = `还没接入；先跑 ans host connect ${host.id}`;
        let connection: HostConnection = wired ? "wired" : "unwired";
        if (interrupted) {
          connection = "broken";
          unwiredReason = `上次 ${interrupted.op} 没收尾，装完验证没跑；先跑 ans host repair ${host.id}`;
          entries.push({
            layer: "host",
            name: `宿主 ${host.id} 配置`,
            state: "failed",
            mode: "offline",
            detail: `上次 ${interrupted.op} 没收尾；先跑 ans host repair ${host.id}`,
          });
        } else if (conflictCount > 0) {
          connection = "broken";
          unwiredReason = `有 ${conflictCount} 处冲突/读不了，装完验证没跑；先看 ans host preview ${host.id}`;
          entries.push({
            layer: "host",
            name: `宿主 ${host.id} 配置`,
            state: "failed",
            mode: "offline",
            detail: `${conflictCount} 处冲突/读不了，不能覆盖；先看 ans host preview ${host.id}`,
          });
        } else if (pendingWrites) {
          entries.push({
            layer: "host",
            name: `宿主 ${host.id} 配置`,
            state: "unconfigured",
            mode: "offline",
            detail: `还没接入；要接就跑 ans host connect ${host.id}`,
          });
        } else {
          entries.push({
            layer: "host",
            name: `宿主 ${host.id} 配置`,
            state: "ready",
            mode: "offline",
            detail: "配置在位，和候选一致",
          });
        }
        entries.push(actualConnectionEntry(host, ctx, connection, unwiredReason));
      }
    } catch (error) {
      const reason = errorText(error).slice(0, 160);
      entries.push({
        layer: "host",
        name: `宿主 ${host.id} 配置`,
        state: "failed",
        mode: "offline",
        detail: reason,
      });
      entries.push({
        layer: "host",
        name: `宿主 ${host.id} 实际连接`,
        state: "unchecked",
        mode: "live",
        detail: `检查自己出错，装完验证没跑：${reason}`,
      });
    }
  }

  {
    const history = readSwitchHistoryFor(configHome);
    const latest = history[0];
    if (!latest) {
      entries.push({
        layer: "host",
        name: "换版后待重连",
        state: "unconfigured",
        mode: "offline",
        detail: "还没有换版记录",
      });
    } else {
      const pending = latest.pendingReconnect.length + latest.unknownReconnect.length;
      entries.push({
        layer: "host",
        name: "换版后待重连",
        state: pending === 0 ? "ready" : "unconfigured",
        mode: "offline",
        detail:
          pending === 0
            ? "上一轮换版没有留下待重连的入口"
            : `${pending} 个入口还活着，重启/重连后才用上新版；ans upgrade 里看明细`,
      });
    }
  }

  return entries;
}
