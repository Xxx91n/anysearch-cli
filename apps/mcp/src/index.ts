#!/usr/bin/env node
// anysearch MCP server entry.
// dual transport — stdio + Streamable HTTP, factory pattern.
// The product CLI routes `ans mcp` into this entry in the same process.
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { buildServer, createDefaultEngine } from "./server.js";
import { createHttpApp } from "./http.js";
import { anchorDaemonPathEnv, enterDaemonNeutralCwd, startDaemon } from "./daemon.js";
import { createMcpToolState } from "./tool-state.js";
import { markHttpTransport } from "./transport-mode.js";
import { ansDurableDbPath } from "@anysearch-cli/store";
import { registerMcpProcess, type McpProcessRecord } from "./mcp-process.js";
import { drainExit, registerExitDrain } from "./exit-drain.js";
import { MCP_USAGE, parseMcpArgs, type McpTransport } from "./cli-args.js";
import { runMcpStatus } from "./status.js";

/** This process's record in the task registry; registered in main(), closed on exit. */
let processRecord: McpProcessRecord | undefined;

function failStartup(error: unknown): never {
  // Startup died: same sequence as the hooks, before the forced exit.
  try { drainExit(() => processRecord); } catch { /* best-effort drain */ }
  try {
    process.stderr.write("anysearch MCP server error: " + (error instanceof Error ? error.message : String(error)) + "\n");
  } catch { /* dead stderr */ }
  process.exit(1);
}

async function main(transport: McpTransport, port: number, daemon: boolean, portSpecified: boolean) {
  // Design: 先按启动目录把相对路径 env 转成绝对路径，再切到中性 cwd — 数据库和进程记录才不会分到两个目录。
  if (daemon) {
    anchorDaemonPathEnv(process.env);
    enterDaemonNeutralCwd();
  }
  // #311: this entry's lifetime is a process record, so an upgrade can see that a
  // resident server is still executing the build it started on. Registration
  // failures only warn — a broken registry must not cost the host its MCP server.
  processRecord = registerMcpProcess(ansDurableDbPath(), (message) => {
    process.stderr.write("[warn] " + message + "\n");
  });
  // #210: one process-level tool state for either transport. stdio already had
  // process-level behavior through its single long-lived server; HTTP now gets
  // the same scope even though it builds a fresh server per request.
  const toolState = createMcpToolState();
  if (transport === "stdio") {
    // stdio is process-wide: one server, one engine for the process lifetime.
    const server = buildServer(undefined, toolState);
    const t = new StdioServerTransport();
    await server.connect(t);
    // stdio: log to stderr only (stdout is protocol channel)
    process.stderr.write("anysearch MCP server: stdio transport ready\n");
  } else {
    // #112: HTTP is stateless per request, so the engine is built ONCE here and
    // shared by every request in this process; before
    // this change each request called createEngine() and opened two fresh
    // better-sqlite3 handles, so connections grew with request count.
    // This process serves many callers, so its cwd is not their project (S3).
    markHttpTransport();
    const engine = createDefaultEngine();
    if (daemon) {
      // #1122: shared daemon for the Active Domain. It owns discovery, the
      // strict bearer, Host/Origin/CORS, the 1 MiB body cap and /health
      // build fields; startup failures still end the record via failStartup.
      const handle = await startDaemon(engine, toolState, {
        port,
        portSpecified,
        fatal: (error) => failStartup(error),
        idleExit: {
          endProcessRecord: () => {
            const record = processRecord;
            processRecord = undefined;
            record?.end();
          },
          exit: () => { process.exit(0); },
        },
      });
      process.stderr.write(
        "anysearch MCP server: HTTP daemon on port " + handle.port +
        " (domain " + handle.entry.domain + ")\n",
      );
      return;
    }
    const app = createHttpApp(engine, toolState);

    // SECURITY: localhost-only binding — no remote access (CWE-306).
    const httpServer = app.listen(port, "127.0.0.1", () => {
      process.stderr.write("anysearch MCP server: HTTP transport on port " + port + "\n");
    });
    httpServer.on("error", (error: Error) => failStartup(error));
  }
}

async function entry(): Promise<void> {
  try {
    const parsed = parseMcpArgs(process.argv.slice(2));
    if (!parsed.ok) {
      process.stderr.write("ans-mcp: " + parsed.error + "\n" + MCP_USAGE);
      process.exitCode = 2;
      return;
    }
    const options = parsed.options;
    if (options.command === "status") {
      if (options.help) {
        process.stderr.write(MCP_USAGE);
        process.exitCode = 0;
        return;
      }
      // Read-only diagnostic: no process record, no DB write, no token mint.
      process.exitCode = await runMcpStatus({ env: process.env });
      return;
    }
    if (options.help) {
      process.stderr.write(MCP_USAGE);
      process.exitCode = 0;
      return;
    }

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

    await main(options.transport, options.port, options.daemon, options.portSpecified);
  } catch (e) {
    failStartup(e);
  }
}

void entry();
