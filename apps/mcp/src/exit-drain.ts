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

interface ExitDrainOptions {
  /** This process's task-registry record; `end()` runs before the drain. */
  getRecord: () => McpProcessRecord | undefined;
  /** Re-send the signal to self so the exit code keeps the signal's meaning. */
  reRaise: (signal: NodeJS.Signals) => void;
}

/**
 * One exit sequence: end the record, then drain the registry.
 *
 * Exported because `main().catch` takes the same order before `process.exit(1)`
 * — three ways out, one sequence.
 */
export function drainExit(getRecord: () => McpProcessRecord | undefined): void {
  getRecord()?.end();
  runTeardown();
}

/**
 * Startup failure sequence: end the record and drain first, then report the
 * error and exit 1. Shared by the stdio and HTTP entries so both exits keep
 * the same order as `drainExit`.
 */
export function exitOnStartupFailure(
  getRecord: () => McpProcessRecord | undefined,
  error: unknown,
): never {
  try { drainExit(getRecord); } catch { /* best-effort drain */ }
  try {
    process.stderr.write(
      "anysearch MCP server error: " + (error instanceof Error ? error.message : String(error)) + "\n",
    );
  } catch { /* dead stderr */ }
  process.exit(1);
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
