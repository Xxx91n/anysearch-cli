// Idle exit for the shared MCP daemon (#1124; spec #1120 §2.7).
//
// Design: idle exit is a process-internal timer — the only reliable graceful
// exit on Windows, where signals do not run the drain path. The countdown
// restarts on real activity and never counts `/health`; an upgrade gate or
// pause record keeps the daemon alive. The exit order lives in one function
// (`runIdleShutdown`) so server close, discovery cleanup, process record end,
// teardown and lock release cannot drift apart.
import { readFileSync } from "node:fs";
import { ansUpgradePausePath } from "@anysearch-cli/store/paths";

/** Phase 2a (no bridge yet): idle exit is off by default. */
export const DEFAULT_MCP_IDLE_MS = 0;

/** Largest delay setTimeout accepts without collapsing to 1 ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Parse `ANS_MCP_IDLE_MS`: 0 disables, blank means unset, anything else must be
 * a finite, non-negative number inside the timer range. Bad values fall back to
 * `defaultMs` and warn once on stderr.
 *
 * Design: not the plugin server's `parseDrainMs` — that one treats 0 as invalid
 * and falls back to 10000 ms. Inside the timer range (rather than just
 * `Number.isFinite`) keeps a huge value from expiring in the next timer tick.
 */
export function parseIdleMs(
  raw: string | undefined,
  defaultMs: number,
  write: (line: string) => void,
): number {
  if (raw === undefined || raw.trim() === "") return defaultMs;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_TIMEOUT_MS) {
    write("[anysearch] ANS_MCP_IDLE_MS=" + raw + " is not a non-negative number; using " + defaultMs + "ms");
    return defaultMs;
  }
  return parsed;
}

function isBuildStamp(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const stamp = value as Record<string, unknown>;
  if (stamp.buildId !== null && typeof stamp.buildId !== "string") return false;
  for (const key of ["version", "commit", "builtAt"]) {
    if (stamp[key] !== null && typeof stamp[key] !== "string") return false;
  }
  return true;
}

/**
 * True while `ans upgrade wait` has published its pause record. Mirrors the
 * CLI's `readPauseRecord` shape check without importing the CLI package
 * (version 1, gateId/drainedAt strings, BuildStamp `from`): a corrupt or
 * partial file reads as absent, never throws.
 */
export function hasUpgradePauseRecord(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(ansUpgradePausePath(env), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1) return false;
    if (typeof record.gateId !== "string" || typeof record.drainedAt !== "string") return false;
    return isBuildStamp(record.from);
  } catch {
    return false;
  }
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

let activeIdleWatch: ActiveWatch | undefined;

/**
 * Restart the active daemon's countdown from modules without the watch
 * instance (the MCP task wrapper). No-op in stdio or when idle exit is disabled.
 */
export function notifyIdleActivity(): void {
  activeIdleWatch?.touch();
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
      if (activeIdleWatch === watch) activeIdleWatch = undefined;
    },
  };

  function onTimer(): void {
    timer = undefined;
    if (stopped || shuttingDown) return;
    if (opts.activeCount() > 0) {
      schedule();
      return;
    }
    if (opts.upgradePaused()) {
      // The gate/pause clears later; keep polling on the idle cadence without
      // spinning, then re-check the guards.
      schedule();
      return;
    }
    if (opts.lateSettlementPending() && !lateGraceUsed) {
      // One idle cycle of grace for the late write; still pending after that
      // and the daemon exits instead of waiting forever.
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
    activeIdleWatch = watch;
    schedule();
  }
  return watch;
}

export interface IdleShutdownSteps {
  stopTimer(): void;
  closeServer(): Promise<void>;
  clearDiscovery(): void;
  activeCount(): number;
  /** Resolves once `activeCount()` reaches 0. */
  waitForIdle(): Promise<void>;
  endProcessRecord(): void;
  runTeardown(): void;
  releaseLock(): void;
  exit(): void;
}

/**
 * Spec #1120 §2.7 exit order, in one place:
 *   stop timer → server.close() + closeIdleConnections → clear discovery →
 *   confirm active=0 → processRecord.end() → runTeardown() → release lock → exit 0.
 *
 * Every step is isolated: an error in one step must not skip the lock release
 * or the final exit.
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
