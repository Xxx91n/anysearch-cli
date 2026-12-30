// stdio MCP server entry.
// Loaded dynamically from index.ts only for stdio mode, so stdio never loads
// HTTP modules (express, @modelcontextprotocol/node, daemon wiring).
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { buildServer } from "./server.js";
import { createMcpToolState } from "./tool-state.js";
import { ansDurableDbPath } from "@anysearch-cli/store";
import { registerMcpProcess, type McpProcessRecord } from "./mcp-process.js";
import { exitOnStartupFailure, registerExitDrain } from "./exit-drain.js";
import type { McpOptions } from "./cli-args.js";

type ServeOptions = Extract<McpOptions, { command: "serve" }>;

/** This process's record in the task registry; registered in main(), closed on exit. */
let processRecord: McpProcessRecord | undefined;

async function main(options: ServeOptions) {
  // stdio has no transport options to apply here; the parameter stays for the
  // shared entry shape pinned by the host-engine boundary guard.
  void options;
  // #311: this entry's lifetime is a process record, so an upgrade can see that a
  // resident server is still executing the build it started on. Registration
  // failures only warn — a broken registry must not cost the host its MCP server.
  processRecord = registerMcpProcess(ansDurableDbPath(), (message) => {
    process.stderr.write("[warn] " + message + "\n");
  });
  // #210: stdio is process-wide: one server, one engine for the process lifetime.
  const toolState = createMcpToolState();
  const server = buildServer(undefined, toolState);
  const t = new StdioServerTransport();
  await server.connect(t);
  // stdio: log to stderr only (stdout is protocol channel)
  process.stderr.write("anysearch MCP server: stdio transport ready\n");
}

/**
 * Start the stdio MCP server for an already-parsed mode. Startup failures take
 * the drain + exit 1 path, same as the MCP entry always did.
 */
export async function runServer(options: ServeOptions): Promise<void> {
  try {
    // Every way out ends the process record, then drains the store's native
    // handles: `end()` writes through the registry connection, which the drain
    // closes (the registry connection is itself tracked). `end()` is a synchronous
    // SQLite UPDATE that a contended lock can delay up to busy_timeout (5s), so this
    // order costs a slow exit when the DB is locked, but keeps the record from
    // going missing. The sequence and the re-raise live in exit-drain.ts.
    registerExitDrain({
      getRecord: () => processRecord,
      reRaise: (signal) => {
        try {
          process.kill(process.pid, signal);
        } catch {
          // Re-raising SIGHUP throws ENOSYS on Windows (no default action). The
          // record is already ended; exit cleanly instead of reporting a failure.
          process.exit(0);
        }
      },
    });

    await main(options);
  } catch (e) {
    exitOnStartupFailure(() => processRecord, e);
  }
}
