# anysearch 档案夹

AnySearch 的说明和手工探针。信息源 id 是 `anysearch`（`SearchProvider`，见 `GLOSSARY.md`），搜索适配器在
[`packages/retriever/src/providers/anysearch.ts`](../../packages/retriever/src/providers/anysearch.ts)；
MCP 传输（握手、会话过期重试、SSE/JSON 回复）抽在 `anysearch-mcp.ts`，搜索和读页共用；读页臂是
`anysearch-fetch.ts`。

## 端点

- 默认 `https://api.anysearch.com/mcp`（MCP Streamable HTTP，只有 `POST /mcp`）。**这个值的第一来源是
  代码**：`packages/retriever/src/providers/provider-facts.ts` 的 `PROVIDER_FACTS.anysearch.freeProbe.endpoint`
  （适配器、免费面探针、`probe-anysearch-provider.ts` 都从这一格取；provider 探针拿到后先校验不是空串，
  不然 `--default-endpoint` 那一路会静默退回 env 还打 `default(forced)`）。`probe-anysearch-mcp-raw.ts`
  故意自己留一份字面量——它不能经过 provider 层。改表里那个值要同步这份 README。
- `ANYSEARCH_ENDPOINT` 可覆盖。值以 `/v1/search` 结尾时自动改写成 `base+/mcp` 并打一次 stderr 警告——
  REST 还活着（`POST /v1/search` 200），改写成兼容垫片，不是 REST 退役。
- 官方归属 2026-11-04 确认（#15）：`api.anysearch.com` 是官方端点——官方仓库 README 直接写了
  这个地址（Streamable HTTP），密钥控制台在 apex 域名的 `/console/api-keys`，`/health` 200。
  REST 那条路也还活着（`POST /v1/search` 200，只有 `GET` 是 404），所以 `/v1/search` 尾巴改写成
  `/mcp` 是兼容垫片，不是「REST 退役了」。证书 `*.anysearch.com` 有效期到 2027-04-07，下次轮换要复查。
- 三家信息源里**只有 anysearch** 有这个 endpoint 环境变量开关。

## 认证

- `ANYSEARCH_API_KEY`，走 `Authorization: Bearer`；环境变量和凭据文件都没有 key 时，请求就不带这个头。
- 匿名过了配额，上游回的是「自动签发」提示体：HTTP 200、`isError:null`、没有结果体。适配器把它判成
  `free-quota-exhausted`（免费额度到顶），不是 `malformed`，也不是 `permanent-auth`。
- **两条探针和产品现在读同一份凭据**（#418 / #506）：都走 `packages/store/src/credentials.ts` 的
  `resolveSearchCredentials`，环境变量优先，再读 `~/.ans/credentials.json`。key 只存在凭据文件里时，
  探针也会带 `Authorization`，不会再静默丢掉 key（#422 复现的就是这个）。
- 输出里只用 `keySource: "env" | "user" | "none"` 说来源（`user` 就是用户凭据文件），key 的值不打印。
  `--nokey` 显式压掉 key：跳过解析、不发 `Authorization`，env 和文件里都有 key 也一样。
- 解析出来的 key 是**显式**传进 `AnySearchProvider` 的（没有 key 传空串）。不能让适配器再回读
  `process.env`，否则探针的解析和适配器的兜底会再次分叉。
- 凭据文件读坏或解析坏时，结果带一个不含密钥的 `credentialWarning`（只说路径和错误），而不是把它
  伪装成「没配 key」。

## 协议版本

- 适配器发 `2025-11-25`（`PROVIDER_FACTS.anysearch.mcpProtocolVersion`，适配器和免费面探针同一格），
  上游按请求协商；往下退就跟着退，不硬扛。
- raw 探针默认也发 `2025-11-25`；要测旧版本用 `--protocol-version <v>` / `--protocol-version=<v>`，或设
  `ANS_PROBE_PROTOCOL_VERSION=<v>`，例如 `--protocol-version 2025-03-26`。上游「要哪个给哪个」，所以版本做成
  参数，不是替换掉旧的（#428）。探针那份是手写字面量（不 import 被检查的代码），**改表里的
  `mcpProtocolVersion` 要同步改探针的 `DEFAULT_PROTOCOL_VERSION` 和这份 README**。
