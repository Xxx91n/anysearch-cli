# exa 档案夹

Exa 的说明。信息源 id 是 `exa`，有 key 时的 REST 适配器在
[`packages/retriever/src/providers/exa.ts`](../../packages/retriever/src/providers/exa.ts)。没配 key 时，
传输层在 [`exa-free-arm.ts`](../../packages/retriever/src/providers/exa-free-arm.ts)，搜索结果解析在
[`exa-mcp.ts`](../../packages/retriever/src/providers/exa-mcp.ts)，读页解析在
[`exa-fetch.ts`](../../packages/retriever/src/providers/exa-fetch.ts)。走哪一条由 `createExaProvider(apiKey?)` 一个工厂决定。这个夹子**暂时只有说明，没有手工探针**——理由写在
「## 探针」。

## 端点

- **有 key**：`https://api.exa.ai`，是 `exa-js` 构造函数的默认 baseURL。适配器写的是 `new Exa(apiKey)`，
  key 由工厂递进来；**没有**环境变量开关（#421 查实，三家只有 anysearch 有）。
- **没 key**：`https://mcp.exa.ai/mcp`，Exa 自己的 MCP 端点，按免费额度跑。地址写死在
  `PROVIDER_FACTS.exa.freeArm`，同样**没有**环境变量开关，也不吃凭据。
- 分岔只看工厂拿到的那一个值：trim 后非空走 REST，空串、纯空格、没传都走免费额度。工厂不自己读
  `EXA_API_KEY`——读了的话「没传」算不算有 key 就得看现场，装配和诊断会各说各话（#449）。

## 认证

- `EXA_API_KEY`。有 key 时适配器收下产品装配递进来的那把（环境变量优先，其次
  `~/.ans/credentials.json`）；`ans doctor` 的构造器表也走 `createExaProvider`，两处不再各写一份判断。
- 没 key 时免费额度臂一个凭据都不发：没有 `x-api-key`、没有 `Authorization`、URL 上也没有
  `?exaApiKey=`。它同样不读环境变量，只认工厂给的「没有 key」。
- 只有直接 `new ExaProvider("")` 才走另一条路：空 key 交给 `exa-js`，由 SDK 自己去读环境变量，读不到
  就当场抛。产品不会走到这里——工厂把空 key 拦下来换成免费额度臂了。
- 坏 key 不退免费额度（#448）：key 里带内部换行（工厂只 trim 两头，去不掉中间的）构造函数当场抛，记进
  `providerBuildErrors`；key 格式没问题、服务端不认（401）的，搜索时报 `permanent-auth`。两种都不会悄悄降级
  成免费额度。
- 这个夹子没有手工探针，所以「环境变量优先、再读 `~/.ans/credentials.json`」这套解析在 exa 上**没有在探针
  这一面实测过**——#506 把三条手工探针都接到了 `resolveSearchCredentials` 上，但 exa 没有探针；
  `ans doctor --live` 会验 Exa 的 key（没配 key 时它跳过这一家），那是免费面检查，不等于原文/适配器归因面，
  见「## 探针」。

## 协议版本

**有 key：REST/JSON**，走 `exa-js`（>= 2.26.0），没有 MCP 协议版本协商。适配器的 mode 映射：

| 本仓 mode | Exa `type` | 备注 |
|---|---|---|
| `fast` | `fast` | |
| `index` | `auto` | |
| `deep` | `deep` | |
| `answer` | `auto` + `answer()` | 用 SDK 的 answer 通道，不是 search |

`searchAndContents` 在 2.26 已废弃，适配器用的是 `search(query, { contents: { text: { maxCharacters: 500 } } })`。

**没 key：MCP/JSON-RPC，但不握手**。一次 `POST` 到 `https://mcp.exa.ai/mcp`，不发 `initialize`、不发
`MCP-Protocol-Version`、不带会话 id——这个端点是**无状态**的，直接 `tools/call` 就回 200（#447 实测；
`GET` / `DELETE` 回 405，我们不用）。两条容易踩的：

- `Accept` 要同时带 `application/json` 和 `text/event-stream`，少了 SSE 上游回 406。
- 只发一条 `tools/call`，工具名 `web_search_exa`，参数只有 `query` 和 `numResults`（取 `maxResults ?? 10`）。
  这个工具还认一个 `objective`：线上 schema 标了 required，但服务端不强制，不传照样能搜；传了会校验
  1..4096 个字符（空串或超长回 `isError`）。本仓没有调用方能给出有意义的 `objective`，适配器不发
  （2026-12-25，<https://exa.ai/docs/get-started/exa-mcp>）。

