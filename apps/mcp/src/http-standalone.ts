// 独立 HTTP MCP 服务（不带 --daemon）：保持当前 cwd、可选 ANS_MCP_KEY、匿名 /health，
// 默认空闲 30 分钟后退出（ANS_MCP_IDLE_MS 可改，0 禁用）。
import type { Server } from "node:http";
import type { Express } from "express";
import type { CompositionResult } from "@anysearch-cli/kernel";
import { createHttpApp } from "./http.js";
import { createHttpIdleControl, type HttpIdleExitHooks } from "./http-idle.js";
import { attachServerErrorHandler, closeHttpServer } from "./http-server.js";
import { mcpBuildStamp } from "./mcp-process.js";
import { writeStderr } from "./stderr.js";
import type { McpToolState } from "./tool-state.js";

export interface StartStandaloneHttpOptions {
  port: number;
  env?: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
  /** 监听后的服务器错误走和启动失败相同的退出路径。 */
  fatal?: (error: unknown) => void;
  /** 空闲退出钩子：先结束进程记录，最后退出进程。 */
  idleExit?: HttpIdleExitHooks;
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
  const buildStamp = mcpBuildStamp(opts.buildInfoFile);
  const idle = createHttpIdleControl({
    engine,
    env,
    warn,
    buildStamp,
    ...(opts.idleExit ? { idleExit: opts.idleExit } : {}),
  });
  const app = createHttpApp(engine, toolState, { activity: idle.activity, env });
  const { server, port } = await listenStandalone(app, opts.port);
  const disposeErrorHandler = attachServerErrorHandler(server, {
    ...(opts.fatal ? { fatal: opts.fatal } : {}),
    warn,
  });
  const closeServer = async (): Promise<void> => {
    try {
      await closeHttpServer(server);
    } finally {
      disposeErrorHandler();
    }
  };
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    idle.stop();
    await closeServer();
  };
  idle.start({ closeServer });
  return { port, server, close };
}
