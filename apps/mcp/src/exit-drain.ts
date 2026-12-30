// Design: every MCP exit path ends the process record first, then drains the
// store's teardown registry. `end()` writes through the task registry's own
// connection, and that connection is opened through the tracked opener — it is
// itself one of the handles `runTeardown()` closes. Draining first would close
// it, `end()` would throw "The database connection is not open", and the row
// would stay open ("this entry is still running") on every exit path. This is
// the same order as the CLI's exit path (apps/cli/src/index.ts). The cost is a
// synchronous SQLite UPDATE that a contended lock can delay up to busy_timeout
// (5s) before the drain starts; losing the record is worse than a slow exit.
// The signal path re-raises so the exit code keeps the signal's meaning.
import { runTeardown } from "@anysearch-cli/store";
import type { McpProcessRecord } from "./mcp-process.js";
import { entryErrorText, writeEntryStderr } from "./entry-error.js";

interface ExitDrainOptions {
  /** This process's task-registry record; `end()` runs before the drain. */
  getRecord: () => McpProcessRecord | undefined;
  /** Re-send the signal to self so the exit code keeps the signal's meaning. */
  reRaise: (signal: NodeJS.Signals) => void;
}

/**
 * One exit sequence: end the record, then drain the registry.
 */
export function drainExit(getRecord: () => McpProcessRecord | undefined): void {
  getRecord()?.end();
  runTeardown();
}

function reportEntryFailure(error: unknown, drainError?: unknown): Promise<void> {
  let lines = "";
  if (drainError !== undefined) {
    lines += "anysearch MCP server error: drain failed: " + entryErrorText(drainError) + "\n";
  }
  lines += "anysearch MCP server error: " + entryErrorText(error) + "\n";
  const { promise, resolve } = Promise.withResolvers<void>();
  writeEntryStderr(lines, resolve);
  return promise;
}

export async function exitOnStartupFailure(
  getRecord: () => McpProcessRecord | undefined,
  error: unknown,
): Promise<never> {
  let drainError: unknown;
  try {
    drainExit(getRecord);
  } catch (e) {
    drainError = e;
  }
  await reportEntryFailure(error, drainError);
  process.exit(1);
}

/** 入口信号与正常退出统一走 drainExit；重抛信号保留信号语义。 */
export function registerMcpExitDrain(getRecord: () => McpProcessRecord | undefined): void {
  registerExitDrain({
    getRecord,
    reRaise: (signal) => {
      try {
        process.kill(process.pid, signal);
      } catch {
        // Windows 上 SIGHUP 重抛会抛 ENOSYS；记录已结束，干净退出。
        process.exit(0);
      }
    },
  });
}

export async function runMcpEntry(
  getRecord: () => McpProcessRecord | undefined,
  main: () => Promise<void>,
): Promise<void> {
  try {
    registerMcpExitDrain(getRecord);
    await main();
  } catch (e) {
    await exitOnStartupFailure(getRecord, e);
  }
}

/** Wire the MCP entry's signal and normal-exit paths to `drainExit`. */
export function registerExitDrain(opts: ExitDrainOptions): void {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      drainExit(opts.getRecord);
      opts.reRaise(signal);
    });
  }
  process.once("exit", () => { drainExit(opts.getRecord); });
}
