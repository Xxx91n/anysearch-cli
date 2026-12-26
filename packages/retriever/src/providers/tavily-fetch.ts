// Tavily 的读页臂：通过 @tavily/core 打 POST /extract。
//
// 一次递几个网址看 provider-facts 的 `fetchMaxUrlsPerCall`（为什么是 5 不写 20，理由
// 在那一格）。key 的规则跟搜索臂一致：显式 key 优先，否则 SDK 自己读 TAVILY_API_KEY，
// 再不行走匿名通道（匿名额度撞墙抛 TavilyKeylessLimitError，按回包里的 capType 区分
// hourly / daily / monthly 等上限，共享分类器读成 free-quota-exhausted）。
//
// 逐页失败就是这一页的事，除非错因是整家坏的那几类（配额、403）：那时工具会把
// 这家记下来，这一页和没读的网址一起交给下一家。SDK 抛错（配额、鉴权、keyless 上限、
// 连不上）同样是这家坏了；单次超时只记这批网址的页失败，不废掉整家。

import { tavily } from "@tavily/core";
import { classifyProviderError, providerErrorClassOf, providerErrorText } from "../contract";
import {
  FETCH_ARM_FAULT_CLASSES,
  FETCH_PAGE_MAX_CHARS,
  fetchIdentity,
  isCallDeadlineAbort,
  mapReading,
  oneLineFault,
  pageFault,
  type FetchEnvelope,
  type FetchPage,
  type FetchProvider,
  type FetchRequest,
} from "../fetch-contract";
import { PROVIDER_FACTS } from "./provider-facts";

/** 这个适配器只用 SDK 这一条调用；测试里会自己塞一个假对象进来。 */
export interface TavilyExtractClient {
  extract(
    urls: string[],
    options: { extractDepth: "basic"; format: "markdown"; timeout: number },
  ): Promise<{ results?: TavilyExtractResult[]; failedResults?: TavilyExtractFailedResult[] }>;
}

export interface TavilyExtractResult {
  url?: unknown;
  /** 不在官方 extract 响应 schema 里（SDK 类型有 `title: string | null`），能读到就带上。 */
  title?: unknown;
  rawContent?: unknown;
}

export interface TavilyExtractFailedResult {
  url?: unknown;
  error?: unknown;
}

/** 把这家的超时放在工具那道 20 秒墙里面，留出一点余量。 */
const EXTRACT_TIMEOUT_SECONDS = 15;

/** 判断 SDK 抛出来的是不是单纯客户端超时（排除鉴权/配额、Tavily 服务端报错和底层连不上）。 */
function isTimeoutThrow(error: unknown, text: string): boolean {
  const cls = providerErrorClassOf(error) ?? classifyProviderError(text);
  if (FETCH_ARM_FAULT_CLASSES.includes(cls)) return false;
  // 带 HTTP 状态码（axios 的 response.status、providerErrorText 拼出来的 status=<n>，
  // 或纯文本 408/504）说明是 Tavily 自己网关回了错误响应（目标站回 504 走 HTTP 200 的
  // failedResults，不会落进这里），交给抛错路径让这家本轮退场。
  const respStatus = (error as { response?: { status?: unknown } } | null)?.response?.status;
  if (
    typeof respStatus === "number"
    || /\bHTTP\s+\d{3}\b|\bstatus=\d{3}\b|\b(?:408|504)\s+(?:request|gateway)\s+timeout\b/i.test(text)
  ) {
    return false;
  }
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "TimeoutError") return true;
  return /\b(?:timed?\s*out|timeout)\b/i.test(text);
}

export class TavilyFetchProvider implements FetchProvider {
  readonly id = PROVIDER_FACTS.tavily.id;
  readonly maxUrlsPerCall = PROVIDER_FACTS.tavily.fetchMaxUrlsPerCall;

  constructor(private readonly client: TavilyExtractClient) { }

