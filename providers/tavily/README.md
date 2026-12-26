# tavily 档案夹

Tavily 的说明和手工探针。信息源 id 是 `tavily`，搜索适配器在
[`packages/retriever/src/providers/tavily.ts`](../../packages/retriever/src/providers/tavily.ts)，
读页臂是同一目录下的 `tavily-fetch.ts`，两家共用一份凭据和同一套 keyless 规则。

## 端点

- `https://api.tavily.com`，写死在 `@tavily/core` 的 `BASE_URL` 里；适配器构造 `tavily({})` 不传
  baseURL，**没有**环境变量开关（#421 查实，三家只有 anysearch 有）。
- 本仓用到的路由：`POST /search`、`POST /extract`、`GET /usage`，加上探针打 `POST /research` 和
  `GET /research/{request_id}`。搜索适配器只打 `/search`，读页适配器只打 `/extract`；探针打
  `/search`、`/research` 和 `GET /research/{request_id}`。`/usage` 是这一家的免费面：
  `ans doctor --live` 拿它验 key 和用量，`ans auth set tavily` 在存之前也打它（401/403 拒存，
  其余只警告，#442）。默认的 `ans doctor` 仍然一个字都不联网。`GET /usage` 支持可选的
  `X-Project-ID` 头，限流 10 次 / 10 分钟（2026-12-25，
  <https://docs.tavily.com/documentation/api-reference/endpoint/usage.md>；
  <https://docs.tavily.com/documentation/rate-limits.md>）。
- 官方端点目录还有这些，本仓未接：`POST /crawl`、`POST /map`、`GET /research/{request_id}`、
  `POST /feedback`（beta，免费）、`POST /logs`（付费计划）、`POST /org-usage`（企业）
  （2026-12-25，<https://docs.tavily.com/llms.txt>；
  <https://docs.tavily.com/documentation/api-reference/openapi.json>）。
  其中 `GET /research/{request_id}` 只有探针 D 臂在用（轮询）；其余产品面都没接。
- 上游另有 hosted MCP，本仓没接（实现级事实）：
  - 端点 `https://mcp.tavily.com/mcp/`（Streamable HTTP）；本地用 `npx -y tavily-mcp@latest`。
  - 5 个工具：`tavily_search`、`tavily_extract`、`tavily_crawl`、`tavily_map`、`tavily_research`。
  - 认证：OAuth 2.0、`?tavilyApiKey=` 查询参数或 `Authorization` 头（API key）。keyless 头是
    `X-Tavily-Access-Mode: keyless`，只给 `tavily_search` / `tavily_extract`。
  - `DEFAULT_PARAMETERS`：remote 走请求头，local 走环境变量。`X-Session-Id` 自动生成；`X-Human-Id`
    透传（remote 从 header 或 `humanId` 查询参数来，local 读 `HUMAN_ID` 环境变量）。
  - 官方两页的工具名写得不一致：`documentation/mcp.md` 用下划线（`tavily_search` 等），
    `documentation/keyless.md` 用连字符（`tavily-search` / `tavily-extract`）。本仓没接不受影响；
    真要接，以实际 `tools/list` 为准。
  （2026-12-25，<https://docs.tavily.com/documentation/mcp.md>；
  <https://docs.tavily.com/documentation/keyless.md>）
- 探针有一个 **probe-only** 的 endpoint 覆盖：`PROBE_TAVILY_ENDPOINT`，默认还是 `https://api.tavily.com`。
  用处是把探针指到本地桩——凭据接线只能这么验，不能让测试打真上游（anysearch 那边有 `ANYSEARCH_ENDPOINT`
  这个先例）。这个值不打印。

## 认证

- `TAVILY_API_KEY`，走 `Authorization: Bearer`。SDK 不传 key 不会抛：它构造一个 keyless 客户端
  （请求头 `X-Tavily-Access-Mode: keyless`），上游按匿名额度处理。没有 key 时探针不会走到 SDK：它自己
  退 2 说「这一跑没有结论」，别把这句话当成 SDK 的行为。
- 探针和产品读同一份凭据（#418 / #506）：都走 `packages/store/src/credentials.ts` 的
  `resolveSearchCredentials`，环境变量优先，再读 `~/.ans/credentials.json`。所以 key 只在凭据文件里时，
  探针也带着它跑（以前是整轮 SKIPPED、退 2，和真的没配 key 逐字相同）。