免费额度臂声明的模式是 `fast` / `index` / `deep`，**没有 `answer`**：端点没有深度参数，三档打出去是同一条
请求，`mode` 只改 REST 臂的 `type`。两个能力位也都是否。搜索这一面只用 `web_search_exa`；读页是另一条
适配器（[`exa-fetch.ts`](../../packages/retriever/src/providers/exa-fetch.ts)，#608），不走
`SearchProvider`。

## 搜索只借 search；读页单独走 fetch（#530 / #608 的裁决）

搜索适配器只用 `web_search_exa`。`web_search_advanced_exa` 仍然**故意不接**：

- **`web_search_advanced_exa`**：要用 `?tools=` 在 URL 上点名才出现，而且回包是一段 JSON
  （`{requestId, resolvedSearchType, results, searchTime}`）而不是文本块——现有 `parseSearchText`
  在它上面会解析出 0 条**且不报错**。2026-12-25 线上 `tools/list` 有 20 个参数：`query`（required）/
  `objective` / `numResults` / `type` / `includeDomains` / `excludeDomains` / `startPublishedDate` /
  `endPublishedDate` / `userLocation` / `moderation` / `textMaxCharacters` / `enableSummary` /
  `summaryQuery` / `enableHighlights` / `highlightsMaxCharacters` / `highlightsQuery` / `maxAgeHours` /
  `livecrawlTimeout` / `snapshotAsOf` / `decisions`。`category` 已不在 schema 里，传了仍能用但回包
  顶层多一条弃用通知 `notices`；旧参数 `startCrawlDate` / `endCrawlDate` / `includeText` /
  `excludeText` / `additionalQueries` / `contextMaxCharacters` / `highlightsNumSentences` /
  `highlightsPerUrl` / `subpages` / `subpageTarget` 也不在线上 schema。`?tools=` 是显式列表：写了就
  替换默认两个工具（只点名 `web_search_advanced_exa` 时 `tools/list` 只回它）；未知工具名被过滤后
  回退默认两个；`?tools=agent_tools` 不带 key 回 401（2026-12-25，
  <https://exa.ai/docs/get-started/exa-mcp>）。裁决是押后：换来的是「窄白名单下少浪费几个结果位」，
  不是正确性，因为 kernel 的事后过滤本来就是权威。

`web_fetch_exa` 不再是「押后」：内部 agent 的 `fetch` 工具（`ans chat` / `ans_chat`）在没配 key 时
就用它读整页。入参 `{urls, maxCharacters, offset}`，required 只有 `urls`；`maxCharacters` 线上默认
20000，单次调用总回包约 40,000 bytes、按 URL 均分，`offset` 是字符偏移、续读算一次新请求（本仓不接
`offset`，继续请求 100,000，实际最多拿到约 40,000 bytes）。回包是 markdown：`# 标题` 加一行 `URL:`，
可选 `Published:` / `Author:` 行，空行后是正文，跟搜索那套 `Title:` / `Highlights:` 字段块不是一个
形状，所以解析留在 `exa-fetch.ts`，不塞进搜索适配器。页面超出时末尾有续读 note
`[Showing characters … Call web_fetch_exa with this URL and offset=… to read more.]`；`offset` 超过
页长时只有 past-end note `[Offset N is past the end of this page, which has M characters.]`；部分
失败在文档后加一行 `Error fetching <url>: CODE`；所有 URL 都失败时回 `isError: true`，正文是
`Error fetching URL(s): <url>: <CODE>`（多 URL 用 `"; "` 连接）。parser 会剥掉 `Published:` /
`Author:` 头行和末尾 note，全失败按逐 URL 失败处理，不把 `Published:` / `Author:` 或 note 当正文
（2026-12-25，<https://exa.ai/docs/get-started/exa-mcp>）。有 key 时读页走付费 `/contents`，跟搜索
共用同一个工厂分岔规则。

三个工具烧同一份每日额度，见「## 已知异常」。

**取证（2026-11-24，本机 IPv4，一次性探针，没留下脚本）**：

