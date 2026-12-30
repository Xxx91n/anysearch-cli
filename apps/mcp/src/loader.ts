// 必需模块的动态 import 装载器，供 MCP 入口按模式取模块。
//
// Design: 调用点都写静态字面量 specifier — 同一 specifier 同时只跑一个 in-flight
// promise，成功结果缓存，失败的 promise 不缓存（下一次调用重新加载），加载后校验
// 期望的导出是函数；缺导出时给清楚的报错，而不是在调用处抛 TypeError。
const resolved = new Map<string, unknown>();
const inFlight = new Map<string, Promise<unknown>>();

export function loadRequired<T>(
  specifier: string,
  load: () => Promise<unknown>,
  exportName: string,
): Promise<T> {
  const cached = resolved.get(specifier);
  if (cached !== undefined) return Promise.resolve(cached as T);
  const pendingLoad = inFlight.get(specifier);
  if (pendingLoad) return pendingLoad as Promise<T>;

  const pending = load().then(
    (module) => {
      inFlight.delete(specifier);
      const value = (module as Record<string, unknown> | null | undefined)?.[exportName];
      if (typeof value !== "function") {
        throw new Error("MCP entry: " + specifier + " does not export " + exportName + "()");
      }
      resolved.set(specifier, value);
      return value;
    },
    (error: unknown) => {
      inFlight.delete(specifier);
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error("failed to load " + specifier + ": " + reason, { cause: error });
    },
  );
  inFlight.set(specifier, pending);
  return pending as Promise<T>;
}
