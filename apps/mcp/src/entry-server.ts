// stdio MCP server entry.
// Loaded dynamically from index.ts only for stdio mode.
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { buildServer } from "./server.js";
import { createMcpToolState } from "./tool-state.js";
import { ansDurableDbPath } from "@anysearch-cli/store";
import { registerMcpProcess, type McpProcessRecord } from "./mcp-process.js";
import { exitOnStartupFailure, registerMcpExitDrain } from "./exit-drain.js";
import type { McpServeOptions } from "./cli-args.js";

let processRecord: McpProcessRecord | undefined;

async function main(_options: McpServeOptions) {
  // stdio 不读启动参数；和 HTTP 入口共用入参。
  // 进程记录让升级看到常驻服务跑的是哪个 build；登记失败只警告。
  processRecord = registerMcpProcess(ansDurableDbPath(), (message) => {
    process.stderr.write("[warn] " + message + "\n");
  });
  const toolState = createMcpToolState();
  const server = buildServer(undefined, toolState);
  const t = new StdioServerTransport();
  await server.connect(t);
  process.stderr.write("anysearch MCP server: stdio transport ready\n");
}

/** Start the stdio MCP server for an already-parsed mode. */
export async function runServer(options: McpServeOptions): Promise<void> {
  try {
    registerMcpExitDrain(() => processRecord);
    await main(options);
  } catch (e) {
    exitOnStartupFailure(() => processRecord, e);
  }
}
