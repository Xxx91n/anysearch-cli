#!/usr/bin/env node
// anysearch MCP server entry.
// dual transport — stdio + Streamable HTTP, factory pattern.
// independent package, CLI forwards via ans mcp subcommand.
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { buildServer, createDefaultEngine } from "./server.js";
import { createHttpApp } from "./http.js";
import { createMcpToolState } from "./tool-state.js";
import { markHttpTransport } from "./transport-mode.js";
import { ansDurableDbPath, ensureAnsLayoutOrExit, resolveConfigHome } from "@anysearch-cli/store";
import { registerMcpProcess, type McpProcessRecord } from "./mcp-process.js";
import { registerExitDrain } from "./exit-drain.js";

// The /health version banner moved with the HTTP wiring into http.ts (#112),
// so this entry no longer needs the __PACKAGE_VERSION__ substitution.

const argv = process.argv.slice(2);

// Parse --transport stdio|http and --port <n>
let transport: "stdio" | "http" = "stdio";
let port = 3001;

for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--transport" && argv[i + 1]) {
    transport = argv[i + 1] === "http" ? "http" : "stdio";
    i++;
  } else if (argv[i] === "--port" && argv[i + 1]) {
    port = parseInt(argv[i + 1], 10) || 3001;
    i++;
  } else if (argv[i] === "--help" || argv[i] === "-h") {
    process.stderr.write("Usage: ans-mcp [options]\n\nOptions:\n  --transport stdio|http  Transport mode (default: stdio)\n  --port <n>             HTTP port (default: 3001)\n");
    process.exit(0);
  }
}

/** This process's record in the task registry; registered in main(), closed on exit. */
let processRecord: McpProcessRecord | undefined;

async function main() {
  // Move the old directories into ~/.ans before the first read. An HTTP server
  // serves several workspaces and its startup directory is nobody's project
  // (see transport-mode.ts), so it passes the user root and the project pass
  // skips itself.
  ensureAnsLayoutOrExit("ans-mcp", process.env, transport === "http" ? resolveConfigHome() : process.cwd());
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
    const app = createHttpApp(engine, toolState);

    // SECURITY: localhost-only binding — no remote access (CWE-306).
    app.listen(port, "127.0.0.1", () => {
      process.stderr.write("anysearch MCP server: HTTP transport on port " + port + "\n");
    });
  }
}

// 两个退出路径（信号与正常退出）都先写结束、再排空 SQLite 句柄；信号路径随后
// 把信号重新发给自己，退出码和以前一样。顺序与原因见 exit-drain.ts。
registerExitDrain({
  getRecord: () => processRecord,
  reRaise: (signal) => {
    try {
      process.kill(process.pid, signal);
    } catch {
      // Windows 上 SIGHUP 之类 re-raise 会抛 ENOSYS（没有这个默认行为）。结束已经
      // 写下了，就按正常退出收场，别把一个干净结束变成失败退出。
      process.exit(0);
    }
  },
});

main().catch((e) => {
  processRecord?.end();
  process.stderr.write("anysearch MCP server error: " + (e instanceof Error ? e.message : String(e)) + "\n");
  process.exit(1);
});
