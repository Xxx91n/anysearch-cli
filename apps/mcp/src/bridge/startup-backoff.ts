// 桥托管的 daemon 默认 30 分钟空闲退出；启动失败按 500ms 起翻倍退避，
// 连败 8 次停 30s。退避期间请求直接报错，不 sleep 等重试；
// daemon 稳定跑满 60s 才清失败记录，避免起完就崩的循环一直重试。
import { parseIdleMs } from "../idle-ms.js";

/** Bridge-managed daemons exit after 30 minutes idle unless ANS_MCP_IDLE_MS says otherwise. */
export const BRIDGE_DAEMON_IDLE_MS = 1_800_000;

export const BRIDGE_STARTUP_MAX_ATTEMPTS = 8;
export const BRIDGE_STABLE_RUN_MS = 60_000;

const STARTUP_BASE_MS = 500;
const STARTUP_MAX_DELAY_MS = 30_000;
const STARTUP_CIRCUIT_MS = 30_000;

/**
 * Copy the environment for a spawned daemon. Unset, blank or invalid
 * ANS_MCP_IDLE_MS becomes the bridge default (30 minutes); a valid explicit
 * value, including 0, wins.
 */
export function bridgeDaemonEnv(
  env: NodeJS.ProcessEnv,
  warn: (line: string) => void = () => {},
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...env };
  childEnv.ANS_MCP_IDLE_MS = String(parseIdleMs(childEnv.ANS_MCP_IDLE_MS, BRIDGE_DAEMON_IDLE_MS, warn));
  return childEnv;
}

export type StartupPermit =
  | { allowed: true }
  | { allowed: false; waitMs: number; circuitOpen: boolean };

export interface StartupFailure {
  attempt: number;
  delayMs: number;
  circuitOpen: boolean;
}

export class StartupBackoff {
  private failures = 0;
  private connectedAt: number | null = null;
  private nextAttemptAt = 0;
  private circuitUntil = 0;
  private readonly stableMs: number;

  constructor(stableMs: number = BRIDGE_STABLE_RUN_MS) {
    this.stableMs = stableMs;
  }

  /** Gate one start attempt; a connection stable for long enough resets the history. */
  permit(now: number): StartupPermit {
    if (this.connectedAt !== null && now - this.connectedAt >= this.stableMs) {
      this.reset();
      this.connectedAt = null;
    }
    const until = Math.max(this.nextAttemptAt, this.circuitUntil);
    if (now < until) {
      return { allowed: false, waitMs: until - now, circuitOpen: now < this.circuitUntil };
    }
    return { allowed: true };
  }

  /** A daemon became ready, or an already-healthy one was reused. */
  connected(now: number): void {
    if (this.connectedAt === null) this.connectedAt = now;
    this.nextAttemptAt = 0;
    this.circuitUntil = 0;
  }

  /** A start attempt failed before the daemon became ready. */
  failed(now: number): StartupFailure {
    this.failures += 1;
    this.connectedAt = null;
    if (this.failures >= BRIDGE_STARTUP_MAX_ATTEMPTS) {
      const until = now + STARTUP_CIRCUIT_MS;
      this.circuitUntil = until;
      this.nextAttemptAt = until;
      return { attempt: this.failures, delayMs: STARTUP_CIRCUIT_MS, circuitOpen: true };
    }
    const delayMs = Math.min(STARTUP_BASE_MS * 2 ** (this.failures - 1), STARTUP_MAX_DELAY_MS);
    this.nextAttemptAt = now + delayMs;
    return { attempt: this.failures, delayMs, circuitOpen: false };
  }

  private reset(): void {
    this.failures = 0;
    this.nextAttemptAt = 0;
    this.circuitUntil = 0;
  }
}
