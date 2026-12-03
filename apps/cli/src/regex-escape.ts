/**
 * 转义正则元字符，供 `new RegExp(...)` 动态拼串共用（零外部依赖）。
 * 不用于 `/.../` 字面量或 `[...]` 字符类内部，因此不转义 `/` 和 `-`。
 */
export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
