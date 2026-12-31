// HTTP MCP 服务（共享 daemon 和独立 HTTP）共用的空闲退出接线：
// 解析 ANS_MCP_IDLE_MS、统计在途 /mcp 请求，并在空闲到点时按固定顺序收尾。
// stdio 入口不调用这里，所以 stdio 不会启用空闲退出。
import { pendingLateSettlements, pendingMemoryWrites, type CompositionResult } from "@anysearch-cli/kernel";
import { runTeardown, type TaskRegistry } from "@anysearch-cli/store";
import type { HttpRequestActivity } from "./http.js";
import { DEFAULT_MCP_IDLE_MS, parseIdleMs } from "./idle-ms.js";
import {
  DEFAULT_ACTIVE_WAIT_MS,
  hasUpgradePauseRecord,
  runIdleShutdown,
  startIdleExit,
  waitForActiveZero,
  type IdleExitWatch,
} from "./idle-exit.js";
import { changedDiskBuildId } from "./mcp-process.js";
import { inFlightMcpTaskCount } from "./mcp-task.js";
import { redactDiagnostic, writeStderr } from "./stderr.js";

export interface HttpIdleExitHooks {
  endProcessRecord(): void;
  exit(code: number): void;
}

/** 默认钩子：没接进程记录就什么都不做，没接退出钩子就直接 process.exit。 */
export function resolveHttpIdleExit(hooks?: HttpIdleExitHooks): HttpIdleExitHooks {
  return {
    endProcessRecord: hooks?.endProcessRecord ?? (() => { /* no process record wired */ }),
    exit: hooks?.exit ?? ((code: number) => process.exit(code)),
  };
}

export interface HttpIdleShutdownHooks {
  closeServer(): Promise<void>;
  /** 共享 daemon 清自己的发现记录；独立 HTTP 不传。 */
  clearDiscovery?(): void;
  /** 共享 daemon 释放单例锁；独立 HTTP 不传。 */
  releaseLock?(): void;
  endProcessRecord(): void;
  exit(): void;
}

export interface HttpIdleControl {
  readonly idleMs: number;
  readonly activity: HttpRequestActivity;
  start(hooks: HttpIdleShutdownHooks): void;
  stop(): void;
}

export interface HttpIdleOptions {
  engine: CompositionResult;
  env?: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
  /** 本进程启动时读到的 buildId；读不到就是 null。 */
  executingBuildId: string | null;
  /** build-info.json 路径；由调用方从 mcpBuildStamp() 传入。 */
  buildInfoFile: string;
}

export function createHttpIdleControl(opts: HttpIdleOptions): HttpIdleControl {
  const env = opts.env ?? process.env;
  const warn = opts.warn ?? ((message: string) => {
    writeStderr("[warn] " + message);
  });
  const buildInfoFile = opts.buildInfoFile;
  const idleMs = parseIdleMs(
    env.ANS_MCP_IDLE_MS,
    DEFAULT_MCP_IDLE_MS,
    (line) => warn("anysearch MCP server: " + line),
  );
  let idleWatch: IdleExitWatch | undefined;
  let inFlightHttpRequests = 0;
  const activity: HttpRequestActivity = {
    begin(): () => void {
      let released = false;
      inFlightHttpRequests += 1;
      idleWatch?.touch();
      return () => {
        if (released) return;
        released = true;
        inFlightHttpRequests -= 1;
        idleWatch?.touch();
      };
    },
  };
  const activeCount = (): number =>
    inFlightHttpRequests + inFlightMcpTaskCount() + pendingMemoryWrites();
  const upgradePaused = (): boolean => {
    try {
      const store = opts.engine?.store as { createTaskRegistry?: () => TaskRegistry } | undefined;
      const registry = store?.createTaskRegistry?.();
      if (registry?.gateState?.()) return true;
    } catch {
      // 读不到升级状态就当升级还没结束，先不退。
      return true;
    }
    return hasUpgradePauseRecord(env);
  };
  return {
    idleMs,
    activity,
    start(hooks: HttpIdleShutdownHooks): void {
      const watch = startIdleExit({
        idleMs,
        activeCount,
        lateSettlementPending: () => pendingLateSettlements() > 0,
        upgradePaused,
        changedBuildId: () => changedDiskBuildId(opts.executingBuildId, buildInfoFile),
        onError: (error) => { warn("idle exit failed: " + redactDiagnostic(error)); },
        shutdown: async () => {
          await runIdleShutdown({
            stopTimer: () => watch.stop(),
            closeServer: hooks.closeServer,
            clearDiscovery: hooks.clearDiscovery ?? (() => { /* 独立 HTTP 没有发现记录 */ }),
            activeCount,
            waitForIdle: () => waitForActiveZero(activeCount, {
              waitMs: DEFAULT_ACTIVE_WAIT_MS,
              onTimeout: () => warn(
                "idle exit: active work still running after " + Math.round(DEFAULT_ACTIVE_WAIT_MS / 1000) + "s; continuing shutdown",
              ),
            }),
            endProcessRecord: hooks.endProcessRecord,
            runTeardown: () => runTeardown(),
            releaseLock: hooks.releaseLock ?? (() => { /* 独立 HTTP 没有单例锁 */ }),
            exit: hooks.exit,
          });
        },
      });
      idleWatch = watch;
    },
    stop(): void {
      idleWatch?.stop();
      idleWatch = undefined;
    },
  };
}
