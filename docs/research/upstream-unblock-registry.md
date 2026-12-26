# 等上游才能动的票 — 什么时候能动的清单

Wayfinder 票 #97。每张等上游的票写一段：出现什么具体事实就能开工（解除信号），
以及它跟 `docs/limitations.md` 对不对得上（登记状态）。这些信号来自每张票自己的
文字，以及它点名的代码；写的时候对着 `research/upstream-registry` 从
`main@61d6398f` 分出来的树核过一遍，清单进 `docs/research/` 时（#171）又在
`main@73ada6b` 上核了一遍——登记状态也反映 `docs/limitations.md` 里实际加进去的条目。

## #18 transformers.js 没声明外部依赖（onnxruntime-common）——上游声明后就把补丁删掉

解除信号: `@huggingface/transformers` 的某个版本（现在钉的是 `4.3.2`，
`packages/embedding/package.json`）在自己的 `dependencies`/`peerDependencies` 里
声明了 `onnxruntime-common`——也就是 `transformers.node.cjs` 里的
`require("onnxruntime-common")` 不再是没声明的外部依赖。确认方法：看新版本发布出来
的包清单；确认后删掉作用域内的 `Module._resolveFilename` 补丁
（`patchOnnxruntimeCommonResolve`，`packages/embedding/src/index.ts`）和我们自己
声明的 `onnxruntime-common@1.30.0` optionalDependency，再删掉
`packages/embedding/test/transformers-ghost-dep.test.ts` 里的 guard (b)（配对断言）。
guard (a) 跟 ghost dep 无关——它守的是「src 里禁止直接 import transformers」，
静态引入会让 tsup 的 CJS 打包崩、fail-open 也没了——留着。补丁周围的说明注释、
`loadTransformers` 里的调用点、测试里只服务 guard (b) 的 `transformersEntry` /
`effectiveOrtCommonVersion` 和 `existsSync` 导入、`ResolveFilename` 类型和
`Module` 导入都一起清掉，别留死代码。反过来，上游继续不声明时，把
`onnxruntime-common` 对齐到新 transformers 钉的 `onnxruntime-node` 版本。

状态更新 (2026-12-01): 对着 npm registry 上 4.3.2 的包清单核过，仍然只有 sharp /
onnxruntime-node / onnxruntime-web / jinja / tokenizers，没有 `onnxruntime-common`；
补丁继续留着，配对版本按 onnxruntime-node@1.30.0 抬到 1.30.0（仓库 lockfile 解析到
4.3.2 / 1.30.0）。版本用精确的 `4.3.2`，不写 `^`：配对只在 4.3.2 钉的
onnxruntime-node 1.30.0 上成立，消费者装到后续 4.x 就可能漂。

登记状态: absent — 建议只留票，不补进 `docs/limitations.md`。理由：这个补丁完全在
内部，用户看不见——它正常工作时用户那边没有任何缺口（pnpm 隔离安装现在也能正确
解析）。`docs/limitations.md` 记的是用户能碰到的限制，不是维护隐患；这个隐患
（补丁或依赖被误删）已经由 `packages/embedding/src/index.ts` 的文件头注释和
ghost-dep 测试守住，这才是对的保护措施。

## #22 transformers ghost-dep 补丁的 ESM 分支——用 module.registerHooks 兜住解析（点名回头票）

解除信号: 两种情况之一：(a) #18 的上游修复做完——transformers.js 的新版本自己声明了
`onnxruntime-common`，那 ESM 分支就彻底不需要了；或者 (b) 我们用 Node 的
`module.registerHooks`（resolve 钩子，Node 22.15 起稳定 / `module.register` 20.x 起有）
覆盖 `.mjs` 路径，现在的补丁够不到那里（`packages/embedding/src/index.ts` 文件头注释里那句
写着："the .mjs path uses the ESM resolver which cannot be scoped without loader
hooks"）。真正能动手的时机：本仓真的有消费者用 ESM 导入
`@huggingface/transformers`，或者最低 Node 版本让 `registerHooks` 无条件可用。

登记状态: absent — 建议只留票，不补进 `docs/limitations.md`。理由：发出去的代码里
没有一条路径用 ESM 加载 transformers（`loadTransformers` 用 `createRequire`，只走
CJS），所以没有用户看得见的限制可登记——缺这个分支是一个还没暴露的缺口，不是现在
的缺口。以后要是给 #18 加了条目，这个文件也一起覆盖。

