// 解析 ANS_MCP_IDLE_MS 的纯函数，daemon 和桥共用；只依赖内置类型。
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * 解析 `ANS_MCP_IDLE_MS`：0 禁用，空串按未设置，其它值必须是 setTimeout 上限内的整数。
 * 非法值回落到 `defaultMs` 并提示一次。
 *
 * 不复用 parseDrainMs：它把 0 当非法值回落到 10000ms。限制在 setTimeout 范围内、
 * 而且要求整数，是为了避免超大数值或小数被截断后变成 1ms 立刻触发。
 */
export function parseIdleMs(
  raw: string | undefined,
  defaultMs: number,
  write: (line: string) => void,
): number {
  if (raw === undefined || raw.trim() === "") return defaultMs;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_TIMEOUT_MS) {
    write("anysearch MCP server: ANS_MCP_IDLE_MS=" + raw + " is not a non-negative integer; using " + defaultMs + "ms");
    return defaultMs;
  }
  return parsed;
}
