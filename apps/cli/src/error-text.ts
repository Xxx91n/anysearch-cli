/** 把 unknown 错误变成一句人话；别再各写一份。 */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
