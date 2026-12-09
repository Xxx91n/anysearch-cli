# GLOSSARY

本仓唯一权威词表，只收两类词：① 多处共用（跨两个以上包/应用或直接面向用户/宿主）且容易叫混的核心概念；② 文末「技术名」下的 6 个公开技术词。
每条只写一句大白话说明是什么，括号里写代码真名并附 `_Avoid_` 提醒；不写票号、数字参数/超时/退出码、源码或落盘路径、SQL/XML 片段与悬空代号。
词表只管给人看的文档和沟通口径，绝不拿它重命名已有代码、CLI 命令、MCP 工具或数据库字段；单模块内部词放源码头注释或已有专题文档。

## 产品与领域

- **垂直领域 agent**:只在一个领域里干活的 agent，站在通用搜索之上做深度研究，自己不做索引（代码里叫 `verticalDomain`）。
  _Avoid_: Vertical Agent、垂直 Agent

- **当前领域**:当前选中的领域，由一份 TOML 配置决定用哪些信息源、哪些 skill、哪些工具（代码里叫 `DomainConfig`）。
  _Avoid_: 活跃域、激活域

- **信息源**:一个对外的搜索入口，比如 Exa、Tavily 或 anysearch 通道，由领域配置决定开哪几个、各占多少权重（代码里叫 `SearchProvider`）。
  _Avoid_: Info Source Provider、信息源头供应方、搜索后端、检索后端、搜索源、搜索服务

- **免费额度**:没配 key 时信息源自带的免费档，照样能发请求，但有次数和速度上限（代码里叫 `CredentialSourceLabel`）。
  _Avoid_: keyless、匿名调用、匿名层、无 key

- **领域检索适配器**:把企业内部数据接进对话的配置项，接不接、接哪种由领域配置决定（代码里叫 `RagAdapterPort`）。
  _Avoid_: RAG Adapter、领域专属检索适配器

- **宿主插件**:装进各种 agent 宿主的插件，带钩子、长驻 MCP server 和项目索引（代码里叫 `@anysearch-cli/plugin`）。
  _Avoid_: Anysearch Plugin、插件形态

- **一轮对话**:一条用户消息进去、一个答案和一份账出来的完整交互，CLI 和 MCP 共用（代码里叫 `runChatTurn` / `ChatTurnResult`）。
  _Avoid_: turn、chat turn、会话轮次、一次问答

## 检索与运行时

- **统一装配入口**:启动时把信息源、存储、运行时拼到一起的入口，CLI 和 MCP 共用一份（代码里叫 `createHostEngine` / `createEngineForActiveDomain`；底层的纯工厂是 `createEngine`）。
  _Avoid_: Composition Root、组合根

- **宿主环境**:启动装配时在宿主边界捕获并冻结的环境变量、工作目录和配置根快照（代码里叫 `HostEnv` / `captureHostEnv`）。
  _Avoid_: Env 端口、全局环境、process.env 直读

- **检索引擎**:把问题发给多个信息源、合并结果、检查证据够不够、按预算停下来的那套流程（代码里叫 `RetroaererdEngine`）。
  _Avoid_: Retrieval Engine、检索专精引擎

- **一次检索的结果包**:一次检索返回的全部东西，包括结果、来源、状态和够不够用的判断（代码里叫 `FusedEnvelope`）。
  _Avoid_: Envelope、检索信封

- **检索报告**:一次检索产出的统一收据，汇总问了谁、怎么结束、结果页与引用，供工具和 CLI 共同渲染（代码里叫 `SearchReport`）。
  _Avoid_: 报告对象、响应模型、输出 DTO

- **换题**:深研时由模型看着上一轮结果生成下一轮的新检索词，无新词或超时就带着已有材料停下（代码里叫 `NextResearchQuery`）。
  _Avoid_: 查询改写、自动追问、query rewrite

- **读页**:内部 agent 拿着本会话句柄抓取网页正文，原文存进资料库、截短副本喂给模型（代码里叫 `FetchProvider`）。
  _Avoid_: 抓网页、爬页面、下载页面

- **票据**:本会话允许模型读取哪些网页的通行凭据，只能来自搜索结果、用户贴的链接或用户确认信任的域名（代码里叫 `fetch_tickets`）。
  _Avoid_: token、通行证、白名单条目

- **会话内一次信任（TOFU）**:交互式 CLI 里经用户看过完整网址并当场同意后，给单个主机名发的本会话临时读页票，不落盘也不跨会话（代码里叫 `tofu`）。
  _Avoid_: 永久信任、自动放行、站点白名单

- **多源并发查找**:同时向多个信息源发查询，先回来的先用，到总时限还没回来的直接截断不再等（代码里叫 `fanout`）。
  _Avoid_: 扇出、并行检索

