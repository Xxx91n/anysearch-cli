// 入口错误文案和 stderr 写入。
// 不引 stderr.ts：那个模块依赖 @anysearch-cli/retriever，入口快路径和 bridge 边界不能加载它。

export function entryErrorText(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return "[unprintable error]";
  }
}

/** 写 stderr，写完（或 stderr 断开）再回调，避免紧跟 process.exit 截断报错。 */
export function writeEntryStderr(text: string, done?: () => void): void {
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    process.stderr.off("error", finish);
    done?.();
  };
  process.stderr.once("error", finish);
  try {
    process.stderr.write(text, () => { finish(); });
  } catch {
    finish();
  }
}
