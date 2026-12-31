// HTTP MCP server entry (standalone + shared daemon).
// Loaded dynamically from index.ts only for HTTP mode.
import { createDefaultEngine } from "./server.js";
import { enterDaemonNeutralCwd, startDaemon } from "./daemon.js";
import { anchorDaemonPathEnv } from "./daemon-env.js";
import { createMcpToolState } from "./tool-state.js";
import { markHttpTransport } from "./transport-mode.js";
import { ansDurableDbPath } from "@anysearch-cli/store";
import { registerMcpProcess, type McpProcessRecord } from "./mcp-process.js";
import { exitOnStartupFailure, runMcpEntry } from "./exit-drain.js";
import { startStandaloneHttp } from "./http-standalone.js";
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
  let exiting = false;
  const exitOnce = (error: unknown): void => {
    if (exiting) return;
    exiting = true;
    const record = processRecord;
    processRecord = undefined;
    void exitOnStartupFailure(() => record, error);
  };
  const idleExit = {
    endProcessRecord: () => {
      const record = processRecord;
      processRecord = undefined;
      record?.end();
    },
    exit: () => { process.exit(0); },
  };
  if (daemon) {
    // 共享 daemon 固定服务当前 Active Domain，负责发现文件、鉴权、Host/Origin、1 MiB 请求上限和 /health。
    const handle = await startDaemon(engine, toolState, {
      port,
      portSpecified,
      fatal: exitOnce,
      idleExit,
    });
    process.stderr.write(
      "anysearch MCP server: HTTP daemon on port " + handle.port +
      " (domain " + handle.entry.domain + ")\n",
    );
    return;
  }
  // 独立 HTTP 保持当前 cwd，没有发现文件、单例锁和 daemon 鉴权，默认同样 30 分钟空闲退出。
  const handle = await startStandaloneHttp(engine, toolState, {
    port,
    fatal: exitOnce,
    idleExit,
  });
  process.stderr.write("anysearch MCP server: HTTP transport on port " + handle.port + "\n");
}

export function runHttp(options: McpServeOptions): Promise<void> {
  return runMcpEntry(() => processRecord, () => main(options));
}
