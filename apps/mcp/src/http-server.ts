// 关闭 HTTP 监听并收掉空闲连接；空闲退出和共享 daemon 的 close() 共用。
import type { Server } from "node:http";
import { redactDiagnostic } from "./stderr.js";

export interface HttpServerErrorHandlers {
  /** Post-listen server errors take the same startup-failure exit path. */
  fatal?: (error: unknown) => void;
  warn(message: string): void;
}

export function attachServerErrorHandler(server: Server, handlers: HttpServerErrorHandlers): () => void {
  const onError = (error: unknown): void => {
    if (handlers.fatal) handlers.fatal(error);
    else handlers.warn("HTTP server error: " + redactDiagnostic(error));
  };
  server.on("error", onError);
  return () => { server.off("error", onError); };
}

export async function closeHttpServer(
  server: Server | undefined,
  disposeErrorHandler?: () => void,
): Promise<void> {
  try {
    if (!server || !server.listening) return;
    const closed = new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    try { server.closeIdleConnections?.(); } catch { /* 旧版 Node 没有这个方法 */ }
    // 1 秒后还有残留连接就强制断开，免得 close() 一直不回调。
    const force = setTimeout(() => {
      try { server.closeAllConnections?.(); } catch { /* 旧版 Node 没有这个方法 */ }
    }, 1000);
    try {
      await closed;
    } finally {
      clearTimeout(force);
    }
  } finally {
    disposeErrorHandler?.();
  }
}
