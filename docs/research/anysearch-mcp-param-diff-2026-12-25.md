# AnySearch MCP 参数三份来源差异表（2026-12-25 核对）

- **对应票**：#1013（地图 #1012 的子票）
- **核对日期**：2026-12-25（UTC+8）
- **一句话结论**：三份来源确实打架，最要紧的是四件事：官网 MCP 安装页还写“4 个工具”，线上 `tools/list` 已经是 5 个（多 `score`）；官网安装页说 `extract` 只支持 HTML、不支持 PDF，但官网 `/v1/extract` 页、2026-12-09 changelog 和线上 `extract` 工具说明都说支持文本型 PDF，线上还多列了 XML/CSV/TSV/YAML/Wiki；本地 docs.md 的 `extract` 格式和 `finance.fundamental` 参数已经落后于 2026-12-25 线上词表；`finance.fundamental` 线上词表已经完全不提 `cn_code`，但旧实测（#27）说校验器按 tag 级强制要 `cn_code`，2026-12-25 没有复测校验器，所以“词表变了、校验器改没改”还没证据。
- **三份来源**：
  1. **本地 docs.md**：`D:\Aworker\anysearch-cli\.atomcode\www.anysearch.com、docs.md`（未跟踪参考快照，文件头写“核实日期：2026-12-09（UTC+8）”）。
  2. **官网文档**：`https://www.anysearch.com/docs` 及子页 `/docs/mcp-install`、`/docs/api-endpoints/v1-search`、`/docs/api-endpoints/v1-sub-domains`、`/docs/api-endpoints/v1-extract`、`/docs/changelog`；2026-12-25 同时抓了 HTML 和 `.md` 两个版本。
  3. **线上 MCP**：`https://api.anysearch.com/mcp`；2026-12-25 匿名只读调用 `initialize`、`tools/list`、`tools/call get_sub_domains`，没有用 key，没有调用 `search`、`batch_search`、`extract`、`score`。
- **核对方法**：
  - 官网页面用 `curl -sS -L` 抓 HTML 和同路径 `.md`，存到本机临时目录后逐段比对；HTML 去掉标签后核对可见文字。
  - 线上 MCP 用 Python 标准库发 JSON-RPC：`initialize`（`protocolVersion: "2025-06-18"`）→ `notifications/initialized` → `tools/list` → `tools/call get_sub_domains`。`get_sub_domains` 分 4 次批量调用覆盖全部 16 个垂类（`ip,finance,code`；`academic,legal,health,business,cybersecurity`；`energy,environment,agriculture,travel,film`；`gaming,resource,social_media`），另外单独测了一次 `domain="general"`。没有遇到限流。
  - 没有调用 `search`，所以所有“校验器实际怎么判”的结论只到旧实测为止，2026-12-25 没有新的搜索实测。

---

## 1. 工具清单

线上 `initialize` 返回：`serverInfo: {"name": "anysearch-mcp-server", "version": "1.0.0"}`，`protocolVersion: "2025-06-18"`。`tools/list` 返回 5 个工具，按返回顺序是：`batch_search`、`extract`、`get_sub_domains`、`score`、`search`。

| 工具 | 本地 docs.md（2026-12-09） | 官网页面（2026-12-25） | 线上 `tools/list`（2026-12-25） | 差异 |
|---|---|---|---|---|
| `search` | 有。MCP 表列 5 个工具，第一行是 `get_sub_domains`，`search` 在第二行。 | 有。`/docs/mcp-install` 的“4 available tools”和“What do the 4 tools do?”都列了 `search`；`/docs` 首页对比表 MCP Server 列也写 `search`。 | 有。 | 三份都有。 |
| `batch_search` | 有。 | 有。`/docs/mcp-install` 写“Run 1–5 independent queries in parallel.”；`/docs` 首页写“`batch_search` · 1–5 queries”。 | 有。 | 三份都有。 |
| `extract` | 有。 | 有。`/docs/mcp-install` 写“Convert a web page to Markdown.”；`/docs` 首页写 `extract`。 | 有。 | 三份都有。 |
| `get_sub_domains` | 有。 | 有。`/docs/mcp-install` 写“Look up the directory before setting parameters.”；`/docs` 首页写 `get_sub_domains`。 | 有。 | 三份都有。 |
| `score` | 有。MCP 表最后一行，写“线上工具要求同一轮内给每次成功搜索及每个成功的批量子查询评分……”。 | **没有**。`/docs/mcp-install` 的 HTML 和 `.md` 都写“4 available tools”，`CHECK 02` 写“4 tools available”，下面列的是 `search` `get_sub_domains` `batch_search` `extract`；“What do the 4 tools do?”也只列这 4 个。`/docs` 首页对比表 MCP Server 列同样只有 `search`、`get_sub_domains`、`batch_search`、`extract`。官网 `.md` 页面搜不到 `score`/`feedbacks` 这个工具（HTML 里出现的 `score` 是 Benchmark/FAQ 里的“评分”词，不是 MCP 工具）。 | 有。`tools/list` 第 4 个工具就是 `score`，描述开头写“MANDATORY: Call score in every interaction turn that uses search or batch_search.” | **官网少一个工具**：官网说 4 个，线上和本地 docs.md 都说 5 个。 |

**证据**：
- 官网 `/docs/mcp-install`（HTML 和 `.md` 都是）：“4 available tools”；“CHECK 02 / 4 tools available / `search` `get_sub_domains` `batch_search` `extract`”；“What do the 4 tools do?”。
- 官网 `/docs`（HTML 和 `.md` 都是）对比表：“Run a search | `POST /v1/search` | `search`”；“Discover capabilities | `GET /v1/sub-domains` | `get_sub_domains`”；“Independent queries | Client-side parallel requests | `batch_search` · 1–5 queries”；“Read a public URL | `POST /v1/extract` | `extract`”。
- 线上 `tools/list` 返回的工具名：`["batch_search","extract","get_sub_domains","score","search"]`。
- 本地 docs.md 的“MCP 接入”一节：“本次服务握手返回 `anysearch-mcp-server`、版本 `1.0.0`。`tools/list` 暴露以下五个工具。”

---

## 2. 每个工具的入参 schema

### 2.1 `search`

