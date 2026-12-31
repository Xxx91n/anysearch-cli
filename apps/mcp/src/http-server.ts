// 关闭 HTTP 监听并收掉空闲连接；空闲退出和共享 daemon 的 close() 共用。
import type { Server } from "node:http";

export async function closeHttpServer(server: Server | undefined): Promise<void> {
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
}
