/** 非 null、非数组的对象。CLI 内共用；packages/store 有自己的一份，跨包没硬并。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
