// 宿主层：每个宿主的计划 vs 现状，以及换版后还没重连的入口。
//
// Design: cwd、configHome 和 env 由命令层传进来，这一层不读 process.cwd() 和环境；
// 换版记录从 configHome 算，跟 ctx 用同一个用户根。

import { errorText } from "../../error-text";
import type { DiagEntry } from "../../diagnostics";
import { getHost, hostRegistryProblem, listHostIds } from "../../host-wiring/hosts";
import { computePlan, planConflictUnits, planHasWrites } from "../../host-wiring/plan";
import { probeInterruptedForHost } from "../../host-wiring/journal";
import { readSwitchHistoryFor } from "../../upgrade-record";
import type { DoctorContext } from "./context";

export function produceHost(
  ctx: Pick<DoctorContext, "cwd" | "configHome"> & Partial<Pick<DoctorContext, "env">>,
): DiagEntry[] {
  const { cwd, configHome } = ctx;
  const env = ctx.env ?? {};
  const entries: DiagEntry[] = [];

  for (const hostId of listHostIds()) {
    const host = getHost(hostId);
    if (!host) continue;
    try {
      // Design: 行级坏数据直接判 failed，不能落进「配置在位」。
      const problem = hostRegistryProblem(host, env);
      if (problem) {
        entries.push({
          layer: "host",
          name: `宿主 ${host.id} 配置`,
          state: "failed",
          mode: "offline",
          detail: problem,
        });
      } else {
        const plan = computePlan(host, "connect", { projectRoot: cwd, home: configHome, env });
        const interrupted = probeInterruptedForHost(host, cwd, configHome);
        const conflicts = planConflictUnits(plan);
        const pending = planHasWrites(plan, "connect");
        const wired = !interrupted && conflicts.length === 0 && !pending;
        if (interrupted) {
          entries.push({
            layer: "host",
            name: `宿主 ${host.id} 配置`,
            state: "failed",
            mode: "offline",
            detail: `上次 ${interrupted.op} 没收尾；先跑 ans host repair ${host.id}`,
          });
        } else if (conflicts.length > 0) {
          entries.push({
            layer: "host",
            name: `宿主 ${host.id} 配置`,
            state: "failed",
            mode: "offline",
            detail: `${conflicts.length} 处冲突/读不了，不能覆盖；先看 ans host preview ${host.id}`,
          });
        } else if (pending) {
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
        if (wired) {
          entries.push({
            layer: "host",
            name: `宿主 ${host.id} 待信任`,
            state: "unchecked",
            mode: "live",
            detail: `宿主那边还要人做的：${host.todoAfterConnect.join("；")}——doctor 核不了，只能由人在宿主里确认`,
          });
        }
      }
      entries.push({
        layer: "host",
        name: `宿主 ${host.id} 实际连接`,
        state: "unchecked",
        mode: "live",
        detail: "doctor 不启动宿主；真正跑一轮要在宿主里确认",
      });
    } catch (error) {
      entries.push({
        layer: "host",
        name: `宿主 ${host.id} 配置`,
        state: "failed",
        mode: "offline",
        detail: errorText(error).slice(0, 160),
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
