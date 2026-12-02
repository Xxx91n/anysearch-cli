/** 非 null、非数组的对象。CLI 里多处要判 JSON 形状，别各写一份。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
