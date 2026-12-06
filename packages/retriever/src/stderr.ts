// 往 stderr 打诊断提示的安全封装，retriever 和 kernel 共用。
//
// stderr 关掉或断掉（比如 MCP 父进程把管道关了）时，写失败会异步发 'error' 事件，
// 没人接就会变成未捕获异常把进程带崩。这里同时防三件事：
// 1. 流已经毁掉/结束/出错就直接早退，不再写也不再挂监听；
// 2. 同一个流上同一时间只挂一个 once('error') 兜底，避免连续写失败攒出 MaxListenersExceededWarning；
// 3. 宿主没有 process 或 process.stderr 时直接不写——调用点常在 catch 里，抛出去会盖掉原来的错。

export interface DiagnosticWritable {
  readonly destroyed?: boolean;
  readonly writableEnded?: boolean;
  readonly errored?: Error | null;
  once(event: "error", listener: () => void): unknown;
  off(event: "error", listener: () => void): unknown;
  write(chunk: string, cb?: (error?: Error | null) => void): unknown;
}

const activeSwallows = new WeakMap<DiagnosticWritable, { fn: () => void; pending: number }>();

export function writeStderrDiagnostic(message: string, stream?: DiagnosticWritable): void {
  // 默认流在这里取，不放参数表：参数表里的默认值同样在调用那一刻求值，
  // 没有 process 的宿主会从调用点直接抛，正好是调用点想兜住的那种失败。
  const target = stream ?? (typeof process === "undefined" ? undefined : process.stderr);
  if (!target) return;
  if (target.destroyed || target.writableEnded || target.errored) return;
  let entry = activeSwallows.get(target);
  if (!entry) {
    const fn = () => {
      activeSwallows.delete(target);
    };
    entry = { fn, pending: 0 };
    activeSwallows.set(target, entry);
    target.once("error", fn);
  }
  const current = entry;
  current.pending++;
  const release = (keepForAsyncError: boolean) => {
    current.pending = Math.max(0, current.pending - 1);
    if (current.pending === 0 && !keepForAsyncError && activeSwallows.get(target) === current) {
      activeSwallows.delete(target);
      target.off("error", current.fn);
    }
  };
  try {
    // 异步写失败时，Node 会先调回调再发 'error' 事件；只在全成功且无在途写时摘掉监听，
    // 失败时留着这个唯一的 once 监听接住随后发出来的 'error'。
    target.write(message, (error) => {
      release(Boolean(error));
    });
  } catch {
    release(false);
  }
}
