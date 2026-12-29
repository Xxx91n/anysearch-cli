// 共享 MCP daemon 的空闲退出：进程内计时器，Windows 上信号不可靠，靠它优雅退出。
// 只有真实活动才重置倒计时，`/health` 不算；升级准入关着或暂停记录还在时不退。
// 退出顺序固定在 `runIdleShutdown` 一处，避免关闭服务、清发现、结束记录、teardown、放锁走偏。
import { readUpgradePauseRecord } from "@anysearch-cli/store/upgrade-pause";

/** Phase 2a 还没有 bridge：空闲退出默认关闭。 */
export const DEFAULT_MCP_IDLE_MS = 0;

/** Largest delay setTimeout accepts without collapsing to 1 ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * 解析 `ANS_MCP_IDLE_MS`：0 禁用，空串按未设置，其它值必须是 setTimeout 上限内的整数。
 * 非法值回落到 `defaultMs` 并提示一次。
 *
 * 不复用 parseDrainMs：它把 0 当非法值回落到 10000ms。限制在 setTimeout 范围内、
 * 而且要求整数，是为了避免超大数值或小数被截断后变成 1ms 立刻触发。
 */
export function parseIdleMs(
  raw: string | undefined,
  defaultMs: number,
  write: (line: string) => void,
): number {
  if (raw === undefined || raw.trim() === "") return defaultMs;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_TIMEOUT_MS) {
    write("ANS_MCP_IDLE_MS=" + raw + " is not a non-negative integer; using " + defaultMs + "ms");
    return defaultMs;
  }
  return parsed;
}

/** 升级暂停记录还在时为 true；文件损坏或形状不对按没有处理，不抛错。 */
export function hasUpgradePauseRecord(env: NodeJS.ProcessEnv = process.env): boolean {
  return readUpgradePauseRecord(env) !== undefined;
}

export interface IdleExitOptions {
  /** Idle window in ms; 0 keeps the watch inert. */
  idleMs: number;
  /** Hard in-flight work that blocks exit (HTTP requests, MCP tasks, pending writes). */
  activeCount(): number;
  /** A late settlement is still pending: allow one idle cycle of grace, then exit anyway. */
  lateSettlementPending(): boolean;
  /** Upgrade gate or pause record present: do not exit while it lasts. */
  upgradePaused(): boolean;
  /** Runs the pinned shutdown sequence once the window elapses. */
  shutdown(): Promise<void> | void;
  /** Surfaces an unexpected shutdown failure (stderr). */
  onError?(error: unknown): void;
}

export interface IdleExitWatch {
  /** True once the idle window elapsed and shutdown began. */
  readonly shuttingDown: boolean;
  /** Restart the countdown after activity; clears the late-settlement grace. */
  touch(): void;
  /** Cancel the timer; after this the watch never fires. */
  stop(): void;
}

interface ActiveWatch {
  touch(): void;
}

// 同进程可能跑多个 daemon（测试就会），活动通知和 stop 都按集合维护。
const activeIdleWatches = new Set<ActiveWatch>();

/**
 * 给没有 watch 实例的模块（MCP task wrapper）用：通知所有在跑的 daemon 刷新倒计时。
 * stdio 或空闲退出关闭时是空操作。
 */
export function notifyIdleActivity(): void {
  for (const watch of activeIdleWatches) {
    try { watch.touch(); } catch { /* 一次刷新失败不该拦住其它 daemon */ }
  }
}

/**
 * Arm the idle timer. Activity stops the countdown from firing; at zero the
 * timer re-checks the guards and runs `shutdown` exactly once.
 */
export function startIdleExit(opts: IdleExitOptions): IdleExitWatch {
  let stopped = false;
  let shuttingDown = false;
  let lateGraceUsed = false;
  let timer: NodeJS.Timeout | undefined;

  const clear = (): void => {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
  };

  const schedule = (): void => {
    clear();
    timer = setTimeout(onTimer, opts.idleMs);
    // The listening server keeps the process alive; this timer must not.
    timer.unref?.();
  };

  const watch: IdleExitWatch = {
    get shuttingDown() { return shuttingDown; },
    touch(): void {
      if (stopped || shuttingDown || opts.idleMs <= 0) return;
      lateGraceUsed = false;
      schedule();
    },
    stop(): void {
      stopped = true;
      clear();
      activeIdleWatches.delete(watch);
    },
  };

  const safe = <T,>(fn: () => T, fallback: T): T => {
    try { return fn(); } catch { return fallback; }
  };

  function onTimer(): void {
    timer = undefined;
    if (stopped || shuttingDown) return;
    if (safe(() => opts.activeCount(), 1) > 0) {
      schedule();
      return;
    }
    if (safe(() => opts.upgradePaused(), true)) {
      // 准入稍后会放开；按空闲节奏再看，不空转。
      schedule();
      return;
    }
    if (safe(() => opts.lateSettlementPending(), false) && !lateGraceUsed) {
      // 晚结算给一个空闲周期的宽限；之后还没写完就照常退。
      lateGraceUsed = true;
      schedule();
      return;
    }
    shuttingDown = true;
    clear();
    try {
      const result = opts.shutdown();
      if (result && typeof (result as Promise<void>).then === "function") {
        void (result as Promise<void>).catch((error) => { opts.onError?.(error); });
      }
    } catch (error) {
      opts.onError?.(error);
    }
  }

  if (opts.idleMs > 0) {
    activeIdleWatches.add(watch);
    schedule();
  }
  return watch;
}

export interface IdleShutdownSteps {
  stopTimer(): void;
  closeServer(): Promise<void>;
  clearDiscovery(): void;
  activeCount(): number;
  /** 等到 `activeCount()` 归零。 */
  waitForIdle(): Promise<void>;
  endProcessRecord(): void;
  runTeardown(): void;
  releaseLock(): void;
  exit(): void;
}

/**
 * 退出顺序只写在一处：
 *   停 timer → server.close() + closeIdleConnections → 清自己的发现记录 →
 *   确认 active=0 → processRecord.end() → runTeardown() → 释放单例锁 → exit 0。
 *
 * 每一步都单独兜错：某一步失败也不能跳过放锁或最后的退出。
 */
export async function runIdleShutdown(steps: IdleShutdownSteps): Promise<void> {
  const run = (step: () => void): void => {
    try { step(); } catch { /* a failing step must not stop the exit sequence */ }
  };
  run(() => steps.stopTimer());
  try { await steps.closeServer(); } catch { /* the handle is already gone */ }
  run(() => steps.clearDiscovery());
  let active = 0;
  try { active = steps.activeCount(); } catch { /* unknown count: proceed */ }
  if (active > 0) {
    try { await steps.waitForIdle(); } catch { /* proceed to exit */ }
  }
  run(() => steps.endProcessRecord());
  run(() => steps.runTeardown());
  run(() => steps.releaseLock());
  run(() => steps.exit());
}
