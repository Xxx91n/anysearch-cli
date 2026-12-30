// 入口错误文案：Error 取 message，其余直接转字符串。
export function entryErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
