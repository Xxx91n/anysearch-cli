// 入口错误文案：Error 取 message，其余直接转字符串；转不了给固定兜底。
export function entryErrorText(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return "[unprintable error]";
  }
}
