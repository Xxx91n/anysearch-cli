// 宿主层：每个宿主的计划 vs 现状，以及换版后还没重连的入口。
//
// Design: cwd 和 configHome 由命令层传进来，这一层不读 process.cwd()、不在
// 顶层读环境，测试直接喂临时目录就能断言行名、顺序和状态 — 换版记录也落在
// 同一个家目录，所以按 configHome 组一个最小 env 去读，不再读 process.env；
// 否则直接调这一层时查到的是真实家目录，和传进来的 ctx 对不上。

import { errorText } from "../../error-text";
import type { DiagEntry } from "../../diagnostics";
import { getHost, listHostIds } from "../../host-wiring/hosts";
import { findInterrupted, wiringRoot } from "../../host-wiring/journal";
import { computePlan } from "../../host-wiring/plan";
import { readSwitchHistory } from "../../upgrade-record";
import type { DoctorContext } from "./context";

export function produceHost(ctx: DoctorContext): DiagEntry[] {
  const { cwd, configHome } = ctx;
  const entries: DiagEntry[] = [];

  for (const hostId of listHostIds()) {
    const host = getHost(hostId);
    if (!host) continue;
    try {
      const plan = computePlan(host, "connect", { projectRoot: cwd, home: configHome });
      const roots = new Set(plan.files.map((file) => wiringRoot(file.file.scope, cwd, configHome)));
      const interrupted = [...roots].map((root) => findInterrupted(root, host.id)).find(Boolean);
      const units = plan.files.flatMap((file) => file.units);
      const conflicts = units.filter((unit) => unit.action === "conflict" || unit.action === "blocked");
      const pending = units.filter((unit) => unit.action === "add" || unit.action === "replace");
      const wired = !interrupted && conflicts.length === 0 && pending.length === 0;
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
      } else if (pending.length > 0) {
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
    const history = readSwitchHistory({ HOME: configHome, USERPROFILE: configHome });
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