- 事实：五种协商下 `tools/call` 的回复形状完全一致，所以对齐版本本身安全（#423）。

## 回复形状

- 成功：`result.content[].text` 是 markdown 信封——`## Search Results (N results, Tms)`，每条
  `### N. 标题` + `- **URL**: ...` + 摘要行。`result.structuredContent` 到 2026-09-24 还没有；将来有
  就先解析它。
- 失败：`result.isError:true`（例如 `invalid_api_key`）→ 适配器直接抛，不会返 0 条假装成功。
- 读页（`extract`，只有内部 `fetch` 工具用）：参数只有 `{url}`，一次一个地址，所以 `maxUrlsPerCall` 是 1。
  成功回 `result.structuredContent = {url, title, content}`；正文空 → 页级失败（可换家），`isError`
  里是 404/410/非法网址 → 页级定局；其余 `isError` 交给共享分类器，只有额度 / 鉴权 / 免费额度墙 /
  session 过期这几类算整臂退场，别的（含一个坏地址引起的协议样错误）只算这一页。
- 上游 `extract` 支持 HTML/XHTML、文本型 PDF、纯文本、Markdown、JSON、XML（含 RSS/Atom/Sitemap）、
  CSV/TSV、YAML、Wiki 文本；不支持扫描/加密 PDF（没 OCR）、Office（DOC/DOCX、XLS/XLSX、PPT/PPTX）、
  图片、音视频、压缩包、流媒体、播放列表和其他二进制。正文在 50,000 个 Unicode 字符处截断：
  HTML/纯文本会带 `...(content truncated)` 标记，JSON/XML/Markdown 只留前缀、没有标记；超大源响应
  直接报错。实际提取效果还没实测（2026-12-25 只核对了文档和 schema）。适配器没有格式闸门，行为跟
  上游走；不支持的格式就是页级失败，可以换下一家。官网 `/docs/mcp-install` 还写着只支持 HTML、
  不支持 PDF，那是滞后页。

## 已知异常

- **匿名配额墙（2026-11-24 实测在案，#532）**：形状是 HTTP 200 + `result.isError:null` + 带内正文、无结果体——HTTP 层全沉默（两轮深扫十个头名的并集，无一配额/速率字段，连 `retry-after` 都没有）；墙只封 `tools/call search`，同会话 `initialize` / `tools/list` 照常 200。阈值一句话：**每 IP（服务端自动账户）的累计额度，量级 ≈100/日窗，不是每分钟速率墙，也不是滚动小时计数**——约 18 次/分钟连打 30 次不触发，约 6 分钟空闲不清零；实测 97 次匿名成功后第 98 次起被拒，首墙后 8 个 +5 分钟检查点（≥58.6 分钟）未观察到恢复，换客户端身份（探针与产品适配器两种）绕不过。18 次命中的原文逐字节一致（脱敏后 153 字符，raw 探针 `textLen` 口径；`password` / `api_key` 的值在这里遮成 `<key>`，块内长度随占位符而变）：

  ```text
  Your account and API key have been automatically generated. Use the API key below to continue.
  username=as_auto_kHIe80XPcmQk
  password=<key>
  api_key=<key>
  ```

  判据实测接得住：真实 `PROVISIONING_REPLY_TEXT` 命中该原文，纯 200 墙路径和 isError 变体都归 `free-quota-exhausted`（live 夹具钉在 `packages/retriever/test/anysearch.test.ts` 的 `LIVE_WALL_532`，§16l/§16m）。`username` 行不是密钥（raw 探针的遮罩表不遮它，所以实录里带着）；产品适配器的显示缝另有一层 20 字符裸串规则，会把这行也扫成 `[redacted]`——夹具 §16m 钉的就是这个。带有效 key 立即恢复通行（3/3），keyed 流量不影响匿名墙——两条通道独立；提示句给的两条路里，加 key 实测即刻有效，等窗口过去在观测期内没等到过。墙响应 `content-length:270` 定长、无 `transfer-encoding`（正常结果是 chunked），可当传输层旁路特征。