- 台账里只记 `keySource: "env" | "user" | "none"`（`user` 就是用户凭据文件），不记 key 的值。凭据文件
  读坏或解析坏时，台账多一个不含密钥的 `credentialWarning`，stderr 也说一句——别把它读成「没配 key」。
- keyless 只支持 `/search` 和 `/extract`；`/crawl`、`/map`、`/research` 要 API key。请求里同时带
  keyless 头和有效 Bearer 时，API key 优先。keyless 限额按 API 返回的 `capType`
  （`hourly_cap_reached` / `daily_cap_reached` / `monthly_cap_reached_*` 等；1.1.0 文档还列了 401
  `api_key_required`、403 `abuse_blocked`、404 `unsupported_endpoint`、503 `service_unavailable`）。
  `TavilyKeylessLimitError` 上的字段有 `capType`、`window`、`retryAfter`、`continuationPaths`；
  1.1.0 还有 `status` / `body`，0.7.14 已有 `capType` / `retryAfter` / `bonusEligible` /
  `continuationPaths`，没有 `window` / `status` / `body`。SDK 还会自动读环境变量 `TAVILY_PROJECT`
  （本仓不显式传 `projectId`）
  （2026-12-25，<https://docs.tavily.com/documentation/keyless.md>；
  <https://docs.tavily.com/documentation/api-headers.md>；
  <https://docs.tavily.com/sdk/javascript/reference.md>）。

## 协议版本

本适配器走 REST/JSON（`@tavily/core` SDK），没有协议版本协商；上游另有 hosted MCP，本仓没接（见「端点」）。

适配器的 mode 映射：`fast`→`searchDepth:"fast"`、`index`→`basic`、`deep`→`advanced`、`answer`→`advanced`，
`answer` 模式另发 `includeAnswer: true`。上游 `search_depth` 有 `fast` / `basic` / `advanced` /
`ultra-fast` 四档，本仓没暴露 `ultra-fast`。`include_answer` 接受 boolean 或 `basic` / `advanced`
（`true` 等于 `basic`）；本仓 `answer` 模式发 `true`，没用 `advanced`。Tavily 的 answer 不带 citations 字段
（2026-12-25，<https://docs.tavily.com/documentation/api-reference/endpoint/search.md>；
<https://docs.tavily.com/sdk/javascript/reference.md>）。

## 回复形状

- 成功：`results[]`，每条 `title` / `url` / `content` / `score`，`published_date` 是可选的；`answer`
  模式下多一个 `answer` 字段。本仓不发 `include_published_date`，也不发 `topic: "news"`，真实回包通常
  没有 `published_date`，所以 `publishedAt` 基本恒为 `undefined`（代码照常映射）。上游只在
  `include_published_date: true` 或 `topic: "news"` 时返回 `published_date`，没有日期时给 `null`
  （2026-12-25，<https://docs.tavily.com/documentation/api-reference/endpoint/search.md>）。
- `response_time` 的单位是**秒**（上游文档原话「Time in seconds」；真跑里同一次请求客户端 1573ms、
  自报 0.37）。适配器乘 1000 取整后写进 `ProviderEnvelope.elapsedMs`，那一层恒为毫秒；上游没给数字
  （缺失、`null`、非有限值）时才回退本地墙钟。不换算的话
  `metadata.providerElapsedMs`（#653）里就会出现一张表两种单位，而且 0.37 看着像一条极快的臂。
- `include_domains` 两个取值：`restrict`（硬过滤，也是上游默认）和 `prefer`（也搜全网），就这两个。
  适配器只要有 `includeDomains` 就显式发类型化的 `includeDomainsMode: "restrict"`（0.7.14 的 SDK 类型
  字段，运行时映射成 snake_case），不靠默认值；探针的 restrict 臂也这么发，A 臂故意不发，专门用来抽
  默认值。`prefer` 只作探针对照臂（B 臂用两个取值对照，证明上游真的读了这个字段），产品面没接。这个
  字段不能单独发——不带 `include_domains` 上游回 400，所以两处都是成对的（#444）。改之前发的是文档里
  没有的 `"filter"`：上游不报错，但也分不出它跟默认值有什么两样，所以那段时间探针 B 臂等于没测
  （实测见下面「最近一次真跑」）。
  - 上限和匹配规则：`include_domains` 最多 300 个，`exclude_domains` 最多 150 个；列一个域名会匹配该域
    及其子域，列一个子域只匹配那台主机；不支持通配符、正则，也不接受带 path / query / fragment 的 URL
    （2026-12-25，<https://docs.tavily.com/documentation/api-reference/endpoint/search.md>；
    <https://docs.tavily.com/changelog.md>）。
