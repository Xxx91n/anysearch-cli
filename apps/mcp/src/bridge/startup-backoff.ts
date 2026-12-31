// 启动失败按 500ms 起翻倍退避，连败 8 次停 30s。退避期间请求直接报错，
// 不 sleep 等重试；daemon 稳定跑满 60s 才清失败记录，避免起完就崩的循环一直重试。
import { DEFAULT_MCP_IDLE_MS, parseIdleMs } from "../idle-ms.js";

const STARTUP_MAX_ATTEMPTS = 8;
const STARTUP_STABLE_MS = 60_000;
const STARTUP_BASE_MS = 500;
const STARTUP_MAX_DELAY_MS = 30_000;
const STARTUP_CIRCUIT_MS = 30_000;

/**
 * Copy the environment for a spawned daemon. An unset or blank
 * ANS_MCP_IDLE_MS is deleted from the child env so the daemon applies its own
 * 30-minute default; an explicit value is validated here so a bad value warns
 * on the bridge's stderr and falls back to the same default before the daemon
 * starts.
 */
export function bridgeDaemonEnv(
  env: NodeJS.ProcessEnv,
  warn: (line: string) => void = () => {},
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...env };
  const raw = childEnv.ANS_MCP_IDLE_MS;
  if (raw === undefined || raw.trim() === "") {
    delete childEnv.ANS_MCP_IDLE_MS;
  } else {
    childEnv.ANS_MCP_IDLE_MS = String(parseIdleMs(raw, DEFAULT_MCP_IDLE_MS, warn));
  }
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

  constructor(stableMs: number = STARTUP_STABLE_MS) {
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
    if (this.failures >= STARTUP_MAX_ATTEMPTS) {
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