## #23 api.anysearch.com 的 REST `/v1/search` 事实修正（前提不成立，已关闭）

解除信号: 没有——原来那句「REST 路由退了 / 等它复活」的前提就不对，没有可等的东西。
2026-11-07 现场探针：`GET https://api.anysearch.com/v1/search` → 404；
`POST https://api.anysearch.com/v1/search` → 200，返回 `code:0` 的返回包
（带 `request_id`）。适配器仍然只走 MCP
（`packages/retriever/src/providers/anysearch.ts`）；`normalizeEndpoint` 里把
`LEGACY_REST_SUFFIX` 改成 `/mcp` 是给那些端点配置还写着 REST 路由的人用的兼容
补丁，不是 REST 已经退了的证据。这张票按「前提不成立」关掉；REST 分支不在 #203
范围里（真要做，另开产品票）。

登记状态: registered — `docs/limitations.md` 里「AnySearch REST `POST /v1/search`
is live; this adapter is MCP-only」那条，由 #206 改写（现在用户能碰到
的其实是「只走 MCP、旧地址自动改写」，不是 REST 路由死了）：

```md
- **AnySearch REST `POST /v1/search` is live; this adapter is MCP-only** —
  live probe 2026-11-07: `GET /v1/search` returns 404, while `POST /v1/search`
  returns 200 with a `code:0` response. The provider speaks MCP Streamable
  HTTP at `POST /mcp` only. So an `ANYSEARCH_ENDPOINT` (or explicit endpoint
  arg) ending in `/v1/search` is auto-rewritten to `base+/mcp` with a
  once-per-process stderr warning. That is a compatibility shim, not a sign
  that REST is retired. Upstream `request_id` in the reply is a
  server-generated diagnostic UUID (also returned as `X-Request-ID`). A
  caller-supplied value is ignored, and it is not an idempotency key.
```

## #24 建 ip 第五域的语料（触发条件=上游给 ip 子域补了结构化的参数表）

解除信号: 在 `https://api.anysearch.com/mcp` 上调
`get_sub_domains(domain="ip")`，返回 `ip` 域的逐参数词表——也就是 `finance.*` 那些条目
已经在产出的形状（像 `type`/`symbol`/`cn_code` 这样的逐参数表；见
`docs/vertical-domains.md` 里「What the upstream did」那串 bullet）。现在 `ip` 只出现在
17 个顶层域名的枚举里（`docs/vertical-domains.md` 里「17 个顶层 domain 值」那段），
`eval-golden.json` 里没有一条 `domain:"ip"`。
探针一打出能用的参数表，就能照 `vert-f11xx`/`vert-f12xx` 的写法往
`eval-golden.json` 写 `vert-i*` 语料。

登记状态: absent — 建议只留票，不补进 `docs/limitations.md`。理由：缺的语料是内部
评测的缺口，没有产品界面；而且 `docs/vertical-domains.md` 已经写明快照要让位给现场
`get_sub_domains` 工具（开头那段声明）——再登记一条只是重复那句
免责声明，给不了用户任何能动手的信息。

状态更新 (2026-11-07): 解除信号已触发 —— 现场探针返回唯一子域 `ip.global`
和五参数表（`type`/`keyword`/`applicant`/`ipc`/`date_start`），`vert-i*` /
`ctrl-i*` 语料已经随 #24 写进 `eval-golden.json`（14 条 live-scoped）；原来的
登记状态不变（内部评测缺口，不补进 `docs/limitations.md`）。

状态更新 (2026-12-25): 线上 `get_sub_domains(domain="ip")` 的词表已经变了：只有
`ip.patent` 一个子域，6 个参数（`type`/`keyword`/`applicant`/`date_start`/`ipc`/`cpc`，
新增 `cpc`）；`applicant`/`ipc`/`cpc`/`date_start` 四个筛选最多选一项。旧
`ip.global` 已经不在词表里。`eval-golden.json` 里 5 条 `vert-i11xx` 需要按新
探针更新；旧证据卡 `docs/eval/ip-corpus-probe-2026-11-07.md` 不改。

## #25 上游匿名配额边界的形态=自动签凭证的文本（200+isError:null+没有结果正文）；provider 已归类为 free-quota-exhausted；改 env/key 是用户那边的事

