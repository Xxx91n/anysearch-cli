// 宿主层：每个宿主的计划 vs 现状，加上装完验证的翻译结果。
//
// Design: cwd、configHome、dbPath 和 env 由命令层传进来，这一层不读 process.cwd()
// 和环境；换版记录从 configHome 算，跟 ctx 用同一个用户根。验证的 ok / failed /
// 没跑只翻成 ready / failed / unchecked，不参与恢复判定，也不改退出码政策；
// 没跑的那些层并进「实际连接」一行，不按层拆条目。

import { readLatestClientActivityFile, type ClientActivityEvidence } from "@anysearch-cli/store";
import { errorText } from "../../error-text";
import type { DiagEntry } from "../../diagnostics";
import { getHost, hostRegistryProblem, hostRootProblem, listHostIds, type HostDef } from "../../host-wiring/hosts";
import {
  checkDetailFirstLine,
  CHECK_LAYER_LABELS,
  lastChecksEntryForHost,
  lastEntryForHost,
  probeInterruptedForHost,
  type JournalCheck,
  type JournalEntry,
} from "../../host-wiring/journal";
import { computePlan, planConflictUnits, planHasWrites } from "../../host-wiring/plan";
import type { VerifyHostResult } from "../../host-wiring/verify/index";
import { readSwitchHistoryFor } from "../../upgrade-record";
import type { DoctorContext } from "./context";

/**
 * 宿主 id → 观测账本的 client_id。映射表在 @anysearch-cli/store 的 mapMcpClientId；
 * 这里只列对得上的宿主。hook / CLI 路径不写 client_id，所以查不到证据是正常的，
 * 不代表宿主坏了。
 */
const HOST_CLIENT_IDS: Partial<Record<string, string>> = {
  claude: "claude_code",
  codex: "codex",
};

type HostContext = Pick<DoctorContext, "cwd" | "configHome" | "env"> & {
  live?: boolean;
  dbPath?: string | null;
  verifyResults?: ReadonlyMap<string, VerifyHostResult>;
};

/** 一个宿主的接线现状；命令层跑 --live 前也用它判断值不值得起探针。 */
export interface HostWiringState {
  interrupted: JournalEntry | null;
  conflictCount: number;
  pendingWrites: boolean;
  wired: boolean;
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

/**
 * 上次 / 本次的验证结论。没跑或接线改过就空手回来，由调用方写清「为什么」——
 * 空结论绝不能冒充通过。
 */
function translatedChecks(
  host: HostDef,
  ctx: HostContext,
  wired: boolean,
  unwiredReason: string,
): {
  checks: JournalCheck[];
  checkedAt?: string;
  mode: "offline" | "live";
  reason?: string;
  limitation?: string;
} {
  if (!wired) return { checks: [], mode: "live", reason: unwiredReason };
  if (ctx.live) {
    const result = ctx.verifyResults?.get(host.id);
    if (!result || result.checks.length === 0) {
      return { checks: [], mode: "live", reason: "这次没跑装完验证（没有可验证的接线层）" };
    }
    return {
      checks: result.checks,
      checkedAt: new Date().toISOString(),
      mode: "live",
      ...(result.limitation ? { limitation: result.limitation } : {}),
    };
  }
  const checksEntry = lastChecksEntryForHost(host, ctx.cwd, ctx.configHome);
  if (!checksEntry) {
    return { checks: [], mode: "offline", reason: "还没跑过装完验证（--live 才现跑）" };
  }
  const latest = lastEntryForHost(host, ctx.cwd, ctx.configHome);
  if (latest && latest.id !== checksEntry.id) {
    return { checks: [], mode: "offline", reason: "上次实测之后又有接线改动，旧结论不作数" };
  }
  return {
    checks: checksEntry.checks ?? [],
    checkedAt: checksEntry.ts,
    mode: "offline",
    ...(checksEntry.limitation ? { limitation: checksEntry.limitation } : {}),
  };
}

function hostEvidence(host: HostDef, ctx: HostContext): ClientActivityEvidence | null {
  const clientId = HOST_CLIENT_IDS[host.id];
  if (!clientId || !ctx.dbPath) return null;
  return readLatestClientActivityFile(ctx.dbPath, clientId);
}

/** 每条宿主只留一条「实际连接」：验证层和宿主证据都翻译进这一行。 */
function actualConnectionEntry(host: HostDef, ctx: HostContext, wired: boolean, reason: string): DiagEntry {
  const translated = translatedChecks(host, ctx, wired, reason);
  // 账本是全局的：宿主在别的项目里真调过一次也算证据，不要求当前项目正好接好。
  const evidence = hostEvidence(host, ctx);
  const evidenceText = evidence
    ? `；账本里最近一次真实调用：${evidence.lastSeen}（${evidence.operation}）`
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
  if (evidence) {
    return {
      layer: "host",
      name: `宿主 ${host.id} 实际连接`,
      state: "ready",
      mode: "offline",
      detail: `账本里有这家宿主的真实调用：${evidence.lastSeen}（${evidence.operation}，trace ${evidence.traceId}）`,
    };
  }
  const noEvidence = HOST_CLIENT_IDS[host.id]
    ? "账本里没有这家的 clientId（hook 路径不记 clientId）"
    : "这家没有对应的 MCP clientId（hook 路径永远无证据）";
  return {
    layer: "host",
    name: `宿主 ${host.id} 实际连接`,
    state: "unchecked",
    mode: "live",
    detail: `${translated.reason ?? "没跑装完验证"}；${noEvidence}；宿主那边还要人做的：${host.todoAfterConnect.join("；")}`,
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
      const problem = hostRegistryProblem(host, ctx.env) ?? hostRootProblem(host, ctx.env);
      if (problem) {
        entries.push({
          layer: "host",
          name: `宿主 ${host.id} 配置`,
          state: "failed",
          mode: "offline",
          detail: problem,
        });
        entries.push(actualConnectionEntry(host, ctx, false, "配置没接好，装完验证没跑"));
      } else {
        const { interrupted, conflictCount, pendingWrites, wired } = hostWiringState(host, ctx);
        let unwiredReason = `还没接入；先跑 ans host connect ${host.id}`;
        if (interrupted) {
          unwiredReason = `上次 ${interrupted.op} 没收尾，装完验证没跑；先跑 ans host repair ${host.id}`;
          entries.push({
            layer: "host",
            name: `宿主 ${host.id} 配置`,
            state: "failed",
            mode: "offline",
            detail: `上次 ${interrupted.op} 没收尾；先跑 ans host repair ${host.id}`,
          });
        } else if (conflictCount > 0) {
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
        entries.push(actualConnectionEntry(host, ctx, wired, unwiredReason));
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
