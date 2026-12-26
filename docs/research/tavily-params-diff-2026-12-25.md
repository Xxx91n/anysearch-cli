# Tavily 参数差异清单：本仓现状 vs 2026-12-25 线上文档

- **来源 issue**: #1028（wayfinder 地图「Tavily 参数文档与代码参数对齐 2026-12-25 官方文档」）
- **调研日期**: 2026-12-25
- **本仓基线**: `origin/main` @ `a2b9403cb`（worktree 当前 HEAD）
- **一手来源**: 2026-12-25 抓取的线上 Tavily 文档（`.md` 纯文本）。本地副本在 `~/.capy/work/tavily-docs/`；其中 13 个文件是主机器预先抓好的，`feedback.md`、`agents.md`、`changelog.md`、`openapi.json` 和 `@tavily/core` 的 0.7.7 / 0.7.14 / 1.1.0 包由本次调研用 `curl` / npm registry 补齐核对。
- **只读范围（不列为“要改”项）**: `docs/eval/`、`CHANGELOG.md`、`docs/acceptance-*.md`、`docs/research/real-baseline-2026-11-22.md`。`real-baseline-2026-11-22.md` 只作为 `/usage` 实测回包的证据引用。
- **写法约定**: 按仓库 `AGENTS.md` 的规矩，指路写文件路径 + 章节标题或符号名，不写行号。

## 结论摘要

共核对 **47 条**（25 条文档 + 22 条代码/相关文件）：

- **要改 22 条**：文档 14 条（D1–D3、D5–D13、D17–D18），代码/相关文件 8 条（C1–C3、C10–C11、C19–C21）。
- **待定 5 条**：C4、C7、C8、C13、C22（不是事实错误，是产品/范围选择）。
- **不用改 20 条**：已核实与 2026-12-25 官方文档一致，或上游仍未变化。

### 最重要的 5 条发现

1. **`docs/limitations.md` 的 Tavily `usage` 条目没有写 “offers no standalone usage API”**。这句话在 `docs/research/upstream-unblock-registry.md` 的 #33 条目引用的旧版 limitations 文本里；当前 `docs/limitations.md` 的 Tavily 条目写的是 `usage()` 未实现并指向 `providers/tavily/README.md`，而该 README 明确写了 `GET /usage` 是 `ans doctor --live` 和 `ans auth set` 的免费面。真正过期的是 **#33 的解除信号和引用文本**，以及 adapter 的 `usage()` 没接；`GET /usage` 本身存在、已文档化、也已经在用。
2. **keyless 的 `capType` 不是只有 `daily_cap_reached`**。官方 SDK 1.1.0 文档说 `capType` 按 API 返回（例如 `hourly_cap_reached`），`TavilyKeylessLimitError` 字段有 `status`、`body`、`capType`、`window`、`retryAfter`、`continuationPaths`；1.1.0 的类型注释列出 429 的 `hourly_cap_reached` / `daily_cap_reached` / `monthly_cap_reached_*`、401 的 `api_key_required`、403 的 `abuse_blocked`、404 的 `unsupported_endpoint`、503 的 `service_unavailable`。本仓 `docs/limitations.md` 写死 `daily_cap_reached`，`packages/retriever/src/contract.ts` 的 `KEYLESS_CAP_RE` 也只认 `daily_cap_reached`（靠错误名 `TavilyKeylessLimitError` 兜底）。升到 1.1.0 后 `providerErrorText` 会带 `status=401/403`，而 `readProviderError` 先判 401/403 再判 keyless，会把 keyless 的 401/403 误判成 `permanent-auth`。
3. **`@tavily/core` 实际锁的是 0.7.14，不是 0.7.7；npm 最新 1.1.0（2026-11-12）**。0.7.14 已经比 0.7.7 多 `includeDomainsMode`、`maxAgeHours`、`language`、`filterByLanguage`、`fetchTimeout`、`cacheFallback`、`feedback()`、`getResearch(requestId, { includeUsage })`、`results[].images`；1.1.0 再加 `TavilyRequestError`（`status`、`body`）、`TavilyKeylessLimitError` 的 `status`/`body`/`window`、`createTransport`、`includePublishedDate`/`filterByPublishedDate`/`safeSearch` 等类型化参数。任务里提到的 `includeDomainsMode`、`includeUsage`、`chunksPerSource` 并非 1.1.0 才有：`includeUsage`/`chunksPerSource` 在 0.7.7 就有，`includeDomainsMode` 在 0.7.14 就有。
4. **`docs/mcp-server.md` 的 “Tavily's hosted MCP server is still not used” 是事实，但上游现在有 hosted MCP**：`https://mcp.tavily.com/mcp/`（Streamable HTTP），5 个工具 `tavily_search` / `tavily_extract` / `tavily_crawl` / `tavily_map` / `tavily_research`，支持 OAuth 2.0、`?tavilyApiKey=` 或 `Authorization` 头、keyless 头 `X-Tavily-Access-Mode: keyless`（只给 `tavily-search` / `tavily-extract`）、`DEFAULT_PARAMETERS` 头（remote）/环境变量（local）、`X-Session-Id` 自动生成、`X-Human-Id` 透传。文档应改成“存在但未接，原因……”，而不是让读者以为 Tavily 没有 MCP。
5. **`providers/tavily/README.md` 说 `/research` 回包没有 url 字段，只对 `POST /research` 成立**。`POST /research` 成功返回 **201**，只有 `request_id` / `created_at` / `status` / `input` / `model` / `response_time`；`GET /research/{request_id}` 的 200 completed 回包 `sources[]` 里有 `title` / `url` / `favicon`（202 是 pending/in_progress，failed 是失败形态）。本仓探针 `providers/tavily/probe-tavily-domains.mjs` 的 D 臂只打 `POST /research`，还要求 `r.status === 200`，撞上 201 会直接判 `ERROR`；应接受 201 并轮询 `GET /research/{request_id}` 再判 `sources[].url`。

### 对任务里“已知对不上”的核实结论

| 任务里的说法 | 核实结果 |
|---|---|
| `docs/limitations.md` 说 Tavily “offers no standalone usage API” | **不准确**。当前 `docs/limitations.md` 的 Tavily 条目没有这句话；这句话在 `docs/research/upstream-unblock-registry.md` #33 引用的旧版文本里，当前 `docs/limitations.md` 的 Exa 条目才有 “offers no standalone usage API”。但“`GET /usage` 确实存在、`probes.ts` 和 `ans doctor --live` 在用”属实。 |
| 同文件说 keyless 的 `capType` 是 `daily_cap_reached`；最新文档说按 API 返回（例如 `hourly_cap_reached`），还有 `window`、`retryAfter`、`continuationPaths` | **属实**。补充：`retryAfter`、`continuationPaths`（以及 `bonusEligible`）在 0.7.14 就有；`window`、`status`、`body` 是 1.1.0 新增。 |
| `@tavily/core` 钉 `^0.7.7`（锁 0.7.14），npm 最新 1.1.0（2026-11-12）；1.1.0 有 `TavilyRequestError`、`TavilyKeylessLimitError`、`includeDomainsMode`、`includeUsage`、`chunksPerSource`、`createTransport` | **属实**。补充：`includeUsage`、`chunksPerSource` 0.7.7 已有；`includeDomainsMode`、`feedback()` 0.7.14 已有；1.1.0 新增的是错误类/字段、`createTransport`、`includePublishedDate`/`filterByPublishedDate`/`safeSearch` 等。 |
| `docs/mcp-server.md` 说 “Tavily's hosted MCP server is still not used”；最新文档有 `https://mcp.tavily.com/mcp/`（Streamable HTTP，5 个工具，OAuth / API key / keyless 头 / `DEFAULT_PARAMETERS` 头 / `X-Session-Id` / `X-Human-Id`） | **属实**。 |
| `providers/tavily/README.md` 说 `/research` 回包没有 url 字段；最新文档 `POST /research` 只回 `request_id`/`status`，`GET /research/{request_id}` 的 `sources` 里有 `url` | **属实**。补充：`POST /research` 成功状态码是 **201**，探针 D 臂现在按 200 判，会误判 ERROR。 |

---

## 逐参数对照表

### `POST /search` 请求参数（官方 26 个）

| 官方参数 | 本仓现状 | 结论 |
|---|---|---|
| `query` | 必填，透传 | 一致 |
| `search_depth` | `fast`→`fast`、`index`→`basic`、`deep`→`advanced`、`answer`→`advanced`；未暴露 `ultra-fast` | 一致（`ultra-fast` 未暴露） |
| `chunks_per_source` | 未发（官方默认 3，范围 1–3） | 未接；见 C7 |
| `max_results` | `req.maxResults ?? 10`；工具 schema 不暴露 | 一致（官方 0–20，默认 10） |
| `topic` | 未发（官方默认 `general`） | 未接 |
| `time_range` | 未发 | 未接 |
| `start_date` | 未发 | 未接 |
| `end_date` | 未发 | 未接 |
| `include_published_date` | 未发；但代码映射 `publishedDate` | **要改**（C2） |
| `filter_by_published_date` | 未发 | 未接 |
| `max_age_hours` | 未发（官方 1–720 / 0 / -1） | 未接 |
| `include_answer` | `answer` 模式发 `true` | 一致（`advanced` 未用，见 C4） |
| `include_raw_content` | 固定 `false` | 一致 |
| `include_images` | 未发 | 未接 |
| `include_image_descriptions` | 未发 | 未接 |
| `include_favicon` | 未发 | 未接 |
| `include_domains` | 有 `includeDomains` 时发；官方最多 300 个 | 一致（300 上限未校验） |
| `exclude_domains` | 未发（官方最多 150 个） | 未接 |
| `include_domains_mode` | 与 `include_domains` 成对发 `"restrict"`（snake_case 透传） | **要改**（C1） |
| `country` | 未发 | 未接 |
| `language` | 未发 | 未接 |
| `filter_by_language` | 未发 | 未接 |
| `auto_parameters` | 未发 | 未接 |
| `exact_match` | 未发 | 未接 |
| `include_usage` | 未发 | **要改**（C3） |
| `safe_search` | 未发 | 未接 |