解除信号: 上游匿名配额边界换形态——也就是在配额边界对一个匿名（没有
`ANYSEARCH_API_KEY`）的 `tools/call search` 探针，不再回自动签凭证的那段内容
（HTTP 200，`isError:null` 或 `isError:true`，正文是 "account ... automatically
generated ... api_key=..."），而是回真正的错误（401/403，或者结构化的配额错误）。
到那时，`PROVISIONING_NOTICE`（账号/key + automatically generated、key issued
这类开户措辞）和「free quota exhausted」抛 free-quota-exhausted 的那段代码
（`packages/retriever/src/providers/anysearch.ts` 的 `mapToolsCallResult()`；分类在
`packages/retriever/src/contract.ts` 的 `classifyProviderError()`；夹具测试
`packages/retriever/test/provider-error-class.test.ts` 里 `cases` 那几条）要跟着改映射。
客户端这边的处理已经完整——这张票关的时候就是再验一遍边界还跟代码写的一样。

登记状态: registered — `docs/limitations.md` 里「A used-up free quota is its own
error class (`free-quota-exhausted`)」那条，在 #455 做完（#171 时它还归
`permanent-auth`；现在匿名配额墙读成免费额度到顶，提示句给「等到上游说的点再试」
和「加个 key」两条路）：

```md
- **A used-up free quota is its own error class (`free-quota-exhausted`)** —
  the free quota is the allowance a provider gives a caller with no key; its
  two shapes (AnySearch's sign-up/issued-key reply, Tavily's keyless
  `TavilyKeylessLimitError`) both classify `free-quota-exhausted`, never
  `permanent-auth` and never `transient`.
```

形状记录 (2026-12-25，调研快照见 `docs/research/tavily-params-diff-2026-12-25.md` 的 D2 / D3 / C19)：

- keyless `TavilyKeylessLimitError`：`capType` 按 API 返回，不只是 `daily_cap_reached`——429 有
  `hourly_cap_reached` / `daily_cap_reached` / `monthly_cap_reached_*`，1.1.0 类型注释还列了 401
  `api_key_required`、403 `abuse_blocked`、404 `unsupported_endpoint`、503
  `service_unavailable`；0.7.14 已有 `capType` / `retryAfter` / `bonusEligible` /
  `continuationPaths`，1.1.0 再加 `status` / `body` / `window`。
- 429：正文 `Your request has been blocked due to excessive requests...`，带 `Retry-After` 头
  → `transient`（`rateLimit: true`）。433：`This request exceeds the pay-as-you-go limit...`
  → `quota-exhausted`。434：`Live content fetching is temporarily unavailable ... high
  demand...`（flex tier 容量满）→ `transient`（`rateLimit: false`）。
- SDK 前缀形：#1033 只认消息开头锚定的 `^(\d{3}) Error:`，并进 5xx / 401 / 403 / 429 / 404
  的判定；432 / 433 / 434 走状态分支。
- 0.7.14 已知盲区：`detail.error` 路径会丢状态——纯正文 5xx 落 `unknown`，不带 auth 词的 403
  落 `unknown` 或误中 provisioning 词落 `free-quota-exhausted`；非信封 keyless 401/403 与键控
  401/403 不可分；升 1.1.0 后带 `status=401/403` 的 keyless 会先被判 `permanent-auth`，归
  1.1.0 升级 effort 核对。

结论不变：keyless 免费额度墙仍判 `free-quota-exhausted`，never `permanent-auth`。

## #27 上游 finance.fundamental 的校验器按 tag 级要 cn_code，跟 sub_domains 文档的「按 type」规则对不上（vert-f1105 格降级的根因）

解除信号: 用
`domain="finance", sub_domain="fundamental", sub_domain_params={type:"overview", symbol:"MSFT"}`
调 `tools/call search` 不再回 `isError`——也就是上游校验器在 tag 级接受 `symbol`
而不要求 `cn_code`，跟 `get_sub_domains` 输出里写的「按 type」规则一致
（`docs/vertical-domains.md` 里 `finance.fundamental` 那条："requires `type` plus
`symbol` or `cn_code` per type"；按 `vert-f1105` 在 `eval-golden.json` 里的退役标记，
2026-10-01 现场验证仍被拒）。到那时，用退役
标记里留着的 `prior_spec` / `prior_expected_vertical`，把 `vert-f1105` 从
`tombstone{reason_code:"upstream-validator-vs-doc-mismatch"}`
（同一个 cell）恢复成 live 状态。

