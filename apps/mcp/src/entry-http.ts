// HTTP MCP server entry (standalone + shared daemon).
// Loaded dynamically from index.ts only for HTTP mode.
import { createDefaultEngine } from "./server.js";
import { createHttpApp } from "./http.js";
import { enterDaemonNeutralCwd, startDaemon } from "./daemon.js";
import { anchorDaemonPathEnv } from "./daemon-env.js";
import { createMcpToolState } from "./tool-state.js";
import { markHttpTransport } from "./transport-mode.js";
import { ansDurableDbPath } from "@anysearch-cli/store";
import { registerMcpProcess, type McpProcessRecord } from "./mcp-process.js";
import { exitOnStartupFailure, registerMcpExitDrain } from "./exit-drain.js";
import type { McpServeOptions } from "./cli-args.js";

let processRecord: McpProcessRecord | undefined;

async function main(options: McpServeOptions) {
  const { port, daemon, portSpecified } = options;
  // 先把相对路径 env 锚到启动目录，再切到中性 cwd，数据库和进程记录才不会分到两个目录。
  if (daemon) {
    anchorDaemonPathEnv(process.env);
    enterDaemonNeutralCwd();
  }
  // 进程记录让升级看到常驻服务跑的是哪个 build；登记失败只警告。
  processRecord = registerMcpProcess(ansDurableDbPath(), (message) => {
    process.stderr.write("[warn] " + message + "\n");
  });
  const toolState = createMcpToolState();
  // HTTP 每请求无状态，engine 启动时建一次共享，避免每请求开 SQLite 连接。
  markHttpTransport();
  const engine = createDefaultEngine();
  if (daemon) {
    // 共享 daemon 固定服务当前 Active Domain，负责发现文件、鉴权、Host/Origin、1 MiB 请求上限和 /health。
    const handle = await startDaemon(engine, toolState, {
      port,
      portSpecified,
      fatal: (error) => exitOnStartupFailure(() => processRecord, error),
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

  // 只绑 localhost。
  const httpServer = app.listen(port, "127.0.0.1", () => {
    process.stderr.write("anysearch MCP server: HTTP transport on port " + port + "\n");
  });
  httpServer.on("error", (error: Error) => exitOnStartupFailure(() => processRecord, error));
}

/** Start the HTTP server for an already-parsed mode. */
export async function runHttp(options: McpServeOptions): Promise<void> {
  try {
    registerMcpExitDrain(() => processRecord);
    await main(options);
  } catch (e) {
    exitOnStartupFailure(() => processRecord, e);
  }
}