### `POST /search` 响应字段

| 官方响应字段 | 本仓现状 | 结论 |
|---|---|---|
| `query` | 未保留在 envelope | 一致（不需要） |
| `answer` | 映射到 `answers[]` | 一致 |
| `images` | 未映射 | 未接 |
| `results[].title` / `url` / `content` / `score` | 映射 `title` / `url` / `snippet`（截 500 字符）/ `extra.score` | 一致（截断见 C7） |
| `results[].raw_content` | 固定 `include_raw_content: false`，未映射 | 一致 |
| `results[].published_date` | 映射 `publishedAt`，但未请求 `include_published_date` | **要改**（C2） |
| `results[].favicon` | 未映射 | 未接 |
| `results[].images` | 未映射 | 未接 |
| `results[].id` | 未映射 | 待定（C8） |
| `auto_parameters` | 未映射 | 未接 |
| `response_time` | 秒→毫秒写入 `elapsedMs` | 一致 |
| `usage.credits` | 未请求、未映射，写死 `usage: undefined` | **要改**（C3） |
| `request_id` | 未映射 | 待定（C8） |

### `POST /extract` 请求参数（官方 10 个）

| 官方参数 | 本仓现状 | 结论 |
|---|---|---|
| `urls` | 传 `req.urls`（工具侧一批最多 5；官方 1–20） | 一致 |
| `query` | 未发 | 未接 |
| `chunks_per_source` | 未发（官方 1–5，默认 3，仅 `query` 时可用） | 未接 |
| `extract_depth` | 固定 `"basic"` | 一致 |
| `include_images` | 未发 | 未接 |
| `include_favicon` | 未发 | 未接 |
| `include_published_date` | 未发 | 未接 |
| `format` | 固定 `"markdown"` | 一致 |
| `timeout` | 固定 `15`（官方 1.0–60.0，默认 basic 10 / advanced 30） | 一致 |
| `include_usage` | 未发 | 未接（可选） |

### `POST /extract` 响应字段

| 官方响应字段 | 本仓现状 | 结论 |
|---|---|---|
| `results[].url` / `raw_content` | 映射 `url` / `text` | 一致 |
| `results[].title` | 代码可选读 `title`；官方响应 schema 没有 `title`（SDK 类型有 `title: string \| null`） | **要改**（C10） |
| `results[].images` / `favicon` / `published_date` | 未映射 | 未接 |
| `failed_results[].url` / `error` | 映射逐页失败原因 | 一致 |
| `response_time` | 未映射 | 一致（未用） |
| `usage.credits` | 未映射 | 未接 |
| `request_id` | 未映射 | 未接 |

### `POST /research` + `GET /research/{request_id}`

| 官方参数/字段 | 本仓现状 | 结论 |
|---|---|---|
| `POST /research` 的 `input` | 探针 D 臂发 `QUERY` | 一致 |
| `model`（`mini` / `pro` / `auto`，默认 `auto`） | 未发 | 未接 |
| `stream`（默认 `false`） | 未发 | 未接 |
| `output_schema` | 未发 | 未接 |
| `citation_format`（`numbered` / `mla` / `apa` / `chicago`，默认 `numbered`） | 未发 | 未接 |
| `include_domains`（软偏好，最多 20） | 探针 D 臂发 `ALLOW` | 一致（D 臂状态码/轮询要改，C21） |
| `exclude_domains`（硬黑名单，最多 20） | 未发 | 未接 |
| `output_length`（`short` / `standard` / `long`，默认 `standard`） | 未发 | 未接 |
| `files`（最多 5 个 `.txt`/`.md`/`.json`，base64） | 未发 | 未接 |
| `POST /research` 成功状态码 | 探针要求 200 | **要改**（官方是 201，C21） |
| `GET /research/{request_id}` | 未调用 | **要改**（C21） |
| `GET /research/{request_id}` 的 `include_usage` query | 未发 | 未接 |
| `GET /research/{request_id}` 的 `sources[].title` / `url` / `favicon` | 未读 | **要改**（C21） |

### `GET /usage`

| 官方参数/字段 | 本仓现状 | 结论 |
|---|---|---|
| `X-Project-ID` 可选头 | 未发 | 未接（可选） |
| `key.usage` / `key.limit` / 分端点 `*_usage` | 未解析 | 待定（C13） |
| `account.current_plan` / `plan_usage` / `plan_limit` | 解析 | 一致 |
| `account.paygo_usage` / `paygo_limit` / 分端点 `*_usage` | 未解析 | 待定（C13） |
| 429 限流（10 次 / 10 分钟） | 走通用 `httpOutcome` → `transient` | 一致 |

### 其他官方端点

| 官方端点 | 本仓现状 | 结论 |
|---|---|---|
| `POST /crawl` | 未接 | 不用改（不在本仓能力面） |
| `POST /map` | 未接 | 不用改 |
| `POST /logs`（付费计划） | 未接 | 不用改 |
| `POST /feedback`（beta，免费） | 未接 | 不用改（若要接需保留 `request_id` / `results[].id`，见 C8） |
| `POST /org-usage`（企业） | 未接 | 不用改 |

### 请求头 / 认证 / keyless / MCP / SDK

| 官方项 | 本仓现状 | 结论 |
|---|---|---|
| `Authorization: Bearer tvly-...` | SDK 发 | 一致 |
| `X-Tavily-Access-Mode: keyless` | SDK 无 key 时自动发 | 一致 |
| `X-Project-ID` / SDK `projectId` / `TAVILY_PROJECT` | 本仓不传 `projectId`；SDK 会自动读 `TAVILY_PROJECT` | 一致（可选文档说明） |
| `X-Session-Id` / SDK `sessionId` | 未传 | 未接（可选） |
| `X-Human-Id` / SDK `humanId` | 未传 | 未接（可选） |
| `DEFAULT_PARAMETERS`（MCP） | 未用（MCP 未接） | 未接 |
| hosted MCP `https://mcp.tavily.com/mcp/` | 未接 | 文档要改（D12） |
| `@tavily/core` 版本 | `^0.7.7`，锁 0.7.14；latest 1.1.0 | **要改**（C20） |

---

## 差异清单（逐文件）

### 文档

#### D1. `docs/limitations.md` — `usage` / `usage()` / `GET /usage`

- **参数/条目**: `usage()` 与 `GET /usage`。
- **现状**: `docs/limitations.md`「Tavily's result package always has `usage` set to `undefined`」条写的是：`@tavily/core` 只在每次调用回包里给 `response.usage.credits`，所以 `usage()` 未实现（契约字段可选），并指向 `providers/tavily/README.md`。**当前文件没有 “offers no standalone usage API” 这句话**；那句话在 `docs/research/upstream-unblock-registry.md` #33 引用的旧版文本里（当前 `docs/limitations.md` 的 Exa 条目才有）。
- **官方最新（2026-12-25）**: `GET /usage` 存在，返回 `key{usage, limit, search_usage, extract_usage, crawl_usage, map_usage, research_usage}` 和 `account{current_plan, plan_usage, plan_limit, paygo_usage, paygo_limit, search_usage, extract_usage, crawl_usage, map_usage, research_usage}`；`POST /search`、`POST /extract`、`POST /crawl`、`POST /map` 有 `include_usage`（`true` 时回包带 `usage.credits`）；`GET /research/{request_id}` 有 `include_usage` query。SDK 0.7.14/1.1.0 在 `include_usage: true` 时返回 `response.usage`；1.1.0 有 `createTransport` 可直接打 `GET /usage`。
- **要不要改**: **要改**。
- **为什么**: 现在的措辞容易被读成“上游没有用量接口”。实际是 adapter 没发 `include_usage`、没映射 `response.usage.credits`，也没把 `GET /usage` 接进 `usage()`；`packages/retriever/src/providers/probes.ts` 的 `probeTavily`、`ans doctor --live`、`ans auth set tavily` 已经在用 `GET /usage`。文档应写清“上游有两条路，adapter 还没接”，并把 #33 的登记一起更新（见 D18）。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/usage.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/search.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/extract.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/research-get.md>、<https://docs.tavily.com/sdk/javascript/reference.md>。

#### D2. `docs/limitations.md` — keyless `capType` / `retryAfter` / `window` / `continuationPaths`