- **证据够不够的检查**:看结果数量、来源数量、分数分布，判断要不要再搜一轮（代码里叫 `computeSufficiency`）。
  _Avoid_: Sufficiency Gate、充分性门禁

- **专线**:检索请求里指定走某个垂直领域及其参数的路由通道，只由 anysearch 这一路处理（代码里叫 `vertical`）。
  _Avoid_: Vertical Channel、垂直通道、垂直线

- **预算记账**:记录一次运行的调用数、token 和美元用量，调用或 token 额度不够就拦住运行，美元只在跑完后结算（代码里叫 `BudgetLedgerPort`）。
  _Avoid_: Budget Ledger、预算账本

- **任务**:一次 CLI 命令或 MCP 请求的执行身份，用来管本次执行的额度并在升级时判断还有没有活没干完（代码里叫 `task_records`）。
  _Avoid_: Task、任务记录

- **会话账**:按会话号累计记录一段对话花掉的额度，跨进程续聊接着算，与单次任务预算分开（代码里叫 `syncSessionBudget`）。
  _Avoid_: Session Budget、会话预算

- **任务预算**:按任务号单独给一次执行记的额度账，涵盖主调用、搜索、摘要和整理，换任务就开新账（代码里叫 `task_budgets` / `TaskBudgetScope`）。
  _Avoid_: Task Budget、执行预算

- **升级准入**:记在持久库里的全局开关，关着时直接拒绝新的干活和付费请求，放行管理命令和收尾工作（代码里叫 `upgrade_gate` / `AdmissionClosedError`）。
  _Avoid_: 封门、admission gate、暂停开关

- **恢复存档点**:检索算完后可能写一条状态记录，重开时读它给模型一份检索摘要，不会自动重跑检索（代码里叫 `ResumeAnchorsPort`）。
  _Avoid_: Anchor、锚点、恢复锚

- **会话记录**:PI 自己维护的一份只追加的 JSONL 文件，一个会话一个文件，存完整对话和工具记录，续聊和重启恢复都读它（代码里叫 `SessionManager`）。
  _Avoid_: Session File、会话文件

- **上下文压缩**:上下文快满时 PI 把较早的内容压成一段摘要，近期内容原样保留，原始记录仍在会话记录里可查（代码里叫 `compaction`）。
  _Avoid_: Compaction、压缩摘要

- **租约**:一次尝试独占会话的凭据，从开始记账到结果落库一直持有，释放前另一尝试不能改这段会话的完成状态（代码里叫 `acquireSessionLease`）。
  _Avoid_: Session Lease、会话锁

## 记忆与检索

- **三层记忆**:分会话临时记忆、对话中的记忆注入、本地长期库三层（代码里叫 `L0` / `L1` / `L2`）。
  _Avoid_: Memory Tier、记忆三层架构

- **记忆处理流程**:管记忆的读、写、注入、整理，独立于 agent 循环（代码里叫 `MemoryPipeline`）。
  _Avoid_: 记忆管线、深模块

- **调研资料库**:本地 FTS5 库里存的历史调研结果，包括网页内容、结论和私有数据（代码里叫 `retrieval_results`）。
  _Avoid_: Research Memory、调研记忆层

- **配置根**:存放所有配置、数据、缓存、技能和日志的用户级与项目级根目录（代码里叫 `ansHomeDir` / `ansProjectDir`）。
  _Avoid_: 数据目录、配置目录、`.anysearch`、`.anysearch-cli`

- **用户根**:配置根里用户级的那一个根目录，存放当前账号共享的配置、权限和凭据（代码里叫 `ansHomeDir` / `UserRoot`）。
  _Avoid_: 家目录、home 目录

- **整理**:把选定范围内的调研材料归纳成长期知识，合并重复或更新旧结论（代码里叫 `consolidate`）。
  _Avoid_: Consolidation、知识固化

- **项目索引**:钩子把 MCP 工具的输出存进本地库，读写都带上明确项目；默认只看本项目，跨项目时只能读用户在用户级配置里列过的项目（代码里叫 `ProjectIndexStore`）。
  _Avoid_: Project Index、项目级索引

- **两套数据库**:项目索引和内部记忆分两个库，先查内部，不够再查项目索引（代码里叫 `SessionStore` / `ProjectIndexStore`）。
  _Avoid_: Dual DB、Two-Stage Recall

- **来源标记**:给结果贴两个标签，一个说明可不可信，一个说明是哪次检索来的（代码里叫 `SourceTraceLabel`）。
  _Avoid_: Source Label、Provenance、来源标签

