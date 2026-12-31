// 入口错误文案和 stderr 写入。
// 不引 stderr.ts：那个模块依赖 @anysearch-cli/retriever，入口快路径和 bridge 边界不能加载它。

export function entryErrorText(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return "[unprintable error]";
  }
}

/** 写 stderr，写完、断开或超时后 resolve，避免紧跟 process.exit 截断报错或挂死。 */
export function writeEntryStderr(text: string): Promise<void> {
  return new Promise((resolve) => {
    let finished = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      process.stderr.off("error", finish);
      resolve();
    };
    timer = setTimeout(finish, 1000);
    process.stderr.once("error", finish);
    try {
      process.stderr.write(text, () => { finish(); });
    } catch {
      finish();
    }
  });
}
