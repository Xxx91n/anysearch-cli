const MAX_TIMEOUT_MS = 2_147_483_647;

// Design: HTTP MCP 默认 30 分钟空闲退出 — Phase 2c 在桥和 dsh 都能重拉/重连后统一开启，
// 避免默认 0 让空闲进程长期占着内存；显式 ANS_MCP_IDLE_MS（含 0）优先，stdio 不启用。
/** HTTP MCP 服务默认空闲 30 分钟后退出；stdio 不启用。 */
export const DEFAULT_MCP_IDLE_MS = 1_800_000;

/** 解析 ANS_MCP_IDLE_MS：0 禁用，空串按未设置，其余必须是 setTimeout 上限内的整数，非法值回落 defaultMs 并提示。 */
export function parseIdleMs(
  raw: string | undefined,
  defaultMs: number,
  write: (line: string) => void,
): number {
  if (raw === undefined || raw.trim() === "") return defaultMs;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_TIMEOUT_MS) {
    write("ANS_MCP_IDLE_MS=" + raw + " is not a non-negative integer; using " + defaultMs + "ms");
    return defaultMs;
  }
  return parsed;
}