- **参数/条目**: `TavilyKeylessLimitError` 的 `capType`、`retryAfter`、`window`、`continuationPaths`。
- **现状**: `docs/limitations.md`「A used-up free quota is its own error class (`free-quota-exhausted`)」条写：`TavilyKeylessLimitError`（`capType: "daily_cap_reached"`，加上信封里有时带的 `retryAfter`）。
- **官方最新（2026-12-25）**: SDK 参考文档「Error handling」表：`TavilyKeylessLimitError` 字段 `status`、`body`、`capType`、`window`、`retryAfter`、`continuationPaths`；`capType` 是“API 给的名字”（例如 `hourly_cap_reached`），`window` 是限额窗口（例如 `"hour"`，没有则 `null`），`retryAfter` 是重置秒数（没有则 `null`），`continuationPaths` 是继续方式（例如注册 API key）。1.1.0 类型注释列出：429 → `hourly_cap_reached` / `daily_cap_reached` / `monthly_cap_reached_*`；401 → `api_key_required`；403 → `abuse_blocked`；404 → `unsupported_endpoint`；503 → `service_unavailable`。0.7.14 已有 `capType`、`retryAfter`、`bonusEligible`、`continuationPaths`，没有 `window`、`status`、`body`。
- **要不要改**: **要改**。
- **为什么**: 写死 `daily_cap_reached` 会漏掉 hourly / monthly / 401 / 403 / 404 / 503 等形态；`packages/retriever/src/contract.ts` 的 `KEYLESS_CAP_RE` 也只认 `daily_cap_reached`（目前靠错误名 `TavilyKeylessLimitError` 兜底）。升 1.1.0 后 `providerErrorText` 会带 `status=401/403`，而 `readProviderError` 先判 401/403 再判 keyless，会把 keyless 的 401/403 误判成 `permanent-auth`（见 C19）。
- **来源**: <https://docs.tavily.com/sdk/javascript/reference.md>（Error handling）、`@tavily/core@1.1.0` 的 `dist/index.d.ts`（`TavilyKeylessLimitError`）、`@tavily/core@0.7.14` 的 `dist/index.d.ts`。

#### D3. `docs/limitations.md` + `providers/tavily/README.md` — 432 / 433 / 434 / 429 错误形态

- **参数/条目**: HTTP 432、433、434、429 的错误分类。
- **现状**: `docs/limitations.md`「An exhausted provider plan is its own error class (`quota-exhausted`)」条和 `providers/tavily/README.md`「已知异常」节只写 432（`{"detail":{"error":"This request exceeds your plan's set usage limit…"}}`），并说 `@tavily/core` 把它重新抛成不带状态码的普通 `Error`；`classifyProviderError` 按正文匹配 `quota-exhausted`。
- **官方最新（2026-12-25）**: `POST /search` 响应表列出：429 Too Many Requests（带 `Retry-After` 头；示例正文 `Your request has been blocked due to excessive requests. Please reduce the rate of requests.`）；432 Key limit or Plan Limit exceeded；433 PayGo limit exceeded（`This request exceeds the pay-as-you-go limit. You can increase your limit on the Tavily dashboard.`）；434 Flex tier capacity exceeded（`Live content fetching is temporarily unavailable on your plan due to high demand. Retry shortly, or omit max_age_hours/fetch_timeout to be served from cache.`）。`rate-limits.md` 也写了 429 的 `Retry-After` 和 434 的 flex tier。0.7.14 仍抛普通 `Error`（无 status）；1.1.0 抛 `TavilyRequestError`（带 `status`、`body`）。
- **要不要改**: **要改**。
- **为什么**: 在 0.7.14 下，429 的官方示例正文不匹配 `rate.?limit|too many requests`，会落 `unknown`；433 正文不匹配 quota 正则，会落 `unknown`；434 会落 `unknown` 而不是 `transient`。升 1.1.0 后 `status=429` 能修 429，但 433/434 会因 `status=433/434` 落 `permanent-protocol`，仍需处理（433 建议按 quota 类，434 按 transient）。文档也要补 433/434/429 和 1.1.0 的 `TavilyRequestError`。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>（responses 429/432/433/434）、<https://docs.tavily.com/documentation/rate-limits.md>、`@tavily/core@0.7.14` / `1.1.0` 的 `dist/index.mjs`。

#### D4. `docs/limitations.md` — `AbortSignal`（#32）

