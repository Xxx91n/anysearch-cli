const MAX_TIMEOUT_MS = 2_147_483_647;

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