| 参数 | 本地 docs.md（2026-12-09） | 官网（2026-12-25） | 线上 MCP schema（2026-12-25） | 差异 |
|---|---|---|---|---|
| `query` | 必填。 | `/docs/mcp-install`：`string`，Required，“One natural-language query with a single intent.”；`/docs/api-endpoints/v1-search`（REST）：`string`，Required，“A non-empty search query.” | `required: ["query"]`；`type: "string"`；描述：“Search query with ONE intent only. Always use natural language.” schema 里没有 `minLength`。 | 三份都要求必填；线上 schema 没写 `minLength`，非空靠描述和上游校验。 |
| `max_results` | 可选；当前 schema 范围 1–10，默认 10。 | `/docs/mcp-install`：`integer`，Optional，“1–10; defaults to 10.”；`/v1-search`（REST）：`int`，Optional，默认 `10`，“Number of results, from 1 to 10.” | 可选；`type: "number"`（不是 `integer`）；`minimum: 1`，`maximum: 10`，`default: 10`；描述：“Number of results to return. Default 10, max 10.” | 范围和默认值三份一致；**类型写法不一致**：官网写 `integer`/`int`，线上 JSON Schema 写 `number`。 |
| `domain` | 可选。 | `/docs/mcp-install`：`string`，Optional，“A domain such as finance, academic, or cybersecurity; use values returned by get_sub_domains.” 没列枚举。 | 可选；`type: "string"`；**枚举 17 个**：`academic`、`agriculture`、`business`、`code`、`cybersecurity`、`energy`、`environment`、`film`、`finance`、`gaming`、`general`、`health`、`ip`、`legal`、`resource`、`social_media`、`travel`。描述：“OPTIONAL. Target domain. For vertical domains (anything other than \"general\"), MUST call get_sub_domains first to obtain valid sub_domain and params. For breaking / live / recent-days-or-weeks general web queries ONLY, pass domain=\"general\" with sub_domain=\"general.realtime\" directly (no get_sub_domains needed). Omit entirely for historical events, evergreen queries, or non-breaking general web searches.” | 官网没列枚举，线上有 17 值枚举（含 `general`）；本地 docs.md 没列枚举。 |
| `sub_domain` | 可选。 | `/docs/mcp-install`：`string`，Optional，“A subdomain routing key returned by the directory.” | schema 的 `required` 里没有它；`type: "string"`；描述：“OPTIONAL. Required when domain is provided. For vertical domains, MUST come verbatim from get_sub_domains output (never guess). For breaking/live/recent-days-or-weeks general web search ONLY, pass \"general.realtime\" directly with domain=\"general\" (no get_sub_domains needed). Omit for historical, evergreen, or non-breaking general search.” | **条件必填只写在描述里**：线上说“Required when domain is provided”，但 JSON Schema 的 `required` 只有 `query`。官网只说 Optional。 |
| `sub_domain_params` | 可选。 | `/docs/mcp-install`：`object`，Optional，“Use the parameter definitions returned by the directory; do not guess values.” | 可选；`type: "object"`，`additionalProperties: true`；描述：“OPTIONAL. Structured params from the get_sub_domains Parameters list. Only for vertical domains — never invent. Omit for general or general.realtime.” | 线上明确写“general 或 general.realtime 省略”；官网没写这条。 |
| `zone`、`language`、`format`、`tag`、`params` | 本地 docs.md 明确说“顶层 `zone`、`language`、`format` 属于 REST 搜索参数”。 | 只在 `/docs/api-endpoints/v1-search`（REST）里出现；`/docs/mcp-install` 的 `search` 表没有这 5 个。`/docs` 首页写“MCP and Skill parameters are not interchangeable with REST `tag` and `params`.” | **线上 MCP `search` schema 里没有这 5 个字段**。 | 边界清楚：这 5 个是 REST 参数，不是 MCP `search` 参数。详见第 5 节。 |

**补充（线上 `search` 工具描述里的路由规则）**：
- 线上 `search` 描述写“Before calling, pick the right route in strict priority order (Path 1 → Path 2 → Path 3)”；Path 1 是垂类，必须先 `get_sub_domains`；Path 2 是 `domain="general"`、`sub_domain="general.realtime"` 直连，不要 `get_sub_domains`、不要 `sub_domain_params`；Path 3 是省略 `domain` 和 `sub_domain` 的普通通用搜索。
- 线上 `search` 描述还写：“Required vertical params marked `(required)` in `get_sub_domains` output must never be omitted; pass `\"\"` if not applicable.” 本地 docs.md 第 4 节也写“目录允许字段不适用且通道要求保留键时才传 `\"\"`”。
- 线上 `search` 描述末尾有强制评分提示：“MANDATORY: Call score within this interaction turn... Submit every 10 pending successful searches before starting another search, and submit any remainder when this turn's searching ends... Count each successful batch_search sub-query separately, including empty results; exclude failed searches and extract calls.” 官网没有这段。

### 2.2 `batch_search`

| 参数 | 本地 docs.md（2026-12-09） | 官网（2026-12-25） | 线上 MCP schema（2026-12-25） | 差异 |
|---|---|---|---|---|
| `queries` | 必填数组；每项给出非空 `query` 及该项路由参数；最多 5 项。本地还写“官网及入参描述列 1–5 项，工具用途描述推荐 2–5 项”。 | `/docs/mcp-install`：`object[]`，Required，“1–5 query objects, using the same fields as search.”；“At most 5 queries per call. Each query should express a single intent.” | `required: ["queries"]`；`type: "array"`；`maxItems: 5`；**没有 `minItems`**；`items: {"type":"object","additionalProperties":true}`；`queries` 描述：“Array of 1–5 search requests. Each item requires `query` and can use: (1) vertical `domain` + `sub_domain` (+ `sub_domain_params`) from get_sub_domains, (2) direct real-time general `domain:\"general\"`, `sub_domain:\"general.realtime\"` (no get_sub_domains; ONLY for breaking/recent info), or (3) standard general (omit all domain fields; for historical, evergreen, or non-breaking web search).” | 数量上限三份都是 5；**下限说法打架**：官网和 `queries` 入参描述写 1–5，线上工具开头描述写“Parallel search — run 2–5 Anysearch queries in a single call.”，schema 没有 `minItems`。本地 docs.md 已经点出“官网及入参描述列 1–5 项，工具用途描述推荐 2–5 项”。 |
| 每项字段 | 每项非空 `query` + 路由参数；一个批次可混合多个垂类和通用查询；逐项处理成功、空结果及失败。 | “Each query object uses the same fields as search. A failure in one query does not block the others.” | `items` 只约束为 object，`additionalProperties: true`，没有逐项 schema；工具描述写“Maximum 5 queries per call; queries run in parallel and a single failure does not block others. If a query fails, re-check its `sub_domain` and `sub_domain_params` against the `get_sub_domains` output and retry only that query.” 还写“Vertical `domain`/`sub_domain`/`sub_domain_params` MUST come verbatim from `get_sub_domains` output. Required params not applicable to the query must be passed as `\"\"`.” | 线上对每项不做 JSON Schema 细化，靠描述约束；官网说“same fields as search”。 |

**补充**：线上 `batch_search` 描述末尾同样有强制 `score` 提示：“Count each successful batch_search sub-query separately, including empty results; exclude failed searches and extract calls.” 官网没有。

### 2.3 `extract`

| 参数 | 本地 docs.md（2026-12-09） | 官网（2026-12-25） | 线上 MCP schema（2026-12-25） | 差异 |
|---|---|---|---|---|
| `url` | 必填；单个 `url`，以 `http://` 或 `https://` 开头。 | `/docs/mcp-install`：`string`，Required，“The full http:// or https:// URL of an HTML webpage.”；`/docs/api-endpoints/v1-extract`（REST）：`string`，Yes，“A non-empty public absolute HTTP or HTTPS URL.” 还要求“Submit one JSON object containing only one non-empty `url` field. Unknown or duplicate fields are not accepted.”“Maximum request body size: `16 KiB`.”“Use `Content-Type: application/json`, without charset or with UTF-8. Omit Content-Encoding or set it to `identity`.”“There are no request parameters for format, Cookies, custom fetch headers or browser operations.” | `required: ["url"]`；`type: "string"`；描述：“The page URL to fetch. Must start with http:// or https://.” `outputSchema` 要求 `url`、`title`、`content` 三个字符串字段。 | 三份都只要求一个 `url`；官网安装页写“HTML webpage”，线上写“page URL”，官网 REST 页写“public absolute HTTP or HTTPS URL”。格式支持范围见第 3 节。 |

### 2.4 `get_sub_domains`

| 参数 | 本地 docs.md（2026-12-09） | 官网（2026-12-25） | 线上 MCP schema（2026-12-25） | 差异 |
|---|---|---|---|---|
| `domain` | 可选；单个 `domain` 或最多 5 个垂类的 `domains` 数组，两者同时提供时数组优先。 | `/docs/mcp-install`：`string`，Required 列写“Choose one”，“Look up one domain.”；下面写“Use either domain or domains.” | 可选；`type: "string"`；**枚举 16 个垂类**（不含 `general`）：`academic`、`agriculture`、`business`、`code`、`cybersecurity`、`energy`、`environment`、`film`、`finance`、`gaming`、`health`、`ip`、`legal`、`resource`、`social_media`、`travel`；描述：“Filter by a single vertical domain (do not pass \"general\"). Ignored if domains is provided.” | 官网没列枚举，线上枚举排除 `general`；官网说“Choose one”，线上说 `domains` 优先、`domain` 被忽略。 |
| `domains` | 可选；最多 5 个垂类的数组；两者同时提供时数组优先。 | `/docs/mcp-install`：`string[]`，Required 列写“Choose one”，“Look up up to 5 domains in one request.” | 可选；`type: "array"`；`maxItems: 5`；`items` 枚举同上 16 个垂类；描述：“Batch query up to 5 vertical domains in one call (do not pass \"general\"). Takes priority over domain.” | 数量上限 5 一致；官网说二选一，线上说数组优先；线上 schema 的 `required` 是空数组 `[]`，没有 `oneOf`/`anyOf` 强制二选一。 |
| 两者都不传 | 本地没写。 | 官网说“Choose one”。 | schema 允许（`required: []`），实际行为未测。 | 未核对项。 |

**线上实测 `get_sub_domains(domain="general")`**：返回 `isError: true`，文本是：

> `Invalid domain "general": get_sub_domains is only for vertical domains. For general web search, call search directly without get_sub_domains.`

**返回形式**：本地 docs.md 写“返回每个标签的用途和字段说明”；官网 `/docs/mcp-install` 写“Returns a Markdown table of subdomains, descriptions, and parameter definitions.”；线上实际返回 Markdown 文本，每个 domain 一段 `## <domain> Domain Capabilities (N available)`，每个 `sub_domain` 一段 `### <sub_domain>`，下面有描述和 `**Parameters:**` 列表，必填参数标 `(required)`，响应带 `_meta.request_id`。

### 2.5 `score`

| 参数 | 本地 docs.md（2026-12-09） | 官网（2026-12-25） | 线上 MCP schema（2026-12-25） | 差异 |
|---|---|---|---|---|
| `feedbacks` | 必填数组；每批 1–10 项；每项包含 1–64 字符的 `request_id` 和 1–5 的整数 `score`。 | **官网没有 `score` 工具，也没有 `feedbacks` 字段**。 | `required: ["feedbacks"]`；顶层 `additionalProperties: false`；`feedbacks` 为 `array`，`minItems: 1`，`maxItems: 10`；每项 `type: "object"`，`additionalProperties: false`，`required: ["request_id","score"]`；`request_id`：`string`，`minLength: 1`，`maxLength: 64`；`score`：`integer`，`minimum: 1`，`maximum: 5`。 | 本地和线上一致；官网完全没写。 |
| 调用规则 | 本地写“线上工具要求同一轮内给每次成功搜索及每个成功的批量子查询评分，含成功空结果；排除失败查询和正文提取。累计 10 条先提交，轮次结束前提交余量。从结果末尾或 `_meta` 取真实 ID，避免重复提交。” | 官网没有。 | 线上描述写“MANDATORY: Call score in every interaction turn that uses search or batch_search.”；“During the turn: as soon as 10 successful searches are pending, call score for those 10 before starting another search.”；“At the end of the turn's searching: submit all remaining pending feedback before sending your final response, even if only one search is pending...”；“Count one successful search call as one search, and each successful batch_search sub-query as one search. Each needs its own request_id and score. Successful searches with empty results count too; failed searches and extract calls do not.”；“Each call must contain 1-10 entries. Never send an empty batch. Do not resubmit request_ids already queued.”；“Feedback is free and never consumes quota or credits. A queued response acknowledges receipt, not database persistence.” 评分标准 5 到 1 五档。 | 本地 docs.md 是线上规则的浓缩版，基本一致；官网缺整个工具。 |

---

## 3. `extract` 支持/不支持的格式、截断规则和上限

### 3.1 格式支持对比

| 来源 | 支持什么 | 不支持什么 | 原话/字段 |
|---|---|---|---|
| 本地 docs.md（2026-12-09）REST 段 | HTML/XHTML、纯文本、JSON、Markdown | PDF、Office、媒体二进制 | “REST Extract 支持 HTML/XHTML、纯文本、JSON 和 Markdown；PDF、Office 和媒体二进制在支持范围之外。” |
| 本地 docs.md（2026-12-09）MCP 段 | HTML/XHTML、纯文本、JSON、Markdown | 没列完整不支持清单；只说超大的 JSON/Markdown 按工具说明可能报错 | “线上工具与 MCP README 声明支持 HTML/XHTML、纯文本、JSON、Markdown。HTML 与纯文本可能在 50,000 字符处截断，超大的 JSON 或 Markdown 按工具说明可能报错。官网安装页仅说明 HTML，验收以本通道的工具说明及实测记录为据。” |
| 官网 `/docs/api-endpoints/v1-extract` HTML 页（2026-12-25） | HTML/XHTML、纯文本、JSON、Markdown、PDF | “Binary files, such as images, audio and video, are not supported.”（没提 Office，也没提扫描版 PDF） | “Supported content \| HTML/XHTML, plain text, JSON, Markdown and PDF.”；“Unsupported content \| Binary files, such as images, audio and video, are not supported.” |
| 官网 `/docs/api-endpoints/v1-extract` `.md` 页（2026-12-25） | 同上：HTML/XHTML、纯文本、JSON、Markdown、PDF | 同上：二进制文件（图片、音频、视频）不支持 | 与 HTML 页同一句：“Supported content \| HTML/XHTML, plain text, JSON, Markdown and PDF.” |
| 官网 `/docs/mcp-install` HTML 和 `.md`（2026-12-25） | 只写 HTML 网页，返回 Markdown | 明确说 PDF 和通用文件解析不支持 | 工具表：“url \| string \| Required \| The full http:// or https:// URL of an HTML webpage.”；正文：“Only HTML pages are supported. Content longer than 50,000 characters is truncated.”；FAQ：“extract supports HTML webpages and returns Markdown. Content exceeding 50,000 characters is truncated. It does not provide PDF or general-purpose file parsing.” |
| 官网 `/docs/changelog`（2026-12-09 条目，页面 Published 2026-12-22T03:36:00Z） | PDF 全文提取；结构化文本格式包括 XML、CSV、TSV、YAML、Wiki | 没写不支持清单 | “`POST /v1/extract` now supports PDF full-text extraction and structured text formats including XML, CSV, TSV, YAML, and Wiki.” |
| 线上 MCP `extract` 工具描述（2026-12-25） | HTML/XHTML、文本型 PDF、纯文本、Markdown、JSON、XML（含 RSS/Atom/Sitemap）、CSV/TSV、YAML、Wiki 文本 | 扫描版/加密 PDF（无 OCR）、Office 文档（DOC/DOCX、XLS/XLSX、PPT/PPTX）、图片、音频/视频、压缩包、流媒体、播放列表、其他二进制格式 | “Supported: HTML/XHTML, text-based PDF, plain text, Markdown, JSON, XML (including RSS/Atom/Sitemap), CSV/TSV, YAML, and Wiki text.”；“Unsupported: scanned/encrypted PDFs (no OCR), Office documents (DOC/DOCX, XLS/XLSX, PPT/PPTX), images, audio/video, archives, streaming media, playlists, and other binary formats.” |

**这里要纠正地图 #1012 里的一条旧观察**：地图 Notes 写“官网 `/docs/api-endpoints/v1-extract` 的 HTML 页写 PDF 不支持；同一页的 `.md` 版、2026-12-09 changelog 和线上 MCP `extract` 描述都说支持文本型 PDF”。2026-12-25 实际抓取时，**`/v1/extract` 的 HTML 页和 `.md` 页都写 PDF 支持**（“HTML/XHTML, plain text, JSON, Markdown and PDF.”）。写“PDF 不支持”的是 **`/docs/mcp-install` 的 HTML 和 `.md` 两版**（“Only HTML pages are supported... It does not provide PDF or general-purpose file parsing.”）。所以真正的冲突是：`/docs/mcp-install` 对 `extract` 的说法，和 `/docs/api-endpoints/v1-extract`、changelog、线上 MCP `extract` 描述对不上；不是 `/v1/extract` 的 HTML 和 `.md` 互相打架。

另外，官网 `/v1/extract` 页只写到 PDF，没有写 XML/CSV/TSV/YAML/Wiki；XML/CSV/TSV/YAML/Wiki 只出现在 2026-12-09 changelog 和线上 MCP `extract` 描述里。本地 docs.md 连 PDF 都还写成“不支持”，也没有 XML/CSV/TSV/YAML/Wiki。

### 3.2 截断规则和上限对比

| 来源 | 上限 | HTML/纯文本截断 | JSON/Markdown 截断 | 其他上限/说明 |
|---|---|---|---|---|
| 本地 docs.md（2026-12-09） | 50,000 个 Unicode 字符 | 截断时带标记 | 保留前缀且无标记；截断后的正文 JSON 可能无法解析 | “源输入大小限制与成功输出截断需分别测试。” REST 请求体只需 URL；MCP 段说“超大的 JSON 或 Markdown 按工具说明可能报错”。 |
| 官网 `/v1/extract` HTML 和 `.md`（2026-12-25） | `content` 限制 50,000 字符，按 Unicode 字符计，不是字节或 token；“A Chinese character or English letter usually counts as one; some emoji and combined characters count as several.” | “Truncation adds `...(content truncated)` within the limit. HTML can be shorter to preserve structure.” | “Keep the first 50,000 characters (counted as Unicode characters) without a marker or structural repair. Truncated JSON content may not parse.” | “The response only contains `url`, `title` and `content`. There is no separate truncation indicator or returned-character-count field.”；“The default total processing time limit is 30 seconds. Request parameters cannot change this limit.”；“Maximum request body size: 16 KiB.”；“The 16 KiB request-body limit, source-input limits and output-content limit are separate constraints.” |
| 官网 `/docs/mcp-install` HTML 和 `.md`（2026-12-25） | 50,000 字符 | 只说“Content longer than 50,000 characters is truncated.” 没分格式 | 没分格式 | FAQ 重复“Content exceeding 50,000 characters is truncated.”；没提 30 秒、16 KiB、截断标记。 |
| 官网 `/docs/changelog`（2026-12-09 条目） | 没提 | 没提 | 没提 | 只提格式支持。 |
| 线上 MCP `extract` 描述（2026-12-25） | 50,000 字符 | 没单独写 HTML/纯文本标记规则 | “Output may be truncated at 50,000 characters (JSON/XML/Markdown returns a 50,000-character prefix without a truncation marker)” | “oversized source responses return an error.” 没提 30 秒、16 KiB；`url` 必须以 `http://` 或 `https://` 开头。 |

**其他访问边界（官网 `/v1/extract` 页）**：
- “Redirects | HTTP redirects are supported within safety and count restrictions. data.url remains the original submitted URL.”
- “JavaScript rendering | The server automatically determines whether a page needs rendering. Not every page is rendered, and request parameters cannot specify rendering.”
- “Login and paid content | No login, account/password or user-session capability. Full articles behind login or payment are not guaranteed.”
- “Successful extraction | May return a currently visible login or verification page. Success does not guarantee the complete target article.”
- “Response format | The outer response is JSON; content contains a supported text format. Specifying the content format is not supported.”
- FAQ：“Can I request Markdown output? No. The request only accepts url. Search’s format parameter does not apply to Extract.”
- 错误码：400 Invalid URL or request body；401 Invalid Authorization or API Key（无效凭据不回退匿名）；402 配额耗尽；403 API Key 过期/账户禁用/禁止访问；422 Unable to extract content，`error_code: "extract_failed"`；429 限流。

---

## 4. `domain` / `sub_domain` 词表

### 4.1 17 个顶层 domain、16 个垂类、37 个垂类标签

| 来源 | 顶层 domain | 垂类 | 标签数 | 参数定义数 | 原话/字段 |
|---|---|---|---|---|---|
| 本地 docs.md（2026-12-09） | 17 个：`general`、`resource`、`social_media`、`finance`、`academic`、`legal`、`health`、`business`、`cybersecurity`、`ip`、`code`、`energy`、`environment`、`agriculture`、`travel`、`film`、`gaming` | 16 个（去掉 `general`） | 37 个垂类标签 + 2 个通用标签 = 39 个标签 | 171 个参数定义（REST `topology_version=49` 和 MCP 垂类发现都写 171） | “匿名 REST 目录，`topology_version=49` \| **17 个领域、39 个标签、171 个参数定义**，含 37 个垂类标签和 2 个通用标签”；“匿名 MCP 垂类发现 \| **16 个垂类、37 个垂类标签、171 个参数定义**”；“官网静态标签表 \| **17 个领域、43 个标签**” |
| 官网 `/docs/api-endpoints/v1-sub-domains` HTML 和 `.md`（2026-12-25） | 17 个：`general`、`resource`、`social_media`、`finance`、`academic`、`legal`、`health`、`business`、`ip`、`code`、`energy`、`environment`、`agriculture`、`travel`、`film`、`gaming`、`cybersecurity` | 16 个（去掉 `general`） | “Tags (39, grouped by domain)”：37 个垂类标签 + `general.general`、`general.realtime` 2 个通用标签 | 官网静态页不列每个标签的参数定义，只写“Query `GET /v1/sub-domains` for live descriptions and parameter definitions.” | “Domains (17)”；“Tags (39, grouped by domain)”；“The `general` domain provides 2 capability tags: `general.general` and `general.realtime`.” |
| 线上 MCP `get_sub_domains`（2026-12-25） | `get_sub_domains` 的 `domain`/`domains` 枚举只有 16 个垂类，不含 `general`；`search.domain` 枚举有 17 个（含 `general`） | 16 个：`academic`、`agriculture`、`business`、`code`、`cybersecurity`、`energy`、`environment`、`film`、`finance`、`gaming`、`health`、`ip`、`legal`、`resource`、`social_media`、`travel` | 37 个垂类标签（本次逐项拉取：code 3、finance 6、ip 1、academic 2、business 3、cybersecurity 4、health 3、legal 3、agriculture 1、energy 2、environment 1、film 1、travel 2、gaming 2、resource 2、social_media 1） | **185 个参数定义**（本次逐项计数） | `get_sub_domains` 返回的每个 domain 标题写 `## <domain> Domain Capabilities (N available)`；`search` 的 `domain` 枚举含 `general`；`get_sub_domains` 枚举不含 `general`，且描述写“do not pass \"general\"”。 |

**差异**：
1. **参数定义数**：本地 docs.md 写 171，线上 2026-12-25 是 185，多了 14 个。按领域拆：`finance` 52 → 55（`finance.fundamental` 多 `model`、`cik` 2 个；`finance.news` 多 `news_src` 1 个）；`business` 16 → 25（`business.company` 多 `domain`、`location`、`employees`、`industry`、`funding_stage`、`technology` 6 个；`business.jobs` 多 `domain`、`company`、`company_id` 3 个）；`energy` 11 → 13（`energy.electricity` 多 `keyword` 1 个；`energy.production` 多 `type` 1 个）。其他领域计数与本地 docs.md 一致。
2. **官网静态标签数**：本地 docs.md 写“官网静态标签表 17 个领域、43 个标签”，2026-12-25 官网 `/v1/sub-domains` 写“Tags (39, grouped by domain)”，只列 39 个（37 垂类 + 2 通用）。
3. **官网列出的其他通用标签**：本地 docs.md 写“`general.biz_cn`、`general.biz_fallback`、`general.biz_intl`、`general.external`、`general.self` 已列在官网静态表”。2026-12-25 官网 `/v1/sub-domains` 的 `general` 只有 `general.general` 和 `general.realtime` 两个，搜不到这 5 个名字；线上 MCP 也没有这 5 条路由。
4. **REST 目录未复核**：本地 docs.md 的 REST `topology_version=49`、`topology_generation=b2ec514e-dd36-4adc-b20a-1b64c6ff9808`、171 个参数定义是 2026-12-09 的快照；本次只调了 MCP `get_sub_domains`，没有重新拉 REST `/v1/domains` 或 `/v1/sub-domains`，所以 REST 侧 2026-12-25 是否也是 185 个参数未核对。

### 4.2 `general.realtime` 直连路由

| 来源 | 怎么说 |
|---|---|
| 本地 docs.md（2026-12-09） | “实时通用搜索 \| 官网和 REST 目录均列出 `general.realtime`。MCP 查近期事件时直接传 `domain="general"`、`sub_domain="general.realtime"`，省略 `sub_domain_params`，无需调用垂类发现。”；“普通搜索 \| REST 和 MCP 的默认请求均只需非空 `query`。REST 目录同时列出 `general.general`。MCP 普通搜索省略领域字段。” |
| 官网（2026-12-25） | `/docs/api-endpoints/v1-sub-domains` 的标签表列了 `general.general` 和 `general.realtime`，并写“The `general` domain provides 2 capability tags: `general.general` and `general.realtime`.”；“A standard general Search request can omit `tag` and submit `query` alone for intent-based routing. To target a specific general channel explicitly, select one of the tags above and query `GET /v1/sub-domains?domain=general` for its parameter definitions.” `/docs/mcp-install` 和 `/docs/api-endpoints/v1-search` 没有提 `general.realtime` 直连。 |
| 线上 MCP（2026-12-25） | `initialize` 的 `instructions` 写：“### 2. Real-Time General Search (DIRECT — NO `get_sub_domains` needed) Use `search(query=\"...\", domain=\"general\", sub_domain=\"general.realtime\")` ONLY when the answer depends on **fresh / live / very recent** general web info... Do NOT call `get_sub_domains` for `general.realtime` and do NOT pass `sub_domain_params`. Do NOT use `general.realtime` for historical events (past months/years) or non-time-sensitive fallback web searches.” `search` 描述写“✅ DIRECT EXCEPTION: `domain=\"general\"`, `sub_domain=\"general.realtime\"` is a built-in real-time search route. Call it DIRECTLY without `get_sub_domains` and without `sub_domain_params`.” `search.sub_domain` 描述写“For breaking/live/recent-days-or-weeks general web search ONLY, pass \"general.realtime\" directly with domain=\"general\" (no get_sub_domains needed).” `search.sub_domain_params` 描述写“Omit for general or general.realtime.” `get_sub_domains` 描述写“Do NOT call this for `general` or `general.realtime` (call `search` with `domain=\"general\"`, `sub_domain=\"general.realtime\"` directly instead).” 实测 `get_sub_domains(domain="general")` 返回 `isError: true`，文本是 `Invalid domain "general": get_sub_domains is only for vertical domains. For general web search, call search directly without get_sub_domains.` |

**差异**：本地 docs.md 和线上 MCP 都明确支持 `general.realtime` 直连；官网只在 REST 标签表里列了这个标签，MCP 安装页没有写这条直连规则。

### 4.3 `ip.patent` 与旧 `ip.global`

| 来源 | 怎么说 |
|---|---|
| 本地 docs.md（2026-12-09） | 附录“知识产权（`ip`）”只有 `ip.patent` 一个标签，参数 6 个：`type`（否，GlobalPatent）、`keyword`（否）、`applicant`（否）、`date_start`（否）、`ipc`（否）、`cpc`（否）。说明写“按主题查已公开的专利著录记录。applicant、ipc、cpc、date_start 四个筛选最多选一项。” |
| 官网（2026-12-25） | `/docs/api-endpoints/v1-sub-domains` 的“Intellectual property (ip) — 1 tag”只列 `ip.patent`；没有 `ip.global`。`/docs/changelog` 2026-12-04 条目写“Updated Domains & Query Tags with new capabilities across cybersecurity, film, code, video, and legal, plus streamlined legacy names.”（没点名 `ip.global`）。 |
| 线上 MCP `get_sub_domains(domain="ip")`（2026-12-25） | 返回 `## ip Domain Capabilities (1 available)`，只有 `### ip.patent`，描述“Search published patent bibliographic records by topic.”；参数 6 个：`type`（Patent search category: GlobalPatent）、`keyword`（Optional structured keyword; overrides the search query when supplied）、`applicant`（Optional; cannot be combined with ipc, cpc, or date_start）、`date_start`（Optional; cannot be combined with applicant, ipc, or cpc）、`ipc`（Optional; cannot be combined with applicant, cpc, or date_start）、`cpc`（Optional; cannot be combined with applicant, ipc, or date_start）。没有 `ip.global`。 |
| 仓里旧快照（不是三份来源，但能看出旧名） | `docs/vertical-domains.md` 的“What the Upstream Accepts”写“`ip.global` is the only `ip` sub-domain. It gathers global patents and traces patent families through EPO DOCDB/INPADOC... Its parameters are `type` (e.g. `GlobalPatent`), `keyword`, `applicant`, `ipc` (IPC/CPC class, e.g. `H01L`), and `date_start` (`YYYYMMDD`).” 并注明这是 2026-11-07 的 live probe。`docs/eval/ip-corpus-probe-2026-11-07.md` 的“Raw vocabulary table”也是 `### ip.global`，5 个参数（没有 `cpc`）。 |

**差异**：旧快照是 `ip.global`（5 个参数，无 `cpc`）；2026-12-25 三份来源（本地 docs.md、官网、线上 MCP）都只有 `ip.patent`（6 个参数，多了 `cpc`）。仓里 `docs/vertical-domains.md` 和 `docs/eval/ip-corpus-probe-2026-11-07.md` 还停在 `ip.global`。

### 4.4 `cybersecurity` 与旧 `security`

| 来源 | 怎么说 |
|---|---|
| 本地 docs.md（2026-12-09） | 附录“网络安全（`cybersecurity`）”4 个标签：`cybersecurity.asset`（`target` 是）、`cybersecurity.malware`（`ioc` 是）、`cybersecurity.threat_intel`（`target` 是，`type` 否）、`cybersecurity.vuln`（`type` 是，`value` 是）。 |
| 官网（2026-12-25） | `/docs/api-endpoints/v1-sub-domains` 的“Domains (17)”列 `cybersecurity`；“Cybersecurity (cybersecurity) — 4 tags”列 `cybersecurity.asset`、`cybersecurity.malware`、`cybersecurity.threat_intel`、`cybersecurity.vuln`。没有 `security`。`/docs/changelog` 2026-12-04 条目写“new capabilities across cybersecurity, film, code, video, and legal, plus streamlined legacy names.” |
| 线上 MCP `get_sub_domains(domain="cybersecurity")`（2026-12-25） | 返回 `## cybersecurity Domain Capabilities (4 available)`，4 个标签和参数与本地 docs.md 一致：`cybersecurity.asset`（`target` required）、`cybersecurity.malware`（`ioc` required）、`cybersecurity.threat_intel`（`target` required，`type` optional，可选 `ip / domain / url / hash / actor / technique / software / campaign`，省略自动识别）、`cybersecurity.vuln`（`type` required：`cve`、`commit`、`package`；`value` required；每次最多 5 个 CVE 或 1000 个 package）。 |
| 仓里旧快照（不是三份来源） | `docs/vertical-domains.md` 的“What the Upstream Accepts”写“These are the 17 top-level domain values (the enum on `search.domain`): `academic` `agriculture` `business` `code` `energy` `environment` `film` `finance` `gaming` `general` `health` `ip` `legal` `resource` `security` `social_media` `travel`”，并注明是 2026-09-25 的 live probe。`docs/eval/vertical-domain-contract-2026-09-25.md` 的“Vocabulary and parameter constraints (2026-09-25)”也写 17 值词表含 `security`。 |

**差异**：旧快照顶层 domain 是 `security`；2026-12-25 三份来源都是 `cybersecurity`。仓里 `docs/vertical-domains.md` 和 `docs/eval/vertical-domain-contract-2026-09-25.md` 还停在 `security`。

### 4.5 `code.qa` 新增

| 来源 | 怎么说 |
|---|---|
| 本地 docs.md（2026-12-09） | 附录“开发者（`code`）”3 个标签：`code.doc`、`code.qa`、`code.snippet`，共 12 个参数定义。`code.qa` 参数：`library`（否）、`precision`（否）、`read_id`（否）。说明写“搜索 GitHub Issues 和 Discussions 中的问题、报错或讨论。” |
| 官网（2026-12-25） | `/docs/changelog` 2026-12-16 条目：“Added the `code.qa` sub-domain for engineering Q&A and troubleshooting discussions; the code domain now spans `code.doc` (technical docs), `code.qa` (engineering Q&A), and `code.snippet` (code snippets). Available via API, MCP, and Skill...” `/docs/api-endpoints/v1-sub-domains` 的“Code (code) — 3 tags”列 `code.doc`、`code.qa`、`code.snippet`。 |
| 线上 MCP `get_sub_domains(domain="code")`（2026-12-25） | 返回 `## code Domain Capabilities (3 available)`：`code.doc`、`code.qa`、`code.snippet`。`code.qa` 描述：“Search GitHub Issues and Discussions for programming errors, stack traces, regressions, and engineering Q&A. library is optional: pass an exact owner/repo to scope the search, or omit it to search across repositories. Put the error, symptom, or question in query. This tag returns only Issue/Discussion results and does not inject a README. Optional two-step read: use query only for normal searches and omit precision/read_id. Only if the summary is insufficient and the full Issue/Discussion thread is needed, set precision=true to receive a read_id, then call the same tag with read_id and a non-empty query placeholder (query is ignored only on that second call). read_kind is inferred automatically and is not required.” 参数 3 个：`library`、`precision`、`read_id`。 |

**差异/日期矛盾**：官网 changelog 说 `code.qa` 是 2026-12-16 新增的；本地 docs.md 文件头写“核实日期：2026-12-09（UTC+8）”，但它的附录已经包含 `code.qa`。要么本地 docs.md 的“核实日期”不是最后一次更新时间，要么 changelog 日期和实际发布时间有出入；引用本地 docs.md 的日期时要留意这一点。三份来源在“现在有 `code.qa`”这件事上一致。

### 4.6 `finance.calendar` 当前参数

官网 `/docs/api-endpoints/v1-sub-domains` 只列标签名 `finance.calendar`，不列参数；参数以线上 `get_sub_domains(domain="finance")` 为准。本地 docs.md 附录有 2026-12-09 的快照。

**线上 2026-12-25 `finance.calendar` 参数（9 个）**：

| 参数 | 线上必填标记 | 线上原话/条件 | 本地 docs.md（2026-12-09） | 差异 |
|---|---|---|---|---|
| `type` | `(required)` | “Required. CN: earnings,dividends,ipos,economic,forecast,express,trade_cal,corporate_action; US: earnings,dividends,ipos,economic; HK: earnings,dividends,economic. HK ipos and all GLOBAL types are unsupported.” | 是；CN 支持 earnings、dividends、ipos、economic、forecast、express、trade_cal、corporate_action；US 支持 earnings、dividends、ipos、economic；HK 支持 earnings、dividends、economic。 | 枚举一致；线上多写“HK ipos and all GLOBAL types are unsupported”。 |
| `market` | `(required)` | “Required uppercase CN, US or HK. GLOBAL is unsupported. This is the event/security market, not the currency.” | 是；CN、US 或 HK，使用大写市场码。 | 一致；线上多写“GLOBAL is unsupported”和“不是货币”。 |
| `symbol` | 无标记（描述说条件必填） | “Optional exact company code only for earnings,dividends,ipos,forecast,express or corporate_action. CN: six digits plus .SH/.SZ/.BJ; HK: four or five digits plus .HK; US: uppercase exchange ticker using letters/digits and internal . or -. Bare CN/HK digits, company names and cross-market codes are invalid. If supplied, only that code may match; omit for economic and trade_cal.” | 否；earnings、dividends、ipos、forecast、express、corporate_action 可指定该市场的精确证券代码。 | 适用类型一致；线上多了代码格式和非法写法说明。 |
| `exchange` | 无标记（描述说条件必填） | “Required only for CN trade_cal; exact codes SSE,SZSE,CFFEX,SHFE,CZCE,DCE,INE. Omit for every other type.” | 否；CN 的 trade_cal 必填 SSE、SZSE、CFFEX、SHFE、CZCE、DCE、INE 之一。 | 一致。 |
| `date_range` | `(required)` | “Required for every calendar type. Two inclusive dates YYYY-MM-DD..YYYY-MM-DD, no open ends. The event date field is fixed per type and stated on each card — callers cannot select it. Earnings/dividends/ipos/corporate_action filter by that fixed event date, and pledge uses the latest published weekly report date. Economic events use the event calendar day in the requested market (CN Asia/Shanghai, US America/New_York, HK Asia/Hong_Kong); forecast/express use announcement date and trade_cal uses trading date. US event windows have at most 90 inclusive days; divide larger windows. Do not replace this with a fiscal report_period.” | 是；两个闭合日期 YYYY-MM-DD..YYYY-MM-DD。美国事件窗口最多 90 个日历日（含首尾）。 | 必填和 90 天一致；线上多了“事件日期字段固定、不能自选”、时区、pledge 用周报日、不能拿 report_period 替代等说明。 |
| `report_period` | 无标记（描述说条件必填） | “Required only for CN earnings,forecast,express. Exact fiscal period YYYY,YYYYQ1..YYYYQ4 or YYYY-MM-DD where the date is the last day of Mar/Jun/Sep/Dec, never the event publication date. It selects fiscal-period candidates; date_range still filters each candidate's selected event date. Omit for all other types/markets.” | 否；CN 的 earnings、forecast、express 必填，使用 YYYY、YYYYQ1 至 YYYYQ4 或季度末 YYYY-MM-DD。仍要提供事件的 date_range。 | 一致；线上多写“日期必须是 3/6/9/12 月最后一天，不是公告日”。 |
| `event_type` | 无标记（描述说条件必填） | “Required only for CN corporate_action: repurchase,holder_trade,pledge,unlock. pledge uses the latest published weekly snapshot within date_range. Omit elsewhere.” | 否；CN 的 corporate_action 必填 repurchase、holder_trade、pledge、unlock 之一。其他类型省略。 | 一致；线上多写 pledge 用 date_range 内最新已发布周报快照。 |
| `event` | 无标记 | “Only economic: nonempty event-name literal substring, case-insensitive after trimming outer spaces. A literal * or an empty value is invalid; other punctuation is literal, never a regular expression or wildcard. Event name, currency if supplied, market and date_range must all match. Omit for every other type.” | 否；仅 economic，使用非空事件名子串，忽略大小写，按字面匹配。 | 一致；线上多写 `*` 或空值非法、不是正则/通配符、要同时匹配货币/市场/日期。 |
| `currency` | 无标记 | “Only economic: nonempty uppercase three-letter ISO 4217 currency code, e.g. USD,CNY,HKD; exact match to each returned currency code after case normalization. Omission means no currency filter; a supplied empty value is invalid. Currency does not select market; omit for every other type.” | 否；仅 economic 接受非空 ISO 4217 三字母货币码；省略时不筛选币种。 | 一致；线上多写要大写、空值非法、货币不选市场。 |

**小结**：`finance.calendar` 的参数名和必填标记本地 docs.md 与线上 2026-12-25 一致（9 个参数，`type`、`market`、`date_range` 必填，`exchange`/`report_period`/`event_type` 条件必填）；差异主要是线上描述更细，以及线上明确写“HK IPO 和 GLOBAL 不支持”。

### 4.7 `finance.fundamental` 当前参数

**线上 2026-12-25 `finance.fundamental` 参数（11 个）**：

| 参数 | 线上必填标记 | 线上原话/条件 | 本地 docs.md（2026-12-09） | 差异 |
|---|---|---|---|---|
| `type` | `(required)` | “Required. CN: income,balance,cashflow,metrics,holder,fund_holding; US: overview,income,balance,cashflow,metrics,ratios,dcf,ratings,estimates,fund_holding,regulatory_filing,insider_trading,institutional_ownership; HK: overview,income,balance,cashflow,metrics,ratios,dcf,ratings,estimates,fund_holding. No other market/type pair, in particular CN overview, is supported.” | 是；三个市场均支持 income、balance、cashflow、metrics、fund_holding。CN 另支持 holder；US/HK 另支持 overview、ratings、estimates；US 另支持 regulatory_filing。 | **线上多了 4 类**：`ratios`、`dcf`（US/HK）、`insider_trading`、`institutional_ownership`（US）；线上明确写 CN overview 不支持。 |
| `market` | `(required)` | “Required uppercase CN, US or HK. GLOBAL is unsupported. CN overview and HK regulatory_filing are unsupported.” | 是；CN、US 或 HK，大写。 | 一致；线上多写 GLOBAL 不支持、CN overview 和 HK regulatory_filing 不支持。 |
| `symbol` | 无标记（描述说条件必填） | “Exact listed code. Required for all types except US insider_trading (aggregation=individual) and US institutional_ownership (aggregation=individual, latest filings or cik lookup); also required when aggregation=summary. CN company/ETF: six digits plus .SH/.SZ/.BJ, e.g. 600000.SH; CN fund may also use .OF. HK: four or five digits plus .HK, e.g. 0700.HK or 2800.HK. US stock/ETF: uppercase exchange ticker using letters/digits and internal . or -, e.g. AAPL or SPY. For fund_holding supply a fund/ETF code, not a company code. Bare CN/HK digits and company names are invalid; a well-formed code with no matching data yields no results, not another security.” | 是；证券的精确上市代码。CN 使用六位代码及交易所后缀，基金可用 .OF；HK 为四或五位代码加 .HK；US 使用大写 ticker。基金持仓使用基金／ETF 代码。 | **必填说法不同**：本地 docs.md 把 `symbol` 标成“是”（无条件必填）；线上参数列表没有给 `symbol` 标 `(required)`，但描述说除 US `insider_trading`（individual）和 US `institutional_ownership`（individual/latest 或 cik 查询）外都必填，`aggregation=summary` 时也必填。线上多了 CN `.SH/.SZ/.BJ`、US 内部 `.`/`-`、裸代码/公司名非法、无数据返回空结果等说明。 |
| `report_period` | 无标记 | “For income,balance,cashflow,metrics,ratios and CN holder: exact fiscal YYYY or YYYYQ1..YYYYQ4 (ratios with report_basis=ttm must omit report_period). Income/balance/cashflow and CN holder may also use exact report-end YYYY-MM-DD; CN dates must be the last day of Mar/Jun/Sep/Dec, US/HK statement dates must match actual fiscal ends. US/HK estimates: only exact target-period date YYYY-MM-DD, with report_basis required; otherwise select nearest upcoming or latest past date. US insider_trading (aggregation=summary only): optional YYYY or YYYYQn. US institutional_ownership (when symbol or cik is supplied): optional YYYYQn; omission selects the latest 13F quarter with a one-quarter fallback. Required with selection=report_end_date. CN metrics with a period returns only that period's indicators; omission returns latest valuation and report indicators with separate dates. Omit for overview,dcf,ratings,fund_holding,regulatory_filing; never use publication dates here.” | 否；财报、指标及 CN holder 可用会计年 YYYY 或季度 YYYYQn。报表与 CN holder 还可用准确报告期末日期。US/HK estimates 仅接受准确目标期日期，需配合 report_basis。申报文件使用 date_range。 | 线上多了 `ratios`、US `insider_trading`（summary）、US `institutional_ownership` 的用法；多了 CN 日期必须是季末、US/HK 报表日期必须匹配实际财年结束、`ratios` 配 `ttm` 时必须省略 `report_period`、`selection=report_end_date` 时必填、CN metrics 省略时返回最新估值和报告指标等。 |
| `report_basis` | 无标记 | “income/cashflow in CN,US,HK: annual,single_quarter,cumulative,ttm; balance in CN,US,HK: annual,single_quarter; metrics/estimates only in US/HK: annual,single_quarter; ratios only in US/HK: annual (default), single_quarter, ttm (omit report_period when ttm). CN metrics and CN holder must omit this field. For statements/US-HK metrics/ratios, omitted basis with report_period=YYYYQn implies single_quarter; YYYY or omitted period implies annual. An explicit YYYY permits annual only; YYYYQn permits single_quarter, or cumulative/ttm only for income/cashflow, never annual. Statement report_period=YYYY-MM-DD requires explicit basis. Estimates with an exact target date require basis; without a date basis defaults annual. Omit for other types; ttm needs four consecutive quarters and balance cannot use ttm.” | 否；income／cashflow 可用 annual、single_quarter、cumulative、ttm；balance 支持前两项。US/HK 的 metrics／estimates 可用 annual 或 single_quarter。精确日期估值预测必须指定口径。 | 线上多了 `ratios`（annual 默认、single_quarter、ttm；ttm 时省略 report_period）、CN metrics 和 CN holder 必须省略、省略口径时的推断规则、显式 YYYY 只允许 annual、YYYYQn 允许 single_quarter 或 income/cashflow 的 cumulative/ttm、报表精确日期必须显式口径、ttm 需要连续四个季度、balance 不能用 ttm。 |
| `aggregation` | 无标记 | “For type=ratings (US/HK): consensus (default) or individual. For type=insider_trading or institutional_ownership (US): individual (default) or summary (summary requires symbol and forbids cik/date_range). Omit for every other type.” | 否；仅 ratings，consensus（默认）或 individual。 | 线上多了 US `insider_trading`/`institutional_ownership` 的 `individual`（默认）或 `summary`（summary 要 symbol，禁止 cik/date_range）。 |
| `selection` | 无标记 | “Only income,balance,cashflow or CN holder: latest (default) or report_end_date. report_end_date requires report_period and an exact report-end match; omit for all other types.” | 否；收入表、资产负债表、现金流或 CN holder 可选 latest（默认）、report_end_date；后者要求准确的 report_period。 | 一致；线上多写“要精确匹配报告期末”。 |
| `document_type` | 无标记（描述说条件必填） | “Required when market=US,type=regulatory_filing: annual or 10-K selects exact 10-K; quarterly or 10-Q selects exact 10-Q; 8-K selects exact current-report 8-K. Omission is invalid, not an all-filings request. Amendments 10-K/A,10-Q/A and all other form codes are unsupported. Omit for every other type.” | 否；US 的 regulatory_filing 必填。annual 或 10-K、quarterly 或 10-Q、8-K 对应相应正式表格；修订表格不在枚举内。 | 一致；线上多写“省略不是查全部申报，而是非法”。 |
| `date_range` | 无标记（描述说条件必填） | “Two inclusive dates YYYY-MM-DD..YYYY-MM-DD, no open ends. Required for US regulatory_filing by filing date (omit report_period there). Optional for US insider_trading (aggregation=individual) and latest US institutional_ownership filings (when neither symbol nor cik is supplied and aggregation!=summary). Invalid for CN holder, all other market/types, fiscal report-period selection and current fund_holding snapshots.” | 否；仅 US 的 regulatory_filing 必填，格式 YYYY-MM-DD..YYYY-MM-DD，两端均包含，按申报日期筛选。 | 线上多了 US `insider_trading`（individual）和最新 US `institutional_ownership` 申报可选；多了 CN holder、其他市场/类型、财年报告期选择、当前 fund_holding 快照不可用。 |
| `model` | 无标记 | “Only type=dcf (US/HK): standard (default), levered or custom. Omit for every other type.” | **本地 docs.md 没有这个参数**。 | **线上新增**。 |
| `cik` | 无标记 | “Only type=institutional_ownership (US, aggregation=individual): 1 to 10 ASCII digits (zero-padded to 10 digits) identifying a 13F institutional filer, e.g. 1067983. Cannot be combined with aggregation=summary. Omit for every other type.” | **本地 docs.md 没有这个参数**。 | **线上新增**。 |

**线上 `finance.fundamental` 描述原文（开头）**：

> “Financial statements, metrics, ratios, DCF valuations, ratings, estimates, holdings, filings, insider trading and 13F institutional ownership. Exact market/type allowlist: CN income/balance/cashflow/metrics/holder/fund_holding; US overview/income/balance/cashflow/metrics/ratios/dcf/ratings/estimates/fund_holding/regulatory_filing/insider_trading/institutional_ownership; HK overview/income/balance/cashflow/metrics/ratios/dcf/ratings/estimates/fund_holding. CN overview and HK regulatory_filing/insider_trading/institutional_ownership are unsupported. Symbol is required for all types except US insider_trading (individual) and US institutional_ownership (individual/latest or cik lookup), and is required for aggregation=summary. US regulatory_filing additionally requires date_range for filing dates and document_type for exact 10-K/10-Q/8-K form selection. A single report returns a flat card; several reports return multiple cards or a batch card depending on the route.”

**注意**：线上 `get_sub_domains` 的 `**Parameters:**` 列表里，`finance.fundamental` 只有 `type` 和 `market` 带 `(required)`；`symbol` 没有 `(required)` 标记，但描述正文说它“Required for all types except...”。本地 docs.md 的表格把 `symbol` 标成“是”。旧实测 #27 说 2026-11-10 线上 `get_sub_domains` 把 `symbol` 和 `cn_code` 都标成 `(required)`。所以“必填标记”本身也变了。

### 4.8 顺手核对到的其他词表变化（本地 docs.md 171 → 线上 185）

这些不是 #1013 点名的重点，但说明本地 docs.md 的快照不只 `finance.fundamental` 一处落后：

- `finance.news`：本地 docs.md 6 个参数（`type`、`market`、`symbol`、`period`、`date_range`、`report_period`）；线上 7 个，多 `news_src`（仅 CN `type=general` 实时快讯：`cls` 默认、`sina`、`10jqka`、`eastmoney`、`wallstreetcn`、`yicai`、`fenghuang`、`yuncaijing`、`jinrongjie`）。线上 `type` 还多了 US `press_release`、GLOBAL `general`、CN `general`（实时短讯，`url` 恒为空）；本地 docs.md 的 `finance.news` 只写 US general/stock/transcript、CN long_form/stock。
- `business.company`：本地 docs.md 5 个参数（`type`、`keyword`、`dimension`、`search_key`、`company_name`）；线上 11 个，多 `domain`、`location`、`employees`、`industry`、`funding_stage`、`technology`（都标 GlobalCompany only）。另外本地 docs.md 的 `type` 枚举有 `USFilings`，线上 2026-12-25 只列 `ChineseEnterprise`、`GlobalLEI`、`GlobalCompany`。
- `business.jobs`：本地 docs.md 5 个参数（`keyword`、`location`、`salary_min`、`type`、`country`）；线上 8 个，多 `domain`、`company`、`company_id`（都标 CompanyJobs only）。`salary_min` 本地 docs.md 写“以美元计的最低年薪”，线上写 GeneralJobs 用目标国家本币（如 `gb`→GBP、`de`→EUR、`in`→INR、`us`→USD），USFederalJobs 用 USD，RemoteJobs 和 CompanyJobs 忽略。
- `energy.electricity`：本地 docs.md 6 个参数（`type`、`metric`、`location`、`date_start`、`date_end`、`frequency`）；线上 7 个，多 `keyword`。另外本地 docs.md 的 `type` 枚举有 `EUElectricity`，线上 2026-12-25 只列 `AustralianElectricity`、`USEnergyData`、`GlobalElectricity`；线上 `metric` 说明里也没有欧洲/EUElectricity 分支了。
- `energy.production`：本地 docs.md 5 个参数（`date_end`、`date_start`、`frequency`、`keyword`、`location`）；线上 6 个，多 `type`（USEnergyData 可选提示）。
- `finance.quote`：本地 docs.md 和线上都是 10 个参数，但线上 `operation` 的可用组合更多：CN stock 多了 `moneyflow_hsgt`、`top_inst`、`cyq_perf`、`technical_factor`；CN index 多了 `moneyflow_hsgt`；HK stock/etf 支持 `latest_available`/`minute`；US index 支持 `latest_available`；GLOBAL forex/crypto/commodity 支持 `latest_available`。
- 其他领域参数计数与本地 docs.md 一致：`code` 12、`ip` 6、`academic` 15、`cybersecurity` 6、`health` 10、`legal` 8、`agriculture` 6、`environment` 1、`film` 1、`travel` 13、`gaming` 11、`resource` 1、`social_media` 2。

---

## 5. REST 专属参数和 MCP 参数的边界

| 参数/能力 | REST（官网 `/docs/api-endpoints/v1-search`、`/v1-sub-domains`、`/v1-extract`，2026-12-25） | MCP（官网 `/docs/mcp-install` + 线上 schema，2026-12-25） | 本地 docs.md（2026-12-09） | 边界说明 |
|---|---|---|---|---|
| `zone` | `/v1/search` 可选，`string`，“Region: `cn` or `intl`.” | MCP `search` schema 没有。 | 本地写“顶层 `zone`、`language`、`format` 属于 REST 搜索参数”。 | REST 专属。changelog 2026-12-02：“Added `zone` and `language` parameters to Search for region and preferred-language targeting.” |
| `language` | `/v1/search` 可选，`string`，“Preferred language, such as `zh-CN` or `en`.” | MCP `search` schema 没有。 | 同上。 | REST 专属。注意各垂类自己的 `sub_domain_params` 里也可能有 `language`（如 `academic.paper`、`legal.judicial`、`legal.legislation`、`film.info`、`gaming.store`），那是垂类参数，不是顶层 REST `language`。 |
| `format` | `/v1/search` 可选，`string`，“`json` or `markdown`. Markdown changes result content; the outer response is still JSON.” `/v1/extract` 明确没有 `format` 参数：“There are no request parameters for format, Cookies, custom fetch headers or browser operations.” FAQ：“Can I request Markdown output? No. The request only accepts url. Search’s format parameter does not apply to Extract.” | MCP `search` schema 没有；MCP `extract` 只有 `url`，没有 `format`。 | 本地写“顶层 `zone`、`language`、`format` 属于 REST 搜索参数”；REST `format` 可取 `json` 或 `markdown`，后者改变结果正文格式，外层仍是 JSON。 | REST `search` 专属；REST `extract` 和 MCP `extract` 都不接受 `format`。 |
| `tag` | `/v1/search` 可选，`string`，“One complete capability tag in `{domain}.{sub_domain}` form. Read it from the capability directory or discovery response.” | MCP `search` 没有 `tag`；用 `domain` + `sub_domain`。 | 本地写“REST 使用 `params`，MCP 使用 `sub_domain_params`”；REST `tag` 是完整标签。 | 官网 `/docs` 首页：“There is no documented REST batch endpoint. MCP and Skill parameters are not interchangeable with REST `tag` and `params`. Check each setup guide.” |
| `params` | `/v1/search` 可选，`object`，“Capability-specific parameters. Follow the returned names, descriptions and required flags.” | MCP `search` 用 `sub_domain_params`（`object`，`additionalProperties: true`），没有 `params`。 | 本地写“REST 使用 `params`，MCP 使用 `sub_domain_params`”。 | 同一个东西，两个通道名字不同。 |
| `domain` / `domains`（发现目录） | `GET /v1/sub-domains`：`domain` 是 `string[]`，必填，重复查询参数：`?domain=code&domain=finance`；“Do not use `domains` or a comma-separated list.” 未知 domain 返回 HTTP 200 和空 `data.domains`。FAQ：“Can I send the tool’s domains array directly to REST? No. REST uses repeated domain query parameters. The tool and REST entry points have different outer arguments.” | MCP `get_sub_domains`：`domain` 单个字符串或 `domains` 字符串数组（最多 5 个），枚举 16 个垂类；`domains` 优先于 `domain`；不能传 `general`。 | 本地写 REST `GET /v1/sub-domains` 至少一个 `domain`，多领域重复同名键；MCP 单个 `domain` 或最多 5 个垂类的 `domains` 数组，两者同时提供时数组优先。 | 外层参数不同：REST 重复 `domain`，MCP 用 `domain`/`domains`。 |
| 批量搜索 | 官网 `/docs` 首页：“There is no documented REST batch endpoint.” `/v1/search` 页：“Each REST request runs one query. For independent questions, orchestrate a small number of requests on the client and preserve the status of every query.” | MCP `batch_search`：`queries` 数组，1–5 项（工具描述写 2–5），每项同 `search` 字段，单项失败不阻塞其他项。 | 本地写“通过客户端并发调度独立的 `POST /v1/search` 请求……官方 CLI 每批接受 1–5 条”；MCP `batch_search` 最多 5 项。 | REST 没有批量端点；MCP 有 `batch_search`。 |
| `extract` 请求体 | `POST /v1/extract` 只接受一个非空 `url` 字段；严格 JSON；未知/重复字段不接受；最大请求体 16 KiB；没有 `format`、Cookies、自定义请求头、浏览器操作参数。 | MCP `extract` 只有 `url` 字符串，必须以 `http://` 或 `https://` 开头。 | 本地写 REST 请求体只需 URL；MCP 单个 `url`，以 `http://` 或 `https://` 开头。 | 两个通道都只有 `url`。 |

---

## 6. `finance.fundamental` 词表说法与旧实测（issue #27）的差异

### 6.1 词表现在怎么写（2026-12-25 线上 `get_sub_domains(domain="finance")`）

- 参数列表 11 个：`type`、`market`、`symbol`、`report_period`、`report_basis`、`aggregation`、`selection`、`document_type`、`date_range`、`model`、`cik`。
- 参数列表里只有 `type` 和 `market` 带 `(required)`；`symbol` 没有 `(required)` 标记。
- 描述正文写：“Symbol is required for all types except US insider_trading (individual) and US institutional_ownership (individual/latest or cik lookup), and is required for aggregation=summary.”
- **完全没有 `cn_code` 这个词**。本次拉取的 `finance` 域全文里搜不到 `cn_code`。
- 类型枚举比本地 docs.md 大：CN 支持 `income`、`balance`、`cashflow`、`metrics`、`holder`、`fund_holding`；US 支持 `overview`、`income`、`balance`、`cashflow`、`metrics`、`ratios`、`dcf`、`ratings`、`estimates`、`fund_holding`、`regulatory_filing`、`insider_trading`、`institutional_ownership`；HK 支持 `overview`、`income`、`balance`、`cashflow`、`metrics`、`ratios`、`dcf`、`ratings`、`estimates`、`fund_holding`。CN `overview` 和 HK `regulatory_filing`/`insider_trading`/`institutional_ownership` 不支持。
- 新增 `model`（仅 `type=dcf`，US/HK：`standard` 默认、`levered`、`custom`）和 `cik`（仅 US `institutional_ownership` 且 `aggregation=individual`：1–10 位 ASCII 数字，补零到 10 位，例如 `1067983`；不能和 `aggregation=summary` 同用）。

### 6.2 旧实测怎么说（issue #27，2026-11-10 UTC+8）

issue #27 的 triage 评论（`createdAt: 2026-11-09T17:36:10Z`，正文写“今天现场查过（2026-11-10，对着 `https://api.anysearch.com/mcp`，带有效 key，只调了 `get_sub_domains` 和 `search`，没动任何代码）”）说：

- “`get_sub_domains(domain="finance")` 的输出里，`symbol` 和 `cn_code` 两个参数都被标成了 `(required)`；可下面的说明还是按类型分工写的：`symbol` 只在 `type=overview` 用，`cn_code` 只有 `income`/`balance`/`cashflow`/`indicator`/`holder` 才必需。词表自己就前后打架。”
- “`{type:"overview", symbol:"MSFT"}` → 报错，原话是 `Missing required params for tag 'finance.fundamental': cn_code.`”
- “反过来，`{type:"overview", cn_code:"600519.SH"}` → 也报错，原话是 `Missing required params for tag 'finance.fundamental': symbol.` 两边都要，说明它不是按 type 挑参数，而是整条 tag 一起收。”
- “两个都塞（`symbol:"MSFT"` 加 `cn_code:"600519.SH"`）→ 正常返回，拿到的是 MSFT 的分析师评级和目标价（financialmodelingprep.com，1 条结果）。`cn_code` 实际没起作用，取数还是看 `symbol`。”
- “只给 `symbol`、不给 `type` → `Missing required params for tag 'finance.fundamental': type, cn_code.` 三个参数都是硬要求。”

也就是说，2026-11-10 的旧实测是：**词表把 `symbol` 和 `cn_code` 都标 `(required)`，校验器按 tag 级同时要 `type`、`symbol`、`cn_code`**；只给 `symbol` 会被拒，只给 `cn_code` 也会被拒，两个都给才过。

### 6.3 本地 docs.md 和仓里旧文档怎么说

- **本地 docs.md（2026-12-09）**：`finance.fundamental` 表里 `type` 是、`market` 是、`symbol` 是；没有 `cn_code`；参数 9 个（没有 `model`、`cik`）；类型枚举是旧子集（没有 `ratios`、`dcf`、`insider_trading`、`institutional_ownership`）。所以本地 docs.md 已经不再提 `cn_code`，但它也不是 2026-12-25 线上词表的完整快照。
- **`docs/vertical-domains.md` 的“What the Upstream Accepts”**（2026-09-25 快照，2026-11-07 更新 `ip`）：“`finance.fundamental` requires `type` plus `symbol` or `cn_code`, depending on the type.”
- **`docs/limitations.md` 的“Upstream `finance.fundamental` validator over-requires `cn_code`”**：“the `get_sub_domains` vocab documents `type` + `symbol` *or* `cn_code` per type, but the live validator demands `cn_code` at the tag level. So e.g. `{type:"overview", symbol:"MSFT"}` returns `isError`. Pass `cn_code` where the doc implies `symbol` suffices (eval cell `vert-f1105` is disabled and marked `tombstoned` on this; see `eval-golden.json`).”
- **`providers/anysearch/README.md` 的“已知异常”**：“**`finance.fundamental` 校验比文档严**：tag 层强制要 `cn_code`，只给 `symbol` 会 `isError`。”
- **`eval-golden.json` 的 `vert-f1105`**：`tombstone.reason_code: "upstream-validator-vs-doc-mismatch"`，`demoted_at: "2026-10-01"`，`round: 95`，`prior_spec: {"domain":"finance","subDomain":"fundamental","params":{"type":"overview","symbol":"MSFT"}}`，`prior_expected_vertical.hitHosts` 含 `financialmodelingprep.com`、`finance.yahoo.com`、`marketbeat.com`。
- **`docs/research/upstream-unblock-registry.md` 的“#27 上游 finance.fundamental 的校验器按 tag 级要 cn_code……”**：解除信号是“用 `domain="finance", sub_domain="fundamental", sub_domain_params={type:"overview", symbol:"MSFT"}` 调 `tools/call search` 不再回 `isError`——也就是上游校验器在 tag 级接受 `symbol` 而不要求 `cn_code`，跟 `get_sub_domains` 输出里写的「按 type」规则一致”；登记状态是 registered，指向 `docs/limitations.md` 那条。

### 6.4 有没有新证据

- **2026-12-25 只读词表核对（本次）**：新证据是“词表变了”——`cn_code` 从 `get_sub_domains` 输出里消失；`symbol` 不再在参数列表里标 `(required)`，改成描述里按类型条件必填；类型和参数都扩了（`ratios`、`dcf`、`insider_trading`、`institutional_ownership`、`model`、`cik`）。这只能证明**词表**变了，不能证明**校验器**变了。
- **没有新的搜索实测**：本次按 #1013 要求没有调用 `search`（会消耗搜索额度），所以 2026-12-25 校验器对 `{type:"overview", symbol:"MSFT"}` 是否还报 `Missing required params for tag 'finance.fundamental': cn_code.`，没有证据。
- **仓里没有更新的证据**：`docs/limitations.md` 和 `providers/anysearch/README.md` 的旧说法还在；`eval-golden.json` 的 `vert-f1105` 还是 tombstone；issue #27 只有 2026-11-10 那一条 triage 评论；issue #1016（2026-12-25 开的兄弟票“finance.fundamental 的旧限制说明怎么处理：保留、改成未复测，还是实测”）正文也确认“2026-12-25 线上 `get_sub_domains` 词表已经写 `symbol` 必填、不再提 `cn_code`”，并列出三个选项：保留旧实测补一句“词表已变，校验器未复测”、改成“未复测”不再写死 `cn_code`、或先做一次线上实测（会消耗搜索额度，可能需要 key）。
- **日期小出入**：issue #1016 正文写旧实测是“2026-11-07 实测”，但 issue #27 评论正文写“今天现场查过（2026-11-10...）”，评论的 `createdAt` 是 `2026-11-09T17:36:10Z`（UTC+8 是 2026-11-10 凌晨）。以 issue #27 评论为准，旧实测日期是 2026-11-10（UTC+8）。

### 6.5 结论（给后面的取舍票用）

- **词表侧**：2026-12-25 线上 `finance.fundamental` 词表已经不提 `cn_code`，说 `symbol` 除两种 US 类型外必填；本地 docs.md 也不提 `cn_code`，但参数和类型落后于线上。
- **校验器侧**：最后一次实测仍是 2026-11-10（issue #27）：校验器按 tag 级强制要 `cn_code`，只给 `symbol` 会 `isError`。2026-12-25 没有复测，所以“校验器是否已放宽”未知。
- **仓里旧文档**：`docs/limitations.md`、`providers/anysearch/README.md`、`docs/vertical-domains.md` 还写着旧词表/旧限制；`eval-golden.json` 的 `vert-f1105` 还是 tombstone。怎么处理由 #1016 决定，本次调研不替它拍板。

---

## 7. 没核对到的项、限制和阻塞

1. **没有调用 `search` / `batch_search` / `extract` / `score`**：按 #1013 要求只做只读目录核对，没有消耗搜索额度。因此：
   - `finance.fundamental` 校验器 2026-12-25 是否还强制 `cn_code`，未实测；
   - `extract` 对 PDF/XML/CSV/TSV/YAML/Wiki 的实际提取效果、50,000 字符截断和“oversized source responses return an error”的实际触发边界，未实测，只核对了文档和工具描述；
   - `score` 的实际调用行为和返回，未实测，只核对了 schema 和描述；
   - `batch_search` 的 1 项是否被接受（工具描述写 2–5，schema 写 1–5 且无 `minItems`），未实测。
2. **没有重新拉 REST 目录**：本次只调了 MCP `get_sub_domains`，没有调 `GET /v1/domains` 或 `GET /v1/sub-domains`。本地 docs.md 的 REST `topology_version=49`、`topology_generation=b2ec514e-dd36-4adc-b20a-1b64c6ff9808`、171 个参数定义是 2026-12-09 快照；2026-12-25 REST 侧是否也是 185 个参数、`topology_version` 是否变了，未核对。
3. **官网页面会变**：本次抓取日期是 2026-12-25（UTC+8）；官网 changelog 页面显示 Published `2026-12-22T03:36:00Z`。官网 `/docs/mcp-install` 的“4 available tools”和“PDF 不支持”可能是还没同步，后续可能变。
4. **本地 docs.md 的日期矛盾**：文件头写“核实日期：2026-12-09（UTC+8）”，但已经包含官网 changelog 说 2026-12-16 才新增的 `code.qa`；引用它的“核实日期”时要小心，它更像是一份后续更新过但没改日期的快照。
5. **`get_sub_domains` 限流**：本次 4 次批量调用 + 1 次 `domain="general"` 测试都成功，没有遇到 429；如果后续要逐个 domain 单查，注意官网 `/v1/sub-domains` 写“Requests may still be rate limited.”。
6. **没有改仓库其他文件**：本次只新增 `docs/research/anysearch-mcp-param-diff-2026-12-25.md`，没有改 `docs/vertical-domains.md`、`docs/limitations.md`、`providers/anysearch/README.md`、`eval-golden.json` 等旧快照；这些旧文档的更新由后续票决定。

---

## 8. 复现命令和证据

### 8.1 官网 HTML 和 `.md` 抓取（2026-12-25）

```bash
mkdir -p anysearch-research
for p in docs docs/mcp-install docs/api-endpoints/v1-search \
         docs/api-endpoints/v1-sub-domains docs/api-endpoints/v1-extract \
         docs/changelog; do
  name=$(echo "$p" | tr '/' '_')
  curl -sS -L -m 40 -o "anysearch-research/${name}.html" "https://www.anysearch.com/${p}"
  curl -sS -L -m 40 -o "anysearch-research/${name}.md" "https://www.anysearch.com/${p}.md"
done
```

本次实际抓取结果：所有页面 HTTP 200；`.md` 返回 `text/markdown; charset=utf-8`，HTML 返回 `text/html; charset=utf-8`。

### 8.2 线上 MCP 只读调用（2026-12-25，匿名，无 key）

请求头只用：

```text
Content-Type: application/json
Accept: application/json, text/event-stream
X-Anysearch-Client: research-probe/1.0
```

握手和工具列表：

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"research-probe","version":"1.0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
```

`get_sub_domains` 批量调用（4 次覆盖 16 个垂类）：

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_sub_domains","arguments":{"domains":["ip","finance","code"]}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_sub_domains","arguments":{"domains":["academic","legal","health","business","cybersecurity"]}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_sub_domains","arguments":{"domains":["energy","environment","agriculture","travel","film"]}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_sub_domains","arguments":{"domains":["gaming","resource","social_media"]}}}
```

`general` 测试：

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_sub_domains","arguments":{"domain":"general"}}}
```

返回 `isError: true`，文本：

```text
Invalid domain "general": get_sub_domains is only for vertical domains. For general web search, call search directly without get_sub_domains.
```

### 8.3 关键证据链接

- 官网文档首页：https://www.anysearch.com/docs （`.md`：https://www.anysearch.com/docs.md）
- 官网 MCP 安装页：https://www.anysearch.com/docs/mcp-install （`.md`：https://www.anysearch.com/docs/mcp-install.md）
- 官网 Search API：https://www.anysearch.com/docs/api-endpoints/v1-search （`.md`：https://www.anysearch.com/docs/api-endpoints/v1-search.md）
- 官网 Search Capabilities API：https://www.anysearch.com/docs/api-endpoints/v1-sub-domains （`.md`：https://www.anysearch.com/docs/api-endpoints/v1-sub-domains.md）
- 官网 Web Content Extraction API：https://www.anysearch.com/docs/api-endpoints/v1-extract （`.md`：https://www.anysearch.com/docs/api-endpoints/v1-extract.md）
- 官网 Changelog：https://www.anysearch.com/docs/changelog （`.md`：https://www.anysearch.com/docs/changelog.md）
- 线上 MCP：https://api.anysearch.com/mcp
- 本地参考文件：`D:\Aworker\anysearch-cli\.atomcode\www.anysearch.com、docs.md`（未跟踪，不在仓库内）
- 旧实测 issue #27：https://github.com/Xxx91n/anysearch-cli/issues/27
- 兄弟票 issue #1016：https://github.com/Xxx91n/anysearch-cli/issues/1016
- 地图 issue #1012：https://github.com/Xxx91n/anysearch-cli/issues/1012
- 本票 issue #1013：https://github.com/Xxx91n/anysearch-cli/issues/1013
