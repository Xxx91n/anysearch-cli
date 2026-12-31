// 独立 HTTP MCP 服务（不带 --daemon）：保持当前 cwd、可选 ANS_MCP_KEY、匿名 /health，
// 默认空闲 30 分钟后退出（ANS_MCP_IDLE_MS 可改，0 禁用）。
import type { Server } from "node:http";
import type { Express } from "express";
import type { CompositionResult } from "@anysearch-cli/kernel";
import { buildId } from "@anysearch-cli/store";
import { createHttpApp } from "./http.js";
import { createHttpIdleControl } from "./http-idle.js";
import { closeHttpServer } from "./http-server.js";
import { mcpBuildInfo, mcpBuildInfoFile } from "./mcp-process.js";
import { redactDiagnostic, writeStderr } from "./stderr.js";
import type { McpToolState } from "./tool-state.js";

export interface StartStandaloneHttpOptions {
  port: number;
  env?: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
  /** 监听后的服务器错误走和启动失败相同的退出路径。 */
  fatal?: (error: unknown) => void;
  /** 空闲退出钩子：先结束进程记录，最后退出进程。 */
  idleExit?: {
    endProcessRecord(): void;
    exit(code: number): void;
  };
  /** 覆盖 build-info.json 路径；默认读本进程同目录下那份。 */
  buildInfoFile?: string;
}

export interface StandaloneHttpHandle {
  port: number;
  server: Server;
  close(): Promise<void>;
}

function listenStandalone(app: Express, port: number): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const server = app.listen(port, "127.0.0.1");
    const onError = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    server.once("error", onError);
    server.once("listening", () => {
      if (settled) return;
      settled = true;
      server.off("error", onError);
      const address = server.address();
      const actual = typeof address === "object" && address ? address.port : port;
      resolve({ server, port: actual });
    });
  });
}

export async function startStandaloneHttp(
  engine: CompositionResult,
  toolState: McpToolState,
  opts: StartStandaloneHttpOptions,
): Promise<StandaloneHttpHandle> {
  const env = opts.env ?? process.env;
  const warn = opts.warn ?? ((message: string) => {
    writeStderr("[warn] " + message);
  });
  const buildInfoFile = opts.buildInfoFile ?? mcpBuildInfoFile();
  const buildInfo = mcpBuildInfo(buildInfoFile);
  const buildLabel = buildInfo ? buildId(buildInfo) : null;
  const idle = createHttpIdleControl({ engine, env, warn, executingBuildId: buildLabel, buildInfoFile });
  const idleExit = {
    endProcessRecord: opts.idleExit?.endProcessRecord ?? (() => { /* no process record wired */ }),
    exit: opts.idleExit?.exit ?? ((code: number) => process.exit(code)),
  };
  const app = createHttpApp(engine, toolState, undefined, idle.activity);
  const { server, port } = await listenStandalone(app, opts.port);
  server.on("error", (error) => {
    if (opts.fatal) opts.fatal(error);
    else warn("HTTP server error: " + redactDiagnostic(error));
  });
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    idle.stop();
    await closeHttpServer(server);
  };
  idle.start({
    closeServer: () => closeHttpServer(server),
    endProcessRecord: () => idleExit.endProcessRecord(),
    exit: () => idleExit.exit(0),
  });
  return { port, server, close };
}