- `usage` 是 adapter 的当前行为，不是上游限制：没发 `include_usage`，也没映射
  `response.usage.credits`，所以契约里的 `usage` 是 `undefined`。上游有两条路：`include_usage: true`
  让单次回包带 `usage.credits`，`GET /usage` 查账户 / key 用量。`usage()` 归 #33，本仓没实现
  （2026-12-25，<https://docs.tavily.com/documentation/api-reference/endpoint/search.md>；
  <https://docs.tavily.com/documentation/api-reference/endpoint/usage.md>）。
- SDK 版本：`package.json` 钉 `^0.7.7`，lockfile 实际锁 0.7.14；npm 最新 1.1.0（2026-11-12 发布）。
  升 1.1.0 另开升级 effort（2026-12-25，<https://registry.npmjs.org/@tavily/core>）。

## 读页（extract）

- 一次调用带一批 URL（上游上限 20 个，工具侧一批最多 5 个，所以一批永远只打一次）。SDK 选项固定成
  `{extractDepth:"basic", format:"markdown", timeout:15}`：`timeout` 是我们自己的墙钟，比工具那层的
  20 秒短一截；SDK 不吃 `AbortSignal`（跟 `/search` 一样），超时只能靠它。
- 回复分两堆：`results[]`（`url` / `rawContent`，`title` 代码可选读取）是读到的页，`failedResults[]`
  （`url` / `error`）是逐网址失败。`title` 不在官方响应 schema 里（SDK 类型有 `title: string | null`），
  代码只是可选读取，不能当必有字段（2026-12-25，
  <https://docs.tavily.com/documentation/api-reference/endpoint/extract.md>）。正文空或格式读不了 →
  页级失败，可交给下一家；404/410/非法网址 →
  定局，不换家；`error` 里写得像 403 或额度用光 → 也是整臂退场（这一家在本轮不再叫），那一页和
  剩下没读的网址一起给下一家。接口级错误（key 无效、限额）是 SDK 抛错，不是 `failedResults`，
  扔出去这一家就退场。
- keyless 客户端同样能打 `/extract`；匿名额度按 API 返回的 `capType`（hourly / daily / monthly 等），
  用满抛 `TavilyKeylessLimitError`，共享分类器记成 `free-quota-exhausted`（2026-12-25，
  <https://docs.tavily.com/documentation/keyless.md>）。
- extract 参数里这些是上游支持、本仓未接：`extract_depth`（`basic` / `advanced`）、`format`
  （`markdown` / `text`）、`timeout`（1–60 秒，默认 basic 10 / advanced 30）、`query` +
  `chunks_per_source`（1–5，只有带 `query` 时可用），以及 `include_images`、`include_favicon`、
  `include_published_date`、`include_usage`。本仓只固定发上面的 `basic` / `markdown` / `15`
  （2026-12-25，<https://docs.tavily.com/documentation/api-reference/endpoint/extract.md>）。

## 已知异常

