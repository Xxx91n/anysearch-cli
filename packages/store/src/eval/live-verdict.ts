// 判一条 live 语料是不是「没测到」（#664）。
//
// 没测到 = 这一轮没有一个问过的源回来：全失败、全被时间掐断，或者引擎在发
// 请求前就因为没 key / 一个源都没启用抛了 "No providers registered"。abstain
// 题碰上臂被掐、池子不完整，也判不了「这个域里没有」，同样算没测到。
//
// 返回 null = 测到了，交给检索期望判；返回原因 = UNMEASURED。
// providersQueried 整个缺失不算没测到：那是 --json 契约破了，执行器另有断言判红。

export interface LiveSearchJson {
  __error?: string;
  providersQueried?: unknown;
  providersFailed?: string[];
  providersCancelled?: string[];
  providerErrorClasses?: Record<string, string>;
  outcome?: string;
}

export interface LiveRoundCounts {
  pass: number;
  fail: number;
  unmeasured: number;
}

export function unmeasuredReason(j: LiveSearchJson, abstain: boolean): string | null {
  if (j.__error !== undefined) {
    if (!/No providers registered/.test(j.__error)) return null;
    // 这句可能是没 key，也可能是所有源在构造阶段就坏了。把 stderr 第一行原样
    // 带出来（调用方已脱敏），别替读者下结论。
    return "no source available (" + firstLine(j.__error) + ")";
  }
  const asked = j.providersQueried;
  if (!Array.isArray(asked)) return null;
  const failed = j.providersFailed ?? [];
  const cancelled = j.providersCancelled ?? [];
  const down = new Set<string>([...failed, ...cancelled]);
  if (asked.some((p: string) => !down.has(p))) {
    return abstain && j.outcome === "cancelled"
      ? "pool cut short: an arm was cancelled by the deadline"
      : null;
  }
  const classes = j.providerErrorClasses ?? {};
  const detail = asked.length
    ? asked
        .map((p: string) => {
          const why = cancelled.includes(p) ? "cancelled" : "failed";
          const cls = typeof classes[p] === "string" ? "/" + classes[p] : "";
          return p + ":" + why + cls;
        })
        .join(", ")
    : "no source was queried";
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