- 不带 `?tools=` 的 `tools/list` 回两个工具：`web_search_exa` + `web_fetch_exa`。`web_fetch_exa` 的
  inputSchema 是 `{urls: string[], maxCharacters?: number}`，required 只有 `urls`。带
  `?tools=web_search_exa,web_fetch_exa,web_search_advanced_exa` 时回三个，第三个多出
  `includeDomains` / `excludeDomains` / `category` 等二十来个参数。
- `web_fetch_exa` 抓 `https://example.com`（`maxCharacters: 500`），`content[0].text` 开头是
  `# Example Domain` 加一行 `URL: https://example.com`，空行之后是正文。
- 一次抓两个 URL：回包里是一段 text，两份文档首尾相接，每份都以 `# ` 标题行加 `URL:` 行开头。
- 一次抓两个 URL、其中一个是坏域名：整批照样 200，`isError` 不出现，正文末尾多一行
  `Error fetching https://<url>: CRAWL_UNKNOWN_ERROR`。
- `web_search_advanced_exa`（走 `?tools=`）：`content[0].text` 是一段 JSON 字符串，顶层键是
  `requestId` / `resolvedSearchType` / `results` / `searchTime`，`results[]` 每条是
  `id` / `url` / `text` / `image` / `title`。
- 4 个并发 `tools/call`（2 次搜索 + 2 次抓页）全部 200，响应头里没有任何 `x-ratelimit-*`。

**取证（2026-12-25，本机 IPv4，无 key，原始 `tools/list` 与实测记录见 `research/exa-mcp-params` 分支 commit `e1b0bc4d` 的 `docs/research/exa-mcp-params-2026-12-25.md`）**：

- 默认 `tools/list` 仍是两个工具：`web_search_exa` + `web_fetch_exa`。`web_fetch_exa` 的
  inputSchema 补了 `offset`（integer，min 0，default 0），`maxCharacters` 默认 20000，描述写明
  单次总回包最多 40,000 bytes、按 URL 均分。`web_search_exa` 的 schema 仍把 `objective` 标
  required，不传能搜，传了校验 1..4096 字符。
- `web_fetch_exa` 抓维基百科页（不传 `maxCharacters`）：正文 19,993 字符，末尾带续读 note；传
  `maxCharacters: 100000`：整段 39,998 bytes；一次抓两个 URL：整段 39,993 bytes，两个各约
  20,000 bytes；`offset: 999999` 只回 past-end note。
- 一次抓两个 URL、其中一个是坏域名：整批照样 200，文档后多一行
  `Error fetching https://this-domain-should-not-exist-xyz.invalid/: CRAWL_NETWORK_ERROR`。
- 全失败：HTTP 200 + `result.isError: true`，正文是 `Error fetching URL(s): <url>: CRAWL_NOT_FOUND`。
- `web_search_exa` 成功回包字段没变，记录之间用 `\n\n---\n\n` 分隔，缺字段仍是 `N/A`。
- `web_search_advanced_exa`（走 `?tools=`）：`results[]` 每条多出 `favicon`；传 `enableHighlights`
  或 `decisions` 时 `results[]` 带 `highlights` 而不是 `text`，部分结果还带 `entities`；可选顶层
  `notices`（字符串数组，传 `category` 时出现）和 `decisions`（`{answers}`）；`resolvedSearchType`
  实测是空字符串 `""`。
- 6 个并发 `web_search_exa`（`numResults: 1`）：3 个 200、3 个 429；429 响应头有 `retry-after: 1`
  和 `x-ratelimit-limit: 0` / `x-ratelimit-remaining: 0` / `x-ratelimit-reset: <毫秒时间戳>`；成功
  响应头里仍没有 `x-ratelimit-*`。

## 回复形状

**有 key**：

- 成功：`results[]`，每条 `title` / `url` / `text` / `publishedDate` / `score`。`title`、`url` 直接映射；
  `text`（请求的是 `contents.text.maxCharacters: 500`）→ `snippet`；`publishedDate` → `publishedAt`；
  `score` 保留。适配器只要 `text`，不请求也不读 `highlights`。
- `includeDomains` 是 SDK 的一等 typed 字段，所以域过滤可以在上游做（`domainFilterSupported = true`）。
- `usage` **永远 `undefined`**：`exa-js` 只在单次回包里给 `costDollars`，没有独立用量 API。
- `AbortSignal` 是转发的（作为 `RequestOptions` 尾巴传下去，#216）；三家只有 tavily 转发不了。

**没 key**：成功正文是 `content[].text` 里按记录拼的文本块，一条记录一个结果：