- **额度类错误（HTTP 429 / 432 / 433 / 434）**：
  - 429：正文 `Your request has been blocked due to excessive requests...`，带 `Retry-After` 头；
    分类器判 `transient`（`rateLimit: true`）。
  - 432（key 或套餐额度用满，纯文本 `{"detail":{"error":"This request exceeds your plan's set usage
    limit..."}}`）和 433（`This request exceeds the pay-as-you-go limit...`）：判 `quota-exhausted`。
    key 是好的，换 key 或重试都没用，得账号侧充值或升级。
  - 434：`Live content fetching is temporarily unavailable on your plan due to high demand...`（flex
    tier 容量满），判 `transient`（`rateLimit: false`）。
  - 0.7.14 里 `@tavily/core` 把这些重新抛成普通 `Error`，不带 status；1.1.0 抛 `TavilyRequestError`
    （带 `status`、`body`）。#1033 补了 SDK 锚定状态前缀 `^(\d{3}) Error:`：只认消息开头的三位码，
    并进 5xx / 401 / 403 / 429 / 404 的判定（432 / 433 / 434 走 #1030 的状态分支，在 4xx 家族之前）。
    没加键控 403 词表、纯正文 5xx 词表，也没加适配器声明类。
  - 已知盲区（0.7.14）：`detail.error` 路径会丢状态——纯正文 5xx 落 `unknown`，不带 auth 词的 403 落
    `unknown` 或误中 provisioning 词落 `free-quota-exhausted`；keyless 的 401/403 如果不带结构化
    `status`，就和键控的 401/403 长得一样，分不出来。升 1.1.0 时再核对 keyless 401/403：有
    `status=401/403` 会先被判成 `permanent-auth`，
    归 1.1.0 升级 effort。
  （2026-12-25，<https://docs.tavily.com/documentation/api-reference/endpoint/search.md>；
  <https://docs.tavily.com/documentation/rate-limits.md>；
  <https://docs.tavily.com/sdk/javascript/reference.md>）
