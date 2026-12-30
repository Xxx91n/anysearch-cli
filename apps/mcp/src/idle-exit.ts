// 共享 MCP daemon 的空闲退出：默认关闭，设置 ANS_MCP_IDLE_MS 才开启。
// 进程内计时器在 Windows 上比信号可靠；只有真实活动才重置倒计时，/health 不算。
// 升级没结束时不退。退出按固定顺序走 runIdleShutdown。
import { readUpgradePauseRecord } from "@anysearch-cli/store/upgrade-pause";

/** 默认关闭，设置 ANS_MCP_IDLE_MS 才开启空闲退出。 */
export const DEFAULT_MCP_IDLE_MS = 0;

/** 等在途归零的总上限；不短于后台总结/记忆写入的预算。 */
export const DEFAULT_ACTIVE_WAIT_MS = 120_000;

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
    write("anysearch MCP server: ANS_MCP_IDLE_MS=" + raw + " is not a non-negative integer; using " + defaultMs + "ms");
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
  /** Disk build differs from this process's build: returns the new id, else null. */
  changedBuildId?(): string | null;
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

/** 通知在跑的 daemon 刷新空闲倒计时；stdio 或未开启时什么都不做。 */
export function notifyIdleActivity(): void {
  for (const watch of activeIdleWatches) {
    try { watch.touch(); } catch { /* 继续通知其它 watch */ }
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
  let pendingBuildId: string | null = null;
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

  const hold = (): void => {
    pendingBuildId = null;
    schedule();
  };

  const watch: IdleExitWatch = {
    get shuttingDown() { return shuttingDown; },
    touch(): void {
      if (stopped || shuttingDown || opts.idleMs <= 0) return;
      lateGraceUsed = false;
      pendingBuildId = null;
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
      hold();
      return;
    }
    if (safe(() => opts.upgradePaused(), true)) {
      // 升级结束前按空闲间隔再看一次。
      hold();
      return;
    }
    if (safe(() => opts.lateSettlementPending(), true) && !lateGraceUsed) {
      // 晚结算先多等一轮，还不完就照常退。
      lateGraceUsed = true;
      hold();
      return;
    }
    // Design: 连续两次读到同一个新 buildId 才按换版退 — 单次看到可能撞上换文件的半装窗口。
    // 读到旧版、坏文件或没打标时不按换版算，空闲窗口到了仍走普通空闲退出。
    const changed = safe(() => opts.changedBuildId?.() ?? null, null);
    if (changed !== null && changed !== pendingBuildId) {
      pendingBuildId = changed;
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

/** 等到在途数归零，超时就放行收尾。 */
export async function waitForActiveZero(
  activeCount: () => number,
  opts: { pollMs?: number; waitMs?: number; onTimeout?: () => void } = {},
): Promise<void> {
  const pollMs = opts.pollMs ?? 25;
  const waitMs = opts.waitMs ?? DEFAULT_ACTIVE_WAIT_MS;
  const started = performance.now();
  for (;;) {
    let active: number;
    try { active = activeCount(); } catch { active = 1; }
    if (active <= 0) return;
    if (performance.now() - started >= waitMs) {
      opts.onTimeout?.();
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
  }
}

export interface IdleShutdownSteps {
  stopTimer(): void;
  closeServer(): Promise<void>;
  clearDiscovery(): void;
  activeCount(): number;
  /** 等到 `activeCount()` 归零，超时就放行收尾。 */
  waitForIdle(): Promise<void>;
  endProcessRecord(): void;
  runTeardown(): void;
  releaseLock(): void;
  exit(): void;
}

/**
 * 退出按这个顺序来：
 *   停 timer → server.close() + closeIdleConnections → 清自己的发现记录 →
 *   等到 active=0（超时放行） → processRecord.end() → runTeardown() → 释放单例锁 → exit 0。
 * 某一步报错也继续往下走。
 */
export async function runIdleShutdown(steps: IdleShutdownSteps): Promise<void> {
  const run = (step: () => void): void => {
    try { step(); } catch { /* 继续下一步 */ }
  };
  run(() => steps.stopTimer());
  try { await steps.closeServer(); } catch { /* 服务已经关了 */ }
  run(() => steps.clearDiscovery());
  let active = 1;
  try { active = steps.activeCount(); } catch { /* 读不到就按还有活等 */ }
  if (active > 0) {
    try { await steps.waitForIdle(); } catch { /* 继续退出 */ }
  }
  run(() => steps.endProcessRecord());
  run(() => steps.runTeardown());
  run(() => steps.releaseLock());
  run(() => steps.exit());
}