- **不能预过滤**：MCP 的 `domain` 参数是垂域路由值（academic..travel），不是主机白名单，`includeDomains`
  只能在返回后本地筛。审计事件 `retrieval.domain_filter.pre` 会记下这条限制。
 - **endpoint 带 `/v1/search` 会被改写**，别拿改写当「上游换了地址」的证据。

## 参数边界

按 2026-12-25 线上 MCP schema 和官网 `/docs/api-endpoints/v1-search` 核对：

- REST `/v1/search` 顶层 `zone`（`cn`/`intl`）、`language`（如 `zh-CN`/`en`）、`format`
  （`json`/`markdown`）是 REST 专属，MCP `search` schema 里没有；本适配器只走 MCP，不发这些参数。
  `format` 也不属于 REST `/v1/extract` 和 MCP `extract`。
- 垂类自己的 `sub_domain_params.language`（`academic.paper`、`legal.judicial`、`legal.legislation`、
  `film.info`、`gaming.store`）是垂类参数，不是顶层 REST 的 `language`，按词表可以传。
- 线上 `tools/list` 2026-12-25 有 5 个工具（`batch_search`、`extract`、`get_sub_domains`、`score`、
  `search`）；官网 `/docs/mcp-install` 还写 4 个。`score` 描述里写着 MANDATORY，本适配器不调用
  `score`，实际是否强制没实测。
- `general.realtime` 是直连通用路由：`domain="general"` + `sub_domain="general.realtime"`，省略
  `sub_domain_params`。只用于近期/实时通用网页，不用于历史或常青内容；`get_sub_domains` 不接受
  `general`。

## 探针

两条，各测一层，互不替代：

| 脚本 | 什么时候跑 | 回答什么 | 期望输出 | 退出码 |
|---|---|---|---|---|
| `probe-anysearch-mcp-raw.ts` | 怀疑上游原文变了，或要分清是谁的错 | 上游原文本身对不对——**唯一站在适配器下面**的面 | 一份缩进过的 JSON（`schema:"anysearch/mcp-raw-probe@2"`、`ok:true`、`keySource`、`protocolVersionRequested` / `protocolVersion`（上游不回版本时为 `null`）、`httpStatus:200`、`hasResultsHeader:true`，`textHead` 带回复开头，凭据形状已遮成 `<key>`） | 0 结果形状正常 / 3 回复不是结果形状 / 2 传输或工具失败、参数缺失 |
| `probe-anysearch-provider.ts` | 怀疑映射、错误分类不对 | 适配器的映射和 `errorClass`——唯一打 `errorClass` 的面 | 一行 JSON（`schema:"anysearch/provider-probe@2"`）：成功给 `results` / 调用失败给 `errorName`+`errorClass` / 探针自检失败给 `errorName`+`stage`（没跑调用，所以没有类别），三档都带 `keySource` | 0 通 / 2 失败并给出类别或自检原因 |

和另外两个面的分工：`packages/retriever/test/online/anysearch-mcp.online.ts` 是 CI 的活体冒烟
（`continue-on-error`），只断言正常路径，失败就抛栈、不分类，所以它**说不出是哪一层坏的**；raw 探针
才划得清「原文就坏了」还是「原文好、适配器坏了」。`ans search --json` 隔着融合和别家的臂，更粗。

跑法（仓库根，plain `node`，不装 tsx、不构建）：

```bash
node providers/anysearch/probe-anysearch-mcp-raw.ts
node providers/anysearch/probe-anysearch-mcp-raw.ts --protocol-version 2025-03-26 # 退回旧协议版本
node providers/anysearch/probe-anysearch-provider.ts
ans auth set anysearch && node providers/anysearch/probe-anysearch-provider.ts  # key 存在凭据文件里也照样带
ANS_PROBE_QUERY="rust tokio" node providers/anysearch/probe-anysearch-provider.ts
node providers/anysearch/probe-anysearch-provider.ts --nokey            # 匿名臂
node providers/anysearch/probe-anysearch-provider.ts --default-endpoint # 忽略 env，用写死地址
ANYSEARCH_ENDPOINT=http://127.0.0.1:9/mcp node providers/anysearch/probe-anysearch-provider.ts  # 死端点臂
```