- **`AbortSignal` 不转发**（#32）：SDK 的 `search` / `extract` 选项里没有 signal（1.1.0 也没有），
  `createTransport` 也只有 `timeoutSeconds` / `headers`，预算守卫只能限花钱，限不住墙钟；引擎侧的
  请求级 deadline 见 `docs/limitations.md`「Tavily does not forward `AbortSignal` (#32)」条。
- **`/research` 是异步句柄**：`POST /research` 成功是 **201**，只回 `request_id` / `created_at` /
  `status` / `input` / `model` / `response_time`，没有 url 字段；`GET /research/{request_id}` 200
  `completed` 的 `sources[]` 才有 `title` / `url` / `favicon`，202 是 `pending` / `in_progress`，
  `failed` 是失败形态。`include_domains` 在这里只是软偏好（最多 20 个），`exclude_domains` 是硬黑名单
  （最多 20 个）。探针 D 臂已改成按 201 + 轮询 GET 判（见「探针」）（2026-12-25，
  <https://docs.tavily.com/documentation/api-reference/endpoint/research.md>；
  <https://docs.tavily.com/documentation/api-reference/endpoint/research-get.md>）。

## 探针

一条：`probe-tavily-domains.mjs`，测的是 `include_domains` 泄漏，五个臂（D 跑两发）：

| 臂 | 测什么 | 备注 |
|---|---|---|
| A default-mode | 不发 mode，默认值下 `include_domains` 会不会放进域外结果 | 需要活着且有额度的 key |
| B restrict-vs-prefer | 同一查询分别发 `restrict` 和 `prefer`，比域外条数 | `prefer` 那次必须漏出来，才算证明这个字段被上游读了；两次都在域内就 INCONCLUSIVE，不给假绿 |
| C subdomain-direction | 父域和子域互相覆盖的方向 | 有域外结果 → LEAK（按各查询自己的 include_domains 算，跟 A/B 一个标准）；父域带出了子域、子域那次没漏 → PASS（两个方向都看到才算）；方向没看到就 INCONCLUSIVE，不给假绿 |
| D-research-endpoint | `/research` 的 `include_domains` 是不是只算软偏好 | `PROBE_TAVILY_RESEARCH=1` 才跑。`POST /research` 接受 201 拿 `request_id`，轮询 `GET /research/{request_id}`（间隔 5s、总预算 180s、单次请求 30s）到 `completed`，用 `sources[].url` 判软偏好；failed、超时、轮询次数用完记 INCONCLUSIVE（证据带 `finalStatus` / `pollCount`），不记 ERROR；漏出来是预期，只进台账，不影响退出码 |
| D-research-exclude-domains | 同一个开关下 D 的第二发（`include_domains` + `exclude_domains`） | 被排除域漏出来记 LEAK，没漏且结果非空记 PASS，空结果记 INCONCLUSIVE；同样不影响退出码 |

什么时候跑：改了域过滤、或者怀疑上游放宽了 `include_domains` 的时候。它不进 CI——要活 key，而且
额度用满时会退 2。

```bash
node providers/tavily/probe-tavily-domains.mjs
ans auth set tavily && node providers/tavily/probe-tavily-domains.mjs          # key 存在凭据文件里也照样带
TAVILY_API_KEY=tvly-... PROBE_TAVILY_RESEARCH=1 node providers/tavily/probe-tavily-domains.mjs
PROBE_TAVILY_ENDPOINT=http://127.0.0.1:8080 node providers/tavily/probe-tavily-domains.mjs  # 指到本地桩
```

期望输出：每个臂一行 `[PASS|LEAK|INCONCLUSIVE|SKIPPED|ERROR] <id> - <摘要>`（不跑 D 时两个 D 臂各一行
SKIPPED），再落两份台账 `tavily-probe-ledger-<ranAt>.{json,md}`，默认目录 `.scratch/tavily-probe/`
（相对当前目录；`.scratch/` 是 gitignore 的，所以台账不随仓库走，要留证据就贴进 issue）。文件名带
`ranAt`，重跑不会盖掉上一轮；用 `PROBE_TAVILY_OUT_DIR=/some/dir` 改目录。台账的 schema 是
`anysearch/tavily-domain-probe@3`，头部记 `keySource`（不是 key 本身），凭据文件坏了再多一条
`credentialWarning`；D 臂证据带 `requestId` / `pollCount` / `finalStatus`。轮询间隔、总预算、单次请求
超时默认 5s / 180s / 30s，测试用 `PROBE_TAVILY_POLL_MS` / `PROBE_TAVILY_POLL_BUDGET_MS` /
`PROBE_TAVILY_REQUEST_TIMEOUT_MS` 覆盖（`PROBE_TAVILY_MAX_POLLS` 改轮询次数上限，默认 36）。

退出码：`0` B 对照证成了（`restrict` 不漏、`prefer` 漏了）且没泄漏；`1` A / B / C 有臂判 LEAK；
`2` 没有能证明上游读了这个字段的证据（缺 key、额度用满、结果为空、`prefer` 没放宽都算没有证据，
不算通过）。D 臂（两发都算）判 LEAK 不算失败——`/research` 把 `include_domains` 当软偏好是上游写明的
事，`exclude_domains` 的对照也只进台账，都不影响退出码。

## 候选新参数（上游支持、本仓未接）

下面这些官方文档都有，本仓没接。工具面只暴露 `query` / `mode`，合同里也没有对应字段，所以先押后；
真要接时按对应的解除信号单独开票（解除信号登记在 `docs/research/upstream-unblock-registry.md`）。
这里记下来是给维护者一个「上游有没有」的落点，不是待办清单。

（2026-12-25，<https://docs.tavily.com/documentation/api-reference/endpoint/search.md>；
<https://docs.tavily.com/documentation/api-reference/endpoint/extract.md>；
<https://docs.tavily.com/documentation/api-reference/endpoint/research.md>；
<https://docs.tavily.com/documentation/api-reference/endpoint/research-get.md>；
<https://docs.tavily.com/documentation/api-reference/endpoint/usage.md>；
<https://docs.tavily.com/documentation/mcp.md>）

- **Search**（`POST /search`）：`chunks_per_source`（1–3，默认 3）、`topic`（`general` / `news` /
  `finance`）、`time_range`、`start_date` / `end_date`、`include_published_date`、
  `filter_by_published_date`、`max_age_hours`（1–720 / 0 / -1）、`include_images` /
  `include_image_descriptions` / `include_favicon`、`exclude_domains`（最多 150）、`country` /
  `language` / `filter_by_language`、`auto_parameters`、`exact_match`、`include_usage`、
  `safe_search`、`fetch_timeout`、`cache_fallback`、`days`、`search_depth: "ultra-fast"`、
  `include_answer: "advanced"`、`include_domains_mode: "prefer"`、`include_raw_content` 的
  `true` / `"markdown"` / `"text"`（本仓固定 `false`）。押后原因：都要扩工具参数或 `SearchRequest`
  合同、加行为；本仓现在只发 `query` / `search_depth` / `max_results` / `include_answer` /
  `include_domains`（+ `include_domains_mode`）/ `include_raw_content` / `timeout`。
- **Extract**（`POST /extract`）：`query`、`chunks_per_source`、`include_images`、`include_favicon`、
  `include_published_date`、`include_usage`。押后原因：读页只要正文，按 query 聚焦和 credits 没有
  消费者（`include_usage` 归 #33）。
- **Research**（`POST /research` / `GET /research/{request_id}`）：`model`（`mini` / `pro` / `auto`，
  默认 `auto`）、`stream`、`output_schema`、`citation_format`（`numbered` / `mla` / `apa` / `chicago`，
  默认 `numbered`）、`exclude_domains`（最多 20）、`output_length`（`short` / `standard` / `long`，
  默认 `standard`）、`files`（最多 5 个 `.txt` / `.md` / `.json`，base64）；GET 侧的 `include_usage`
  查询参数。押后原因：产品面没接 Research 接口，只有探针 D 臂在打。
- **Usage**（`GET /usage`）：`X-Project-ID` 可选头，以及回包里 `key.*`（`usage` / `limit` / 各端点
  `*_usage`）、`account.paygo_usage` / `paygo_limit` 等字段没解析（`probes.ts` 只读
  `account.current_plan` / `plan_usage` / `plan_limit`）。押后原因：doctor / auth 验证够用；接
  `usage()` 时一起看 #33。
- **hosted MCP**（`https://mcp.tavily.com/mcp/`）：没接，`tavily_crawl` / `tavily_map` /
  `tavily_research` 对应的 REST 端点也没接。押后原因：已接的 search / answer / domain pre-filter /
  extract 由 REST SDK 覆盖；crawl / map / research 没有产品消费者，还要接 OAuth / keyless 头 /
  `DEFAULT_PARAMETERS` 等（事实见「端点」）。
- **端点**：`POST /crawl`、`POST /map`、`POST /logs`（付费计划）、`POST /feedback`（beta，免费；
  要接得保留 `request_id` / `results[].id`）、`POST /org-usage`（企业）。押后原因：本仓没有对应
  工具面。

## 最近一次真跑

2026-11-23 凌晨（本机 Windows，Node 24.22.1，仓库根，`#444` 改完之后）：A、B、C 三臂都 PASS。
A（不发 mode）10/10 条都在 `pnpm.io`；B 是同一查询的对照——`restrict` 0/10 条在域外、`prefer` 6/10 条
在域外，说明上游真的在读这个字段；C 的父域查询（`cloudflare.com`）回来了 `developers` / `blog` / `www` /
`community` 四个子域，子域查询（`developers.cloudflare.com`）只回它自己——这一对里父域盖得住子域，
反过来子域不会把兄弟或父域带进来。D 臂没跑（要 `PROBE_TAVILY_RESEARCH=1`）。探针这一轮 5 次搜索调用。

同一轮另外单独验了三件事。前两件是 curl 直接打 `POST /search`，第三件走产品链路的 SDK。这些是临时
对照，没进台账，数字照抄回包：

- 老取值 `"filter"`（改之前的代码发的）：2 次调用都是 HTTP 200，各回 10 条、全在 `pnpm.io`，跟不带
  mode 的对照完全一样。所以上游既没拒它，也没法把它跟默认值分出差别——那段时间 B 臂 PASS 说明不了任何事。
- 只发 `include_domains_mode`、不带 `include_domains`：HTTP 400，正文是
  `include_domains_mode/filter_by_include_domains requires include_domains to be specified.`
- 走一遍产品链路（`TavilyProvider.search` 带 `includeDomains`）：10 条结果全在 `pnpm.io`。

上一轮，2026-11-22 晚：环境变量里那把 key 的套餐额度用满了——A、B、C 三臂都是 HTTP 432，探针打出
`no conclusive evidence this run — evidenceStatus=not-verified`，退 2，没有崩。这就是「额度用满时的
正确表现」：明确说没证据，不假装绿。那一轮的台账没留（`.scratch/` 不进仓库），只剩这段记录。

更早一次，2026-11-22 早些时候用另一把新 key 跑过真调用：3 条结果、`elapsedMs:1573`。那次没带
`includeDomains`，跟域过滤无关，记的是 provider 能通；记录在
[`docs/research/real-baseline-2026-11-22.md`](../../docs/research/real-baseline-2026-11-22.md)。