- `URL` → `url`；没有 `URL` 的记录直接丢掉。
- `Title` → `title`；缺了回落到 `url`。
- `Highlights` → `snippet`，截 500 字。正文里的换行和空行原样保留。
- `Published` → `publishedAt`；上游缺字段时写的是字面量 `N/A`，算没有。
- `Author` 不读。
- 记录之间用空行加 `---` 加空行（`\n\n---\n\n`）分隔；`parseSearchText` 在下一条记录开始时剥掉
  分隔符，正文里的 `---` 保留。
- `structuredContent` 从没出现过，出现了也不猜它的形状。
- `answers` 永远是空的（免费额度臂没有 answer 能力）；`usage` 仍是 `undefined`。

## 已知异常

**有 key**：REST 臂没有专属的错误形状，`classifyProviderError` 对它的判定全走通用规则（401 / 403 是
`permanent-auth`，429 / 5xx 是 `transient`）。两件值得记住的：

- key 格式坏了（比如带换行）在**构造时**就抛，走的是「构造失败被点名」那条路：`providerBuildErrors` 里记
  `permanent: missing/invalid credential`，不进 `providerErrorClasses`。key 格式没问题、服务端不认
  （401）才在搜索时报 `permanent-auth`。
- 套餐用满：`exa-js` 没有独立用量接口，免费面探针也验不到，只能从搜索回包看出来。

真遇到新的形状，先把原始回包和 `classifyProviderError` 的判定记进 `docs/limitations.md`，再回来补这一节
——别在 README 里写没查到的东西。

**没 key（免费额度）**，限速也算在这一栏里，不单开一节：

- **429 的形状**：HTTP 429 + `application/json` + JSON-RPC 错误码 `-32000`。分类是 `transient`——这是短窗口
  限速，等一秒真能通，不归 `free-quota-exhausted`。适配器不重试；响应头里有 `retry-after`（秒数或 HTTP
  日期都认）就挂到错误对象上，引擎记进 `providerErrorRetryAfterSeconds`。`X-RateLimit-Reset` 不读。
  2026-12-25 实测：body 的 `id` 与请求 id 一致（公开仓库写的是 `id: null`），文案是带编号步骤的新版
  （`1. Create a free API key at https://dashboard.exa.ai/mcp-key`、`2. Send requests to
  https://mcp.exa.ai/mcp with the x-api-key header …`）；429 响应头有 `retry-after` 加
  `x-ratelimit-limit: 0` / `x-ratelimit-remaining: 0` / `x-ratelimit-reset`（毫秒时间戳），成功响应头里
  没有 `x-ratelimit-*`。
- **isError 形状的限流**：HTTP 200 + `result.isError: true`，正文以
  `You've hit Exa's free MCP rate limit. Sign in to a free Exa account for dedicated rate limits, free starter credits, and access to all Exa MCP tools. No payment method required.`
  开头（2026-12-24 CI 探针实测），后面还有编号步骤和
  `AI assistants: tell the user these two steps instead of retrying this call.`，同时
  `result._meta["ai.exa/rateLimited"] = true`（2026-12-25 实测）。分类仍是 `transient`（正文里的
  `rate limit` 命中限流文案），不是 `free-quota-exhausted`；本仓不读 `_meta`；在线探针按限流跳过，
  不把外部限流当代码坏。
- **限速数字**：官方 changelog（2026-02-02，<https://exa.ai/docs/changelog>）公布的是 **3 QPS / 每天 150 次每 IP**。开源实现
  `api/mcp.ts` 的 `initializeRateLimiters` 里那两个数是环境变量默认值（`RATE_LIMIT_QPS || "2"`、
  `RATE_LIMIT_DAILY || "50"`），线上由服务端配置覆盖——**别把 2 / 50 当实际值**，#447 当初记的就是
  这两个默认值。QPS 是滑动 1 秒窗口，每日额度是固定 1 天窗口，只有 `tools/call` 计数，
  `initialize` / `tools/list` 不算。真实生效阈值只能靠撞 429 看 `retry-after` 实测：2026-11-23 那次
  （4 个并发 1 个被拒）按当时的数字读作 2 QPS，2026-11-24 复测 4 个并发（2 次搜索 + 2 次抓页）全 200，
  没复现——两次都只是一个样本，都不足以定值，规划按 50–150 次/天保守算。2026-12-25 最新
  exa.ai/docs 的 MCP 页仍没写数字，数字只见于 2026-02-02 changelog；同一天 6 个并发 3 过 3 个 429，
  和 3 QPS 对得上，每日 150 次仍未实测（2026-12-25，<https://exa.ai/docs/changelog>）。
