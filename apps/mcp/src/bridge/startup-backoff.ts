// #1128 — bridge-side resilience policy: the idle default for a bridge-managed
// daemon, and the exponential backoff / circuit breaker for failed starts.
// Builtins only, so the bridge dependency boundary stays intact.
//
// Design: a request never sleeps through the retry delay. The first failure
// arms `nextAttemptAt`; requests arriving before it fail fast with a clear
// "retry in Nms" error, and the next request after it becomes the probe.
// Eight consecutive failed starts open a 30s circuit; after a successful start
// the failure history is cleared only once the daemon has stayed up for the
// stable window, so a start-then-crash loop still backs off.

/** Bridge-managed daemons exit after 30 minutes idle unless ANS_MCP_IDLE_MS says otherwise. */
export const BRIDGE_DAEMON_IDLE_MS = 1_800_000;

/**
 * Copy the environment for a spawned daemon, defaulting ANS_MCP_IDLE_MS to 30
 * minutes only when it is unset or blank; any explicit value (including 0)
 * wins.
 */
export function bridgeDaemonEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...env };
  const raw = childEnv.ANS_MCP_IDLE_MS;
  if (raw === undefined || raw.trim() === "") {
    childEnv.ANS_MCP_IDLE_MS = String(BRIDGE_DAEMON_IDLE_MS);
  }
  return childEnv;
}

export interface StartupBackoffOptions {
  baseMs: number;
  maxDelayMs: number;
  maxAttempts: number;
  circuitMs: number;
  stableMs: number;
}

/** 500ms → 30s doubling, then a 30s circuit after 8 failed starts. */
export const BRIDGE_STARTUP_BACKOFF: StartupBackoffOptions = {
  baseMs: 500,
  maxDelayMs: 30_000,
  maxAttempts: 8,
  circuitMs: 30_000,
  stableMs: 60_000,
};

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
  private readonly opts: StartupBackoffOptions;

  constructor(opts: StartupBackoffOptions = BRIDGE_STARTUP_BACKOFF) {
    this.opts = opts;
  }

  /** Gate one start attempt; a connection stable for long enough resets the history. */
  permit(now: number): StartupPermit {
    if (this.connectedAt !== null) {
      if (now - this.connectedAt >= this.opts.stableMs) this.reset();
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
    this.connectedAt = now;
    this.nextAttemptAt = 0;
    this.circuitUntil = 0;
  }

  /** A start attempt failed before the daemon became ready. */
  failed(now: number): StartupFailure {
    this.failures += 1;
    this.connectedAt = null;
    if (this.failures >= this.opts.maxAttempts) {
      const until = now + this.opts.circuitMs;
      this.circuitUntil = until;
      this.nextAttemptAt = until;
      return { attempt: this.failures, delayMs: this.opts.circuitMs, circuitOpen: true };
    }
    const delayMs = Math.min(this.opts.baseMs * 2 ** (this.failures - 1), this.opts.maxDelayMs);
    this.nextAttemptAt = now + delayMs;
    return { attempt: this.failures, delayMs, circuitOpen: false };
  }

  private reset(): void {
    this.failures = 0;
    this.nextAttemptAt = 0;
    this.circuitUntil = 0;
  }
}
