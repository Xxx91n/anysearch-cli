// 入口错误文案和 stderr 写入。
// 不引 stderr.ts：那个模块依赖 @anysearch-cli/retriever，入口快路径和 bridge 边界不能加载它。

export function entryErrorText(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return "[unprintable error]";
  }
}

export interface EntryStderrSink {
  once(event: "error", listener: () => void): unknown;
  off(event: "error", listener: () => void): unknown;
  write(chunk: string, callback?: (error?: Error | null) => void): unknown;
}

/** 写 stderr，写完、断开或超时后 resolve，避免紧跟 process.exit 截断报错或挂死。 */
export function writeEntryStderr(
  text: string,
  sink: EntryStderrSink = process.stderr,
  timeoutMs = 1000,
): Promise<void> {
  return new Promise((resolve) => {
    let finished = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      sink.off("error", finish);
      resolve();
    };
    timer = setTimeout(finish, timeoutMs);
    timer.unref();
    sink.once("error", finish);
    try {
      sink.write(text, () => { finish(); });
    } catch {
      finish();
    }
  });
}
