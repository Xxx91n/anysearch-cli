#!/usr/bin/env node
// anysearch MCP server entry.
// ans mcp 在同进程路由到这里；先解析参数、处理快路径，再按模式加载对应模块。
import { MCP_USAGE, parseMcpArgs, type McpOptions, type McpServeOptions } from "./cli-args.js";
import { entryErrorText, writeEntryStderr } from "./entry-error.js";
import { loadRequired } from "./loader.js";
import { PKG_VERSION } from "./version.js";

async function entry(): Promise<void> {
  let options: McpOptions | undefined;
  try {
    const parsed = parseMcpArgs(process.argv.slice(2));
    if (!parsed.ok) {
      writeEntryStderr("ans-mcp: " + parsed.error + "\n" + MCP_USAGE);
      process.exitCode = 2;
      return;
    }
    options = parsed.options;
    if (options.command === "status") {
      if (options.help) {
        writeEntryStderr(MCP_USAGE);
        process.exitCode = 0;
        return;
      }
      const runMcpStatus = await loadRequired<(input: { env: NodeJS.ProcessEnv }) => Promise<number>>(
        "status.js",
        () => import("./status.js"),
        "runMcpStatus",
      );
      process.exitCode = await runMcpStatus({ env: process.env });
      return;
    }
    if (options.version) {
      process.stdout.write(PKG_VERSION + "\n");
      process.exitCode = 0;
      return;
    }
    if (options.help) {
      writeEntryStderr(MCP_USAGE);
      process.exitCode = 0;
      return;
    }
    if (options.bridge) {
      const runBridge = await loadRequired<() => Promise<void>>(
        "bridge/index.js",
        () => import("./bridge/index.js"),
        "runBridge",
      );
      await runBridge();
      return;
    }
    if (options.transport === "http") {
      const runHttp = await loadRequired<(opts: McpServeOptions) => Promise<void>>(
        "entry-http.js",
        () => import("./entry-http.js"),
        "runHttp",
      );
      await runHttp(options);
      return;
    }
    const runServer = await loadRequired<(opts: McpServeOptions) => Promise<void>>(
      "entry-server.js",
      () => import("./entry-server.js"),
      "runServer",
    );
    await runServer(options);
  } catch (error) {
    const lines = ["anysearch MCP server error: " + entryErrorText(error) + "\n"];
    if (options?.command === "serve" && !options.bridge) {
      let exitOnStartupFailure: ((getRecord: () => undefined, error: unknown) => Promise<never>) | undefined;
      try {
        ({ exitOnStartupFailure } = await import("./exit-drain.js"));
      } catch (drainError) {
        // exit-drain 自己加载失败时的兜底：排空也没跑成，一并报出来。
        lines.push("anysearch MCP server error: drain failed: " + entryErrorText(drainError) + "\n");
      }
      if (exitOnStartupFailure) {
        await exitOnStartupFailure(() => undefined, error);
      }
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    writeEntryStderr(lines.join(""), resolve);
    await promise;
    process.exit(1);
  }
}

void entry();
