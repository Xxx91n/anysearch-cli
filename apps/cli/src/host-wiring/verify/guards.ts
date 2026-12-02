/** 协议回包/信封的通用判断：是对象，但不是数组。字段仍要各自校验类型。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
