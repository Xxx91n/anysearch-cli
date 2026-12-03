/** 转义正则元字符，供动态拼接 RegExp 的模块共用（零外部依赖）。 */
export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