- **时间衰减**:旧记忆按半衰期慢慢降权，过时的记录标成失效（代码里叫 `time-decay`）。
  _Avoid_: Time Edge Effect、时间边缘效应

## 域过滤与安全

- **领域约束**:当前领域是否按配置正常生效的判定状态：未指定领域、已生效，或配置缺失/损坏导致直接报错停下（代码里叫 `resolveDomainConstraint`）。
  _Avoid_: Domain State、领域状态机、配置健康度

- **网址策略**:工具执行前由钩子把即将发出的目标主机与项目黑白名单比对，决定放行、拒绝还是问人（代码里叫 `decideHost` / `toolInputCandidates`）。
  _Avoid_: URL Policy、请求拦截、域过滤

- **域过滤**:检索拿到结果后按项目黑白名单筛掉不合规网址，黑名单永远优先，不设白名单时不限域（代码里叫 `decideHost`）。
  _Avoid_: Dual-Gate Domain Filtering、双闸域过滤

- **拒答**:开启域策略且零条结果通过筛选时，明确回复“没有可答的”，区别于信息源故障或被取消（代码里叫 `abstain`）。
  _Avoid_: 弃答、第一类拒答、First-Class Abstain

- **内容信任边界**:所有不是用户写的文字，包括搜索结果、工具输出、记忆，都当不可信内容处理（代码里叫 `content-trust`）。
  _Avoid_: Content Trust Boundary、不可信内容管线

- **净化**:把不可见字符、双向覆盖符这类藏起来的东西去掉，再检查内容形状（代码里叫 `sanitizeText` / `sanitizeRetrieved`）。
  _Avoid_: Sanitization Pipeline、净化管道

## 宿主集成

- **钩子层**:各宿主共用的钩子逻辑加每个平台自己的适配层，钩子只做轻量判断，重活交给长驻 server（代码里叫 `HookInput` / `HookDecision`）。
  _Avoid_: Hook Layer、HOOKS 层

- **用户凭据文件**:放在配置根里的本机明文 API key 文件，同一账户的所有入口共用，坏了就显式报故障不悄悄当没配（代码里叫 `CredentialFileFault`）。
  _Avoid_: 密钥库、钥匙串、加密存储

- **路由卡**:会话开始时塞给 agent 的一小段说明，讲插件能干什么、有哪几个工具、什么时候用（代码里叫 `routing-card`）。
  _Avoid_: Routing Card

- **技能启用名单**:当前领域声明启用的技能键名列表，配合所需工具映射用来筛选给模型的运行时工具（代码里叫 `skills.active`）。
  _Avoid_: Skill Active List

- **项目身份**:本次明确项目的真实根路径及识别来源，不能确定就记为未知，不借其他项目的状态（代码里叫 `ProjectContext`）。
  _Avoid_: Project Identity、项目上下文

- **显式会话句柄**:`ans_chat` 和 `ans chat` 返回的会话 id，用来明确选择要继续的对话和记忆（代码里叫 `sessionId`）。
  _Avoid_: Explicit Session Handle

- **宿主接线**:把 MCP 注册、钩子或只读规则写进用户选定宿主配置文件的整套操作，配置写入不等于宿主已生效（代码里叫 `host-wiring`）。
  _Avoid_: Host Wiring、宿主集成命令、Host Onboarding

## 评测与发布

- **评测台**:用固定数据集量记忆能力，指标和判定线预先定好，换数据集必须重新校准（代码里叫 `eval`）。
  _Avoid_: Memory Eval Harness、记忆评测台

- **发布冒烟检查**:发布前从检查、构建、打包到真安装和实际启动全跑一遍（代码里叫 `ship-gate`）。
  _Avoid_: Ship Gate、Product Smoke Gate、产品冒烟闸门

## 技术名

- **FTS5**:SQLite 自带的全文本搜索，本地记忆和项目索引都靠它（代码里叫 `fts5`）。
  _Avoid_: 全文检索扩展

- **RRF（合并排序）**:把多路排名按名次倒数加权合成一个总排名（代码里叫 `rrfRank`）。
  _Avoid_: Reciprocal Rank Fusion、融合排序

- **MCP**:Model Context Protocol，给 agent 提供工具和上下文的协议（代码里叫 `McpServer`）。
  _Avoid_: 模型上下文协议

- **TOML**:领域配置文件用的格式（代码里叫 `smol-toml`）。
  _Avoid_: 领域配置格式

- **SQLite**:本地存数据的数据库（代码里叫 `better-sqlite3`）。
  _Avoid_: 本地数据库引擎

- **BM25**:FTS5 用的相关度打分方法（代码里叫 `bm25`）。
  _Avoid_: Best Matching 25