- **参数/条目**: `AbortSignal` / 取消。
- **现状**: `docs/limitations.md`「Tavily does not forward `AbortSignal` (#32)」条说 SDK 不暴露 signal，预算守卫限花钱不限墙钟。
- **官方最新（2026-12-25）**: 1.1.0 的 `search` / `extract` 选项仍没有 `signal`；`createTransport` 的 `RequestOpts` 只有 `timeoutSeconds` 和 `headers`，没有 signal。0.7.14 同样没有。
- **要不要改**: **不用改**。
- **为什么**: 上游仍未提供；#32 保持 registered。可在 #32 条目里把 pin 版本说明从 `^0.7.7` 更新为 `^0.7.7`（锁 0.7.14）。
- **来源**: <https://docs.tavily.com/sdk/javascript/reference.md>、`@tavily/core@1.1.0` 的 `dist/index.d.ts`。

#### D5. `docs/limitations.md` — domain filter / `/research` 未测

- **参数/条目**: `include_domains`、`include_domains_mode`、`/research` 的 `include_domains`。
- **现状**: `docs/limitations.md`「Tavily domain filter: `restrict` holds, and the mode field really changes behaviour」条写：restrict 硬过滤、prefer 放宽、只发 mode 会 400；`/research` 未测，因为“async handle, no URL fields”。
- **官方最新（2026-12-25）**: `include_domains_mode` 支持 `restrict` / `prefer`，默认 `restrict`，不带 `include_domains` 返回 400；`include_domains` 最多 300 个，`exclude_domains` 最多 150 个；匹配规则：列一个 domain 会匹配该域及其子域，列一个子域只匹配该精确主机；支持 plain domain / subdomain（可带协议或 `www.`），不支持通配符、正则、带 path/query/fragment 的 URL。`POST /research` 的 `include_domains` 是软偏好（最多 20），`exclude_domains` 是硬黑名单（最多 20）；`POST /research` 201 只回 `request_id` / `status` 等，`GET /research/{request_id}` 200 completed 的 `sources[]` 有 `title` / `url` / `favicon`。
- **要不要改**: **要改**。
- **为什么**: “`/research` 没有 URL 字段”只对 `POST /research` 成立；`GET /research/{request_id}` 的 `sources[].url` 可以测软偏好。探针 D 臂应轮询 GET 再判。另可把 300/150 上限和匹配规则补进文档。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>、<https://docs.tavily.com/changelog.md>（Boosted domains for Search）、<https://docs.tavily.com/documentation/api-reference/endpoint/research.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/research-get.md>。

#### D6. `providers/tavily/README.md` — `/research` 回包无 url 字段

- **参数/条目**: `/research` 响应形状。
- **现状**: `providers/tavily/README.md`「已知异常」节写：“**`/research` 是异步句柄**：回包里没有 url 字段，探针的 D 臂只能记 `INCONCLUSIVE`，不能当泄漏证据。”
- **官方最新（2026-12-25）**: `POST /research` 成功返回 **201**，字段 `request_id`、`created_at`、`status`、`input`、`model`、`response_time`（没有 url）；`GET /research/{request_id}` 200 completed 返回 `request_id`、`created_at`、`status`、`content`、`sources[{title, url, favicon}]`、`response_time`、`usage`；202 返回 pending/in_progress；failed 形态返回 `request_id`、`status`、`response_time`、`usage`。
- **要不要改**: **要改**。
- **为什么**: 只对 POST 成立；GET 的 `sources[].url` 可以当证据。另外探针 D 臂现在检查 `r.status !== 200`，而 POST 成功是 201，会直接判 ERROR；应接受 201 并轮询 GET（见 C21）。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/research.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/research-get.md>。

#### D7. `providers/tavily/README.md` — 端点清单

- **参数/条目**: 官方端点目录。
- **现状**: `providers/tavily/README.md`「端点」节写用到的路由：`POST /search`、`POST /research`、`POST /extract`、`GET /usage`；探针打 `/search` 和 `/research`。
- **官方最新（2026-12-25）**: 官方目录还有 `POST /crawl`、`POST /map`、`GET /research/{request_id}`、`POST /feedback`（beta，免费）、`POST /logs`（付费计划）、`POST /org-usage`（企业）；`GET /usage` 支持可选 `X-Project-ID` 头，限流 10 次 / 10 分钟。
- **要不要改**: **要改**（补一句“官方还有这些端点，本仓未接”）。
- **为什么**: 避免把“用到的路由”误读成“官方只有这些”；也方便后续决定是否接 `logs` / `feedback`。
- **来源**: <https://docs.tavily.com/llms.txt>、<https://docs.tavily.com/documentation/api-reference/openapi.json>、<https://docs.tavily.com/documentation/api-reference/endpoint/logs.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/feedback.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/usage.md>、<https://docs.tavily.com/documentation/rate-limits.md>。

#### D8. `providers/tavily/README.md` — 回复形状（`publishedDate` / `id` / `request_id` / `usage` / `title`）

- **参数/条目**: search / extract 响应字段。
- **现状**: `providers/tavily/README.md`「回复形状」节写“成功：`results[]`，每条 `title` / `url` / `content` / `publishedDate` / `score`；`answer` 模式下多一个 `answer` 字段”；「读页（extract）」节写 `results[]` 有 `url` / `title` / `rawContent`。
- **官方最新（2026-12-25）**: search `results[]` 字段：`title`、`url`、`content`、`score`、`raw_content`（仅 `include_raw_content`）、`published_date`（仅 `include_published_date: true` 时返回，`topic: "news"` 会自动开启；无日期返回 `null`）、`favicon`、`images`（仅 `include_images`）、`id`；顶层还有 `query`、`answer`、`images`、`results`、`auto_parameters`、`response_time`、`usage`、`request_id`。extract `results[]` 官方 schema 只有 `url`、`raw_content`、`images`、`favicon`、`published_date`，**没有 `title`**（SDK 类型有 `title: string | null`）。
- **要不要改**: **要改**。
- **为什么**: 本仓没发 `include_published_date`，也没发 `topic: "news"`，所以真实回包通常没有 `published_date`，`publishedAt` 会一直是 `undefined`；README 把它写成必有字段会误导。extract 的 `title` 不在官方响应 schema 里，代码只是可选读取。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/extract.md>、<https://docs.tavily.com/sdk/javascript/reference.md>。

#### D9. `providers/tavily/README.md` — `usage` 永远是 `undefined`

- **参数/条目**: `usage` / `include_usage` / `GET /usage`。
- **现状**: `providers/tavily/README.md`「回复形状」节写：“SDK 包装后的 `usage` **永远是 `undefined`**：`@tavily/core` 只在单次回包里给 `response.usage.credits`，所以契约里的 `usage()` 没实现。上游那个 `GET /usage` 是另一回事：它是 `doctor --live` 和 `ans auth set` 的免费面”。
- **官方最新（2026-12-25）**: `include_usage: true` 时 search / extract / crawl / map 回包带 `usage.credits`；`GET /usage` 回 key/account 用量；SDK 0.7.14/1.1.0 的 search / extract 在 `include_usage: true` 时返回 `response.usage`；1.1.0 有 `createTransport` 可打 `GET /usage`。
- **要不要改**: **要改**（措辞）。
- **为什么**: “永远是 `undefined`”是 adapter 当前行为（没发 `include_usage`、没映射 `response.usage`），不是 SDK/上游限制；应写清楚并指向 #33。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/extract.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/usage.md>、<https://docs.tavily.com/sdk/javascript/reference.md>。

#### D10. `providers/tavily/README.md` — keyless 每日上限 / 协议版本（REST vs MCP）

- **参数/条目**: keyless 限额、协议版本。
- **现状**: `providers/tavily/README.md`「读页（extract）」节写“匿名有每日上限”；「协议版本」节写“REST/JSON，不是 MCP，没有协议版本协商这回事”。
- **官方最新（2026-12-25）**: keyless 支持 `/search` 和 `/extract`（`/crawl`、`/map`、`/research` 需要 API key）；限额按 API 返回的 `capType`（`hourly_cap_reached` / `daily_cap_reached` / `monthly_cap_reached_*` 等）；keyless 成功响应与 keyed 相同；同时带 keyless 头和有效 Bearer 时 API key 优先；限额时返回自然语言说明（`next_actions` / `continuationPaths`）。上游另有 hosted MCP `https://mcp.tavily.com/mcp/`（Streamable HTTP，5 个工具，OAuth / API key / keyless 头 / `DEFAULT_PARAMETERS` / `X-Session-Id` / `X-Human-Id`）。
- **要不要改**: **要改**。
- **为什么**: 把“每日上限”写死会漏掉 hourly/monthly；把“不是 MCP”写成绝对句会让读者以为 Tavily 没有 MCP。应改成“本适配器走 REST/JSON；上游另有 hosted MCP，未接”。
- **来源**: <https://docs.tavily.com/documentation/keyless.md>、<https://docs.tavily.com/documentation/mcp.md>、<https://docs.tavily.com/sdk/javascript/reference.md>。

#### D11. `providers/tavily/README.md` + `packages/retriever/src/providers/tavily.ts` 注释 — SDK 版本 / `include_domains_mode` 透传

- **参数/条目**: `@tavily/core` 版本、`include_domains_mode` 透传。
- **现状**: `providers/tavily/README.md`「回复形状」节写“依赖是 `^0.7.7`，升大版本时要确认这条还在”；`packages/retriever/src/providers/tavily.ts` 顶部注释写 `@tavily/core 0.7.7`。
- **官方最新（2026-12-25）**: `packages/retriever/package.json` 钉 `^0.7.7`，`pnpm-lock.yaml` 实际解析 **0.7.14**；npm latest 是 **1.1.0**（2026-11-12 发布）。0.7.14 已有类型化 `includeDomainsMode`、`feedback()`；1.1.0 也有 `includeDomainsMode`，并保留 extras 透传。1.1.0 新增 `TavilyRequestError`、`TavilyKeylessLimitError` 的 `status`/`body`/`window`、`createTransport`、`includePublishedDate`/`filterByPublishedDate`/`safeSearch` 等，并移除了 0.7.7 已弃用的 `searchQNA` / `searchContext`（本仓未用）。
- **要不要改**: **要改**（更新版本说明；规划升 1.1.0）。
- **为什么**: 注释/文档写 0.7.7 与 lockfile 0.7.14 不一致；升级 1.1.0 会影响错误分类（见 C19），需要一起改。
- **来源**: <https://registry.npmjs.org/@tavily/core>（`dist-tags.latest = 1.1.0`，`time["1.1.0"] = 2026-11-12T19:26:07.278Z`）、`@tavily/core@0.7.14` / `1.1.0` 的 `dist/index.d.ts`、`packages/retriever/package.json`、`pnpm-lock.yaml`。

#### D12. `docs/mcp-server.md` — “Tavily's hosted MCP server is still not used”

- **参数/条目**: hosted MCP。
- **现状**: `docs/mcp-server.md`「Upstream provider transport matrix」节写 “Tavily's hosted MCP server is still not used.”，并写 “Two upstreams speak MCP here: AnySearch's own endpoint, and Exa's free-quota arm.”
- **官方最新（2026-12-25）**: hosted MCP `https://mcp.tavily.com/mcp/`（Streamable HTTP）；5 个工具 `tavily_search`、`tavily_extract`、`tavily_crawl`、`tavily_map`、`tavily_research`；支持 OAuth 2.0、`?tavilyApiKey=` 或 `Authorization` 头、keyless 头 `X-Tavily-Access-Mode: keyless`（只给 `tavily-search` / `tavily-extract`）、`DEFAULT_PARAMETERS` 头（remote）/环境变量（local）、`X-Session-Id` 自动生成、`X-Human-Id` 从 header / `humanId` query（remote）或 `HUMAN_ID` 环境变量（local）；本地 `npx -y tavily-mcp@latest`。
- **要不要改**: **要改**。
- **为什么**: 原句是“未使用”的事实陈述，但没告诉读者上游已有 hosted MCP；读者会以为 Tavily 没有 MCP。应改成“存在但未接，原因：REST SDK 已覆盖 keyless search/extract 和已接的 search/answer/domain pre-filter；hosted MCP 的 crawl/map/research 未接，若以后要接可作为候选”。“Two upstreams speak MCP here” 仍成立（指已接的适配器），可保留并补一句上游目录里 Tavily 也有 MCP。
- **来源**: <https://docs.tavily.com/documentation/mcp.md>、<https://docs.tavily.com/documentation/keyless.md>、<https://docs.tavily.com/llms.txt>。

#### D13. `docs/mcp-server.md` — provider matrix 的 tavily 行

- **参数/条目**: `tavily` 行的能力/用量列。
- **现状**: `docs/mcp-server.md`「Upstream provider transport matrix」表 tavily 行：`official @tavily/core SDK` | `search (fast / index / deep) + answer` | `yes (includeAnswer)` | `yes (include_domains, hard filter)` | `no` | `no (SDK exposes no signal)` | `upstream GET /usage; adapter not wired`。
- **官方最新（2026-12-25）**: `include_domains_mode` 支持 `restrict` / `prefer`（默认 `restrict`）；`search_depth` 还有 `ultra-fast`（本仓未暴露）；`include_answer` 支持 boolean 或 `"basic"` / `"advanced"`；keyless 支持 search/extract；`GET /usage` 存在且 `probes.ts` / `doctor --live` / `auth set` 在用；1.1.0 仍无 signal。
- **要不要改**: **要改**（小改）。
- **为什么**: 表格是读者查能力的地方，现在缺 `include_domains_mode`、`ultra-fast` 未暴露、keyless 范围；“adapter not wired” 容易被读成 `GET /usage` 没人用。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>、<https://docs.tavily.com/documentation/keyless.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/usage.md>、<https://docs.tavily.com/sdk/javascript/reference.md>。

#### D14. `docs/mcp-server.md` — 环境变量表 `TAVILY_API_KEY` 行

- **参数/条目**: `TAVILY_API_KEY` / 免费额度。
- **现状**: `docs/mcp-server.md`「Environment and auth」表写 “All three search on the provider's free quota when one is absent”。
- **官方最新（2026-12-25）**: Tavily keyless 只支持 `/search` 和 `/extract`；`/crawl`、`/map`、`/research` 需要 API key；SDK 无 key 时自动发 `X-Tavily-Access-Mode: keyless`。
- **要不要改**: **不用改**（本仓只用 search/extract，句子对当前能力成立）；可选补一句“Tavily 的免费额度只覆盖 search/extract”。
- **为什么**: 不误导；严格说“all three search”没错。
- **来源**: <https://docs.tavily.com/documentation/keyless.md>。

#### D15. `docs/mcp-server.md` — answer 模式 / `providerAnswers`

- **参数/条目**: `include_answer` / `providerAnswers`。
- **现状**: `docs/mcp-server.md`「Tools」节写 “Exa and Tavily support it ... `providerAnswers` carries `{provider, text, verified: false, citations?}`”。
- **官方最新（2026-12-25）**: `include_answer` 返回 LLM 生成的 `answer` 字符串；Tavily search 响应没有 `citations` 字段；`include_answer` 可选 `basic` / `advanced`（`true` = `basic`）。
- **要不要改**: **不用改**（`citations` 是可选字段，Tavily 不提供）；可选在文档注明 Tavily answer 无 citations、`advanced` 选项未暴露。
- **为什么**: 当前描述准确。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>、<https://docs.tavily.com/sdk/javascript/reference.md>。

#### D16. `docs/mcp-server.md` — cancellation “Tavily's SDK exposes none (#32)”

- **参数/条目**: 取消 / `AbortSignal`。
- **现状**: `docs/mcp-server.md`「Cancellation」节写 “Tavily's SDK exposes none (#32)”。
- **官方最新（2026-12-25）**: 1.1.0 仍无 signal；`createTransport` 只有 `timeoutSeconds` / `headers`。
- **要不要改**: **不用改**。
- **为什么**: 与官方一致。
- **来源**: <https://docs.tavily.com/sdk/javascript/reference.md>、`@tavily/core@1.1.0` 的 `dist/index.d.ts`。

#### D17. `docs/limitations.md` — page reads 条目 “anonymous daily cap”

- **参数/条目**: extract keyless 限额。
- **现状**: `docs/limitations.md`「Page reads fall back Exa → Tavily → AnySearch」条写 “Tavily's arm posts `extract` through `@tavily/core` (keyless works; the anonymous daily cap is `free-quota-exhausted`)”。
- **官方最新（2026-12-25）**: keyless extract 可用；限额 `capType` 按 API 返回（hourly / daily / monthly 等）。
- **要不要改**: **要改**（把 “daily cap” 改成按 `capType`）。
- **为什么**: 同 D2。
- **来源**: <https://docs.tavily.com/documentation/keyless.md>、<https://docs.tavily.com/sdk/javascript/reference.md>。

#### D18. `docs/research/upstream-unblock-registry.md` — #33 条目

- **参数/条目**: #33 的解除信号、引用文本、登记状态。
- **现状**: #33「Tavily 的 usage() 永远是 undefined」的解除信号写“Tavily 出一个单独的用量/配额 API（账户级的 credits 消耗，不用发起搜索就能查）”；引用的旧版 limitations 文本含 “offers no standalone usage API”；正文说 provider 写死 `usage: undefined`、没有 `usage()`。
- **官方最新（2026-12-25）**: `GET /usage` 已存在且文档化（key/account 用量）；search/extract/crawl/map 有 `include_usage`；SDK 0.7.14/1.1.0 在 `include_usage: true` 时返回 `response.usage.credits`；1.1.0 有 `createTransport` 可打 `GET /usage`；`probes.ts` / `doctor --live` / `auth set` 已在用 `GET /usage`；`docs/research/real-baseline-2026-11-22.md` 有 2026-11-22 的实测回包（只读证据）。
- **要不要改**: **要改**。
- **为什么**: 解除信号已经满足（上游有单独的用量接口），登记状态与事实不符；应重定义为“把 `usage()` 映射到 `GET /usage` 和/或把每次调用 credits 放进返回包”，更新引用文本；如果决定接就标 resolved。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/usage.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/search.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/extract.md>、<https://docs.tavily.com/sdk/javascript/reference.md>。

#### D19. `docs/research/upstream-unblock-registry.md` — #32 条目

- **参数/条目**: #32 的解除信号、版本说明。
- **现状**: #32 写“现在钉的是 `^0.7.7`”，解除信号是 `@tavily/core` 在 `search()` 上暴露 abort/`signal`。
- **官方最新（2026-12-25）**: 1.1.0 仍无 signal；pin 实际 lock 0.7.14。
- **要不要改**: **不用改**（保持 registered；可把版本说明从 `^0.7.7` 改成 `^0.7.7`（锁 0.7.14））。
- **为什么**: 上游没变。
- **来源**: <https://docs.tavily.com/sdk/javascript/reference.md>、`@tavily/core@1.1.0` 的 `dist/index.d.ts`、`pnpm-lock.yaml`。

#### D20. `docs/domains.md` — provider pre-filter / answer

- **参数/条目**: `include_domains` / `include_domains_mode` / `--mode answer`。
- **现状**: `docs/domains.md`「Two-Step URL Filtering」节写 “`tavily` via `include_domains` with `include_domains_mode: "restrict"`”；写 “Provider-generated answers (`--mode answer` on Exa or Tavily) bypass URL filtering and are marked unverified”。
- **官方最新（2026-12-25）**: `include_domains_mode` 支持 `restrict` / `prefer`，默认 `restrict`；`include_domains` 最多 300 个；匹配规则（domain 含子域、subdomain 精确主机）；`include_answer` 生成 answer。
- **要不要改**: **不用改**（准确）；可选补 300 上限和匹配规则。
- **为什么**: 与官方一致。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>、<https://docs.tavily.com/changelog.md>。

#### D21. `docs/vertical-domains.md` — Tavily 只在示例里

- **参数/条目**: 垂直路由。
- **现状**: `docs/vertical-domains.md` 只在 `enabled = ["tavily", "exa", "anysearch"]` 示例里出现 Tavily；垂直路由只给 anysearch。
- **官方最新（2026-12-25）**: Tavily 没有 vertical routing；只有 `topic`（general/news/finance）、`country`、`language` 等。
- **要不要改**: **不用改**。
- **为什么**: 与官方一致。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>。

#### D22. `docs/ans-layout.md` — 无 Tavily 参数

- **参数/条目**: 配置布局。
- **现状**: 只讲 `~/.ans/credentials.json` 等通用布局，没有 Tavily 参数。
- **官方最新（2026-12-25）**: 无对应参数。
- **要不要改**: **不用改**。
- **为什么**: 无 Tavily 参数差异。
- **来源**: <https://docs.tavily.com/documentation/api-headers.md>。

#### D23. `README.md` / `README.zh-CN.md` — `TAVILY_API_KEY` 行

- **参数/条目**: `TAVILY_API_KEY` / 免费额度 / 域预筛。
- **现状**: `README.md` 写 “`TAVILY_API_KEY` — Tavily (supports domain pre-filter; free quota works by default)”；`README.zh-CN.md` 写 “`TAVILY_API_KEY`：Tavily（支持搜前按域名筛；默认可用免费额度）”。
- **官方最新（2026-12-25）**: keyless 支持 search/extract；domain pre-filter 通过 `include_domains` + `include_domains_mode: "restrict"`。
- **要不要改**: **不用改**（可选补“免费额度只覆盖 search/extract”）。
- **为什么**: 与官方一致。
- **来源**: <https://docs.tavily.com/documentation/keyless.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/search.md>。

#### D24. 集成文档（`docs/claude-integration.md` / `codex-integration.md` / `codebuddy-integration.md` / `antigravity-integration.md`）— `TAVILY_API_KEY`

- **参数/条目**: `TAVILY_API_KEY`。
- **现状**: 只列 `EXA_API_KEY` / `TAVILY_API_KEY` 作为搜索 provider key。
- **官方最新（2026-12-25）**: 认证用 `Authorization: Bearer tvly-...`；无参数差异。
- **要不要改**: **不用改**。
- **为什么**: 与官方一致。
- **来源**: <https://docs.tavily.com/documentation/api-headers.md>。

#### D25. `GLOSSARY.md` — Tavily 仅作信息源例子

- **参数/条目**: 无。
- **现状**: 只在「信息源」词条里把 Tavily 当例子。
- **官方最新（2026-12-25）**: 无对应参数。
- **要不要改**: **不用改**。
- **为什么**: 无参数差异。
- **来源**: `GLOSSARY.md`。

### 代码

#### C1. `packages/retriever/src/providers/tavily.ts` — `include_domains_mode` / `includeDomainsMode`

- **参数**: `include_domains_mode`（`includeDomainsMode`）。
- **现状**: `TavilyProvider.search()` 在 `req.includeDomains` 非空时发 `{ includeDomains: req.includeDomains, include_domains_mode: "restrict" }`，靠 SDK 的 `...kwargs` 透传 snake_case；顶部注释写 `@tavily/core 0.7.7`。
- **官方最新（2026-12-25）**: `include_domains_mode` 支持 `restrict` / `prefer`，默认 `restrict`；不带 `include_domains` 返回 400；`include_domains` 最多 300 个；匹配规则：列 domain 匹配该域及子域，列子域只匹配该精确主机；支持 plain domain/subdomain（可带协议或 `www.`），不支持通配符、正则、带 path/query/fragment 的 URL。0.7.14 / 1.1.0 类型里有 `includeDomainsMode`。
- **要不要改**: **要改**（小改）。
- **为什么**: 改用类型化 `includeDomainsMode: "restrict"` 更稳（0.7.14 已支持，1.1.0 也支持）；校验或文档化 300 上限；注释版本改成 0.7.14 / 0.7.x。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>、<https://docs.tavily.com/changelog.md>、`@tavily/core@0.7.14` / `1.1.0` 的 `dist/index.d.ts`。

#### C2. `packages/retriever/src/providers/tavily.ts` — `include_published_date` / `publishedAt`

- **参数**: `include_published_date`、`publishedAt`。
- **现状**: `TavilyProvider.search()` 映射 `publishedAt: r.publishedDate`，但请求不发 `include_published_date`，也不发 `topic: "news"`；`packages/retriever/test/tavily.test.ts` 用 mock 的 `publishedDate` 断言映射。
- **官方最新（2026-12-25）**: `published_date` 只在 `include_published_date: true` 时返回（`topic: "news"` 自动开启）；无日期返回 `null`；`filter_by_published_date: true` 也会开启 `include_published_date`。
- **要不要改**: **要改**。
- **为什么**: 当前真实回包大概率没有 `published_date`，`publishedAt` 恒 `undefined`；README 和测试会误导。要么发 `include_published_date: true`（0.7.14 需 snake_case 透传或升 1.1.0 用 `includePublishedDate`），要么把 README/测试里“每条有 publishedDate”改成可选。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>、<https://docs.tavily.com/sdk/javascript/reference.md>、`@tavily/core@1.1.0` 的 `dist/parameters.d.ts`。

#### C3. `packages/retriever/src/providers/tavily.ts` — `include_usage` / `usage`

- **参数**: `include_usage`、`usage`、`usage()`。
- **现状**: `TavilyProvider.search()` 不发 `include_usage`，返回包写死 `usage: undefined`；没有 `usage()` 方法。
- **官方最新（2026-12-25）**: `include_usage: true` 时 search / extract / crawl / map 回包带 `usage.credits`；`GET /usage` 回 key/account 用量；SDK 0.7.14/1.1.0 在 `include_usage: true` 时返回 `response.usage`；1.1.0 有 `createTransport` 可打 `GET /usage`。
- **要不要改**: **要改**。
- **为什么**: 契约里 `usage?` 可选，但预算记账/诊断需要用量；上游已有两条路。至少把每次调用 `credits` 放进返回包；`usage()` 可映射 `GET /usage` 或保持可选（见 #33）。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/extract.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/usage.md>、<https://docs.tavily.com/sdk/javascript/reference.md>。

#### C4. `packages/retriever/src/providers/tavily.ts` — `include_answer`

- **参数**: `include_answer`。
- **现状**: `includeAnswer: req.mode === "answer"`（`true` = basic quick answer）。
- **官方最新（2026-12-25）**: `include_answer` 支持 boolean 或 `"basic"` / `"advanced"`；`true` / `basic` 快速回答，`advanced` 更详细。
- **要不要改**: **待定**（不是错；若 `answer` 模式想要更详细答案，可改 `"advanced"`）。
- **为什么**: 产品选择；当前 `true` 合法。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>、<https://docs.tavily.com/sdk/javascript/reference.md>。

#### C5. `packages/retriever/src/providers/tavily.ts` — `searchDepth` / `maxResults` / `timeout` / `includeRawContent`

- **参数**: `search_depth`、`max_results`、`timeout`、`include_raw_content`。
- **现状**: `fast`→`fast`、`index`→`basic`、`deep`→`advanced`、`answer`→`advanced`；`maxResults: req.maxResults ?? 10`；`timeout: 60`；`includeRawContent: false`。
- **官方最新（2026-12-25）**: `search_depth` enum `advanced` / `basic` / `fast` / `ultra-fast`，默认 `basic`；`max_results` 0–20，默认 10；SDK `timeout` 默认 60；`include_raw_content` 支持 `false` / `true` / `"markdown"` / `"text"`。
- **要不要改**: **不用改**（映射合法；`ultra-fast` 未暴露是工具面选择）。
- **为什么**: 与官方一致。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>、<https://docs.tavily.com/sdk/javascript/reference.md>。

#### C6. `packages/retriever/src/providers/tavily.ts` — 未发送的官方 search 参数

- **参数**: `topic`、`time_range`、`start_date`、`end_date`、`include_published_date`、`filter_by_published_date`、`max_age_hours`、`chunks_per_source`、`include_images`、`include_image_descriptions`、`include_favicon`、`exclude_domains`、`country`、`language`、`filter_by_language`、`auto_parameters`、`exact_match`、`include_usage`、`safe_search`、`fetch_timeout`、`cache_fallback`、`days`。
- **现状**: 只发 `query`、`searchDepth`、`maxResults`、`includeAnswer`、`includeRawContent`、`includeDomains`、`include_domains_mode`、`timeout`。
- **官方最新（2026-12-25）**: 全部列在 `search.md` / `openapi.json`；`agents.md` 推荐 `search_depth="advanced"`、`chunks_per_source=3`、`max_results=5`（聚焦）/`10`（广搜）、避免 `include_answer`。
- **要不要改**: **不用改**（工具面有意最小化）；其中 `include_published_date`、`include_usage`、`chunks_per_source` 与现有代码/文档直接相关，见 C2 / C3 / C7。
- **为什么**: 工具 schema 只暴露 `query` / `mode` / vertical；其余是产品选择。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>、<https://docs.tavily.com/agents.md>、<https://docs.tavily.com/documentation/api-reference/openapi.json>。

#### C7. `packages/retriever/src/providers/tavily.ts` — `snippet: r.content.slice(0, 500)`

- **参数**: `content` / `chunks_per_source`。
- **现状**: `TavilyProvider.search()` 把 `r.content` 截到 500 字符。
- **官方最新（2026-12-25）**: `content` 可能包含多个 chunk（`<chunk 1> [...] <chunk 2> [...]`），`basic` / `fast` 每 chunk 约 500 字符，`advanced` 约 800；`chunks_per_source` 默认 3，范围 1–3。
- **要不要改**: **待定**（本地 snippet 上限；若想保留多 chunk 证据，可调大或按 chunk 处理）。
- **为什么**: 截 500 可能只留第一个 chunk；不是参数错误，是内容长度策略。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>、<https://docs.tavily.com/changelog.md>。

#### C8. `packages/retriever/src/providers/tavily.ts` — 未映射的响应字段 `id` / `request_id` / `favicon` / `images`

- **参数**: `results[].id`、`request_id`、`favicon`、`images`。
- **现状**: 只映射 `title` / `url` / `content` / `publishedDate` / `score`；不保存 `id`、`requestId`、`favicon`、`images`。
- **官方最新（2026-12-25）**: search `results[]` 有 `id`、`favicon`、`images`；顶层有 `request_id`；`POST /feedback` 用 `request_id` / `used_ids` / `urls_scores[].id`。
- **要不要改**: **待定**（feedback 未接；若接 feedback 或要支持排障，需要保留 `requestId` / `id`）。
- **为什么**: 当前无消费者；不影响搜索。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/feedback.md>。

#### C9. `packages/retriever/src/providers/tavily-fetch.ts` — extract 参数

- **参数**: `extract_depth`、`format`、`timeout`、`query`、`chunks_per_source`、`include_images`、`include_favicon`、`include_published_date`、`include_usage`。
- **现状**: `TavilyFetchProvider.fetch()` 固定发 `{ extractDepth: "basic", format: "markdown", timeout: 15 }`；未发 `query`、`chunks_per_source`、`include_images`、`include_favicon`、`include_published_date`、`include_usage`。
- **官方最新（2026-12-25）**: `extract_depth` `basic` / `advanced`，默认 `basic`；`format` `markdown` / `text`，默认 `markdown`；`timeout` 1.0–60.0，默认 basic 10 / advanced 30；`query` + `chunks_per_source`（1–5，默认 3，仅 `query` 时可用）；`include_images` / `include_favicon` / `include_published_date` / `include_usage`。
- **要不要改**: **不用改**（当前组合合法；`timeout: 15` 在范围内）；可选：`include_usage` 拿 credits；`query` + `chunks_per_source` 控制 `raw_content` 长度（当前本地截断）。
- **为什么**: 与官方一致。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/extract.md>、<https://docs.tavily.com/sdk/javascript/reference.md>。

#### C10. `packages/retriever/src/providers/tavily-fetch.ts` — extract 响应 `title`

- **参数**: `results[].title`。
- **现状**: `TavilyFetchProvider.fetch()` 读 `result.title`（可选），`TavilyExtractResult` 声明 `title?: unknown`。
- **官方最新（2026-12-25）**: extract 响应 schema 只有 `url`、`raw_content`、`images`、`favicon`、`published_date`，没有 `title`；SDK 类型有 `title: string | null`。
- **要不要改**: **要改**（小改：注释/类型说明 `title` 不在官方 schema；保持可选读取即可，不要依赖）。
- **为什么**: 避免以后把 `title` 当必有字段。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/extract.md>、`@tavily/core@0.7.14` / `1.1.0` 的 `dist/index.d.ts`。

#### C11. `packages/retriever/src/providers/tavily-fetch.ts` — keyless 注释“匿名有每日上限”

- **参数**: keyless 限额。
- **现状**: 文件头注释写“匿名有每日上限”。
- **官方最新（2026-12-25）**: keyless 限额按 API 返回的 `capType`（hourly / daily / monthly 等）；keyless 支持 extract。
- **要不要改**: **要改**（注释改成按 `capType`）。
- **为什么**: 同 D2。
- **来源**: <https://docs.tavily.com/documentation/keyless.md>、<https://docs.tavily.com/sdk/javascript/reference.md>。

#### C12. `packages/retriever/src/providers/provider-facts.ts` — tavily 事实

- **参数**: `modes`、`domainFilterSupported`、`verticalDomainSupported`、`fetchMaxUrlsPerCall`、`freeProbe.endpoint`、`freeProbe.undetectable`。
- **现状**: `modes: ["fast", "index", "deep", "answer"]`；`domainFilterSupported: true`；`verticalDomainSupported: false`；`fetchMaxUrlsPerCall: FETCH_MAX_URLS_PER_CALL`（5）；`freeProbe.endpoint: "https://api.tavily.com"`；`undetectable: []`。
- **官方最新（2026-12-25）**: `search_depth` 有 `ultra-fast`（未暴露）；`include_domains` + `include_domains_mode`；无 vertical routing；extract 最多 20 URLs；base URL 同；`GET /usage` 能验 key/用量。
- **要不要改**: **不用改**（事实一致）；可选：注释里“只发这个会 400”改成“只发 `include_domains_mode` 会 400”。
- **为什么**: 与官方一致。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/extract.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/usage.md>。

#### C13. `packages/retriever/src/providers/probes.ts` — `GET /usage` 解析

- **参数**: `GET /usage` 的 `key.*` / `account.*`。
- **现状**: `parseTavilyUsage()` 读 `account.current_plan` / `plan_usage` / `plan_limit`；`probeTavily()` 把 432 当 `quota-exhausted`；401/403 拒；429 走 `httpOutcome`。
- **官方最新（2026-12-25）**: `GET /usage` 回 `key{usage, limit, search_usage, extract_usage, crawl_usage, map_usage, research_usage}` + `account{current_plan, plan_usage, plan_limit, paygo_usage, paygo_limit, search_usage, extract_usage, crawl_usage, map_usage, research_usage}`；可选 `X-Project-ID`；429 限流（10 次 / 10 分钟）；401。
- **要不要改**: **待定**（可选：解析 `key.usage` / `key.limit` 和分端点用量；当前只读 account 三项，够 doctor 用；429 已按 transient 处理）。
- **为什么**: 现有解析与官方兼容；扩展字段能报更多信息。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/usage.md>、<https://docs.tavily.com/documentation/rate-limits.md>、`docs/research/real-baseline-2026-11-22.md`（只读证据）。

#### C14. `packages/kernel/src/tool-schemas.ts` — `SEARCH_MODE_DESCRIPTION` / `SearchWebInput`

- **参数**: `mode`、`query`、vertical 参数。
- **现状**: 只暴露 `query` / `mode`（`fast` / `index` / `deep` / `answer`）/ vertical；描述说 `deep` 更慢更贵、`answer` 仅 Exa/Tavily 且 unverified。
- **官方最新（2026-12-25）**: `search_depth` 有 `ultra-fast`；其余参数未暴露；`answer` 是 provider 生成。
- **要不要改**: **不用改**（工具面设计）；可选：描述里注明 `answer` 用 basic answer（`true`），未用 `advanced`。
- **为什么**: 与官方能力一致。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>。

#### C15. `packages/kernel/src/pi-runtime.ts` — search tool description

- **参数**: `mode=answer` 描述。
- **现状**: `createSearchTool()` 的描述写 “mode=answer returns provider-generated answers (Exa/Tavily only, unverified) alongside results; answers are provider-side, not synthesized locally.”
- **官方最新（2026-12-25）**: 同 C14。
- **要不要改**: **不用改**。
- **为什么**: 与官方一致。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>。

#### C16. `packages/store/src/credentials.ts` — `TAVILY_API_KEY`

- **参数**: `TAVILY_API_KEY`、`TAVILY_PROJECT`、代理环境变量。
- **现状**: `CREDENTIAL_PROVIDERS` 里 `{ id: "tavily", kind: "search", envKey: "TAVILY_API_KEY" }`；`resolveSearchCredentials()` 环境变量优先、再凭据文件；SDK 读 `TAVILY_API_KEY` / `TAVILY_PROJECT` / `TAVILY_HTTP_PROXY` / `TAVILY_HTTPS_PROXY`。
- **官方最新（2026-12-25）**: 认证用 `Authorization: Bearer tvly-...`；SDK 支持 `projectId` / `TAVILY_PROJECT`、`proxies` / `TAVILY_HTTP(S)_PROXY`、`sessionId` / `humanId`。
- **要不要改**: **不用改**（key 解析正确）；可选：文档提一下 `TAVILY_PROJECT` 会被 SDK 自动读取（如果用户设置）。
- **为什么**: 与官方认证一致。
- **来源**: <https://docs.tavily.com/documentation/api-headers.md>、<https://docs.tavily.com/sdk/javascript/reference.md>、`@tavily/core@0.7.14` / `1.1.0` 的 `dist/index.mjs`。

#### C17. `apps/cli/src/commands/auth.ts` — `ans auth set tavily` 验证

- **参数**: 免费面探针。
- **现状**: `ans auth set tavily` 调 `verifySearchKey` → `probeTavily`（`GET /usage`）；401/403 拒存，其余警告。
- **官方最新（2026-12-25）**: `GET /usage` 401 unauthorized；429 限流；200 回用量。
- **要不要改**: **不用改**。
- **为什么**: 与官方一致。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/usage.md>。

#### C18. `apps/cli/src/commands/doctor/capability.ts` — `--live` 探针

- **参数**: 免费面探针。
- **现状**: `produceCredentialRows()` 在有 key 且 `--live` 时跑 `probeTavily`，报告用量/问题。
- **官方最新（2026-12-25）**: `GET /usage` 可用；10 次 / 10 分钟限流。
- **要不要改**: **不用改**。
- **为什么**: 与官方一致。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/usage.md>、<https://docs.tavily.com/documentation/rate-limits.md>。

#### C19. `packages/retriever/src/contract.ts` — `KEYLESS_CAP_RE` / `readProviderError` / `providerErrorText`（相关文件，不在点名清单）

- **参数**: keyless 错误分类、`capType`、`status`、`retryAfter`、`window`、`continuationPaths`。
- **现状**: `KEYLESS_CAP_RE = /TavilyKeylessLimitError|daily_cap_reached/i`；`readProviderError()` 先判 401/403 再判 `KEYLESS_CAP_RE`；`providerErrorText()` 只带 `status` / `capType` / `retryAfter`。
- **官方最新（2026-12-25）**: 1.1.0 keyless 错误带 `status`（429 / 401 / 403 / 404 / 503）、`body`、`capType`、`window`、`retryAfter`、`continuationPaths`；`capType` 可能是 `hourly_cap_reached` / `daily_cap_reached` / `monthly_cap_reached_*` / `api_key_required` / `abuse_blocked` / `unsupported_endpoint` / `service_unavailable`。
- **要不要改**: **要改**（升 1.1.0 前必须改）。
- **为什么**: 否则升 1.1.0 后 keyless 401/403 会先被 `status=401/403` 判成 `permanent-auth`；`KEYLESS_CAP_RE` 只认 `daily_cap_reached`，若错误名不在文本里（序列化/普通 Error）会漏掉 hourly/monthly；`providerErrorText()` 可补 `window` / `continuationPaths`；433/434/429 正文匹配也要补（见 D3）。
- **来源**: <https://docs.tavily.com/sdk/javascript/reference.md>、`@tavily/core@1.1.0` 的 `dist/index.d.ts`、`packages/retriever/src/contract.ts`。

#### C20. `packages/retriever/package.json` + `pnpm-lock.yaml` — `@tavily/core` 版本

- **参数**: `@tavily/core` 版本。
- **现状**: `packages/retriever/package.json` 钉 `^0.7.7`，`pnpm-lock.yaml` 解析 0.7.14；npm latest 1.1.0（2026-11-12）；`pnpm-workspace.yaml` 的 `minimumReleaseAge: 2880`（2 天）已满足。
- **官方最新（2026-12-25）**: 1.1.0 新增 `TavilyRequestError`、`TavilyKeylessLimitError` 的 `status`/`body`/`window`、`createTransport`、`includePublishedDate`/`filterByPublishedDate`/`safeSearch` 等，并移除了 0.7.7 已弃用的 `searchQNA` / `searchContext`（本仓未用）；0.7.14 已有 `includeDomainsMode`、`maxAgeHours`、`language`、`filterByLanguage`、`fetchTimeout`、`cacheFallback`、`feedback()`、`getResearch` 的 `includeUsage`、`results[].images`。
- **要不要改**: **要改**（规划升 1.1.0；升级时同步改 C19、C1、C2、C3、D2、D3、D9、D11）。
- **为什么**: 1.1.0 提供结构化错误（`status`/`body`）和 `createTransport`，能修 429/432/433/434 分类和 usage 接线；0.7.14 已落后一个 major。
- **来源**: <https://registry.npmjs.org/@tavily/core>、`@tavily/core@0.7.14` / `1.1.0` 的 `dist/index.d.ts`、`pnpm-workspace.yaml`。

#### C21. `providers/tavily/probe-tavily-domains.mjs` — D 臂状态码/轮询

- **参数**: `/research` 的 `include_domains`、状态码、`GET /research/{request_id}`。
- **现状**: D 臂 `POST /research` 后 `if (r.status !== 200) throw new Error(...)`；只检查 POST 回包里的 url 字段（没有），所以总是 `INCONCLUSIVE`。
- **官方最新（2026-12-25）**: `POST /research` 成功返回 **201**（`request_id` / `status` / ...）；`GET /research/{request_id}` 200 completed 的 `sources[]` 有 `url` / `title` / `favicon`；202 pending/in_progress；`include_domains` 是软偏好（最多 20），`exclude_domains` 是硬黑名单（最多 20）；`/research` 20 RPM、需要 API key。
- **要不要改**: **要改**。
- **为什么**: 当前 D 臂在 201 下会 `ERROR`，且永远拿不到 `sources`；修好后才能测 `/research` 的软偏好。可加 `exclude_domains` 硬黑名单对照。
- **来源**: <https://docs.tavily.com/documentation/api-reference/endpoint/research.md>、<https://docs.tavily.com/documentation/api-reference/endpoint/research-get.md>、<https://docs.tavily.com/documentation/rate-limits.md>、<https://docs.tavily.com/documentation/keyless.md>。

#### C22. `packages/kernel/src/provider-error-hints.ts` — `free-quota-exhausted` 提示（相关文件）

- **参数**: `free-quota-exhausted` 提示句。
- **现状**: `PROVIDER_ERROR_HINTS["free-quota-exhausted"]` 写 “the free quota is used up — wait {wait} and retry, or add a key for this provider”。
- **官方最新（2026-12-25）**: keyless 限额信封有 `continuationPaths`（`signup` / `agentic_payment` / `bonus_credits`），`retryAfter` 可能为 `null`；keyless 限额时返回自然语言说明。
- **要不要改**: **待定**（当前提示覆盖 wait / add key 两条路；若要展示 `continuationPaths` 可扩展）。
- **为什么**: 不是错误，只是没用到新字段。
- **来源**: <https://docs.tavily.com/sdk/javascript/reference.md>、<https://docs.tavily.com/documentation/keyless.md>。

---

## 没核实 / 有疑问的点

1. **`POST /research` 实际状态码**：官方 `research.md` 写 201；本仓探针 D 臂按 200 判。本次没有真跑 `/research`（需要活 key 且会花额度），所以“线上实际是不是 201”只按官方文档记，未实测。
2. **`GET /research/{request_id}` 的 `sources[].url` 是否一定在 completed 回包里**：官方 `research-get.md` 的 `ResearchTaskCompleted` schema 把 `sources` 列为 required，示例也有 `url`；未实测。
3. **`include_domains` 在 `/search` 的 300 上限和匹配规则**：300 上限来自 `search.md`；匹配规则（domain 含子域、subdomain 精确主机、不支持通配符/正则/path）来自 `changelog.md` 的 “Boosted domains for Search”，`search.md` 的参数描述本身只写了 “Maximum 300 domains”。本仓 2026-11-23 的实测（`docs/limitations.md`）与 changelog 的规则一致。
4. **`@tavily/core@1.1.0` 的 `bonusEligible`**：1.1.0 的 `dist/index.d.ts` 仍有 `bonusEligible`，但 SDK 参考文档的字段表没有列它（列了 `status`、`body`、`capType`、`window`、`retryAfter`、`continuationPaths`）。以类型定义为准，文档表可能漏写。
5. **`TavilyKeylessLimitError` 的 401/403 分类**：按 1.1.0 类型注释，keyless 401（`api_key_required`）/ 403（`abuse_blocked`）会带 `status=401/403`；本仓 `readProviderError` 先判 401/403，所以升 1.1.0 后会被判 `permanent-auth`。这是读代码 + 正则推出来的，未在 1.1.0 上跑真实错误对象验证。
6. **`GET /usage` 的 432**：`usage.md` 只列 200/401/429；本仓 `probeTavily` 仍保留 432 处理（`docs/research/real-baseline-2026-11-22.md` 实测 `/usage` 在套餐满时是 200）。保留防御没问题，但官方文档没写 432。
7. **`/logs` 和 `/feedback` 是否要接**：官方有，但本仓当前没有消费者；本次只记为“未接”，没有替产品做决定。
8. **`docs/mcp-server.md` 的 “Tavily's hosted MCP server is still not used”**：这句话本身是事实（本仓没接）；本次没有评估接 hosted MCP 的收益/成本，只指出文档应说明上游已有 hosted MCP。
9. **`include_published_date` 在 0.7.14 的透传**：0.7.14 类型里没有 `includePublishedDate`，但 `...kwargs` 会把 `include_published_date` 透传进请求体；本次没有真跑验证。1.1.0 有类型化 `includePublishedDate`。
10. **`@tavily/core@1.1.0` 的 `createTransport` 是否适合 `usage()`**：1.1.0 有 `createTransport().get("usage")`，但本仓当前没有 `usage()` 消费者；是否接、怎么接留给 #33 的后续票。
11. **keyless MCP 的工具名在官方两页里不一致**：`documentation/keyless.md` 写 keyless MCP 给 `tavily-search` / `tavily-extract`（连字符），`documentation/mcp.md` 的 5 个工具写 `tavily_search` / `tavily_extract` / `tavily_crawl` / `tavily_map` / `tavily_research`（下划线）。本仓没接 hosted MCP，所以不影响现状；真要接时以实际 `tools/list` 为准。

## 参考资料

- 线上 Tavily 文档（2026-12-25 抓取，`.md` 纯文本）：
  - <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>
  - <https://docs.tavily.com/documentation/api-reference/endpoint/extract.md>
  - <https://docs.tavily.com/documentation/api-reference/endpoint/crawl.md>
  - <https://docs.tavily.com/documentation/api-reference/endpoint/map.md>
  - <https://docs.tavily.com/documentation/api-reference/endpoint/research.md>
  - <https://docs.tavily.com/documentation/api-reference/endpoint/research-get.md>
  - <https://docs.tavily.com/documentation/api-reference/endpoint/usage.md>
  - <https://docs.tavily.com/documentation/api-reference/endpoint/logs.md>
  - <https://docs.tavily.com/documentation/api-reference/endpoint/feedback.md>
  - <https://docs.tavily.com/documentation/mcp.md>
  - <https://docs.tavily.com/documentation/keyless.md>
  - <https://docs.tavily.com/documentation/api-headers.md>
  - <https://docs.tavily.com/documentation/rate-limits.md>
  - <https://docs.tavily.com/documentation/api-credits.md>
  - <https://docs.tavily.com/sdk/javascript/reference.md>
  - <https://docs.tavily.com/agents.md>
  - <https://docs.tavily.com/llms.txt>
  - <https://docs.tavily.com/changelog.md>
  - <https://docs.tavily.com/documentation/api-reference/openapi.json>
- npm registry：<https://registry.npmjs.org/@tavily/core>（`dist-tags.latest = 1.1.0`，`1.1.0` 发布时间 `2026-11-12T19:26:07.278Z`；`0.7.14` 发布时间 `2026-10-06T15:08:53.336Z`）；包内容核对用 `core-0.7.7.tgz`、`core-0.7.14.tgz`、`core-1.1.0.tgz`。
- 本仓文件：`docs/limitations.md`、`docs/mcp-server.md`、`docs/domains.md`、`docs/vertical-domains.md`、`docs/ans-layout.md`、`docs/research/upstream-unblock-registry.md`、`providers/tavily/README.md`、`providers/tavily/probe-tavily-domains.mjs`、`packages/retriever/src/providers/tavily.ts`、`packages/retriever/src/providers/tavily-fetch.ts`、`packages/retriever/src/providers/provider-facts.ts`、`packages/retriever/src/providers/probes.ts`、`packages/retriever/src/contract.ts`、`packages/kernel/src/tool-schemas.ts`、`packages/kernel/src/pi-runtime.ts`、`packages/kernel/src/provider-error-hints.ts`、`packages/store/src/credentials.ts`、`apps/cli/src/commands/auth.ts`、`apps/cli/src/commands/doctor/capability.ts`、`packages/retriever/package.json`、`pnpm-lock.yaml`、`README.md`、`README.zh-CN.md`、`GLOSSARY.md`、`docs/claude-integration.md`、`docs/codex-integration.md`、`docs/codebuddy-integration.md`、`docs/antigravity-integration.md`。
- 只读证据：`docs/research/real-baseline-2026-11-22.md`（`/usage` 实测回包；本清单不把它列为“要改”项）。