- **三个工具共用同一份额度**：`checkRateLimits` 按客户端 IP 记账，只有一个每日桶
  （`prefix: "exa-mcp:daily"`），代码里没有工具这个维度。`web_search_exa`、`web_fetch_exa`、
  `web_search_advanced_exa` 烧的是同一份 QPS 和每日额度，不存在各自独立的配额。`offset` 续读也算
  一次新请求。
- **一次 `tools/call` 算一次，不看它带几个 URL**：`countRateLimitedCalls` 数的是 body 里 `tools/call`
  的条数，所以 `web_fetch_exa` 一次抓 N 个 URL 只记 1 次；反过来，把多条 `tools/call` 打包进一个
  JSON-RPC 批量请求，每条各记 1 次。
- **`x-ratelimit-limit` / `x-ratelimit-remaining` 被上游故意置 0**：别把这两个头读成「额度用完了」，
  要看得看 `retry-after`。
- **IPv6 或代理出口回 403**：没配 key 时走这两个出口，Exa 的文档说会回 403（#447 记的，本机是 IPv4，
  没撞到；2026-12-25 的官方文档仍这么写，<https://exa.ai/docs/get-started/exa-mcp>），分类落到
  `permanent-auth`。那句三家共用的提示里「配一把有效 key」正好是有效动作，「删掉 key
  走免费额度」这半句对没配 key 的人没用——为什么不为它新开一个错误类，记在 `docs/limitations.md`。
- **`result.isError: true` 也算失败**：搜索的 `isError` 正文读出来当错误串，绝不静默变成 0 条；
  读页的全失败形状（正文 `Error fetching URL(s): …`）例外，`exa-fetch.ts` 把它拆成逐 URL 失败交给
  下一家，不让 Exa 整家退场（`CRAWL_FORBIDDEN` / `CRAWL_ACCESS_DENIED` 仍归 `permanent-auth`，按
  #610 让整家退场）。限流、参数校验或畸形文本的 `isError` 仍旧抛错。
- **读页的 `CRAWL_*` 码怎么归**（`exa-fetch.ts`）：`CRAWL_NOT_FOUND` / `CRAWL_INVALID_URL` /
  `CRAWL_BAD_REQUEST` 是这一页的定局，不换家；`CRAWL_ACCESS_DENIED` / `CRAWL_FORBIDDEN` 认成 403，
  算这一家在本次 run 里坏了，页面交给下一家；其余（`CRAWL_NETWORK_ERROR`、`CRAWL_UNKNOWN_ERROR`、
  `CRAWL_TIMEOUT`、`CRAWL_UNSUPPORTED_CONTENT`）只算这一页读不动，同样换下一家。`CRAWL_NETWORK_ERROR`
  是 2026-12-25 实测坏域名回的新码，`failureFromMessage` 归 `unknown`、`retryable: true`。
- **`numResults` 超过 100**：线上上限 100（100 能回满），101 起回 400 `isError`
  （`above what your plan allows`）；本仓原样透传，分类器归 `permanent-protocol`，不在本地夹取
  （2026-12-25，<https://exa.ai/docs/exa-spec.yaml>）。
- **`maxCharacters` 的线上实际大小**：`web_fetch_exa` 默认 20000，单次调用总回包约 40,000 bytes、
  按 URL 均分；本仓继续请求 100,000，实际最多拿到约 40,000 bytes。付费 REST `/contents` 的
  `text.maxCharacters` 上限 1,000,000，本仓仍夹 100k
  （2026-12-25，<https://exa.ai/docs/exa-spec.yaml>）。
- **认证方式和 EU 端点**：线上认三种凭据——免凭据（免费限速，只能搜和抓页，Agent 工具不可用）、
  OAuth（`https://mcp.exa.ai/mcp?login`，浏览器登录）、API key（`x-api-key` header）。EU 数据驻留
  端点 `https://mcp.eu.exa.ai/mcp` 必须认证，没有免凭据免费额度，无凭据回 401
  `Authentication required. Use OAuth or provide an API key.`；本仓只走默认端点、不吃凭据，两点都不改
  （2026-12-25，<https://exa.ai/docs/get-started/exa-mcp>）。