登记状态: resolved — 2026-12-26 线上实测确认旧的 `cn_code` 强制要求已经解除：
`{type:"overview", market:"US", symbol:"MSFT"}` 不带 `cn_code` 能正常返回 1 条
`MSFT profile`（实测字段记录见 `docs/research/finance-fundamental-validator-2026-12-26.md`）。
`docs/limitations.md` 里「Upstream `finance.fundamental` validator over-requires
`cn_code`」那条已经过时（限制不存在了），由对应的文档票按 #1016 的决定删除。

状态更新 (2026-12-26): 对着 `https://api.anysearch.com/mcp`（带有效 key 的通道，协议
`2025-11-25`）发了两次 `tools/call search`，实测记录见
`docs/research/finance-fundamental-validator-2026-12-26.md`：

- `sub_domain_params` 只给 `{type:"overview", symbol:"MSFT"}` → HTTP 200，
  `isError: true`，原文 `Missing required params for tag 'finance.fundamental':
  market.`；报的是缺 `market`，没提 `cn_code`。
- 补上 `market:"US"`（`{type:"overview", market:"US", symbol:"MSFT"}`）→
  HTTP 200，`isError: null`，`## Search Results (1 results, 463ms)`，第一条
  `### 1. MSFT profile`（正文 3742 字符）。

校验器现在跟 2026-12-25 线上 `get_sub_domains(domain="finance")` 词表一致：
`type` + `market` 必填，`symbol` 按类型条件必填。旧解除信号的字面条件
（`{type:"overview", symbol:"MSFT"}` 不回 `isError`）没满足，但“按 tag 级强制要
`cn_code`”这个毛病已经解除。

新解除信号 (2026-12-26): `{type:"overview", market:"US", symbol:"MSFT"}` 不带
`cn_code` 能正常返回。

`vert-f1105` 的 `prior_spec` 是 `{type:"overview", symbol:"MSFT"}`，没有 `market`，
按原样复活会撞上 `Missing required params for tag 'finance.fundamental': market.`；
不能按原样复活。要测新契约得新开一格、用新 id（同一个 id 不能换内容），留给下一个语料轮。

## #32 Tavily provider 没法取消：SDK 不暴露 AbortSignal

解除信号: `@tavily/core` 的某个版本（现在钉的是 `^0.7.7`，lockfile 实际锁
0.7.14，`packages/retriever/package.json`）在 `search()` 上（或者请求级 client 配置里）
暴露 abort/`signal` 选项。2026-09 对着 SDK 源码核过："no AbortSignal support in
search options ... SDK uses internal timeout"（注释在
`packages/retriever/src/providers/tavily.ts` 的 `TavilyProvider.search()` 里）；2026-12-25
对着文档和 SDK 类型又核了一遍：0.7.14 和 1.1.0 的 `search` / `extract` 选项里仍没有
`signal`，1.1.0 的 `createTransport` 也只有 `timeoutSeconds` / `headers`
（`docs/research/tavily-params-diff-2026-12-25.md` 的 D4）。到那时，把 `SearchRequest`
的 `signal` 参数（`search()` 的签名按接口约定是收的，但现在被丢掉）传进 SDK 调用。