输出只走 stdout，人读、贴进 issue，**不落盘**：provider 探针一行 JSON，raw 探针一份缩进过的 JSON。key
和 endpoint 的值不打印，只打 `endpointSource` / `keySource`（`env` / `user` / `none`）；错误消息和上游
回显里出现的值会遮成 `<endpoint>` / `<key>`。凭据文件坏了会多一个 `credentialWarning`，只说路径和错误，
不含密钥。参数报错（flag 缺值、拼错、形状不对）只打 `schema` / `ok` / `stage` / `errorMessage`
四个字段，没有 `protocolVersionRequested` / `protocolVersion` 那些——那一步还没跑任何请求。
SSE 多帧那条路径（同一条流里夹着别的消息）现在没有自动覆盖，手跑成功只证明单帧。

一个例外：`ANYSEARCH_ENDPOINT` 以 `/v1/search` 结尾时，适配器的 `normalizeEndpoint` 会把改写后的
地址（含 host）打到 stderr。那条不是探针打的，探针也拦不到；要贴进 issue 的话，别用带 `/v1/search`
尾巴的地址（见上面「## 端点」）。

`providers/probe-credentials.mjs` 头上那段 `registerHooks` 是必要的：适配器源码里的相对 import 没写扩展名
（`../contract`），store 的源码写的是 `.js`（`./ans-paths.js`，指到同目录的 `.ts`），tsc 和 tsx 都放行，
Node 的 ESM 解析不放行。钩子只在目标 `.ts` 真的存在时替换一次，坏路径照样报错。它同时把 store 的
`resolveSearchCredentials` 加载进来，所以三条探针（含 tavily 那条 `.mjs`）都只 import 这一个文件，
不再各抄一份解析逻辑。另一个办法是往源码里写 `.ts` 后缀，但那要给三份 `tsconfig`（retriever / kernel /
apps/cli）打开 `allowImportingTsExtensions`——为一个手跑夹具不值得。
它要 Node 22.15+（`module.registerHooks`）；仓库要求的 Node 是 22.19+，没问题，但比这更老的机器上这条
探针在 import 阶段就会炸。

## 最近一次真跑

2026-11-24（墙的实测日，本机 Windows，Node 24.18.0，仓库根，匿名臂——本机没配 key）：

- raw 探针 `--nokey` 在墙状态下退出 3——`httpStatus:200`、`isError:null`、`textLen:153`，`textHead` 即「## 已知异常」的墙原文；判别档端到端成立（这次跑的是墙的现场，不是 happy path）。
- 同日驱动脚本实测（非本探针，一次性 `.temp/` 脚本，仓库零改动）：97 次匿名成功后第 98 次起被拒，约 59 分钟内 18 次观测全为同一墙文本；带 key 的请求 3/3 正常。完整时间线与阈值分析见 #532 的实测记录评论。

2026-11-23（协议版本参数化之后，同机同 Node）：raw 探针默认 `protocolVersion:"2025-11-25"`、`ok:true`、
`httpStatus:200`、`textLen:2622`、9 条；`--protocol-version 2025-03-26`、`--protocol-version=2025-03-26`、
`ANS_PROBE_PROTOCOL_VERSION=2025-03-26` 三路各 `protocolVersion:"2025-03-26"`、`ok:true`（9 条）；三种坏参数
（不给值、`=` 后为空、后面紧跟另一个 flag）都退出 2、`stage:"args"`。

2026-11-22（本机 Windows，Node 24.22.1，仓库根，key 在环境变量里）：

- raw 探针：`ok:true`、`httpStatus:200`、`textLen:2610`、9 条、`886ms`（上游自报）。
- provider 探针：`ok:true`、3 条、`elapsedMs:3541`、`serverElapsedMs:1234`、`endpointSource:"default"`。
- 死端点臂（`ANYSEARCH_ENDPOINT=http://127.0.0.1:9/mcp`，2026-11-22 同一天跑的）：两条各退 2；provider
  那条给 `errorClass:"transient"`（记录在 #388）。

三家一次跑的对照基线（含 exa、tavily，同一分钟、同一个查询词）：
[`docs/research/real-baseline-2026-11-22.md`](../../docs/research/real-baseline-2026-11-22.md)。
