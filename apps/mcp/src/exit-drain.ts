// Design: both MCP exit paths end the process record before draining the store's
// teardown registry — `end()` is a synchronous SQLite UPDATE that needs the
// registry connection, and a row left open reads as "this entry is still
// running" to an upgrade. The drain then closes the native handles
// createHostEngine queued. The signal path re-raises so the exit code keeps the
// signal's meaning.
import { runTeardown } from "@anysearch-cli/store";
import type { McpProcessRecord } from "./mcp-process.js";

interface ExitDrainOptions {
  /** This process's task-registry record; `end()` runs before the drain. */
  getRecord: () => McpProcessRecord | undefined;
  /** Re-send the signal to self so the exit code keeps the signal's meaning. */
  reRaise: (signal: NodeJS.Signals) => void;
}

function drainExit(getRecord: ExitDrainOptions["getRecord"]): void {
  getRecord()?.end();
  runTeardown();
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