登记状态: registered — `docs/limitations.md` 里「Tavily does not forward
`AbortSignal` (#32)」那条：

```md
- **Tavily does not forward `AbortSignal` (#32)** — provider-side timeouts
  cannot be cancelled through the SDK. `@tavily/core` `^0.7.7` resolves to
  0.7.14, and 1.1.0 still exposes no `signal` on `search` / `extract`; its
  `createTransport` takes only `timeoutSeconds` / `headers` (2026-12-25,
  <https://docs.tavily.com/sdk/javascript/reference.md>). The engine stops
  waiting at a request-level deadline (4s counted
  from the moment the request fans out) and marks unfinished arms as
  `providersCancelled` in its metadata (#478 / #483), but it cannot stop a
  Tavily call that ignores the signal; that call can keep running upstream
  after the search has returned. The default is
  still 4s, and each entry can set a longer budget: MCP tools and `ans chat`'s
  internal search wait 8s, while `ans search --deadline` lets a single terminal
  search wait 500–60000 ms.
```

不用新加条目；这张票留着，当盯着上游的把手。

## #33 Tavily 的 usage() 还没接：上游有两条路（include_usage 和 GET /usage）

解除信号 (2026-12-25 重定义): 把 `usage()` 映射到 `GET /usage` 和/或把每次调用的
credits 放进返回包。旧的「Tavily 出一个单独的用量接口」信号已经满足：`GET /usage`
存在且文档化；`POST /search` / `POST /extract` 的 `include_usage: true` 可用；SDK
0.7.14 / 1.1.0 在 `include_usage: true` 时返回 `response.usage`（`usage.credits`）；
1.1.0 的 `createTransport` 可以直接打 `GET /usage`；本仓 `probes.ts` 的 `probeTavily`、
`ans doctor --live`、`ans auth set tavily` 已经在用 `GET /usage`；实测回包只读证据见
`docs/research/real-baseline-2026-11-22.md`。现在缺的是 adapter 没发 `include_usage`、
没映射 `response.usage.credits`，也没有 `usage()` 方法
（`packages/retriever/src/providers/tavily.ts` 的 `TavilyProvider.search()` 返回包和
类尾那段注释；接口约定里 `usage?` 是可选的）。#33 保持 open / registered；C3 归
#33，本图不接（`docs/research/tavily-params-diff-2026-12-25.md` 的 D1 / D18）。

登记状态: registered — `docs/limitations.md` 里「Tavily's result package always has
`usage` set to `undefined`」那条：

```md
- **Tavily's result package always has `usage` set to `undefined`** — this is
  the adapter's current behavior, not an upstream limit. Upstream offers two
  routes: `include_usage: true` on search/extract returns `usage.credits` in
  the reply, and `GET /usage` reports account and key usage (2026-12-25,
  <https://docs.tavily.com/documentation/api-reference/endpoint/search.md>;
  2026-12-25,
  <https://docs.tavily.com/documentation/api-reference/endpoint/usage.md>).
  The adapter sends no `include_usage` and does not map
  `response.usage.credits`, so `usage()` is unimplemented (the contract field
  is optional; tracked in #33). `GET /usage` is already called by
  `packages/retriever/src/providers/probes.ts`, `ans doctor --live` and
  `ans auth set tavily`. Details: `providers/tavily/README.md`, the reply-shape
  section.
```

## #34 Exa 的 usage() 永远是 undefined：只有每次调用的 costDollars，没有单独的用量接口

解除信号: Exa 出一个单独的用量/账单 API（账户级的花销，不用发起搜索就能查）。现在的
花费只有每次调用回来的 `costDollars`——provider 写死 `usage: undefined`，也没有
`usage()` 方法（`packages/retriever/src/providers/exa.ts` 的 `ExaProvider.search()`
返回包和类尾那段注释；钉的版本
`exa-js@^2.18.1`）。Exa 文档写了、或者真出了这个接口，就能做：把 `usage()` 映射到它
（同时也可以先把 `costDollars` 放进返回包）。

登记状态: registered — `docs/limitations.md` 里「Exa's result package always has
`usage` set to `undefined`」那条，在 #171 做完：

```md
- **Exa's result package always has `usage` set to `undefined`** — `exa-js` returns cost only
  per-call (`costDollars`) and offers no standalone usage API, so `usage()`
  is unimplemented (the contract field is optional).
```

## #216 Exa provider 没法取消：当时装上的版本没转发 exa-js 的 AbortSignal（上游 2.26.0 已经支持）

解除信号: **已经等到了**——`exa-js@2.26.0`（2026-10-19）加了按请求的超时和取消；
请求选项（`signal`、`timeout`、`body`、`headers`、`query`）是每个方法最后多出来的
一个参数。当时本仓钉的还是 `^2.18.1`，装上的类型里没有 `signal` / `AbortSignal`，
当时的适配器虽然接了接口约定里的 signal，但没往下传
（`packages/retriever/src/providers/exa.ts` 的 `search()` 和 `answer()` 调用处）。

当时要做的是：把 `exa-js` 升到 >=2.26.0，把 `SearchRequest` 的 signal 当成方法最后
的请求选项传给 `search()` 和 `answer()`，再加一个 mock 测试，用一个已经 abort 的
signal 观察它。Exa 和 Tavily（#32）是两回事：上游不同，票也不同。

登记状态: resolved — `packages/retriever/package.json` 现在钉 `exa-js@^2.26.0`
（lockfile 解析到 2.27.0），`packages/retriever/src/providers/exa.ts` 会把接口约定里的
signal 当成最后的请求选项传给 `search()` 和 `answer()`；
`packages/retriever/test/exa.test.ts` 用桩 SDK 客户端，在两个调用上都观察一个
已经 abort 的 signal。`docs/limitations.md` 里 Exa AbortSignal 那条已经删了，因为
限制不存在了。Tavily（#32）还开着——上游是另一个。

## Tavily 未接参数（#1024 登记）

2026-12-25 对齐官方文档时登记：下面这些上游都支持，本仓全部没接、也没改行为；上游事实和押后
原因见 `providers/tavily/README.md`「候选新参数（上游支持、本仓未接）」，调研快照见
`docs/research/tavily-params-diff-2026-12-25.md`。真要做时单独开票，解除信号如下。

- **Search（`POST /search`）**
  - `chunks_per_source`（1–3，默认 3）：当本仓有消费者需要多 chunk 证据，或模型面要暴露每个
    结果的多个片段时。
  - `topic` / `time_range` / `start_date` / `end_date` / `filter_by_published_date` /
    `max_age_hours`（1–720 / 0 / -1）：当工具面要支持时效 / 新闻 / 财经搜索时。
  - `include_published_date`：1.1.0 升级 effort 用类型化字段评估时（现在没发，`publishedAt`
    通常 `undefined`）。
  - `include_usage` / `usage()`：#33 定 `UsageInfo` 契约形状与消费者时。
  - `exclude_domains`（最多 150）：当合同加排除域字段时。
  - `include_domains_mode: "prefer"`：当产品面要放宽域过滤时。
  - `search_depth: "ultra-fast"`：当工具面要暴露更快档位时。
  - `include_answer: "advanced"`：当 `answer` 模式需要 advanced 档（现在发 `true`，等于
    basic）时。
  - `include_images` / `include_image_descriptions` / `include_favicon`：当结果包或工具面要
    展示图片 / favicon 时。
  - `country` / `language` / `filter_by_language`：当工具面要支持地域 / 语言筛选时。
  - `auto_parameters` / `exact_match` / `safe_search`：当产品面要自动参数 / 精确匹配 / 安全
    搜索时。
  - `include_raw_content` 的 `true` / `"markdown"` / `"text"`（本仓固定 `false`）：当消费者
    要完整原文而不是 500 字符摘要时。
  - `fetch_timeout` / `cache_fallback` / `days`：当产品面要控制抓取超时 / 缓存回退 / 天数时。
- **Extract（`POST /extract`）**
  - `query` + `chunks_per_source`（1–5，只有带 `query` 时可用）：当读页需要按 query 聚焦时。
  - `include_images` / `include_favicon` / `include_published_date`：当读页结果要图片 /
    favicon / 发布日期时。
  - `include_usage`：当读页要 credits 时（和 #33 一起看）。
  - `extract_depth: "advanced"` / `format: "text"` / 可调 `timeout`（1–60 秒，默认 basic 10 /
    advanced 30；本仓固定 `basic` / `markdown` / `15`）：当读页质量或格式需要这些档位时。
- **Research（`POST /research` / `GET /research/{request_id}`）**
  - 整个接口，以及 `model`（`mini` / `pro` / `auto`，默认 `auto`）、`stream`、
    `output_schema`、`citation_format`（`numbered` / `mla` / `apa` / `chicago`，默认
    `numbered`）、`exclude_domains`（最多 20）、`output_length`（`short` / `standard` /
    `long`，默认 `standard`）、`files`（最多 5 个 `.txt` / `.md` / `.json`，base64）、GET
    侧的 `include_usage` 查询参数：当产品要接 Research 接口时（目前只有探针 D 臂在打）。
- **Usage（`GET /usage`）**
  - `X-Project-ID` 可选头、回包里 `key.*`（`usage` / `limit` / 各端点 `*_usage`）、
    `account.paygo_usage` / `paygo_limit` / 分端点 `*_usage`（`probes.ts` 只读
    `account.current_plan` / `plan_usage` / `plan_limit`）：当 doctor / `usage()` 需要更细
    用量时（接 `usage()` 时一起看 #33）。
- **hosted MCP**
  - `https://mcp.tavily.com/mcp/`（Streamable HTTP；5 个工具 `tavily_search` /
    `tavily_extract` / `tavily_crawl` / `tavily_map` / `tavily_research`）、OAuth 2.0、
    keyless 头、`DEFAULT_PARAMETERS` 等：当决定接 hosted MCP 时（`tavily_crawl` /
    `tavily_map` / `tavily_research` 有产品消费者也算）。
- **端点**
  - `POST /crawl`、`POST /map`、`POST /logs`（付费计划）、`POST /feedback`（beta，免费；
    要接得保留 `request_id` / `results[].id`）、`POST /org-usage`（企业）：当产品要接对应
    接口时。

## 汇总

| 票 | 会变的那个面 | 解除信号（触发事实） | 登记状态 |
|-------|----------------------|--------------------------|----------|
| #18 | `packages/embedding/src/index.ts` 的 `patchOnnxruntimeCommonResolve` + `package.json` optionalDep | transformers 新版本声明 `onnxruntime-common` | absent — 只留票（内部补丁） |
| #22 | `packages/embedding/src/index.ts` ESM 路径 | #18 修复做完，或者出现 ESM 消费者 / 采用 `module.registerHooks` | absent — 只留票（没有发出去的 ESM 加载路径） |
| #23 | `anysearch.ts` `LEGACY_REST_SUFFIX`/`normalizeEndpoint` | 没有——前提不成立关票（`POST /v1/search` 还活着，只有 GET 是 404） | registered — limitations.md 里「AnySearch REST `POST /v1/search` is live; this adapter is MCP-only」那条 |
| #24 | `eval-golden.json`（`vert-i*` 条目） | `get_sub_domains(domain="ip")` 返回结构化参数词表 | absent — 只留票（评测内部，文档已让位给现场工具）；2026-12-25 词表更新：只剩 `ip.patent`（6 参数，新增 `cpc`），旧 `ip.global` 不在词表 |
| #25 | `anysearch.ts` 的 `mapToolsCallResult()` + `contract.ts` 的 `classifyProviderError()` | 匿名配额边界不再回自动签凭证的内容 | registered — limitations.md 里「Anonymous `anysearch` calls hit a quota wall classified `permanent-auth`」那条 |
| #27 | `eval-golden.json` 里 `vert-f1105` 的 `tombstone` | `{type:"overview", market:"US", symbol:"MSFT"}` 不带 `cn_code` 能正常返回 | **resolved** — 2026-12-26 实测：`cn_code` 强制已解除，校验器现在要 `type` + `market`；`vert-f1105` 的 `prior_spec` 缺 `market`，不能按原样复活，新格要新 id |
| #32 | `tavily.ts` 的 `search()` signal 转发 | `@tavily/core` 暴露 `signal`/abort 选项（`^0.7.7` 锁 0.7.14、1.1.0 仍没有） | **registered** — limitations.md 里「Tavily does not forward `AbortSignal`」那条 |
| #33 | `tavily.ts` 的 `search()` 返回包 `usage` | 把 `usage()` 映射到 `GET /usage` 和/或把每次调用 credits 放进返回包（旧「单独用量接口」信号已满足） | registered — limitations.md 里「Tavily's result package always has `usage` set to `undefined`」那条 |
| Tavily 未接参数（#1024 登记） | `tavily.ts` / `tavily-fetch.ts` / `probes.ts` / hosted MCP（未接） | 各面逐项见「Tavily 未接参数（#1024 登记）」一节 | absent — 只留票（#1024 登记，本仓未接、不改行为） |
| #34 | `exa.ts` 的 `search()` 返回包 `usage` | Exa 有单独的用量接口 | registered — limitations.md 里「Exa's result package always has `usage` set to `undefined`」那条 |
| #216 | `exa.ts` 的 `search()` / `answer()` signal 转发 | `exa-js@2.26.0` 暴露 `signal`/abort 选项——等到了 | **resolved** — SDK 升到 `^2.26.0` + 最后参数转发 `{signal}` + 已 abort 的 mock 测试；limitations 条目已删 |

说明：「只留票」那些行，判断依据是票本身加上代码注释和测试已经记够了；再往
`docs/limitations.md` 里登记，只会写一条用户根本碰不到的限制。