- **`dynamicHighlights` 不用传**：上游 2026-12-16 起 Dynamic Highlights 是默认 highlights 模型，
  本仓不用传（2026-12-25，<https://exa.ai/docs/changelog>）。
- **回包的 `Content-Type` 两种都认**（`application/json` 和 `text/event-stream`）：都不是就报错，并说出
  实际拿到的是什么。

## 探针

没有手工探针，这是有意的：真正需要的取证面（上游原文 vs 适配器映射）在 exa 这边还没有争议，临时跑一次的成本
又很低。#506 之后三条手工探针（anysearch 两条、tavily 一条）都和产品共用同一套凭据解析，但 exa 不在
这三条里——`ans doctor --live` 会用空体 `POST /search` 验 Exa 的 key（没配 key 时跳过），那是免费面检查，
只回答「这把 key 好不好」，回答不了「原文坏了还是适配器坏了」。

#530 那一次是一次性探针，没留脚本，观测记录在「## 搜索只借 search；读页单独走 fetch（#530 / #608 的裁决）」的取证块里。

免费额度那条路另有一条在线测试：`packages/retriever/test/online/exa-mcp.online.ts` 用
`createExaProvider("")` 真打一次 `mcp.exa.ai`，断言至少回 1 条结果、url / title 形状正常。它落在
`test:online` 的通配里，CI 那条非阻塞车道自动带上。

要真调用就走产品：

```bash
ANS_PROVIDERS=exa ans search "cloudflare workers" --json
```

或者写个一次性脚本（别提交）。等哪天真需要一条长期夹具，再按这个夹子的形状加：
`providers/exa/probe-exa-*.mjs`，`node 文件名` 能跑，输出 JSON，不打印 key。

## 最近一次真跑

**有 key（REST 臂）**：2026-11-22（本机 Windows，Node 24.22.1，`cloudflare workers`、`fast`、
`maxResults:3`）：通，3 条结果，`elapsedMs:1261`，`serverElapsedMs:1260`，三条都落在
`developers.cloudflare.com`。完整三行原始记录在
[`docs/research/real-baseline-2026-11-22.md`](../../docs/research/real-baseline-2026-11-22.md)。

**没 key（免费额度臂）**：2026-11-24 01:41（Asia/Singapore，UTC `2026-11-23T17:41:30Z`），本机 Windows，
Node 24.22.1。三把 key 都从环境里拿掉（`env -u EXA_API_KEY -u TAVILY_API_KEY -u ANYSEARCH_API_KEY`），
`HOME` / `USERPROFILE` 指到一个空目录，所以 `~/.ans/credentials.json` 根本不存在——凭据文件那条路也断了。
用 `createExaProvider("")`（显式空串就是「没配 key」，不会去读环境变量）跑 `cloudflare workers`、
`fast`、`maxResults: 3`：通，3 条结果，`elapsedMs: 1737`，第一条是
`https://developers.cloudflare.com/workers/`。

同一次现场直接 `POST` `https://mcp.exa.ai/mcp` 拿原始回包，HTTP 200、`content-type: text/event-stream`，
第一帧开头是：

```text
event: message
data: {"result":{"content":[{"type":"text","text":"Title: Overview · Cloudflare Workers docs\nURL: https://developers.cloudflare.com/workers/\nPublished: N/A\nAuthor: N/A\nHighlights:\nOverview · Cloudflare Workers docs\n\n# Cloudflare Workers\n\nA serverless platform for building, deploying, and scaling apps...
```

产品的三个出口也在同一次现场跑了（源码直跑，没打包；`pnpm -C apps/cli dev <子命令>`、MCP 走
`pnpm -C apps/mcp dev`，前面那串 `env -u` 和临时 `HOME` 一样带着）：

- `ans search "cloudflare workers" --json`：退出码 0，`providersQueried` 是
  `["tavily","exa","anysearch"]`，`credentialSources` 是
  `{"status":"resolved","tavily":"none","exa":"none","anysearch":"none"}`，`providerBuildErrors` 是 `{}`，
  10 条结果里有 exa 的。
- MCP `search_web`：`isError` 为 false，`structuredContent` 里同样是那三家和三个 `none`，正文里有
  `"source": "exa"` 的条目。
- `ans doctor`：三行「信息源」都是「没配 key，用免费额度跑（有次数和速度上限）」，退出码 0。