  async fetch(req: FetchRequest, signal: AbortSignal): Promise<FetchEnvelope> {
    signal.throwIfAborted();
    const maxCharacters = Math.min(FETCH_PAGE_MAX_CHARS, Math.max(1, req.maxCharacters));
    let response: { results?: TavilyExtractResult[]; failedResults?: TavilyExtractFailedResult[] };
    try {
      response = await this.client.extract(req.urls, {
        extractDepth: "basic",
        format: "markdown",
        timeout: EXTRACT_TIMEOUT_SECONDS,
      });
    } catch (error) {
      // 调用方自己取消：照旧往上抛。
      if (signal.aborted && !isCallDeadlineAbort(signal)) signal.throwIfAborted();
      const text = providerErrorText(error);
      // 只是超时（工具那道 20 秒墙，或 SDK 自己的 15 秒墙）：记成带 timedOut 的页失败，
      // 交给下一家补抓；单次超时不废掉整家，连撞两次才由工具退场。
      if (isCallDeadlineAbort(signal) || isTimeoutThrow(error, text)) {
        const message = oneLineFault(text, 200) || "请求超时";
        return {
          provider: this.id,
          pages: [],
          failures: req.urls.map((url) => ({
            url,
            errorClass: "transient" as const,
            message,
            retryable: true,
            timedOut: true,
          })),
        };
      }
      // 配额、鉴权、keyless 上限、服务端 5xx、连不上这些照旧往上抛，工具会把这家本轮摘掉。
      throw error;
    }
    // 工具那道墙响了就当这一批还是拿到了：结果已经付过钱，不能因为几毫秒的差把
    // 它们全扔了、让下一家重抓一遍。只有调用方自己取消才往上抛。
    if (signal.aborted && !isCallDeadlineAbort(signal)) signal.throwIfAborted();
    // `results` 和 `failedResults` 在 SDK 类型上都是可选的：全成功时可能没有
    // `failedResults`，全失败时可能只回 `failedResults`、不带 `results`。所以
    // `results` 缺了不算回包坏——前提是 `failedResults` 里真有失败原因；两样都
    // 没有才是真坏回包（一个空对象）。
    const rawFailed = response?.failedResults;
    const rawResults = response?.results;
    const failed = Array.isArray(rawFailed) ? rawFailed : [];
    const results = Array.isArray(rawResults) ? rawResults : [];
    if (!Array.isArray(rawResults) && failed.length === 0) {
      throw new Error("Tavily extract: malformed response (neither results nor failedResults)");
    }
    const pages: FetchPage[] = [];
    for (const result of results) {
      const url = typeof result?.url === "string" ? result.url.trim() : "";
      const text = typeof result?.rawContent === "string" ? result.rawContent : "";
      if (!url || !text.trim()) continue;
      // title 不在官方响应 schema 里（SDK 类型有 `title: string | null`），读到就用，读不到不报错。
      const title = typeof result?.title === "string" ? result.title.trim() : "";
      pages.push({
        url,
        ...(title ? { title } : {}),
        text: text.slice(0, maxCharacters),
      });
    }
    const failuresByIdentity = new Map<string, string>();
    for (const failure of failed) {
      const url = typeof failure?.url === "string" ? failure.url.trim() : "";
      if (!url) continue;
      failuresByIdentity.set(fetchIdentity(url), typeof failure?.error === "string" ? failure.error : "");
    }
    // 对回请求时写的那个 URL：入库按身份对，报给调用方的是它自己写的写法。
    // 失败原因也按同一个身份找，不然上游补一个尾斜杠时 404 会被读成「没正文」。
    const reading = mapReading(req.urls, pages, (url) =>
      pageFault(url, failuresByIdentity.get(fetchIdentity(url)) ?? ""));
    return { provider: this.id, pages: reading.pages, failures: reading.failures };
  }
}

/** 和搜索臂一样的工厂形状：显式给了 key 就用它，没给就交给 SDK 自己走环境变量或匿名通道。 */
export function createTavilyFetchProvider(apiKey?: string): FetchProvider {
  const key = apiKey?.trim();
  const client = tavily(key ? { apiKey: key } : {});
  return new TavilyFetchProvider({
    extract: (urls, options) => client.extract(urls, options),
  });
}
