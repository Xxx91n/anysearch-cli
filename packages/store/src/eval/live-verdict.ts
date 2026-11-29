import type { SearchOutcome } from "@anysearch-cli/retriever";

// 判一条 live 语料是不是「没测到」。
//
// 没测到 = 这一轮没有一个问过的源回来：全失败、全被时间掐断，或者引擎在发
// 请求前就因为没 key / 一个源都没启用抛了 "No providers registered"。abstain
// 题碰上臂被掐、池子不完整，也判不了「这个域里没有」，同样算没测到。
//
// 返回 null = 测到了（或者信封本身坏了），交给检索期望和契约断言判。

export interface LiveSearchJson {
  __error?: string;
  __noAnswer?: boolean;
  __timeoutMs?: number;
  providersQueried?: unknown;
  providersFailed?: string[];
  providersCancelled?: string[];
  providerErrorClasses?: Record<string, string>;
  outcome?: SearchOutcome;
}

export interface LiveRoundCounts {
  pass: number;
  fail: number;
  unmeasured: number;
}

export function unmeasuredReason(j: LiveSearchJson, abstain: boolean): string | null {
  if (j.__noAnswer === true) {
    const budget = typeof j.__timeoutMs === "number" ? j.__timeoutMs + " ms" : "its time budget";
    return "the CLI did not answer within " + budget;
  }
  if (j.__error !== undefined) {
    if (!/No providers registered/.test(j.__error)) return null;
    // 这句可能是没 key，也可能是所有源在构造阶段就坏了。把 stderr 第一行原样
    // 带出来（调用方已脱敏），别替读者下结论。
    return "no source available (" + firstLine(j.__error) + ")";
  }
  const asked = j.providersQueried;
  // 正常输出至少问过一个源，元素都是非空字符串；空数组或坏元素只可能是信封
  // 坏了，交给执行器的契约断言判红。
  if (
    !Array.isArray(asked) ||
    asked.length === 0 ||
    asked.some((p: unknown) => typeof p !== "string" || p === "")
  ) {
    return null;
  }
  const failed = j.providersFailed ?? [];
  const cancelled = j.providersCancelled ?? [];
  const down = new Set<string>([...failed, ...cancelled]);
  if (asked.some((p: string) => !down.has(p))) {
    return abstain && j.outcome === "cancelled"
      ? "pool cut short: an arm was cancelled by the deadline"
      : null;
  }
  const classes = j.providerErrorClasses ?? {};
  const detail = asked
    .map((p: string) => {
      const why = cancelled.includes(p) ? "cancelled" : "failed";
      const cls = typeof classes[p] === "string" ? "/" + classes[p] : "";
      return p + ":" + why + cls;
    })
    .join(", ");
  return "every queried source was unavailable (" + detail + ")";
}

export function roundInconclusive(c: LiveRoundCounts): boolean {
  const total = c.pass + c.fail + c.unmeasured;
  return total > 0 && c.unmeasured * 2 > total;
}

export function roundEmpty(c: LiveRoundCounts): boolean {
  return c.pass + c.fail + c.unmeasured === 0;
}

function firstLine(s: string): string {
  const line = s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  return line ?? s;
}
