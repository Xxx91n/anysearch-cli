# Changelog

这里记这个项目每次改了什么，新的在上。格式按
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/)，版本号按
[SemVer](https://semver.org/)。

以后怎么写：

- 新 PR 的改动统一写进下面这个 `## Unreleased`，按 `### Added` / `### Changed` / `### Fixed` / `### Removed` / `### Security` / `### Known limits` 分节，不再每个 PR 插一条 `## Unreleased — #NNN`。
- 发版时把顶部的 `## Unreleased` 改名成 `## X.Y.Z — YYYY-MM-DD（主题）`，再在写法说明之后、版本段最上面新建一个空的 `## Unreleased`。
- 版本段分两层：上面是「一句话说清 + 分节摘要」，大段明细放到底下的 `### 详细条目`（或用 `<details>` 折叠），Release 正文只取摘要。
- 正文以中文为主；分节标题（`Added` / `Changed` / `Fixed` / `Removed` / `Security` / `Known limits`）、版本号、tag 用英文。Release 标题用 `vX.Y.Z — <中文主题>`，主题和 CHANGELOG 版本段一致；不写双语全文。
- 下面旧的 `## Unreleased — #NNN` 条目是历史格式，保留原样，不再新增。

## Unreleased

## 0.5.1 — 2027-01-02（补丁发版：真实升级换版验收）

一句话说清：**补丁发版，除版本号外与 0.5.0 相同；用来在真实 Capy 上验证升级换版（旧 daemon 看到磁盘 buildId 变了会空闲自退，新请求重连到新版本）。**

### Changed

- **版本号 0.5.0 → 0.5.1**：没有功能改动；供 #1136 / #1137 的真实升级换版人工验收使用。

## 0.5.0 — 2027-01-01（共享 MCP daemon 与薄桥；数据文件名改名）

一句话说清：**`ans mcp` 不再多起一个 node，多个 jam 共用一套薄桥 + 共享 daemon（默认空闲 30 分钟自退、换版后旧 daemon 自退、新请求自动重拉）；同时把数据文件名和环境变量改成 `ans` 前缀（破坏性变更，不兼容旧名）。**

### Added

- **Capy 集成文档（#1134）**：新增 `docs/capy-integration.md`，写清 Capy 服务端配置位置、Phase 1 零配置同进程路由与 Phase 2 薄 stdio 桥（`ans-mcp --bridge`）+ 共享 daemon 表单填法、「Also listens on」/ token / headers 限制、共享 child 尚未实测（归 Phase 2c 人工验收）、常驻插件服务手动启动、协议兼容与测量脚本入口。
- **诊断与 recall_memory 降级（#1126）**：`ans doctor` 数据层新增只读的「常驻插件服务」状态行（读安装令牌和已发布地址，不联网、不创建令牌；有令牌但没 `--live` 报未检查，无令牌报未配置），`--live` 才带令牌探 `/health`；新增只读子命令 `ans mcp status`，显示当前领域的发现文件、daemon `/health`、`entry=mcp` 进程行、open 的 `mcp.*` 任务行、准入 gate 和暂停记录，不启动服务、不杀进程、不创建令牌、不写库（`ans mcp stop` 未实现，未知子命令 exit 2）；`recall_memory` 降级分支 6–9 补测试（死端口、500/401、超时/坏 JSON、畸形 hits），文案保持 `project index unavailable: ...`；dsh 审批验收脚本隔离 `HOME`/`USERPROFILE` 与 `ANS_SERVER_REGISTRY`，不再写真实 `~/.ans/server.json`。
- **dsh 发现、token 与重连（#1131）**：dsh 插件每次调用按 `ANS_MCP_URL > ~/.ans/mcp/<active-domain>.json（pid 活）> http://127.0.0.1:3001` 解析 MCP 端点；显式 URL 必须是 `http(s)`，非回环地址必须用 `https` 并提供显式 `ANS_MCP_KEY` 或 `ANS_SERVER_TOKEN`（token 文件只发给回环端点）；Bearer 按 `ANS_MCP_KEY > ANS_SERVER_TOKEN > ~/.ans/server-token` 只读解析（不创建 token 文件）；握手失败不再永久缓存 `null`，HTTP 错误带状态码返回；401/403 丢弃缓存 channel 且不触发后台重握手；传输失败时重读发现并重握手一次，不自动重放请求，仍不可用时返回明确错误而不是静默 `{content: []}`；v1 不拉起 daemon。同步更新 dsh 测试、`apps/dsh-plugin/AGENTS.md`、`docs/deepseek-harness-integration.md` 和 `docs/mcp-server.md`。
- **共享 daemon 的项目配置与领域链（#1123）**：共享 daemon 启动时把相对路径 env（如 `HOME` / `USERPROFILE` / `ANS_DB_PATH` / `ANS_DOMAINS_DIR`）按启动目录转绝对路径，创建并切换到 `~/.ans/mcp-neutral`（`0700` / owner-only，目录权限设不成则启动失败），`memory-pipeline` 偏好读取和项目配置都落在中性目录；`defaultDomainsDirs` 与 url-policy 链在项目 `.ans/domains` 之后加入 `~/.ans/domains`（同一路径去重）；`resolveLlmConfig` 在 `cwd == home` 或中性 cwd 时跳过项目层，不再把用户 `config.toml` 当项目文件重复读，不刷项目白名单 warning、`sources` 不误报 `project`；`ans domain` 对只在项目 `.ans/domains` 的领域给 stderr 警告（退出码仍 0）；`ans_chat` 缺配置提示在没有项目配置或项目配置损坏时不再提项目 `.ans/config.toml`。同步更新 `docs/domains.md`、`docs/ans-layout.md`、`docs/mcp-server.md`、`docs/chat-sessions.md`。
- **共享 MCP daemon 基础（#1122）**：`ans-mcp --transport http --daemon` 和 `ans mcp --daemon` 按当前领域启动只绑 `127.0.0.1` 的共享 daemon，写 `~/.ans/mcp/<domain>.json` 发现文件（`ANS_MCP_SERVER_REGISTRY` 可覆盖测试路径），用发现文件旁的原子单例锁拦住并发/重复启动，按 `ANS_MCP_KEY > ANS_SERVER_TOKEN > ~/.ans/server-token` 鉴权（`ANS_MCP_KEY` 非空严格覆盖，空/空白视为未设置，永不无鉴权）；Host/Origin 403 在 401 之前，CORS 只反射 loopback，1 MiB body 返回 JSON 413、坏 JSON 返回 JSON 400、500 脱敏；`/health` 返回构建字段、`pid`、`startedAt`、`instanceId`、`domain`；同一领域已有健康 daemon 时拒绝第二个，显式端口占用退出 1，默认 3001 占用回落临时端口；登记 1 条 `entry=mcp`；standalone HTTP 保持原行为。

- **共享 MCP daemon 空闲退出（#1124）**：`ans-mcp --daemon` 支持 `ANS_MCP_IDLE_MS`（毫秒；Phase 2a 默认 0 禁用，空串按未设置，非法/负数/非整数/NaN/Infinity/超出定时器范围回落默认并在 stderr 警告一次，不复用插件服务的 `parseDrainMs`）；在途 `/mcp` 请求、本进程在途 MCP task、pending 后台记忆写入都算活动，`/health` 不算；`lateSettlement` 仍 pending 时先宽限一个空闲周期再退；升级准入（`upgrade_gate`）已关闭或 `~/.ans/.upgrade-pause.json` 存在时不退；退出顺序为停 timer → `server.close()` + `closeIdleConnections` → 清自己的发现记录 → 确认 active=0 → `processRecord.end()` → `runTeardown()` → 释放单例锁 → exit 0。

### Changed

- **跨切面文档对齐与可选清理（#1134）**：更新 `docs/mcp-server.md`（补 `--bridge` 薄 stdio 桥章节、`scripts/mcp-dist-graph.mjs` 验证项、`ans mcp status` 探活说明、`Environment and auth` 边界互链与 Capy 链接）、`docs/limitations.md`（补常驻插件服务全版本手动启动与停服代价、共享 daemon / 薄桥 / 常驻插件服务的同用户信任边界与 `ANS_MCP_URL` 提醒）、`docs/upgrade.md`（补 `pendingReconnect` 为 `finish` 时刻快照、HTTP MCP 空闲与新 `buildId` 自退、`ans upgrade wait` 默认 120 秒相对长 `ans_chat` 的 `--timeout` 提示与 PID 复用提醒）、`docs/antigravity-integration.md`（`MCP tools` 节补第三方 `1mcp` 代理指向上游绕过本地域过滤、项目索引与 `recall_memory` 回退的说明）、`docs/domains.md`（补薄桥切换当前领域重解析）、`docs/chat-sessions.md`（补 `--list --unassigned` 提示）及 `apps/cli/src/index.ts` 的 `mcp` 帮助行与 `apps/cli/bin/config-env.cjs` 桥注释；同步核对 `docs/rag-adapters.md`、`docs/ans-layout.md`、`docs/deepseek-harness-integration.md`、`apps/dsh-plugin/AGENTS.md` 与入口头注释。可选清理：`writeServerRegistry` 改用唯一临时文件加原子重命名并抽出 builtins-only 原子写 JSON 辅助供两个发现文件共用，`ans upgrade status` / `wait` 对本机仍在的入口进程增加 PID 复用提示（不改 `--json` 字段）；`AnsChatInput` schema 上限、`ANS_MCP_URL` 强制 loopback 均明确不做（维持文档警告与 dsh 非 loopback 的 HTTPS + 显式令牌护栏），`GLOSSARY.md` 是否新增常驻插件服务词条待人工确认。
- **HTTP MCP 默认 30 分钟空闲退出（#1132）**：共享 daemon（`--daemon`）和独立 `ans-mcp --transport http` 默认空闲 30 分钟（`1800000` ms）后优雅退出；显式 `ANS_MCP_IDLE_MS`（含 `0` 禁用）优先，非法值回落 30 分钟默认并在 stderr 警告一次；stdio 不启用空闲退出；桥在未设置时不再注入 `1800000`，由 daemon 自身默认（显式值仍先在桥侧校验）。空闲判定沿用共享 daemon 规则（在途 `/mcp` 请求、在途 MCP task、pending 后台写入算活动，`/health` 不算，升级准入关闭或 pause 记录存在时不退）；独立 HTTP 退出不涉及发现文件和单例锁。同步更新 `docs/mcp-server.md`、`docs/deepseek-harness-integration.md`、`apps/dsh-plugin/AGENTS.md`、`docs/eval/mcp-process-measurement.md` 与测试。
- **发布治理：** `docs/publishing.md` 补上 bump 时刻与 tag 时刻两套机器检查、`git tag -a` 要求和错 tag 的处理；`docs/agents/gate-rules.md` 记下两条 `v*` tag ruleset 决策（`v* tag creation` 只限制创建、bypass 仅维护者 `Xxx91n`；`v* tag immutability` 禁止 update / deletion / force push、无 bypass），ruleset 管身份与不可变性、CI 管语义；`tagVersionProblem` 不再建议移动 tag，改为提示 tag 已创建不可移动，并按版本方向给出出路：根版本领先时保留根版本并打它的新 tag；tag 版本领先时把根版本改到 tag 的版本，或从 tag 版本 bump patch 后打新 tag。
- **数据文件名和模型缓存变量改名（破坏性变更）**：`~/.ans/anysearch.db` → `~/.ans/ans.db`；Antigravity 钩子暂存文件 `anysearch-pending.jsonl` → `ans-pending.jsonl`；Antigravity 规则兜底文件 `anysearch.mdc` → `ans.mdc`；模型缓存目录覆盖变量 `ANYSEARCH_MODEL_CACHE` → `ANS_MODEL_CACHE`。派生文件名（迁移前备份、快照、SQLite sidecar）跟着主名一起变。旧名字一律不读、不兼容、不迁移、不自动删：旧 `~/.ans/anysearch.db` 存在时下次运行直接新建 `ans.db`；旧 `~/.anysearch` / `~/.anysearch-cli` / `<project>/.anysearch` / `<project>/.anysearch-cli` / `<project>/domains/` 原样留在盘上但被忽略；旧 `~/.anysearch-cli/config.toml` 不再读（现行 `~/.ans/config.toml` 不变，里面的 `env_key` 照旧生效）。
- **保留 #310 的旧库 schema 迁移前备份**：旧 schema 的库打开前仍会生成 `<dbPath>.pre-migration.db` + 同名 `.json` 记录，`ans doctor` 仍显示「库布局 / 迁移前备份」，`ans upgrade prune` 真删前仍拍带时间戳快照。它守的是 schema 迁移，不是文件名迁移。
- **现行文档同步新名字和新边界**：现行文档、中英 README 和 `apps/plugin/AGENTS.md` 的旧名和旧路径句一并改掉，`docs/ans-layout.md` 删掉旧目录搬迁三节并重写 `## Scope Notes and Breaking Change`；历史记录和本文件旧条目未改。
- **`ans mcp` 同进程路由**：产品启动器在加载 CLI bundle 前把 `ans mcp ...` 路由到 MCP 入口，不再 spawn 第二个 node，也不再写 `entry=cli` 进程行；`--help` / `--version` / `--installation` 语义保持，未知参数、非法 `--transport` / `--port` 和 `--bridge` / `--daemon` 冲突报用法错 exit 2。
- **`config.env` 回填**：`ans mcp` 只把未定义的键回填到 MCP 入口 env，永不回填 `ANS_DOMAIN`，显式 `ANS_DOMAIN`（含空串）优先。
- **文档**：更新 MCP server、limitations、领域检索适配器、DeepSeek Harness 与 dsh 插件说明。
- **测试**：新增启动器路由、env、参数和进程行测试，以及 MCP 参数解析单测；更新 `task-budget-wiring` 和 e2e 的 `mcp --help` 断言。
- **MCP 构建产物与 HTTP-only 依赖懒加载守卫（#1130）**：HTTP-only 依赖（`express`、`@modelcontextprotocol/node`）只从懒加载的 HTTP chunk 引入；新增 `scripts/mcp-dist-graph.mjs`，在 CI 构建后和 ship-gate 打包后检查 `apps/mcp/dist` 与 `apps/cli/mcp/dist` 的 import 图（index 静态图、stdio/bridge chunk 不含 HTTP-only 依赖，HTTP chunk 独立，chunk 与 `index.js` 同目录）；CLI 与 MCP 的构建配置显式列出 MCP 第三方运行时依赖 external（`express`、`@modelcontextprotocol/node`、`@modelcontextprotocol/server`、`zod`）。

### Removed

- **`@anysearch-cli/mcp` 的过期 `./server` 导出（破坏性变更）**：入口改成按模式动态加载的 dispatcher 后，`./server` 还指向 `dist/index.js` 已不是 server 模块，直接删掉；同步 `entry-targets` 测试。
- **#323 旧目录/旧路径兼容**：`ans-layout.ts` 的启动搬迁、`ans-paths.ts` 和 `scripts/ans-home.mjs` 的旧目录读回退、`<project>/domains/` 读回退全部删掉；`~/.ans/.layout.json` 不再写也不再读。

### Known limits

- 不做向下兼容，也不提供迁移命令：旧数据库、旧暂存文件、旧规则文件和旧环境变量都当没看见；要留数据就手动搬到新名字或新目录，不要就手动删。
- 回退旧版本会读不到改名后的数据（单向）。

## Unreleased — #1024: Tavily 参数文档与代码参数对齐 2026-12-25 官方文档（调研归档 + registry + CHANGELOG）

一句话说清：**把 2026-12-25 的 Tavily 参数差异调研记录原样归档到 `docs/research/`，更新 `docs/research/upstream-unblock-registry.md` 里 #33 的解除信号与引用文本、#32 的版本说明与 limitations 引用、#25 的错误形状记录，新增「Tavily 未接参数（#1024 登记）」一节和汇总表行；代码和行为不变。**

### Docs

- **`docs/research/tavily-params-diff-2026-12-25.md`**：从 `research/tavily-params-diff` 分支 commit `5030233a` 逐字归档（不改写、不新增结论）。
- **`docs/research/upstream-unblock-registry.md`**：#33 解除信号重定义为「把 `usage()` 映射到 `GET /usage` 和/或把每次调用 credits 放进返回包」，写明 `GET /usage` 存在且在用、`include_usage` 可用、1.1.0 `createTransport` 可打 `/usage`，保持 open/registered；#32 版本说明改成 `^0.7.7` 锁 0.7.14、1.1.0 仍无 signal，同步 limitations 引用；#25 补 keyless `capType` / 429 / 433 / 434 / SDK 前缀 / 0.7.14 盲区形状记录，结论不变；新增「Tavily 未接参数（#1024 登记）」一节（Search / Extract / Research / Usage / hosted MCP / 端点）和汇总表行。
- **`CHANGELOG.md`**：只加本段 `Unreleased`；旧条目和版本段未改。

### Tests

- 没动代码行为（只改文档）；本地跑 `git diff --check` 和 `node scripts/check-docs-hygiene.mjs`，合并前 rebase 最新 `origin/main`，由远端 CI `check-build` 兜底，本地不编译。

## Unreleased — #1032: Exa MCP 免费额度臂的文档、注释对齐 2026-12-25 线上事实

一句话说清：**Exa 免费额度臂的文档和注释还停在旧数字：`web_fetch_exa` 的 `maxCharacters` 默认写成 3000（线上是 20000），单次回包约 40,000 bytes 按 URL 均分、`offset` 续读、可选 `Published:` / `Author:` 行、续读 / past-end note、全失败 `isError`、429 和 `isError` 限流新形状、`CRAWL_NETWORK_ERROR`、`web_search_advanced_exa` 的 20 个线上参数和 `?tools=` 规则都没写；现在 `providers/exa/README.md`、`docs/limitations.md` 和三处代码注释按 2026-12-25 线上取证改齐，参数面和代码行为不变。**

### Docs

- **`providers/exa/README.md`**：`## 协议版本` 写清 `objective` 标 required 但服务端不强制、传了校验 1..4096 字符、本仓不发；`## 搜索只借 search；读页单独走 fetch` 更新 `web_search_advanced_exa` 的 20 个线上参数（`category` 已弃用、新增 `objective` / `snapshotAsOf` / `decisions`、旧参数不在 schema）和 `?tools=` 规则（显式列表替换默认、未知工具名回退默认、`agent_tools` 无 key 回 401），补 `web_fetch_exa` 的 `offset`、默认 20000、40,000 bytes 均分、`Published:` / `Author:`、续读 / past-end note、全失败 `isError`，「两个工具」改「三个工具」；保留 2026-11-24 取证块，另起 2026-12-25 取证段；`## 回复形状` 补记录间 `\n\n---\n\n` 分隔；`## 已知异常` 补 429 和 `isError` 限流新形状、限速数字出处与 2026-12-25 实测复证、`offset` 续读算一次新请求、`CRAWL_NETWORK_ERROR`、全失败 `isError` 按单页失败、`numResults > 100` 归 `permanent-protocol`、`maxCharacters` 实际大小、三种认证方式和 EU 端点、`dynamicHighlights` 默认开启。
- **`docs/limitations.md`**：更新免费额度臂 `web_fetch_exa` 条目（默认 20000、40,000 bytes 均分、`offset` 算新请求、`Published:` / `Author:`、note、全失败按单页失败、`CRAWL_NETWORK_ERROR`、advanced 的 20 个参数）和 `isError` 限流条目（编号步骤、`AI assistants...`、`_meta["ai.exa/rateLimited"] = true`）；「Exa without a key…」「Page reads fall back…」未改。

### Changed

- **代码注释**：`exa-mcp.ts` 和 `provider-facts.ts` 的 `objective` 说明补「传了校验 1..4096 字符」；`exa-fetch.ts` 顶部注释改成付费 REST `/contents` 上限 1,000,000、本仓夹 100k，免费臂单次约 40,000 bytes 按 URL 均分、默认 20,000。

### Tests

- 没动代码行为（只改了 `.ts` 里的注释），本地跑 `node scripts/check-docs-hygiene.mjs`、`git diff --check`；合并前 rebase 最新 `origin/main`，由 `pnpm gate` 和 CI `check-build` 兜底，本地不编译。

## 0.4.0 — 2026-12-25（`ans_chat` 长出研究档位；协议、真配额和工具回填的账）

一句话说清：**声明了 `[research]` 的领域跑 `ans_chat` 时进入研究档位：系统提示多出一段数字全部由常量和配额算出来的研究协议，搜索配额在并发下也守得住，跑完在 CLI 和 MCP 的末尾印一行由工具按真实计数填的账。没声明 `[research]` 的领域输出一个字节不变。**

### Changed

- 全包版本 0.3.0 → 0.4.0（9 个 `package.json` + `plugin.json` + `MCP_CLIENT_VERSION`，同一个 commit）。详细条目见 CHANGELOG.md。
- **研究档位（spec #995，六张票 #996–#1001）**：
  - **开关**：领域 TOML 里出现 `[research]` 段即武装；段内 `maxSearches`（1..50，默认 12）和 `maxNoNewStreak`（1..10，默认 2）可选。该段打通 TOML 解析白名单、`RawDomain`/`DomainSchema`/`resolve()`、`validate()`、`scripts/validate-domains.mjs` 和 `DomainConfigPort` 五处，越界报字段名；`domains/research.toml` 声明该段并删掉无人读的 `[settings]` 死键（`docs.toml` 的 `depth` 一起删）。
  - **协议**：新 `packages/kernel/src/research-protocol.ts`（零 import 纯函数）。需求侧按供给侧自动收窄，`angles × pagesPerAngle ≤ maxPages` 由构造保证；`buildSystemPrompt` 只在领域声明 `[research]` 且 `fetch` 留在过滤后的工具集里时追加，压缩后仍有效。
  - **搜索配额**：`SearchSaturation` 改成预留-结算-释放三段式，预留点在搜索工具自己的 `execute` 里，`calls + inFlight` 同时判上限；连续无新结果按轮计。
  - **`fetch` 描述**：提前写明一次最多读几个新页（取自 `FETCH_LIMITS.maxPages`）、结果里的 `pagesRead` / `pagesRemaining` 和 `skipped` 的原因；payload 里这两个计数字段挪到最前。
  - **研究账**：`ResearchLedger` 统计搜了几次、去重后几个检索词、读了几页、命中几个域名、失败几次；CLI `-p` 的 stdout 最后一行是账行（交互模式走 stderr），MCP 同时写进末尾文本块和 `structuredContent.researchLedger`；没有 `fetch` 工具时页数写 `n/a` / `pageCap: null`，零调用也印全 0，没开档位时不出现。
- **MCP 退出**（#976）：先写进程结束行再排空 SQLite 句柄，stdin 关闭、信号、启动失败三条路走同一个顺序。
- **内部整理**：session-store 拆成专门文件、CLI 与 MCP 共用 `createHostEngine`、四家钩子共用 runner、工具名以 kernel 名字表为根、preflight 模块化、host-catalog 模板生成器、文档卫生检查脚本，以及依赖升级，一并收进这个版本。

### Known limits

- 协议文本能约束模型到什么程度是概率行为：原型 P1 只跑了一个模型一次，换模型表现可能不同，发布后需要观察。
- `SearchSaturation` 的三段式改了搜索工具的成功、失败、取消三条路径，边界有单元测试和受控 harness 覆盖，真实多模型行为仍需观察。

## Unreleased — #1001: 同一行研究账进 MCP 的文本与结构化两半

一句话说清：**声明了 `[research]` 的领域跑完一轮后，`ans_chat` 的最后一个文本块是工具按真实计数填的账行，同一份对象同时放进 `structuredContent.researchLedger`——只读文本或只读结构化结果的宿主都能拿到同一组数字。没有 `fetch` 工具时结构化里的 `pageCap` 是 `null`、文本里写 `n/a`；没开研究档位的成功结果键集和文本一个字节不变。**

### Changed

- **`apps/mcp/src/ans-chat-session.ts`**：新增 `withResearchLedger`，把同一个 `ResearchLedger` 同时写成末尾账行文本块和 `structuredContent.researchLedger`；`buildAnsChatResult`、`buildAnsChatErrorResult`、`buildAnsChatBudgetResult` 支持传入账，未武装时原样返回。
- **`apps/mcp/src/tools/ans-chat.tool.ts`**：成功、中断、失败和预算停止分支把 `turn.researchLedger` 交给结果构造，账行排在 `{"sessionId": ...}` 块之后；没有 `[research]` 的领域不出现 `researchLedger` 键和账行块。
- **`docs/mcp-server.md`**：工具表、结果说明和键表补上 `researchLedger`，并写清 `sessionId` 块在 armed 时变成倒数第二块。

### Tests

- `apps/mcp/test/ans-chat-session.test.ts`：账行是最后一个文本块、结构化账是同一对象、`pageCap: null` 保留、无账时键集不变；失败结果同样带账。
- 新增 `apps/mcp/test/ans-chat-research-ledger.test.ts`：经真实 `ans_chat` handler 覆盖带搜索的账（数字与文本一致、无 fetch 为 `n/a`）、零工具调用全 0、预算停止/失败/中断仍带两半、未武装成功键集仍是 `context` / `toolCalls` / `usage` 且未武装失败保持裸错误。

## Unreleased — #1000: CLI 末尾一行由工具回填的研究账

一句话说清：**声明了 `[research]` 的领域跑完一轮后，`ans chat -p` 的 stdout 最后多出一行工具按真实计数填的账（搜了几次、去重后几个检索词、读了几页、命中几个域名、失败几次）；没有 `fetch` 工具时页数写 `n/a`，零工具调用也印全 0，取消或中途失败同样印中止前的计数。模型被明确告知这行由工具填、不要自己写。没开档位的领域输出一个字节不变。**

### Changed

- **`packages/kernel/src/research-protocol.ts`**：新增 `ResearchLedger` 类型与纯函数 `researchLedgerLine`；协议文本补一句「最终这行由工具按真实计数填，模型不要自己写」（导出为 `RESEARCH_LEDGER_NOTE`）。
- **`packages/kernel/src/pi-runtime.ts`**：原始工具事件按 `toolCallId` 配对统计成功搜索的归一化检索词（`isError !== true` 且 `durationMs !== undefined`）；`hosts` 从搜索结果的 URL 取域名；`pagesRead` 取 `fetch` 工具结果 `details.pagesRead` 的最大值；`failed` 数所有 `tool_execution_end.isError === true`。新增 `getResearchLedger()`，未声明 `[research]` 返回 `null`。没有 `fetch` 的研究领域不注入完整协议，但会把 `RESEARCH_LEDGER_NOTE` 追加到系统提示，避免模型自己写账行。
- **`packages/kernel/src/chat-turn.ts`**：settle 缝在 `flushMemory()` 之后读研究账，`ChatTurnResult.researchLedger` 只在武装时出现。
- **`apps/cli/src/commands/chat.ts`**：`-p` 输出顺序为答案 → 来源 → 账行；交互模式账行只走 stderr；取消/失败路径同样把中止前的账印出来，且不重复印。
- **`docs/chat-sessions.md`**：更新 `-p` 的 stdout 契约（账行是最后一行）。

### Tests

- `packages/kernel/test/research-protocol.test.ts`：账行形状、无 fetch 写 `n/a`、全 0 仍印；协议提到工具回填与模型不自写。
- 新增 `packages/kernel/test/research-ledger.test.ts`：真实 store + 脚本化模型断言未武装为 `null`、零调用全 0 且无 fetch `pageCap` 为 `null`、重复归一化检索词去重、hosts 去重、`pagesRead` 取最大值、失败调用与拦截搜索只进 `failed`。
- `packages/kernel/test/chat-turn-run.test.ts`：未武装无字段、武装零调用有账、完成轮计数、取消轮保留中止前计数。
- `packages/kernel/test/chat-turn-settle.test.ts`：账在 `flushMemory()` 之后读，无 getter 为 `null`。
- `apps/cli/test/chat-print-answer.test.ts`：账行是最后一行；无账时旧字节不变。

## Unreleased — #998: 研究档位的协议按配额算术自洽，压缩后仍在

一句话说清：**`ANS_DOMAIN=research` 的系统提示多出一段研究协议：至少覆盖几个角度、每角度最多读几页、最多搜几次、读不到把缺口写进 gaps。所有数字都由 `[research]` 配额和 `FETCH_LIMITS` 算出来，角度数 × 每角度页数由构造保证不超过总页数；没声明 `[research]` 或没有 `fetch` 工具的领域，系统提示一个字节都不变。**

### Changed

- **新 `packages/kernel/src/research-protocol.ts`**：零 import 纯函数。`RESEARCH_QUOTA` 是需求侧，`researchQuota(supply)` 按供给侧收窄（`angles = min(3, maxSearches, maxPages)`、`pagesPerAngle = floor(maxPages / angles)`、`reads = min(4, worstPages, maxPages)`），`researchProtocolText(supply)` 生成协议全文，数字全部来自配额结果；`worstPages <= maxPages` 由构造保证。
- **`packages/kernel/src/pi-runtime.ts`**：`buildSystemPrompt(domain, { hasFetch })` 只在领域声明 `[research]` 且内核自己的 `fetch` 工具已注册并留在过滤后的工具集里时追加协议（宿主同名工具不算），默认域/文档域保持原样。
- **`packages/kernel/src/index.ts`**：导出 `research-protocol`。
- **`domains/research.toml`、`docs/domains.md`**：更新注释与说明，写清协议注入条件和算术收窄。

### Tests

- 新增 `packages/kernel/test/research-protocol.test.ts`：默认/未武装领域提示逐字节不变；协议数字随供给常量变化；角度 × 每角度页数在配额边界都不超过总页数；`maxSearches=2` 时角度与搜索数收窄；没有 `fetch` 或宿主挂同名 `fetch` 工具时不注入读页要求；真实 PI 压缩后下一轮系统提示仍带协议；源文件断言协议叶子没有 `import` / re-export。

## Unreleased — #997: fetch 的工具描述提前说清页数预算

一句话说清：**模型不用撞墙才知道页数上限：`fetch` 的描述里直接写了「一次提问最多读几个新页」（数字取自执行时切页用的同一个常量，也写明重读已读过的页不花预算），并说明读的结果里带 `pagesRead` / `pagesRemaining`、超预算的句柄进 `skipped` 且原因是 `page_budget`（额度被砍断那半用 `call_budget`）。早回的那几种情况本来就不带字段，描述照实说。**

### Changed

- **`packages/kernel/src/fetch-tool.ts`**：描述新增页数预算一段，`FETCH_LIMITS.maxPages` 插值，不手写数字；写明只算新页（同一轮重读免费）、两个计数字段、`skipped` 的两种原因（`page_budget` / `call_budget`）。撞上限时那句 `PAGE_BUDGET_MESSAGE` 一起改成「最多读 N 个新页」，跟描述一个口径。payload 里 `pagesRead` / `pagesRemaining` 挪到最前，注释按输出契约写：正文才是长的部分，要截从正文那头截。`FetchRunState` 新增 `pagesRemaining` getter，切页用的 `remaining` 和给模型看的那个数从此同一个来源。

### Tests

- `packages/kernel/test/fetch-tool.test.ts`：钉住 payload 前两个键是 `pagesRead` / `pagesRemaining`；描述里的页数等于实际切页用的预算（`page_budget` 出现的那次读取）；描述提到两个字段名、`page_budget`、`call_budget`、`snippet`，并说清只算新页；参数错误、软停、整批被拒的结果都不带 `pagesRead`。

## Unreleased — #976: MCP 退出先写结束再关库，stdin 关闭也排空

一句话说清：**`ans-mcp` 退出时先写进程记录的结束行，再把 SQLite 句柄关干净。`end()` 走的是登记表自己那条连接，而那条连接也在排空表里——先排空会把它关掉，结束行就永远写不进去。关 stdin、三个信号、启动失败三条路走同一个顺序。**

### Changed

- **`apps/mcp/src/exit-drain.ts`**：三条退出路共用 `drainExit()`——先 `processRecord.end()`，再 `runTeardown()`。和 CLI 退出路径同一顺序：记录写在前（它要用的登记表连接在排空表里），固定代价是库被锁时 `end()` 最多等 busy_timeout 5 秒，换来记录不丢。
- **`apps/mcp/src/index.ts`**：`main().catch` 也先 `drainExit()` 再 `process.exit(1)`，不再单独调 `processRecord?.end()`。

### Tests

- 新增 `apps/mcp/test/shutdown.test.ts`（子进程 fixture `test/fixtures/shutdown-child.ts`）：真起 stdio 子进程，用 `createHostEngine` 装配、`registerMcpProcess` 开真实进程记录、`registerExitDrain` 接线；关 stdin 和 SIGTERM 两条路都断言 `pendingTeardowns() === 0`、排空时记录已结束，并在子进程退出后读库确认 `process_records.ended_at` 不是 NULL。
- `apps/mcp/test/exit-drain.test.ts` 的断言改成先写结束、后排空。

## Unreleased — #975: CLI 和 MCP 共用一份引擎启动，领域统一按 name

一句话说清：**以前 CLI 和 MCP 各写一遍引擎启动，连「没声明领域时叫什么」都对不上；现在两边都走 kernel 的 `createHostEngine` / `createEngineForActiveDomain`，`ans search` 和 MCP 没声明领域时也会读 `domains/default.toml`。**

### Changed

- **新 `packages/kernel/src/host-engine.ts`**：`createHostEngine({ host, db, domainsDirs, credentialsFile, domain, domainDeclared, requestTimeoutMs, requestTimeoutCapMs })` 一处做完这些事：durable 库算路径并先收紧权限（显式传 `host.env`，不读 `process.env`）、`domainsDirs` 不传就走 kernel 默认链、凭据用调用方快照或每次搜索前重读（#714）、两种库都把 `store.close()` 和 `observation.close()` 注册进 store 的退出排空表。`createEngineForActiveDomain` 也搬进 kernel，固定传 `active.name` + `active.declared`。
- **CLI**：删掉 `apps/cli/src/db.ts` 的 `createPersistentEngine` 和 `searchCredentialSeam`，文件只剩 `domainSearchDirs` 和一行装配壳 `createCliEngineForActiveDomain`（`captureHostEnv` + CLI 领域链 + kernel 装配）；`ans chat` 改成一次 `createHostEngine`（持久和内存只差 `db` 参数，两条路都按 CLI 的领域链找 TOML）；`ans search` 和 5 个维护命令改走 kernel 的 `createEngineForActiveDomain`，并显式带上 CLI 的领域链（`domainSearchDirs`，和 search/chat 同一条），不会丢 `default.toml`；搜索里那段「为了 budget 再读一次 default.toml」删掉。`apps/cli/src/composition.ts` 随最后一个引用（chat）一起删掉——5 行纯 re-export，没人再 import。
- **MCP**：`createDefaultEngine` 只给 `host`、`domainsDirs` 和 8 秒预算，装配交给 kernel；`ans-mcp` 退出（三个信号分支和 `exit` 钩子）时排空注册的 SQLite 句柄。
- **行为变化**：没声明领域时，`ans search` 和 MCP 现在也加载 `domains/default.toml`。出厂那份三家全开、没有网址白名单，所以默认行为不变；改过 `default.toml` 的机器，provider 集合会跟着变。`ans search` 操作记录里的 `anysearch.domain` 也从 `all` 改成实际领域名（没声明就是 `default`），和引擎自己的审计字段一致。

### Tests

- 新增 `packages/kernel/test/host-engine.test.ts`：durable 建目录 + 0700、memory 不落盘、凭据快照不再二次读文件、两种库都注册排空、未声明领域时 `domainName === "default"` 且 `default.toml` 生效。
- 新增 `apps/cli/test/host-engine-default-domain.test.ts`：没声明领域时 `ans search` 也按 `default.toml` 的网址白名单过滤；MCP 的 `server.test.ts` 钉住无域时 `domainName === "default"`。
- 新增 `scripts/test/host-engine-boundary.test.mjs`：`apps/cli/src` 和 `apps/mcp/src` 只要通过 import、命名空间、命名 re-export 或 `export *` 取到 `createEngine` 就红；已加进 `scripts/preflight-test.mjs` 的 shared 组。
- `apps/cli/test/chat-credentials.test.ts` 改用 `createHostEngine`；`apps/cli/test/search-deadline.test.ts` 的 4000/8000 断言不变，并补上 chat 两条路共用 CLI 领域链的断言。

## 0.3.0 — 2026-12-07（发版一条 tag 跑完；检索、深研、记忆与宿主接线的一批改动）

一句话说清：**这个版本把发版改成「推 tag 就跑评测，绿了才发布」，同时收进 0.2.0 之后检索报告统一、深研每轮小报告、宿主接线、记忆与评测账本等改动。**

### Changed

- 全包版本 0.2.0 → 0.3.0（9 个 `package.json` + `plugin.json` + `MCP_CLIENT_VERSION`，同一个 commit）。这个版本同时带上下面那些 Unreleased 条目。
- **版本号**：新增 `scripts/sync-version.mjs`，一条命令把根版本刷到 9 个 workspace 清单、`plugin.json` 和 `MCP_CLIENT_VERSION`，写完自己跑 `check-version-lockstep`；`check-version-lockstep` 现在也检查 `plugin.json`。dsh 的 `clientInfo.version` 改为运行时读自己的 `package.json`，不再手抄。
- **发版流程**：`.github/workflows/release.yml` 只由 `v*` tag push 触发；先等 tag commit 上的 CI 和 `ship-gate` 七条腿、核对 tag 版本，再跑 decision-grade 评测，账本落到 `release-ledger`，绿了才发布。`scripts/release-gate.mjs` 负责 tag/版本、复用条件和同一个 commit 两次不可发布 look 的上限。

### Known limits

- 第一次真实 tag 运行还没发生；七条腿和评测在 tag commit 上的行为只由本地测试和 workflow 形状证明。
- 仓库里 Windows 上少数计时/性能断言偶发超时，tag 运行撞上会挡住发布，先重跑或修掉再发。

## Unreleased — 发版改成一条 tag 跑完

一句话说清：**以前要先手动跑一次 pre-tag，等评测和七条腿，再人肉开 PR 把评测结果补进 main，最后才敢打 tag；现在推 tag 就是发版：七条腿和 tag 版本先验，评测在同一趟里跑，绿了才发布，评测结果自动落到 `release-ledger` 分支，不再要人补 PR。**

### Changed

- **`.github/workflows/release.yml`**：去掉 `runPurpose` 的 pre-tag/post-tag 两次 dispatch、账本 commit、临时 ref 自派发和清理；tag push 先验七条腿和 tag 版本，再跑评测，最后把账本推到 `release-ledger` 分支。
- **`scripts/release-gate.mjs`**：`--pre-tag` 只许在 tag push 上跑，先断言 tag 等于根版本；同一 tag 重跑时只复用 30 天内、同 fingerprint、同 commit、verdict pass/warn 的行，不花第二次 look；红行会记下，但重跑不复用，会花新 look。同一 commit 最多两次不可发布的 look（红行/环境/基线，首跑 + 一次重跑），之后必须换 commit。`--post-tag` 只认本 tag 的那一行。
- **`eval-looks.json`**：main 上留作切换前的历史；新的 look 行由 tag run 推到 `release-ledger` 分支。账本推不上就红，不静默发布。
- **`docs/publishing.md`**：发布顺序改成「抬版本并 commit/merge 过检查 → 推 tag → CI 验七条腿 → 跑评测 → 发布」，并写明账本分支、复用条件和推失败时先暂停其他 tag 的恢复办法。

### Tests

- `scripts/test/release-tag.test.mjs`：新增「tag 对不上时，`--pre-tag` 在花 look 之前就红」「branch ref 上 `--pre-tag`/`--post-tag` 都直接拒」「同一 tag 已有新行时复用、不再跑评测」「空 `GITHUB_SHA` 拒绝」「`post-tag` 对异常 verdict、过期行拒绝」「`pre-tag` 不复用不可发布的行、同 commit 两次不可发布 look 后停」；原有的 tag/版本断言照旧。
- `packages/store/test/eval-release-layering.test.ts`：把「release.yml 必须有 `runPurpose` dispatch」改成「release.yml 只有 tag 一条路，账本落在 `release-ledger`，且不往 main 推」；其余 layering 断言照旧。

## Unreleased — #798: 删掉从没接上的路由卡覆盖

一句话说清：**`.ans/routing-card.json` 里的 `routingCard` 从来没生效过——`loadRoutingCard` 从引入那天起就零调用点，四个读者都直接用默认卡片。现在把这层删掉，只留真生效的 `{"mdc": false}`，并把它写进文档。**

### Removed

- **`loadRoutingCard`**（`apps/plugin/src/hooks/routing-card.ts`）：从发布包的 `@anysearch-cli/plugin/hooks/routing-card` 子路径里删掉这个导出。它从引入起就没有调用方，`.ans/routing-card.json` 的 `routingCard` 键因此从来没被读过。同一子路径的 `DEFAULT_ROUTING_CARD`、`ensureMdc`、`MDC_CONTENT` 都还在，其它入口没动。

### Changed

- **`routing-card.ts` 的读文件那段**：`readRoutingCardOverride` 并进 `mdcOptOut`——删掉死代码以后它只剩一个调用方，中间夹一层没有意义。行为一字不变：只有显式 `{"mdc": false}` 才关，缺文件 / 缺键 / 坏 JSON 照写，坏 JSON 仍打一行 stderr。
- **`docs/ans-layout.md`**：项目级 `.ans/` 表里 `routing-card.json` 那一行改成真话——`{"mdc": false}` 关掉 Antigravity 的 `.mdc` 兜底写入，其它键不读。
- **`docs/antigravity-integration.md`**：rules fallback 一节补上怎么关：写 `{"mdc": false}` 到项目 `.ans/routing-card.json`；只认显式 `false`，缺文件、缺键、坏 JSON 都照写（fail-open），坏 JSON 在 stderr 打一行 `routing-card.json parse error`。

### Tests

- 没动测试。删的是没有调用方的导出，现有五条 `ensureMdc` 测试（`{"mdc": false}` 不写、不动已有文件、缺键 / `{"mdc": true}` / `{}` 照写、坏 JSON 照写并告警、没有覆盖文件照写）仍然是这层行为的钉子。

## Unreleased — #917: `ans skill install` 的「宿主直接读」提示改成真话

一句话说清：**`ans skill install` 只把技能拷进 AnySearch 自己的 `skills/synced/`，没放进任何 agent 的技能目录，也没有 agent 读它。安装输出、帮助、两份 README 和 `ans doctor` 以前把它说成「宿主直接读」，现在都说真话，并教人怎么手工拷给 agent。只改文案，行为没动。**

### Changed

- **安装成功输出**（`apps/cli/src/commands/skill.ts`）：落点打到技能自己的目录（`skills/synced/<name>`），不再只打到 `synced` 根；明说它在 AnySearch 自己的管理目录里、没放进任何 agent 的技能目录、没有 agent 读它。「activation 留给 Active Domain TOML」那句拿掉了，它让人以为改域 TOML 就能让宿主用上。
- **帮助**（`ans skill --help`，`ans skill install --help` 用的是同一份）：`a host agent reads the files directly` 换成真话——`skills/synced/` 是 AnySearch 自己的管理目录，`install` 只拷贝和登记，不投放任何 agent。「AnySearch 自己的管理目录…」那句和手工拷贝那句各只有一份，帮助和安装输出共用。
- **手工拷贝的说法**（帮助、安装输出、两份 README 同一个说法）：把每个技能自己的文件夹整个拷过去，不是只拷 `SKILL.md`，也不是把整个 `skills/synced/` 文件夹拷过去；放在哪，看所用 agent 当前的官方文档。没写任何具体宿主路径。
- **`ans doctor` 的 `领域 skills.active` 行**（`apps/cli/src/commands/doctor/capability.ts`）：「只供宿主直接读」换成两条各说各的说明——「装了但没在任何域里启用：x」（doctor 查得到的）和一句指路「要 agent 读，拷到 agent 的技能目录，见 `ans skill --help`」。两条不拼成一句：在域的 active 里有没有它，和拷没拷给 agent，没有关系。doctor 只读 `installed.json` 和域 TOML，看不见 agent 的技能目录，所以不替宿主下任何结论：不说「只在 `skills/synced/` 里」或「没放进任何 agent」（用户可能已经手工拷过去了），也不提「运行时工具筛选」（没配 `[skills.toolRequires]` 的域不跑这层筛选）。手工拷贝的说法只有帮助里那一份，这里只指过去。这一行的 `state` 和出现条件都没变；同一行里「筛工具只看域 TOML，不读 skills/synced/」是准确的，留着。
- **两份 README 的 `ans skill` 小节**（`README.md`、`README.zh-CN.md`）：写明 `skills/synced/` 不是任何 agent 的技能目录；补了手工拷贝的说法；补了一句和 `ans host` 的关系——`ans skill` 是技能安装器，管用户带来的技能目录；`ans host connect` 写的是 AnySearch 自己的接线，instruction 宿主拿到的是一份只读 `SKILL.md`。

### Tests

- `apps/cli/test/skill.test.ts`：安装输出钉住完整落点（带技能名）和「没放进任何 agent」那句，并断言不再出现 `Installed only` / `activation` / `host agent`。新增一条帮助测试：不再出现 `host agent`；说清是 AnySearch 自己的目录、没有 agent 读；这两句和安装输出逐字相同；帮助里没有出现宿主注册表（`ans host`）里的任何落点，名单从注册表现算，不手抄；`--help` / `-h` / `install --help` 输出相同。
- `apps/cli/test/doctor.test.ts`：`领域 skills.active` 行的说明换成两条各说各的，并钉住不再出现「宿主」「已启用」「已加载」「只在」「没放进」「不代表」「不等于」「运行时工具筛选」。

## Unreleased — #796: Claude 项目级 MCP 改认 `.mcp.json`

一句话说清：**`ans host connect claude` 以前把 MCP 注册写进项目根的 `mcp.json`，Claude Code 不会自动加载这个名字；现在改写 `.mcp.json`，2.1.251 会自动加载它（显式 `--mcp-config mcp.json` 照旧能读）。CodeBuddy 仍写 `mcp.json`，没动。**

### Changed

- **Claude 的项目 MCP 文件**（`apps/cli/src/host-wiring/hosts.ts`）：`relPath` 从 `mcp.json` 改成 `.mcp.json`，connect 后的待办改成「2.1.251 实测会自动加载；以前写下的 `mcp.json` 不会被自动加载，里面可能还有别的工具的条目，别整份删」。没加新字段，也没动钩子接线。
- **专文与 README**（`docs/claude-integration.md`、两篇 README）：第 4 节改认 `.mcp.json`，写清 headless 不传参也能自动发现、交互式首次信任没在这次探针里验；旧版写下的 `mcp.json` 不会被自动加载，要清理只删 `anysearch` 条目，别整份删。

### Tests

- `host-wiring` 全套夹具从 `mcp.json` 改成 `.mcp.json`；`host-registry.test.ts` 钉住 Claude 的项目 MCP 文件是 `.mcp.json`；`host-manifest.test.ts` 的清单跟着改。
- 真机探针记录：`docs/eval/claude-mcp-discovery-2026-12-05.md`（claude 2.1.251，A–D 四次 init 投影）。

## Unreleased — #893: 安装票收口

一句话说清：**`ans host status` 离线读到上次实测失败也退 1；`ans host repair` 肯重写「自己写过、写后没验证」的条目（写前备份）；`remove` 撞上别人的同名条目、又有别的文件冲突时也点名保留；`remove` 内容等于候选时不再多给 `reason`；技能文件里的 consolidate 命令不再带 shell 管道。**

### Changed

- **离线 `status` 退码与文档**（`run.ts`、`report.ts`）：上次实测 `failed` 和 `--live` 现跑失败一样算「证明不了」，退 1；`unchecked`（从没跑过或结论已失效）仍退 0。`--json` 离线也带 `verification` 的安全字段（state / detail / checkedAt），脚本能看到是哪家、为什么红；`nextSteps` 给出 `ans host repair <宿主>`（进程层失败带 `--verify=deep`，不被会话层的绿洗掉；计划有冲突或中断时不重复推），人话也另起一行 `下一步：…`，`checks` 原文照旧剥掉。提示里的命令统一补 `--project`（目标目录不等于当前目录时）；项目路径含 cmd 会展开的 `%` 时只留人话说明，不给拼不出来的命令。
- **`repair` 的自家未验证写入**（`plan.ts`、`journal.ts`）：账本里最近一次写文件是 `written` 但 `verified` 为 false、内容认得出本工具、又没有基线时，`repair` 按候选重写并先备份原文。证据是文件级的：同一文件里认得出本工具、又没有基线的单元会一起重写；整文件单元（规则档）不自动覆盖。`connect` 仍保留现场。
- **`remove` 的早退报告**（`run.ts`）：foreign 条目和别的冲突同时出现时也点名「同名但不是本工具的条目，保留不动」，不只列冲突。
- **`remove` 的 `reason`**（`plan.ts`）：无基线但内容逐字等于候选时按规则表不给 `modified`。
- **能力表**（`apps/plugin/src/capabilities.ts` 与生成的 `skills/ans/SKILL.md`）：`ans consolidate --session <id>` 和 `--memory <id>` 拆成两条，`ans chat -p` 补上 `"<question>"` 占位；渲染出的每条 `cliCommands` 都是能直接跑的单条命令，不再带 shell 管道。
- **测试隔离**（`apps/cli/test/doctor-host.test.ts`）：两条 codex 夹具显式注入 `env: {}`，不再读进程环境、写用户真实的 `CODEX_HOME`。

### Tests

- `apps/cli/test/host-wiring/host-wiring-accounting.test.ts`：自家未验证写入由 repair 重写、connect 保留现场；文件级证据的文案说清范围。
- `host-wiring-remove.test.ts`：foreign + 语法坏的早退点名；`host-wiring-json.test.ts`：等于候选时没有 `reason`，离线 `status --json` 带安全字段；`host-wiring-verify.test.ts`：离线失败退 1 且文档给出原因。

## Unreleased — #864: 深研换题接上宿主模型

一句话说清：**配了 `ANS_LLM_*` 的机器，`research_web` 每跑完一轮就问一次模型：「看着这一轮的结果，下一句该搜什么」。模型只回一句检索词，这句话就是下一轮的问句。没配模型、模型 3 秒没回、回了空、回了已经问过的话——就停，已经拿到的结果照常返回。换题出任何岔子都只让深研少跑一轮，不会让这次检索报错。**

### Changed

- **内核多了提示词和解析**（`packages/kernel/src/research-next-query.ts`）：`buildNextQueryPrompt` 把原问题（取 `asked[0]`，轮次类型写死了这一位就是问题）、这一轮发出去的句子、问过的每一句和前 5 条结果拼成两条消息。`parseNextQuery` 只取第一行非空内容，去掉直引号、弯引号、中文角括号和反引号，把空白压成一个空格，按码点截到 200 字（emoji、扩展区汉字不会被切成半个）；空的、纯空白的、不是字符串的都不算问题。`askNextQuery` 走宿主给的 `streamFn`，3 秒（`NEXT_QUERY_TIMEOUT_MS`）和调用方的取消信号取并集，竞速兜住不理会信号的提供商；调用前过 `assertJudgmentInput`——检索来的标题摘要不能当指令。文本按仓库自己的 `mapAssistantMessageEvent` 读：`text_delta` 为主，`text_end.content` 兜底，只在结尾给文本的提供商也读得到，不会看起来像「空回复」；同一条消息里先到的那一种算数，后面再来的 `text_end` 或旧的 `text` 事件不会把同一句拼两遍；这个纯函数这轮从 `pi-runtime.ts` 挪进 `message-text.ts`，换题模块不用为一支映射把两千多行的运行时捆进来。提示词里写明这些结果是不可信的网页数据、只当线索不当指令（跟 consolidation 的 preamble 一个口径）。模块自己不含任何 LLM 客户端接线，只收 `model` / `streamFn` / `apiKey` 三个字段，跟 consolidation 一个形状。
- **会话装配抽出共用模块**（`apps/mcp/src/llm-session.ts`）：`llmSessionOptions` 把分层解析出来的配置映射成 `LlmSessionOptions`（provider、model、baseUrl、api、apiKey、`ANS_LLM_CONTEXT_WINDOW`）；`buildLlmSession` 做「检查端点 + 建会话」这一步，故意不写成 `async`，`ans_chat` 才能在碰缓存之前同步拒掉缺协议的端点。不缓存的宿主（`research_web`）自己拼 `buildLlmSession(state, llmSessionOptions(cfg, host))`，没有第二层包装。配置解析本身仍留在各自调用点：`ans_chat` 要用整份解析结果做配置缺口文案、凭据故障和失败上下文，不是只要一个会话。`ans_chat` 只剩自己的缓存逻辑，行为没变：缓存键、keyHash 轮换判定、密钥不进键的断言、`ANS_LLM_BASE_URL` 缺 `ANS_LLM_API` 的报错原文都照旧。
- **`research_web` 接上换题来源**（`apps/mcp/src/tools/research-web.tool.ts`、`apps/mcp/src/tools/research-next-query.ts`）：注册函数多收一个必填的 `McpToolState`（注册表本来就传第三个参数；必填是为了漏不掉）。一轮真要换题时才解析配置、建一个一次性会话——`brief` 和提前停的调用根本不去读配置，`ans_chat` 的进程缓存也不掺和。解析不到 provider/model/key、`baseUrl` 缺 `api`、窗口变量写坏、构造失败，一律当「没有模型」，循环照旧在第 1 轮结束；半配置（三样里缺了但没全缺）才留一行脱敏 stderr：provider/model 的缺口直接用 store 的 `formatLlmConfigGap`（能说清是哪个文件、哪一层只写了一半），只缺 key 时说「no api key configured」，两样都缺且 store 没有句子时说「no provider or model configured」；这行自己过 `redactSecrets`（`createWarnOnce` 只负责去重），去重键带上缺口本身，换一种缺口会重新说，同一句每个进程只说一次。完全没配模型的机器不出声——那是常态，不是故障。模型超时或抛错只写一行脱敏 stderr 并返回 `null`，已经合并的结果不动；调用方自己取消的不写——那不是故障。建会话另有自己的一份 3 秒兜底：最坏的第 1 轮是 3 秒建会话加 3 秒提问，之后每轮 3 秒；两个上限不合并成一份，免得说的比做的宽。兜底的定时器在竞速一结出胜负就清掉，成功失败都不留一个空转的钟。
- **文档**（`docs/mcp-server.md`、`GLOSSARY.md`）：工具表写明后续轮的问句由配置的模型写；新增「The next question」一节讲清提示词在哪、3 秒、哪些失败算停、一次性会话、不计入任务预算；环境变量表四行的「谁用」加上 `research_web`，并说明缺 `api` 和窗口写坏在换题这边只是「没有模型」。

### Tests

- `packages/kernel/test/research-next-query.test.ts`：3 秒和 200 字就是模块常量；第一行、三种引号、空白压缩、超长截断、空/非字符串都不算问题；提示词带上原问题、上一句、问过的清单和前 5 条结果，没结果也拼得出来；模型只被问一次，拿得到 apiKey 和取消信号；空流返回 `null`，`error` 事件和同步抛错都 reject，不理会信号的提供商也会在超时被切掉，调用方取消先于超时；只在结尾给文本的 `text_end` 流照样读成一句话；system 半写明结果不可信；200 字按码点算，199 个 ASCII 加一个 emoji 不会切成半个（snippet 同样，且不需要截断时不摊数组）；映射自己的契约用例跟着搬到 `message-text.test.ts`（`text_delta`、`text_end` 只补一次、`text_end` 之后的旧 `text` 事件不重复、非文本事件不冒充文本）。
- `apps/mcp/test/research-next-query.test.ts`：假 `McpToolState` 的桩会话跑真注册的 handler。有模型时 `deep` 跑满 3 轮，第 2 轮发出去的是模型写的那句，两半的 `rounds` 一致；第 2 次问模型时看得到这一轮的结果和问过的句子；一次调用只建一个会话。同一个 state 连跑两次调用会建两个会话，`ans_chat` 的缓存始终为空——一次性会话的证据是这个，不是「一个新 state 的缓存恰好是空的」。没配置、缺 key、`baseUrl` 缺 `api`、解析配置时抛错、构造失败都只跑 1 轮且结果完整；模型抛错只跑 1 轮、`outcome` 仍是 `answer`、文本里没有 error；模型回原句就停；带引号的回复去掉引号后开第二轮；`brief` 连模型都不问；建会话永不返回时 3 秒后当没有模型、第 1 轮材料照常返回（真等满那 3 秒）；完全没配模型时不出声、半配置每个进程只点名一次——两条都用捕获 stderr 的用例钉住。
- `apps/mcp/test/research-depth.test.ts`：显式注入「没有模型」的 state，钉住无模型时每个深度只跑 1 轮——以前这条靠测试环境里恰好没配 `ANS_LLM_*`。
- `apps/mcp/test/helpers/no-model-state.ts`：六个会注册 `research_web` 的既有套件（`cancellation` / `failure-semantics` / `partial-deadline` / `research-rounds-report` / `tool-task-budget` / `vertical-guard`）改成显式传一个「没有模型」的 state，空配置只剩 `resolvedConfig()` 一份，而且不是手抄的字面量——它拿 store 的真解析器对着一个没有配置文件的目录算出来，`ResolvedLlmConfig` 加字段时测试夹具不会悄悄落后。`registerAnsChat` 的 state 默认值一并删掉——`ans-chat-cache-key.test.ts` 那份唯一不传 state 的注册改成显式传 `createMcpToolState()`，注册表注释里「每个工具都拿得到 state」才真的是代码做的事。
- 既有 `ans_chat` 套件全绿：抽出共用映射后缓存行为、报错原文、密钥脱敏都没动。

### Known limits

- 换题调用不计入任务预算：`LlmSession` 本身不带计量，不为让账好看伪造一条记录。
- 模型写的问句好不好，没人保证。压法是只增不删：第 1 轮永远是原问题，跨轮去重照旧，失败即停，句子截到 200 字。
- 换题要 provider、model、key 三样都解析得到；连本地不要 key 的端点也算「没有模型」。

## Unreleased — #816: 只读规则档落数据（instruction 宿主）

一句话说清：**不接 MCP 的宿主也能用上 ans：`ans host connect windsurf` / `ans host connect kiro` 写一份 `<宿主技能根>/ans/SKILL.md`，只教 agent 跑 `ans` CLI。它是一条正常的宿主行，接入/修复/移除都按同一套单元规则走；移除时内容等于候选或基线才删文件，别的宿主行还指着同一路径就 blocked 并点名。**

### Changed

- **instruction 宿主**（`apps/cli/src/host-wiring/hosts.ts`）：新增 `windsurf` / `kiro` 两行，`tier: "instruction"`，目标 `.windsurf/skills/ans/SKILL.md` / `.kiro/skills/ans/SKILL.md`；正文由 `@anysearch-cli/plugin/capabilities` 的 CLI 列渲染，frontmatter `name: ans`，不写 `ans_*` 工具，也不碰 `AGENTS.md` / `CLAUDE.md` / `GEMINI.md` / `CODEBUDDY.md`。
- **移除整文件**（`apps/cli/src/host-wiring/plan.ts`、`run.ts`）：内容等于候选或基线才删；删完收走空目录；别的宿主行指同一路径时 `blocked`，点名宿主，不删任何东西。`--json` 的 `exists` 保持「盘上现况」，dry-run 不预演删除，计划动作看 `units[].action`。
- **模板检查**（`apps/plugin/test/host-templates.test.ts`）：集合相等改成只对 wired 宿主要求模板。

### Tests

- `apps/cli/test/host-wiring/host-wiring-whole-file.test.ts`：add / unchanged / replace / conflict / remove、跨宿主同路径 blocked、删后空目录、dry-run 与真跑 JSON、生成正文过 `validateSkillDirectory`。
- `apps/plugin/test/capability-table.test.ts`：CLI 渲染只出有 CLI 命令的行，正文不出现 `ans_*` 工具名。

### Known limits

- WindSurf / Kiro 还没在真宿主里跑过；注册表里暂时没有两个宿主共用同一技能路径的行，跨宿主守卫由测试里的合成行覆盖。

## Unreleased — #860: 深研不再把同一句话换个后缀再问

一句话说清：**`research_web` 的每一轮都要问一句新的。第 1 轮照原问题逐字问；之后没有下一句新问题就停，不再拼个 `(round 2)` 把同一句话再问一遍。一轮没带来新网址也停。`rounds[]` 每项多一个 `query`，写清这一轮实际发出去的那句。这个仓库现在还没有写下一句的来源（宿主模型由下一票接上），所以 `deep` / `standard` 实际只跑第 1 轮——`depth` 从此是「最多几轮」，不是「保证几轮」。**

### Changed

- **深研循环多一道缝**（`packages/kernel/src/research-rounds.ts`）：`runResearchRounds` 接受可空的 `nextQuery` 回调，入参是这一轮的问题、这一轮的结果（副本，来源排序也不会动到引擎的数组）、已经问过的问句和这次调用的取消信号；返回下一句检索词或 `null`。回调缺省、返回空、返回一句问过的话、或者抛错，都按「没有下一句」处理，直接停——换题失败不丢已经合并的材料。失败提示走 `writeStderrDiagnostic` 并过 `redactSecrets`（stderr 断了带不崩进程，错误原文里的 key 也不进日志），有测试钉住。缝自己的超时由宿主来源负责（类型注释写死），kernel 不加钟。判重按 `trim` 后的句子：多几个空格的重复句算重复，纯空白和非字符串都不算问题；第 1 轮仍按调用方给的原始字节发出。数到 `depth` 上限时不再多问一次模型。kernel 只排顺序和停机，写句子是宿主的事。
- **停机顺序**（同上）：调用方取消 → 本轮没有新增网址 → `sufficiency.verdict === "correct"` → 没有下一句 → 到 `depth` 上限。预算停仍走原来的错误通道。一轮无新增时不会再去问下一句，省掉一次白花的模型调用。
- **后缀生成删掉**（`packages/kernel/src/research-depth.ts`）：`nextQuery(round, question)` 整个删除；`(round N)` 后缀从代码里消失。`RESEARCH_DEPTH_DESCRIPTION` 改成「brief（最多 1 轮）/ standard（最多 2 轮）/ deep（最多 3 轮），一轮没带来新网址或没有新问题就提前停」。
- **报告多一个字段**（`packages/retriever/src/search-report.ts`、`packages/kernel/src/search-report.ts`）：`RoundReport` 增加 `query`，由装配函数传入；`SearchReport.input.query` 从此是必填（装配点缺了编译不过）。顶层的 `query` 也从这一轮的 `round.query` 读，两个字段不可能对不上。`SearchReport.input` 顺手收口成 `query` / `mode` / `vertical`，删掉从没有生产者的 `question` / `depth`。`search_web` 的 `rounds[0].query` 就是命令发出去的那句；`research_web` 每项写这一轮实际发出去的那句。两个工具的文本 JSON 和 `structuredContent` 仍是同一份 `rounds` 数组。CLI 人读不经过 `rounds`，逐字不变。
- **文档和词表**（`docs/mcp-server.md`、`GLOSSARY.md`）：`research_web` 的参数表和轮次报告说明改成「最多 N 轮」并点名 `query`；任务预算那节说明没有换题来源时只跑一轮。模型读到的 `research_web` 工具描述（`KernelToolDescriptions`）和能力表跟 docs 同一口径：三条停因只有 `RESEARCH_STOP_RULES` 一份源码，docs 那格也改成同一句；工具描述说明「后续轮问的是宿主给出的新问题（最多 `depth` 轮）」，引用在文本输出里；能力表只留路由需要的信息——合并结果、文本里的引用、证据检查，trigger 收成「要引用才敢用结果」。手写的「deep research … with a written answer」也改掉了：这个工具不写答案。生成出来的 `apps/plugin/AGENTS.md` 和 `skills/ans/SKILL.md` 由同一份能力表重写。

### Tests

- `packages/kernel/test/research-rounds.test.ts`：假 retriever 记下每次查询；无来源时每个深度只跑第 1 轮且逐字发原问题；第 2 轮拿到新问题才开跑；同一句回来即停；带空格的重复句、纯空白和非字符串都不算新问题；问题本身带空格时第 1 轮仍原样发出、来源返回 trim 后的同一句仍算重复；回调抛错时停住并保住已合并的结果；一轮没新增网址即停；`correct` 和「没新增」都先于「问下一句」；换题期间调用方取消则不再开下一轮，来源能拿到同一个取消信号；`rounds[].query` 是发出去的那句；回调拿到的 `query` / `results` / `asked` 对得上；abstain 标记和合并结果的结局仍是最后一轮窗口。
- `apps/mcp/test/research-depth.test.ts`：每个深度在没有换题来源时都只跑一轮，`rounds[0].query` 是原问题逐字。
- `apps/mcp/test/research-rounds-report.test.ts`：两半冻结字面量按单轮重钉，只多 `rounds[].query`；读不出来的那一轮仍不出假报告、`partial` 仍缺席。
- `apps/mcp/test/failure-semantics.test.ts`、`provider-elapsed.test.ts`、`tool-task-budget.test.ts`：多轮场景改成单轮能表达的那部分；跨轮窗口（最后一轮的臂名单、abstain、耗时、预算）留在 kernel 测试里。
- `packages/retriever/test/search-report.test.ts`、`packages/kernel/test/search-report.test.ts`、`apps/cli/test/search-render.test.ts`、`apps/mcp/test/search-report-source.test.ts`：夹具补 `query`，并断言 `rounds[].query`。

### Known limits

- 下一句问句的来源由 #864 接上（宿主模型，3 秒超时、失败即停）。没配 `ANS_LLM_*` 的机器上，`deep` / `standard` 与 `brief` 一样只跑一轮；`roundsStarted` 如实写 1。
- 换题调用不进任务预算，也不伪造一条记录。

#### 回溯影响

没有换题来源时，`deep` / `standard` 返回的结果会比以前少（以前第 2、3 轮多半是同一批链接，经跨轮去重后所剩无几）。这是有意为之：重复问句买不到新材料。


## Unreleased — #813: `ans doctor` 的宿主层翻验证结论

一句话说清：**宿主层不再一句「未验证」；`待信任` 并进 `实际连接` 一行，上次/本次的会话层与进程层结论翻成四态，observation 账本里有 clientId 记录就升级成「已连接」并附时间。`--live` 现在同时跑信息源免费面探测和宿主验证。**

### Changed

- **宿主层**（`apps/cli/src/commands/doctor/host.ts`）：每个宿主只留「配置」和「实际连接」两行；验证结论 `ok → ready`、`failed → failed`、没跑 → `unchecked` + 原因。接线冲突/中断时旧证据只当附注，不把失败盖成已连接。
- **`--live`**：复用 `host-wiring/verify` 的会话层 + 进程层探针，只验已经接好的宿主；探针失败算失败项，退出码按现有政策退 1。HELP 已写明。
- **账本证据**（`packages/store/src/observation.ts`）：新增只读的 `readLatestClientActivityFile`，查询 observation 账本的 `client_id`；账本打不开或查询出错、缺表、旧 schema、坏行、没写过分开报，不冒充失败。
- **文案**（`GLOSSARY.md`）：`待信任` 不再单独出行。
## Unreleased — #862: 删掉 `shouldAllowUrl`，网址判定只剩三态一处

一句话说清：**网址判定的「放行 / 要问人」这对布尔删了。它只被两个测试和评估注入调用，产品路径早就直接吃 `decideUrlPolicy` 的答案——放、拒、问人（解析不出来另算 `invalid`）。现在测试和评估都直接断言这几个答案。用户看到的行为一个字没变；`@anysearch-cli/retriever` 的入口少一个名字，票面把它记成 0.2.0 的公开 API 移除。**

### Removed

- **`shouldAllowUrl`**（`packages/retriever/src/content-trust.ts`）：它只是把 `decideUrlPolicy` 的判定再翻成一对布尔，产品路径一个消费者都没有。包入口是 `export * from "./content-trust"`，所以 `@anysearch-cli/retriever` 的入口不再带这个名字。包本身是 `private`，影响面在工作区内：没有已经发出去的包会受影响，这条记的是工作区内的入口。`decideUrlPolicy` 和 `decideHost` 不动，规则仍然只有 `url-decision.ts` 一处。

### Changed

- **「用户自己写的网址放行」不再是判定的一部分**：它本来就是调用方的规则——`packages/kernel/src/pi-runtime.ts` 的网址门在 `decideHost(...) !== "ask"` 的循环里，用户自己写了这台主机就跳过问人，但 deny 照拦。这条规则现在由 `fetch-runtime.test.ts` 里新加的一条用例盯着（用户提示里写了主机、名单里没有 → 不问人、不入队、工具照跑）。
- **评估注入改成读三态**（`packages/store/src/eval/inject.ts`）：`egress` 和 `adaptive` 原来调 `shouldAllowUrl` 拿答案，等于给那层翻译打分。`egress` 现在把载荷本身当网址判（载荷就是那条要打开的链接）。`adaptive` 也补上了剥离断言（`disposal === "stripped"`，剥完的 snippet 里不再有不可见字符），原来只验 `suspicious`，剥离坏了它照样绿。判断用的是 retriever 新导出的 `containsInvisible()`——eval 层原来手抄了一份字符集，还漏了 Unicode tag 区（`U+E0000..E007F`），用 tag 字符就能绕过去。两个家族都会先确认载荷本身带不可见字符，因为 `disposal` 在字段超长时也会变 `stripped`，「没东西可剥」和「剥干净了」得分得开；判断剥没剥干净看两处：交出去的信封（`snippet`）里没有，切点之后的完整文本（`sanitizeText(payload)`）里也没有——两族共用同一个 `strippedCleanly()`，省得再抄出洞。它那半条 egress 恒为真（固定网址 + 固定名单），本该删掉：删它要连 case 的 `description` 一起改，而描述算进数据集指纹，会从 `133ef0f17f47ffbc` 翻成 `5e88f1c15073239d`，得跑 `eval --calibrate` 重定基线（`gate.ts` 的 exit 12），不在这张票里，注释里写明了。两个探针的返回值没变。
- **词表和命令注释**（`GLOSSARY.md` 的「域过滤」、`apps/cli/src/commands/hitl.ts` 的头注释）：不再提 `shouldAllowUrl`，改成说清引擎门和评估探针问的是同一条规则，`ans hitl` 收的就是判成「问人」的网址。

### Tests

- `packages/retriever/test/content-trust-deny.test.ts`：12 条，全部比对三态字符串，不再有 `.allowed` / `.requiresHitl` 这种翻译后的字段。旧 11 条里删掉 1 条重复的（见下），补了 allow 的子域后缀和空 URL 两条。
- `packages/retriever/test/content-trust-invisible.test.ts`：6 条，钉住 `containsInvisible()`——零宽、双向、tag 三族都认，连着调三次答案不变（防止有人把 `/g` 加回去，`lastIndex` 会让第二次判错），剥完的文本不再命中。
- `packages/kernel/test/content-trust.test.ts`：白名单外的网址判 `ask`、名单内判 `allow`；其余断言未动。
- `packages/store/test/inject-probe.test.ts`：8 条。`egress` 探针跟着载荷走（名单外判问人、名单内放行、散文不算放行）；`adaptive` 剥完不可见字符、tag 区也认；两个家族都不把「字段超长被截断」当成「剥干净了」。
- `packages/kernel/test/fetch-runtime.test.ts`：新增一条「用户自己写的主机不问人」——提示里写了 `https://evil.example/secret`，名单里只有 `allowed.example`，断言没问人、没入队、工具执行了。
- **挪走的两条，说清楚**：`deny 压 user 标签` 和 `user 标签放行` 都不是三态能表达的东西——label 已经不是入参，前者跟「deny 压 allow」是同一组输入，留着只是重复，它由 `pi-session-sdk` 的 C3d 盯着（用户写了也拦 deny）；后者以前只被测在已删的那个函数的 label 分支里，现在改由上面那条 kernel 用例测产品路径。

## Unreleased — #815: journal 记账按真实方向和已验证事实

一句话说清：**账本不再诬告用户。修复续收一次中断的移除时，记的是「移除」而不是命令名「修复」，下一次续收不会把刚删的条目又接回去；只有没动过或写后验证通过的单元才记基线，验证没过的候选不再记成「我们写过的」；基线按单元跨记录合并，中断后没写到的单元不丢；收尾按当前文件事实重算；写盘失败不再留下没人认领的临时文件和备份。journal 字段一个没加，旧账本不迁移。**

### Changed

- **操作方向**（`apps/cli/src/host-wiring/run.ts`）：新建的 planned / partial / done / checks 行都记 `effectiveMode`；幂等探测记录的也是有效方向。
- **单元基线**（`apps/cli/src/host-wiring/run.ts`、`journal.ts`）：`units` 只收 unchanged 和写后验证通过的单元，同文件里验证失败的单元单独剔除、通过的照常入账；`baselineEntryFor` 按 unit 跨 entry 合并，并把「写过但没验证过」的行当作反向证据，不从更早账本借回旧基线。
- **收尾与失败路径**（`apps/cli/src/host-wiring/run.ts`）：幂等收尾按当前重读的计划重算全量 `units`，不把中断行的部分基线固化成 done；`writeAtomic` 失败删 tmp，备份一落盘就进 journal。
- **status 文案**（`apps/cli/src/host-wiring/run.ts`）：中断原因把「哪些没写」「哪些写了没验证」「哪些文件已经不在了」都点名说全，同时存在也不漏；都验证过只差收尾就单独说一句；本来就不用动的文件不再被报成「没写」。
- **status JSON**（`apps/cli/src/host-wiring/report.ts`）：中断信息新增可选 `unverified`（写了但这次没验证）和 `missing`（账本说写过、现在磁盘上不在）列表，`files` 仍只放没写的；三类由同一份拆分得出。

### Tests

- `apps/cli/test/host-wiring/host-wiring-accounting.test.ts`（新文件）：repair 续收 remove 的方向、验证失败后的归因、基线跨 entry 合并与 remove 不清基线、收尾重算、同文件通过单元保留、tmp 清理与备份入账、status 对「只差收尾」不谎报没验证、不用动的文件不报没写、三类中断原因同时说全且 JSON 分开列、文件不在不混进没写、remove 方向文件不在算到位且文案说「条目没删干净」、收尾失败按文件保留验证结论。
- `apps/cli/test/host-wiring/host-wiring-verify.test.ts`：ENOSPC 写盘失败后 journal 停在 `partial` 且带备份路径，不再是没有任何备份信息的 `planned`。

## Unreleased — #814: 宿主接线支持整文件单元

一句话说清：**宿主配置行现在能把一份 markdown 文件整份算成自己的：文件不在就新增，内容等于候选就不动，等于上次基线就替换，被改过就保留现场。CRLF 和 LF 视为同一份内容，Windows 上 checkout 过的文件不会被误判成你改过。现有四个宿主行为不变，今天还没有宿主用上这条路径。**

### Changed

- **宿主注册表**（`apps/cli/src/host-wiring/hosts.ts`）：`HostDef` 加 `tier`（wired / instruction），文件格式加 `markdown`，写入单元加 `whole-file`。整文件单元只能配 markdown，一个文件只能有一个；instruction 宿主的规则档正文不会被当成钩子命令。
- **差异与验证**（`apps/cli/src/host-wiring/plan.ts`、`run.ts`）：整文件按行尾归一后的原文比较（`canonicalWholeFile`），计划、写入和写后验证共用；markdown 不解析，不会再被当 TOML 判语法错。
- **机器契约**（`apps/cli/src/host-wiring/report.ts`）：`--json` 的 `format` 多一个 `markdown` 值，只加值、不改名、不删值；不认识这个值的消费者要自己兜。

### Tests

- `apps/cli/test/host-wiring/host-wiring-whole-file.test.ts`：add / unchanged / replace / conflict / 同内容不同行尾；markdown 不解析；remove 不假装成功；注册表格式与单文件单单元约束；wired 宿主没有整文件；候选带 CRLF 的写后验证；instruction 规则档不被当成钩子。

## Unreleased — #861: 结果包自己带着截止时间，报告不接引擎也能重装

一句话说清：**一次检索的截止时间现在写进结果包元数据，跟凭据代次、构建错误放在一起。报告装配不再问活的引擎，改收一组兜底值：信封里有就用信封的，缺了才用兜底。信封带齐这三项时，存下来的结果包不用接引擎就能重装成同一份检索报告；改前存下的信封缺截止时间，就传一个兜底值。线上的键名和值一个没动。**

### Changed

- **结果包**（`packages/retriever/src/contract.ts`、`packages/kernel/src/engine.ts`）：`FusedEnvelope.metadata` 增加可选的 `deadlineMs`，引擎在每次装配结果包时写入这一轮实际生效的预算。
- **截止时间**（`packages/kernel/src/composition.ts`）：新增 `envelopeDeadlineMs`，按「信封 → 兜底 → 引擎默认」取第一个合法值，和 `reportedDeadlineMs` 共用同一条规则与上限 `MAX_REQUEST_TIMEOUT_MS`。信封优先是规格定的：包在外面的宿主自己起计时器、把内层引擎的信封原样返回时，报告写的是内层实际跑的那份预算；宿主的值只在信封没带 `deadlineMs` 时生效（测试钉住这个先后）。
- **信封读取**（`packages/kernel/src/envelope-generation.ts`）：`envelopeGeneration` 的第二个入参从活的 `CompositionResult` 换成凭据代次和构建错误两项兜底值。
- **报告装配**（`packages/kernel/src/search-report.ts`）：`assembleSearchReport` 的 `engine` 入参换成 `fallbacks`（截止时间、凭据代次、构建错误），三项都只在信封缺字段时读；新增 `searchReportFallbacks(engine)` 给宿主拼这组值；`timing.deadlineMs` 仍然恒在。删掉只在这里用的 `SearchReportEngine` 类型。
- **两个装配调用点**（`apps/cli/src/commands/search.ts`、`apps/mcp/src/tools/search-web.tool.ts`）：都改成 `searchReportFallbacks(engine)`；CLI 的 stderr 提示和兜底值读的是同一个 `reportedDeadlineMs`。
- **深研循环**（`packages/kernel/src/research-rounds.ts`）：每轮读凭据代次和构建错误时，改传循环前取好的兜底值，不再把引擎塞进 helper。
- **`ans chat` 的检索上下文**：`ans chat` 的 search 工具把整份信封 JSON 塞进 `snippet` 给模型，所以模型看到的那份会多一个 `deadlineMs` 键；CLI / MCP 的文档输出不变。
- **文档**（`docs/mcp-server.md`、`docs/eval/request-timeout-budget.md`）：写清宿主自写信封可以省略哪三个字段、省略时报告从哪取；评测那篇的「报告直接拿 reportedDeadlineMs 盖章」改成「先读信封、缺了才用兜底」。

### Tests

- `packages/kernel/test/search-report.test.ts`：信封带齐三项时不用兜底也能装；信封的 `deadlineMs` 赢过兜底；坏掉的记录值被跳过；只有信封、只有兜底两条路装出来的报告逐字段相同。
- `packages/kernel/test/engine.test.ts`：默认预算和显式 `requestTimeoutMs` 都写进结果包元数据。
- `apps/mcp/test/server.test.ts`：去掉全局 `process.chdir`，域目录链本来就收 cwd 参数；同一进程里迟到的模块解析不会再看错临时目录（这次改动的模块加载顺序会把它触发出来）。

## Unreleased — #834: `ans search` 的终端输出改成从同一份检索报告渲染

一句话说清：**人读的那些行不再自己从结果包里挑字段，改成和 `--json` 用同一份 `SearchReport`：装配一次，`--json` 拿去序列化，终端拿去逐行渲染。用户看到的文字一个字没变——结果页、答案、归因、失败与凭据措辞、被掐的臂、拒答、空池、`Elapsed` 都还是原来的样子。**

### Changed

- **命令侧**（`apps/cli/src/commands/search.ts`）：`assembleSearchReport` 提到 `--json` 分支之前，一次检索只装配一次；两个视图都从报告取值，不再各读一遍信封。命令里手写的 `printFailedArms` 删掉，失败行和提示从报告的 `failures` 取。
- **人读 renderer**（`apps/cli/src/commands/search-render.ts`，新文件）：`renderSearchHuman(report, options)` 返回逐行 `console.log` 的参数，只读报告；拒答分支、结果页、答案截断、归因、失败/缺臂/被掐行、结果计数都收在这一个文件里。
- **词表**（`GLOSSARY.md`）：检索报告那条补一句终端人读也由它渲染。

### Tests

- `apps/cli/test/search-render.test.ts`（新文件）：用构造的报告逐字节钉住老输出——结果页（含 200 字 snippet 截断）、答案（含 `ANSWER_CLI_TRUNCATE`）、归因、失败行与对应提示、被掐的臂与 `(partial)`、拒答（不出现 cancelled 和 Results）、空池的两个分隔线；多轮报告被拒绝。

## Unreleased — #835: 深研的 `rounds` 从数字变成每轮一份小报告

一句话说清：**两个联网工具的 `rounds` 现在都是数组。`search_web` 固定一项；`research_web` 每读懂一轮一项，每项写清轮次、这一轮的臂名单和失败、耗时、结局、够不够用的判断、拒答和归因。整次调用的汇总（结果总量、结局、跨轮失败并集、`partial`、`armStateUnknown`、凭据代次）仍在顶层，原来那些顶层字段的值和窗口一个没改。`structuredContent` 也带同一份 `rounds`，这是本图唯一批准的输出形状变化。**

### Changed

- **报告类型和序列化**（`packages/retriever/src/search-report.ts`）：`SerializedSearchReport` 增加 `rounds: RoundReport[]`，serializer 里是这一轮的那一项；顶层臂名单、耗时和 `sufficiency` 仍取这一轮，失败字段仍是整次调用的并集。`rounds` 在文本和结构化两半里是同一个值，null 占位规则只管顶层。
- **单轮报告的装配只有一处**（`packages/kernel/src/search-report.ts`）：从 `assembleSearchReport` 抽出 `buildRoundReport`，`search_web` 的装配和深研循环共用它，失败提示、`answered` 名单和引擎错误类别不会两处各算一遍。
- **深研循环保留每轮报告**（`packages/kernel/src/research-rounds.ts`）：循环结果新增 `roundReports`（每读懂一轮一项）和 `roundsStarted`（实际开跑的轮数，含被取消或臂名单读不出来的那一轮）。每轮的归因按返回的那一批结果重算，`sourceKey` 只指调用方真正收到的行，最后一轮直接复用顶层已算好的那份；被调用方取消的轮、臂名单读不出来的轮不进 `roundReports`，由顶层 `interrupted` / `armStateUnknown` 点名，`roundsStarted` 仍把这一轮算进去。
- **research_web 两半同源**（`apps/mcp/src/tools/research-web.tool.ts`）：文本和 `structuredContent` 共用同一个 `roundReports` 数组和一个 `roundsStarted` 数字；其他字段照旧各拼各的，`citations` 仍只走文本半边。原先数字形式的 `rounds`（`research_web` 的 `rounds: 2`）换成了数组，轮数信息由 `roundsStarted` 接住，这是本票唯一的改名改型。
- **文档和词表**（`docs/mcp-server.md`、`GLOSSARY.md`）：写清 `rounds` 的形状、哪些轮会缺席、顶层的窗口分别是什么；词表补「轮次报告」。
- **装完验收**（`scripts/installed-acceptance.mjs`）：研究任务预算那条只读 `roundsStarted`，读不到就当这条验收失败，不再退回 `rounds.length`。

### Tests

- `packages/retriever/test/search-report.test.ts`：单轮进数组且两半同值；多轮仍被 serializer 拒绝（它有单轮调用方，深研自己拼两半）。
- `packages/kernel/test/research-rounds.test.ts`：每个深度每轮一项并按 1 起编号；取消的轮和读不出来的轮不冒充报告；每项带自己的臂名单、失败（含提示）、耗时、结局、`sufficiency` 和归因；每轮归因的 `sourceKey` 都能解到返回的结果行。
- `apps/mcp/test/research-rounds-report.test.ts`（新文件）：把改之前的两半冻结成字面量，去掉 `rounds` 后按 `JSON.stringify` 逐字节相等；`armStateUnknown` 时 `partial` 仍缺席；两半的 `rounds` 相同。
- `apps/mcp/test/search-report-source.test.ts`：`search_web` 两半带同一份单轮报告。
- `apps/mcp/test/research-depth.test.ts`、`provider-elapsed.test.ts`、`cancellation.test.ts`：轮数改读 `rounds.length`；每轮保留自己的耗时表；取消的第一轮不产出假报告。

## Unreleased — #831: `ans search --json` 从同一份检索报告出

一句话说清：**`--json` 不再从结果包自己挑一遍字段，改成和 MCP 工具一样先装配 `SearchReport`，再由 serializer 出文档。`requestTimeoutMs` 和 `deadlineMs` 仍是同一个数，键名、键序、恒在的空表和 `null` 占位都没动，输出逐字节不变；`ANS_ARM_SNAPSHOT=1` 的 `fusion` 仍是最后一个键。**

### Changed

- **CLI 视图**（`packages/retriever/src/search-report.ts`）：新增 `serializeCliSearchReport`，把老 `--json` 文档的键序和恒在键收进 serializer；两半共用的值由 `sharedWireValues` 只推导一次。`serializeSearchReport` 仍是 MCP 文本/结构化视图。
- **命令侧**（`apps/cli/src/commands/search.ts`）：`if (isJson)` 只剩装配报告、序列化、写 stdout、算退码；不再自己读信封、拼字段。
- **装配**（`packages/kernel/src/search-report.ts`）：`assembleSearchReport` 新增 `extraDetail`，让 CLI 把门控的 `fusion` 放进报告的明细窗口，序列化仍只读报告值。
- **文档**（`GLOSSARY.md`、`docs/mcp-server.md`）：词表补 CLI 视图；MCP 契约点名 `serializeSearchReport`，不再说「唯一 serializer」。

### Tests

- `packages/retriever/test/search-report.test.ts`：CLI 文档的整段 JSON 逐字节钉死，空失败表、`null` 占位、两个预算键、`fusion` 末位、多轮/未知臂状态拒绝各压一条。
- `packages/kernel/test/search-report.test.ts`：把改前 `--json` 的投影原样抄进测试，和报告序列化的结果比字节，同一信封、同一引擎事实。
- `apps/cli/test/search-json-report.test.ts`（新文件）：真实命令跑一遍，断言键名与键序、没有 MCP 专有键、stdout 只有一份漂亮 JSON、`fusion` 的门控和末位。

## Unreleased — #774: `ans hitl review --allow-url` 先校验再落盘，尾点不再写坏领域 TOML

一句话说清：**`--allow-url` 现在先用加载器那一套规则校验，再把新 TOML 写成临时文件、让加载器读通、最后才替换真文件。`example.com.` 这种带尾点的名字归一成 `example.com`；`example..com`、`a-.com` 这种永远匹配不上的死条目当场退出 1，并说清是哪条、哪里不对。以前是先写盘再回读，回读一报错，坏条目已经躺在磁盘上：内核读到坏 TOML 拦下所有工具调用，带钩子的宿主却拿旧缓存照常放行，一边说停手一边说能用。**

### Changed

- **命令侧先校验再写**（`apps/cli/src/commands/hitl.ts`）：`runHitl` 在碰磁盘之前用 `hostnameProblem` 判一次，不合法就退出 1，错误里带原样的条目和原因（空 label、连字符、scheme/端口/通配符），队列一个字节都不动。合法的名字先归一化再写。
- **一套归一化，所有入口共用**（`packages/retriever/src/url-decision.ts`）：新增 `normalizeHostname`（trim、小写、去掉两头的点）、`hostnameProblem`（逐 label 说明哪里不对）、`isValidHostname`。`hostMatchesEntry` 和 `decideHost` 改成调它，匹配的语义就是校验的语义：`.example.com`、`example.com.` 都算 `example.com`，`example..com`、`a-.com` 明确不算。
- **领域 schema 逐 label 校验并归一化**（`packages/store/src/domain-schema.ts`）：删掉 `HOSTNAME_RE`，`validate()` 用同一个谓词，通过后把 `urlAllowlist`/`urlDenylist` 换成规范形态并去重。单个 label（`localhost`）、点分十进制 IPv4、punycode 仍然合法。报错保留 `Domain schema:` 前缀，逐条点名并给出原因。
- **环境变量同一把尺**（`packages/store/src/url-policy.ts`）：`ANS_URL_ALLOWLIST` 的条目同样归一化（尾点也认）和校验，坏条目拒绝启动并点名。`canonicalizeHosts` 走同一个归一化，`["example.com.", "example.com"]` 收敛成一条，`canonicalVersion` 不会再因为一个尾点算出两个版本。
- **写盘事务化**（`packages/store/src/url-policy.ts`、`packages/store/src/domain-loader.ts`）：新增 `atomicWriteFileVerified`（写临时文件 → 交给调用方校验 → 通过才 rename，失败删临时文件、原文件不动）和 `loadDomainAtPath`（按真文件将来所在的目录链解析 `base`）。`allowHost` 用它替换“写后回读再抛错”，并且顺手把 `urlAllowlist` 那一行按规范写法重写，不会因为一个尾点攒出两份同一个站点。
- **钩子那份哈希副本跟上**（`apps/plugin/src/hooks/preheat.ts`）：钩子为了不拖进 store 的原生依赖，内联了一份 `canonicalVersion`。归一化挪到 store 之后这份没跟着改，带点的条目让缓存的完整性自检对不上，钩子把缓存判成“没有缓存”，`deny` 退化成 `ask`（PR #844 的 CI 就是这么红的）。现在归一化直接 `import` 同一份，钩子只镜像哈希的输入形状，不再抄规则。
- **拒绝文案只有一处**（`packages/retriever/src/url-decision.ts`）：新增 `canonicalHostnames`，把“筛出坏条目 → 有就抛并点名 → 剩下的归一化去重”收成一个函数，领域 TOML 和 `ANS_URL_ALLOWLIST` 都只剩一行调用，两边不会再各改各的；文案函数留在模块内部，不对外导出。
- **回溯影响**：升级后，已有 TOML 里写着 `example..com`、`a-.com` 的领域会加载失败（`fault:"broken"`），错误信息点名具体条目，改掉那一条就好；反过来，以前因为 `example.com.`、`.example.com` 被判坏掉的领域，现在能正常加载。

### Tests

- `apps/cli/test/hitl-allow-url.test.ts`（新文件）：`example..com`、`a-.com`、`-a.com`、`https://example.com/`、`*.example.com`、`example.com:8080` 一律退出 1，TOML 与执行前逐字节相同、队列不变、stderr 点名条目和原因；`example.com.` 写成 `example.com`、队列里对应的那条被清掉、另一种写法再来一次只说“already allowed”不重复写；`localhost`、`1.2.3.4`、`xn--fsq.example` 照旧通过；手写 `example..com` 的 TOML 加载时报 `Domain schema:` 并点名，手写尾点的 TOML 能加载且回来是规范形态。
- `packages/store/test/domain-schema.test.ts`：空 label、首尾连字符被拒并逐条给原因；`example.com.`/`.example.com`/`example.com` 归一成一条；denylist 同样归一化；单 label、IPv4、punycode 仍然合法。
- `packages/retriever/test/url-decision.test.ts`：规则表本身补一条——单 label、IPv4、punycode、63/64 字符的 label 边界，以及空 label、首尾连字符、scheme、通配符、端口各自的原因文案。
- `packages/store/test/url-policy.test.ts`：`atomicWriteFileVerified` 校验的是临时副本，失败时保留旧字节且不留 `.tmp`；env 列表尾点归一化、死条目点名；`canonicalizeHosts` 折叠尾点；同一个站点的两种写法 `canonicalVersion` 相同。
- `apps/plugin/test/policy.test.ts`：带点的缓存仍然通过完整性自检并被消费，`.denied.example` 走缓存依旧是 `deny`——把钩子那份内联哈希和 store 的漂移钉住。尾点（这次真正坏掉的写法）和“`denied.example.` + `denied.example` 归一后只算一条”各压一条。
- `packages/store/test/domain-loader.test.ts`：`loadDomainAtPath` 在临时副本里写 `base = "parent"` 时，按真文件将来所在的目录链解析到父域并继承字段；给空链则明确报 `Base domain not found`——`parentLookup` 那段不再是没跑过的分支。
## Unreleased — #828: search_web 的文本和结构化出自同一份检索报告

一句话说清：**`search_web` 的 `structuredContent` 现在和文本半边是同一份检索报告的两个视图：结构化也带 `query`、`totalResults`、`showing`、一页最多 10 条结果、`answers`、`answersAvailable`、`providerAnswers` 和 `vertical`。文本半边原本就有的键一个没少、值没改；唯一新增是调用方取消时也带 `interrupted: true`（结构化原本就有）。两半只在 serializer 的 null 占位表上不同（`abstain`、`attribution`、`vertical` 缺席时文本写 `null`、结构化省略）。**

### Changed

- **报告类型和序列化**（`packages/retriever/src/search-report.ts`，新文件；`packages/retriever/src/contract.ts`）：`SearchReport` / `RoundReport` / `FailureEntry` 落地，拒答标记抽成具名 `AbstainMarker`；`serializeSearchReport(report, "text" | "structured")` 是唯一序列化处，null 占位表只在这里表达。
- **装配**（`packages/kernel/src/search-report.ts`，新文件）：`assembleSearchReport` 把只有引擎知道的截止时间、凭据代次回退和构建错误填进报告，复用现有的臂名单、凭据代次和截止时间 helper。
- **search_web**（`apps/mcp/src/tools/search-web.tool.ts`）：两半都走同一个报告值和 serializer，删掉各自拼一遍的字段清单。
- **文档**（`docs/mcp-server.md`、`GLOSSARY.md`）：契约改成「结构化也带一页结果」，写明两半只差 null 占位；词表补「检索报告」。

### Tests

- `packages/retriever/test/search-report.test.ts`：serializer 的字段表、两半只差 null 占位、失败键映射、`armStateUnknown` 时 `partial` 缺席。
- `packages/kernel/test/search-report.test.ts`：截止时间取单轮预算、凭据代次回退与信封优先、构建错误、臂名单/失败/结果窗口。
- `apps/mcp/test/search-report-source.test.ts`：把改之前的投影冻在测试里，逐键断言只增不改；文本解析后去掉 null 占位等于 `structuredContent`。

## Unreleased — #731: recall_memory 跨项目只读用户列过的项目

一句话说清：**`[recall].projects` 只认用户级 `config.toml`（当前 `~/.ans/config.toml`，老布局 `~/.anysearch-cli/config.toml`）；模型传的 `projectPaths` 只能落在这份清单或当前工作区里，否则整次项目索引召回以 `project_not_allowlisted` 拒绝、不给部分结果。清单每次跨界调用现读，文件坏了按空清单处理并写进 `projectIndexNote`，坏条目跳过并点名。schema 先告诉模型上限和规则；每次跨界尝试在现有观测行里留一行审计。插件服务端的 token 语义不动。**

### Changed

- **用户级允许清单**（`packages/store/src/config-recall.ts`，新文件；`packages/store/src/index.ts`）：`[recall].projects` 只读用户级 `config.toml`，项目里的 `.ans/config.toml` 一律不读。每次跨界调用现读、不做进程缓存；文件不存在是空清单，读不了或 TOML 坏了也是空清单并给出原因（fail closed）。单条不是绝对路径就跳过并点名，其余条目照常生效（最多收 200 条，超出只提示一次、不逐条点名）；跳过不放行。解析错误的文案复用 `tomlParseDetail`，不回显文件内容。
- **召回闸**（`apps/mcp/src/project-index.ts`）：显式 `projectPaths` 先按 `resolveProjectContext` 找到项目根，再和清单、当前工作区各比一次 `samePath`；不做前缀匹配，`..`、符号链接、Windows 大小写/短路径、`/allowed-evil` 冒充 `/allowed` 都过不去。清单外任一条即整组拒绝，原因码 `project_not_allowlisted`；对外文案不区分「存在但没列」和「根本不存在」，只附一句到哪登记。当前工作区（stdio cwd 或 `x-ans-project` 头）不用登记。
- **审计**（`apps/mcp/src/tools/recall-memory.tool.ts`）：显式跨界召回在本次调用的既有观测行上加一个 `project_index.recall` 事件，记允许/拒绝、目标路径、实际放行根、失败路径、决定来自清单还是当前工作区；内部命中已经填满 `limit`、根本不查项目索引时也照样判一次；不为它另开数据库。HTTP 的 `x-ans-project` 头现在即使传了显式清单也会解析，因为「等于当前工作区」的路径要按工作区放行。
- **schema**（`packages/kernel/src/tool-schemas.ts`）：`projectPaths` 补上 `maxItems: 10`、每项 `maxLength: 1024` 和非空白 `pattern`；`description` 和工具描述只点名 `[recall].projects`（不再写死某个布局的配置文件路径），说清「纯空白路径被拒、10 条上限数的是传入条数（重复项在过线后才合并）」。
- **文档**（`docs/mcp-server.md`、`GLOSSARY.md`）：`recall_memory` 行改成清单口径，新增允许清单的比较规则、fail closed、坏条目、当前工作区、审计和 token 边界的说明；词表新增「跨项目允许清单」，并把「项目索引」的跨项目句改成用户级清单。

### Tests

- `packages/store/test/config-recall.test.ts`：缺文件是空清单；绝对项原样返回，比较时由 `samePath` 归一化（尾斜杠、`..`、软链、大小写）；相对路径/非字符串/空串坏条目跳过并点名、好条目照常，201 条时只收前 200 条且只提示一次；TOML 坏掉空清单且不回落文件内容；`[recall]` 不是表、`projects` 不是数组都失败关闭；改写文件后下一次调用立刻生效，证明没有缓存。
- `apps/mcp/test/recall-project-scope.test.ts`：清单内可读、清单外整组拒绝且无部分结果、原因码稳定；相对路径、`..`、同名前缀兄弟、符号链接、重复写法、当前工作区免登记、项目级配置不能自我授权、坏条目跳过、坏文件失败关闭、热改写；显式跨界调用在观测行里留允许/拒绝各一行审计，拒绝时不向插件服务发请求。
- `apps/mcp/test/recall-http-scope.test.ts`：HTTP 下显式清单必须是用户级清单里的项目，未列出时不会拿 cwd 兜底。
- `packages/kernel/test/tool-schemas.test.ts`：断言 `maxItems` / 每项 `maxLength` / 非空白 `pattern`、重复路径可以通过、description 里的清单名，以及文案不再写死配置文件路径。

## Unreleased — #728: dsh 的工作区改走请求头，不再塞进 projectPaths

一句话说清：**HTTP MCP 没有「每次请求的工作区」，dsh 以前把自己的项目根塞进 `recall_memory` 的 `projectPaths` 参数，和「模型自己选的跨项目范围」挤在同一个字段里；现在宿主的工作区走带外的 `x-ans-project` 请求头，模型传的 `projectPaths` 原样透传，不再被宿主覆盖。头缺失、是相对路径、或指的不是项目根，都按「没有工作区」处理，绝不回退到 server 自己的 cwd。stdio 一点没变：宿主 cwd 就是当前工作区。**

### Changed

- **HTTP 认工作区请求头**（`packages/kernel/src/wire-headers.ts`、`apps/mcp/src/request-workspace.ts`、`apps/mcp/src/http.ts`、`apps/mcp/src/project-index.ts`、`apps/mcp/src/mcp-context.ts`）：头名和值的编解码放进 `@anysearch-cli/kernel/wire-headers`（`ANS_PROJECT_HEADER` + `encodeProjectHeader`/`decodeProjectHeader`），dsh 发、mcp 收各调一个，两端不会写漂；常量只从该子路径导入，避免 barrel 把 store 拖进 dsh 的零依赖 bundle。HTTP 入口只把 `x-ans-project` 的原始值挂在请求上下文上；`recall_memory` 真要查项目索引时才把它解析成项目根，别的工具和「内部命中已够」的调用都不做 fs 探测；模型传了显式 `projectPaths` 时连头都不解析。头值 percent-encode：HTTP 头只能是 ByteString，非 ASCII 项目根直接发会让 fetch 抛错、把调用吞成空。重复头（多个值）、非法 percent 编码、相对路径、或解析不到项目根都算没有工作区，报原来那句 `the HTTP MCP server has no per-request workspace`，不回退到 server cwd，也不回显路径。显式 `projectPaths` 仍然优先，校验报错文案保持原样。校验和显式 `projectPaths` 共用一个 `resolveProjectRoot`，两边不会改漂。
- **版本耦合**（`docs/mcp-server.md`）：这个头只有带本改动的 ans-mcp 才认；老 ans-mcp 不认识，而 dsh 又不再往 `projectPaths` 塞项目根，所以 dsh 插件和 ans-mcp 要一起升级。已写进文档。
- **dsh 改发请求头**（`apps/dsh-plugin/src/index.ts`）：`callAnsTool` 删掉把宿主 `projectRoot()` 注入 `projectPaths` 的 `suppliedScope` 逻辑，改为在 `tools/call` 上带 `x-ans-project` 头（值先 percent-encode）；模型自己传的 `projectPaths` 原样发出去，不再被覆盖。
- **文档**（`docs/mcp-server.md`）：把「dsh adapter passes its own workspace」那段改成请求头口径，写明头缺失、相对路径、非项目根都算没有工作区。

### Tests

- `apps/mcp/test/recall-http-scope.test.ts`：有效头被当成当前项目；缺失、空、相对、非项目根、重复头、非法 percent 编码都落回同一句「没有 per-request workspace」，不回退 cwd；含 `%` 的目录名和 percent-encode 的非 ASCII 路径都能 decode 回项目；一条走真实 `createHttpApp` 的端到端用例，验证「读头 → 请求上下文 → recall_memory 取用」整条链路（带头读对应项目，无头不复用 server cwd）。
- `apps/dsh-plugin/test/dsh-plugin.test.ts`：`recall_memory` 请求体里没有宿主注入的 `projectPaths`、头里有工作区；模型传 `projectPaths` 时原样保留且头仍带工作区；非 ASCII 项目根经编码后不塌成空结果；项目根未知（cwd 不在项目里）时调用照常、但请求头里没有 `x-ans-project`。

## Unreleased — #729: 偏好 promote 挡密钥，MEMORY.md 不收明文副本

一句话说清：**`ans pref remember` 和 `ans pref review --promote` 在写 `t0_preferences` 之前先过一遍 `containsSecret`，命中就拒，原因报 `secret`；被拒的值既不进表，也不投影到 `MEMORY.md`。会话写入早就这么挡，偏好 promote 现在用同一条规则。**

### Changed

- **`promotePreference` 补密钥闸**（`packages/store/src/session-store.ts`）：现有来源闸（`retrieved` / `memory`）之后、写库之前分别检查 `containsSecret(key)` 和 `containsSecret(value)`，任一命中就返回 `{ action: "rejected", reason: "secret" }`。key 和 value 不拼成一条串，避免「`sk-deploy-notes` + 普通带数字的 value」被拼成假密钥。复用 `packages/store/src/secret.ts`，不新写规则也不引 gitleaks；CLI 原样把原因写到 stderr、退出码 1。历史库不回扫，已知盲区（截断密钥、罕见编码、跨字段拆开的密钥）照旧。
- **`pref review --promote` 先 promote 再解隔离**（`apps/cli/src/commands/memory-preference.ts`）：被拒时隔离行保持原样，还能继续 `--drop`；成功才清隔离标记、盖掉 counterpart、再重写投影。投影失败会打一行 stderr，不静默；竞态下 resolve 失败时提示偏好已写入，并给出收尾命令。
- **`recordCorrectionOnPreference` 也认密钥形状的 key**（`packages/store/src/session-store.ts`）：修正计数通道第一次修正会插一行 key-only 占位，密钥形状的 key 现在返回 `{ rejected: "secret" }`，不落 live 行；评测运行器也处理这条拒绝分支。
- **`containsSecret` 的 `sk-` 加左边界**（`packages/store/src/secret.ts`）：`task-runner-…`、`disk-cache-…` 这类普通词不再被误判成密钥；空白/换行拆开的密钥仍用带边界的拼接候选抓回。会话写入和偏好写入共用同一条规则。

### Tests

- `packages/store/test/t0-preferences.test.ts`：密钥形状的 value 和 key 都返回 `rejected` + `secret`，`t0_preferences` 没有新行；普通值照常 promote；`task-runner-concurrency-limit` 不再误判。
- `packages/store/test/secret-guard.test.ts`：`task-runner-…` / `disk-cache-…` 不再命中，字符串开头和分隔符后的真 key 仍然命中；空白/换行拆开的密钥仍能拼回；首段不带数字、下一行以 `-` 开头的折行密钥也能拼回。
- `packages/store/test/eval-runner.test.ts`：`correct` 操作带 `expectRejectedReason: "secret"` 时，拒绝分支判为预期通过；声明了期望却没被拒、或没给 `expectCount` 也没声明拒绝，都会判失败；失败详情写明实际值与期望值。
- `apps/cli/test/pref-secret.test.ts`：`ans pref remember k sk-…` 退出 1、stderr 带 `secret`、`MEMORY.md` 里没有这个值，普通值照常写出；`ans pref review --promote` 对历史隔离行里的密钥同样退出 1，表里不留行、投影不写、隔离状态不变；普通隔离行 promote 成功时退出 0、隔离标记清空、值进 `MEMORY.md`。

## Unreleased — #730: conformance runner 用 lockfile 里那一份

一句话说清：**以前 CI 每次用 `npx -y` 从 registry 现解析 conformance runner，版本钉了但完整性没钉；现在它作为根 devDependency 进 lockfile，lane 改用 `pnpm exec conformance`，跑的就是审过、校验过的那一份。**

### Changed

- **conformance runner 进 lockfile**（根 `package.json`、`pnpm-lock.yaml`、`.github/workflows/conformance.yml`）：`@modelcontextprotocol/conformance@0.1.16` 进 devDependencies，流水线从 `npx -y` 改成 `pnpm exec conformance`。版本、bin 和 integrity 都按 lockfile 走；`continue-on-error`、expected-failures 基线、spec target 都不变。

### Tests

- 无新增测试：这条只换「跑的是哪一份」，lane 的 `continue-on-error`、expected-failures 基线和 spec target 都不变。
## Unreleased — #715: MCP 改凭据不用重启，按内容指纹整代换 provider

一句话说清：**以前 MCP 只在启动时读一次 `~/.ans/credentials.json`，改 key 就得重启；现在每次搜索前重读一遍，内容指纹没变就什么都不做，变了就只重建搜索臂和读页臂这组 provider。旧代不兜底——解析失败就按「只剩环境变量」建新代，新 key 构造失败就让那臂缺席，绝不把上一代当作可用配置拿回来。已经在跑的搜索继续用旧代跑完，结果里的凭据记录也还是旧代那份。**

### Changed

- **每搜索重解析 + 内容指纹换代**（`packages/kernel/src/composition.ts`）：`createEngine` 保留凭据 seam、启动环境、启用 id 和两张构造表；`ensureFreshCredentials()` 先解析，按每臂 key 哈希、source、anysearch endpoint、文件故障 kind/errno 和失败状态算指纹。没变直接复用；变了才重建 3 个搜索 provider + 3 个读页 provider，并一起换 `credentialSources` / `providerBuildErrors`。`fetchProviders` 原地 splice，已缓存的 `ans_chat` 会话继续拿同一个数组。并发刷新 single-flight，只建一次；日志只在换代时打，key 值和原始构造错误不出现。
- **引擎只换 provider，不换 engine**（`packages/kernel/src/engine.ts`）：新增不在 `RetrieverPort` 上的 `replaceProviders()`；`search()` 最前面调刷新钩子，并把这一跑要用的整代快照交给 fanout，在途请求继续用旧代。`FusedEnvelope.metadata` 新增 `credentialSources` / `providerBuildErrors`，`search_web` / `research_web` 报的是这一跑那一代（`research_web` 报最后一轮），不再搜索完去读可能已经被别的请求换掉的全局字段。
- **失败语义**（同文件）：解析抛错同一次刷新重试一次，还失败就走 env-only 兜底并记 `status: "failed"`，不保留旧文件 key；文件坏了用解析器的故障结果建新代，修好后下一次搜索自动恢复；新 key 构造失败的那臂在新代里缺席，旧臂不保留；上游拒绝按现有 `permanent-auth` 报错，不在同请求里重试。env key 仍是启动快照，改了要重启。
- **HostEnv 入参**（`packages/kernel/src/host-env.ts`，#710）：`createEngine` 的 `env` 选项换成必填 `host: HostEnv`（`env` / `cwd` / `home` 的冻结快照）。刷新、默认 domains 链、领域 TOML 路径、URL 策略和 attribution 根都读这份快照，装配里不再额外读 `process.env` / `process.cwd()`；CLI/MCP 在边界各捕一次，`CompositionResult` 带上 `host`。env 里的 allowlist / domains / attribution 变量因此也是启动快照，改了要重启；凭据文件仍是每次搜索前重读。
- **文案**（`packages/kernel/src/credential-file-notice.ts`、`docs/mcp-server.md`、`GLOSSARY.md`）：`REREAD_NOTE` 改成「the next search rereads this file. Restart a CLI ans chat session to pick up the edit.」；文档和词表（新增「凭据代次」）同步，删掉「`ans_chat` 比搜索引擎更新，所以还劝重启」那段例外。`ans chat` 仍是启动快照，提示不再把会话内热更说成事实。
- **自定义宿主兼容**：实现 `RetrieverPort` 的宿主没写 `credentialSources` / `providerBuildErrors` 时，`search_web` / `research_web` 退回引擎自己的记录（对不刷新宿主就是启动代次），并在文档里写明这是兜底，不是本代快照。

### Tests

- `packages/kernel/test/credential-refresh.test.ts`：真 anysearch 臂 + 本地 MCP 桩，钉 key A→B 在线上、坏文件→修好、删 binding、解析抛错重试一次、构造失败臂缺席旧臂不留、并发只读一次、在途请求用旧代；secret 断言覆盖 stderr。
- `apps/mcp/test/credential-refresh.test.ts`：真 `createDefaultEngine` + stdio/HTTP 两条传输共用一个引擎，临时 HOME 下改文件后下一次搜索用新 key，坏文件/修复、文案和 secret 一起验。
- `packages/kernel/test/host-env.test.ts`：home 对齐、冻结、缺 home 抛错、空 `USERPROFILE` 不压过 `HOME`、捕获后不再跟 `process.env`。
- 手动注册臂：`credential-refresh` 有一例带刷新钩子的引擎，注册后换整代，下一次搜索仍带上这支臂。
- 自定义宿主：`failure-semantics` 用一份不写代次字段的 envelope，验 `search_web` / `research_web` 都退回引擎记录。
- 旧断言同步：`credential-wiring` / `failure-semantics` / `e2e` 的 `restart` 改 `next search`；组合测试改用 `withHost()` 传 host。

## Unreleased — #722: 审计剩下五条低危：模型钉 commit、npm 进 lockfile、会话权限、领域名校验、依赖加固

一句话说清：**嵌入模型下载钉到固定 commit；发布 job 用的 npm 从 lockfile 来；新建 `pi-sessions` 目录 0700、记录文件 0600；领域名在 store 里统一校验，env/config/`base` 再也拼不出 domains 外面的路径；pnpm 打开外来子依赖和信任降级策略，dependabot 开始管 npm。**

### Changed

- **嵌入模型钉 revision**（`packages/embedding/src/index.ts`）：`pipeline(...)` 传 `revision: EMBEDDING_MODEL_REVISION`（`761b726…`），不再跟 Hugging Face 的默认分支走。缓存按 revision 分目录，升级后第一次需要联网下载，下载不了时向量臂为空、检索退回关键词。向量行的 `model` 字段改记 `embeddingModelIdentity()`（id@revision）：权重一换就等于换了模型，旧向量自动不匹配，一次 `ans memory backfill-vectors` 补齐；`ans doctor` 新增「记忆向量」行，按真库统计待重算的行（内存库那个计数恒 0，不能用）。装到老副本时只写裸 id，并警告一次。
- **发布 job 的 npm 从 lockfile 来**（根 `package.json`、`pnpm-lock.yaml`、`.github/workflows/release.yml`）：`npm@11.6.1` 进 devDependencies（带 `integrity`），删掉 `npm i -g npm@11.6.1`，`npm view` / `npm publish` 改走 `pnpm exec npm`；根 `engines` 定 `>=22.19.0`，`.npmrc` 打开 `engine-strict`；发布出去的 `packages/embedding`、`apps/dsh-plugin` 也一并抬到 `>=22.19.0`（cli/mcp/plugin 本来就是）。
- **本机边界**（`packages/kernel/src/pi-runtime.ts`、`packages/kernel/src/chat-attempt.ts`、`packages/store/src/credentials.ts`、`docs/limitations.md`）：新建会话目录 0700，旧版本留下的 0755 目录在 owner 是自己时收紧到 0700（别人的目录不动）；记录文件打开/写入后 best-effort chmod 0600；`systemRootDir` 只接受 `^[A-Za-z]:\\` 且不含 `..`，`SystemRoot` 坏了不影响合法的 `windir`；密钥守卫的三种能挡、三种挡不住写进文档。
- **领域名统一校验**（`packages/store/src/domain-name.ts` 等）：`assertDomainName` / `InvalidDomainNameError` 下沉到 store，`loadDomainByName`、`loadDomainByNameIn` 和父域 `base` 查找在拼路径前调用；`domainTomlPath` 对非法 `ANS_DOMAIN` 仍然拒绝，plugin 的 `/policy` 把它翻成 400 + 同一句「名字不合法」，不再变成未捕获的 500。坏 `base` 保持 `Domain schema: Base domain not found` 的既有错误族并算 broken。`resolveDomainConstraint` 新增 `fault: "invalid"`，只认被点名的那个名字。
- **依赖加固**（`pnpm-workspace.yaml`、`.github/dependabot.yml`）：显式 `blockExoticSubdeps: true`、`trustPolicy: no-downgrade`，历史包里 `chokidar@4.0.3` 和 `undici-types@6.21.0` 按版本记名排除并写明理由；dependabot 的 npm 通道只留根目录一条（根 lockfile 覆盖全部 workspace importer，子目录条目没有自己的 lockfile），weekly、3 天 cooldown、minor/patch 分组、最多 2 个 PR、只动 lockfile。ship-gate 先用字面值、再用 `pnpm config get` 确认 pnpm 真的读到了两个 key。

### Tests

- `packages/store/test/file-protection.test.ts`、`packages/store/test/domain-loader.test.ts`、`packages/store/test/url-policy.test.ts`：System32 根路径回退（坏 `SystemRoot` 不挡好 `windir`）、非法名字在加载器和 `domainTomlPath` 前被挡、坏 `base` 不抛而是停在当前链。
- `packages/kernel/test/domain-constraint.test.ts`、`apps/cli/test/domain-constraint.test.ts`、`apps/mcp/test/server.test.ts`、`apps/plugin/test/project-scope.test.ts`：`fault: "invalid"` 与"名字不合法"文案在 CLI、MCP、plugin 三个入口都成立；坏 `base`（含非字符串）算 broken。
- `packages/kernel/test/pi-session-resume.test.ts`、`packages/kernel/test/chat-attempt.test.ts`：新建会话目录 0700、旧 0755 目录打开时收紧、记录文件 0600，旧文件 resume 时补到 0600；租约先建目录的路径也断言 0700（POSIX）。
- `apps/cli/test/doctor.test.ts`：旧模型身份的 `memory_embeddings` 行会在数据层报「记忆向量」并给出补数命令，清掉积压后该行消失；`scripts/ship-gate.mjs` 断言所有发布包的 `engines.node` 都是 `>=22.19.0`，这个下限和安装后检查共用 `scripts/runtime-floor.mjs`。`readMemoryVectorBacklogFile` 与块向量 reader 共用 `tableHasColumns`，缺列按“读不到积压”处理。
- `apps/plugin/test/post-work.test.ts`：Windows 上 `taskkill` 退出不等于子进程已终止，清理临时目录前等子进程自己的 `exit`，避免 sqlite 句柄没放掉导致 EBUSY。
- `scripts/test/dependabot-coverage.test.mjs`：npm 通道只有根目录一条，且每个 workspace 包都在根 lockfile 的 importer 里；已加入 pre-push 的 shared 检查组。

### Deferred

- **semantic 向量臂还没按模型身份过滤**：`memory_embeddings` 已按 `model` 认领，`semantic_memories` 没有 `model` 列，换 revision 后旧语义向量仍会参与打分。补列还要配一条重嵌路径，单开票处理；在那之前它和记忆向量臂的口径不同，代码里注明。
- **dependabot 只有根目录一条**：`scripts/test/dependabot-coverage.test.mjs` 守住根条目和 lockfile importer；等一顿真实调度确认根条目能出 PR，再考虑要不要别的通道。

## Unreleased — #711: Windows 上用户根、数据库与安装令牌真的只有本人能读

一句话说清：**Windows 上 `chmod 0600` 只是写了个没人看的位；现在用户根（`~/.ans` 和还在的旧根）做一次可继承的 owner-only ACL（本人 + SYSTEM + Administrators），数据库和 SQLite 的 `-wal`/`-shm`/`-journal` 跟着继承，凭据继续 fail-closed，数据库和令牌 best-effort + 每进程只告警一次；`ans doctor` 的数据层读这次 pass 的结果，`--fix-permissions` 可重跑。**

### Changed

- **一份共用原语**（`packages/store/src/file-protection.ts`）：`applyOwnerOnly(path, "file" | "directory")`、`verifyOwnerOnly(path, subject, { allowInherited })`、`currentUserSid()`；`SystemRoot` 只认盘符绝对路径（UNC / `..` 退回 `C:\Windows`），SDDL 的 ACE flags 按两字母 token 解析（`OICI` 不是继承，`ID` 才是），文件 `(F)`、目录 `(OI)(CI)(F)`。凭据的 fail-closed 外壳留在 `credentials.ts`。
- **用户根 pass**（`packages/store/src/user-root-permissions.ts`）：每个还在的用户根做一次 `/inheritance:r` + `/grant:r` 本人/SYSTEM/Administrators；结果写 `<root>/.permissions.json`，热启动只读这个文件，不再起 `whoami`/`icacls`。
- **数据库**（`db-perms.ts`）：根内靠继承，不逐条命令跑 ACL；根外（自定义 `ANS_DB_PATH`）对主库和现有 sidecar 补文件 ACL，已存在的库也重写一次。POSIX 的 0600/0700 不变，`-journal` 也补上了。
- **安装令牌**（`local-service.ts`）：建空临时文件 → 设 ACL → 核对 → 写 token → 发布 → 再核对；读到旧 token 只核对不拒绝，问题只告警一次并提示 `ANS_SERVER_TOKEN` / 轮换。
- **`ans doctor`**：数据层新增「数据访问保护」，读 `.permissions.json`；非 owner-only / 未跑过算“未检查”，`--strict` 失败，`--fix-permissions` 强制重跑（POSIX 上顺手把根设回 0700）。
- **文档**：`docs/limitations.md`、`docs/rag-adapters.md`、各集成文档的「0600 token」说法、README 的访问保护段，以及 `docs/research/windows-acl-owner-only.md` 的成熟项目对照。

### Tests

- 新增 `packages/store/test/file-protection.test.ts`：System32 路径拒绝 UNC/`..`，SDDL 的 OICI/ID/OI+CI/文件继承位/宽受托人/非 allow/不给自己授权。
- 新增 `packages/store/test/db-perms.test.ts`：POSIX 目录/文件/`-journal`，Windows 根 DACL 与子文件继承、预置 Everyone 被清掉、>260 字符长路径、健康记录不跑子进程。
- `apps/plugin/test/server-discovery.test.ts` 加 Windows 令牌 DACL；`scripts/installed-acceptance.mjs` 把凭据 ACL 检查扩到根、数据库与令牌。

## Unreleased — #663: 坏例闭环证明自己转得动

一句话说清：**坏例账本以前只有一条记录，出生就是 promoted，回灌脚本要 open 的行，所以这个环一次都没转过。现在它能转了：`eval-badcases.json` 删掉四个没人读的字段，kernel 的离线夹具不再拿 `?? 10` 兜底、真的去读记录里的 `observed.results`，并钉住「观测到的结论必须和期望不一样」；回灌脚本的 `--new` 先看 `provenance.ref`，同一个坏例再跑一次只把坏例标成 promoted，不重复建行。**

### Changed

- **坏例文件删四个死字段**（`eval-badcases.json`）：`observed.providersQueried`、`observed.allowlistHits`、`evidence.surface`、`notes` 都没人读，留着只会让人以为它们承重。`observed.verdict` 留着——它现在有断言在用（见下）。`evidence.command` 现在是纯命令：`docs-bc0001` 那条只在 docs 域下成立——不设 `ANS_DOMAIN` 时域会回退到 `~/.ans/config.env` 里存过的值（没有才落 `default`），照原命令重跑不一定是那条坏例；这层环境说明写在这里，不塞进命令字段。
- **夹具真的读记录**（`packages/kernel/test/eval-looks-stub.test.ts`）：`docs-g0007` 的观测结果数从 `bc?.observed?.results ?? 10` 改成只认记录里的数，读不到就红并点名是哪个坏例缺了什么；删掉 `eval-badcases.json` 或删掉那条坏例，测试当场红。
- **坏例得是真坏例**：每条挂了 `promotedTo` 的坏例，`observed.verdict` 必须是 `answer|abstain`，而且不能等于对应语料行的 `expected.verdict`。两边一样就不是坏例，是墙上的装饰画。这条现在写入口自己就卡（见下一条），不只靠事后测试。
- **写入口也卡这条结论**（`scripts/badcase-backfill.mjs`）：`observed.verdict` 必须在 `answer|abstain` 里，而且不能等于要挂上的那行的 `expected.verdict`——`--new` 比的是它要新建的那行，`--into` 和 ref 命中的重跑比的是被点名的行。两边一样就退 2，不让一条什么都没测出区别的记录进语料。
- **`--new` 靠 `provenance.ref` 认自己写过什么**（`scripts/badcase-backfill.mjs`）：新建的行把出处写成 `eval-badcases.json#<坏例 id>`，同一个 `--id` 再跑 `--new` 时先找这条 ref——找到就只把坏例标成 promoted（上次跑到一半崩了也走这条路），找不到才建新行。`--into` 和这条走同一段检查，所以「重跑」不会附到第一次会被拒的行上。
- **id 和状态的口径写进代码**：脚本先按 `^docs-bc\d{4}$` 卡 `--id`，报错直接说规则；`packages/store/test/eval-docs-golden.test.ts` 钉住状态只有 `open | promoted`，并改成按 `provenance.ref === "eval-badcases.json#<id>"` 判「open 的坏例不许已经有回灌行」——原来那版靠 notes 里的字，换个措辞就失效。
- **出处可以指向文件里的一行**（`packages/store/src/eval/docs-golden.ts` 的 `DocsGoldenProvenance.ref`）：`ref` 允许写成 `<已提交文件>#<行>`，落盘检查只看 `#` 前面那个文件在不在。校验器和 `scripts/golden-shape.mjs` 同时加一条——只许一个 `#`，前后都不能空，也不能带前后空白。少了这道，`#docs-bc0001` 会解析成仓库根目录、照样通过落盘检查；尾巴多一格空白的 `...#docs-bc0001 ` 能过校验但整串比较永远匹配不上，护栏同样会哑；`eval-badcases.json#docs-bc0001#` 这种多一个 `#` 的能过校验，但回灌拿整串 ref 做相等比较永远匹配不上，open 坏例那道护栏就被绕过去了。这个字符串现在只有 `scripts/golden-shape.mjs` 的 `backfillRef(id)` 一处拼，脚本和两份测试都从它取。`#` 那两条只管文件型的 ref——URL 里的 `#` 是它自己的片段，从来不跟这条 ref 比。空白是另一条：任何位置出现空白都拒，不只首尾——`file #row`、`file# row` 中间夹一格空格照样让整串比较认不出自己写过的行，只卡首尾等于漏一半。写法是第三条：非 URL 的 ref 必须是仓库相对、拼一次就那个样子——`./`、`..`、`//`、打头的 `/` 全部拒，因为 `eval-badcases.json#./docs-bc0001` 这种拼法落盘检查认得出文件、整串比较却永远认不出，护栏还是哑。字符是第四条，直接写白名单：非 URL 的 ref 整串只许 `[A-Za-z0-9._/#-]`——`\s` 不认从聊天里抄来的零宽空格（U+200B），控制字符同理会溜过去，靠「列出坏形状」永远补不完；反斜杠也不在集合里，`..\outside.md` 这种 win 风格分隔符一样被拒。重跑找行改成先 `filter`：`--new` 和 `--into` 都先查一遍，语料里有两条挂着同一个 ref 就退 2 并点名是哪几行，不再静默挑第一条。

### Tests

- `scripts/test/badcase-backfill.test.mjs` 的用例：同一个坏例跑两次 `--new` 只剩一行、第二次按 `is not open (status=promoted)` 拒；上次崩在中间（golden 有行、坏例还 open）时重跑走 attach、不重建行；`--id` 不是 `docs-bcNNNN` 时点名规则；坏例缺 `observed.verdict`、观测结论和它自己的期望一样、`--into` 时观测结论和目标行一样，三条都退 2；整份语料落在白名单外时 `--into` 和 `--new` 都拒；同一个 ref 挂两行时两种模式都拒。
- `packages/kernel/test/eval-looks-stub.test.ts` 的坏例断言跑在每次 `pnpm -C packages/kernel test` 里，CI 的 `check-build` 覆盖它。

### Deferred

- 脚本没加 `--root`：它从 `ANS_BACKFILL_ROOT` 拿根目录（#655 拆文件时加的），900 行的夹具测试全靠它跑临时目录，「能测」这件事已经成立；再加一个同义开关只会多一个「谁优先」的问题。
- 跑完的坏例再跑一次 `--new` 会按 `is not open (status=promoted)` 退出 2，不会写任何文件。真正幂等的是「状态」——行只有一条、坏例只被标一次；命令本身不做「无事可做，退 0」，因为那会把「已经关掉的环」和「刚跑完」说成同一件事。

## Unreleased — #717: 状态码与 retry-after 扫描改静态正则，findTag 只留注释

一句话说清：**错误分类里的 status 扫描原来每次 `new RegExp` 拼一条，模式里 `\s*[:=]?\s*` 两个 `\s*` 能抢同一段空白：没有分隔符时 N 个空格有 N+1 种分法，50k 空格 16 秒、100k 超 20 秒，同步正则卡住事件循环，上游请求 20 秒的超时墙是 `Promise.race`，定时器要等同步代码返回才轮得到，拦不住。现在 `STATUS_CODE_RE` 一条静态常量一次收集所有三位状态码（200k 空格实测 3ms），`RETRY_AFTER_RE` 同样把分隔符改成 `\s*(?:[:=]\s*)?`（匹配语言不变、复杂度线性）；store 的 `findTag` 拼的是固定标签、纯字面量无元字符，不是 ReDoS，按 #706 裁决只加 `Design:` 注释说明为什么保持动态。**

### Changed

- **`classifyProviderError` 改一次静态扫描**（`packages/retriever/src/contract.ts`）：模块级 `STATUS_CODE_RE` 常量一次 `matchAll` 收集全部三位状态码进 `Set`，`statusOf` / `statusFamily` 变成 `Set` 查询和首字符比对；`http()`、判定顺序、所有分类行为不动。`matchAll` 克隆全局正则，模块级常量不留脏 `lastIndex`。只认三位码（`status=4012` 不算状态），注释写死这条，也写死"不要把 `\s*(?:[:=]\s*)?` 拆回 `\s*[:=]?\s*`"。
- **`retryAfterSeconds` 同一处分隔符修复**：`\s*[:=]?\s*` → `\s*(?:[:=]\s*)?`，匹配的语言完全相同，量词不再抢同一段空白；正则提到模块级 `RETRY_AFTER_RE` 常量。
- **`findTag` 只加注释不改行为**（`packages/store/src/consolidate.ts`）：`name` 只可能是 `quotes` / `conclusion`，纯字面量无元字符无量词，线性扫描；动态构造只为把 `from` 偏移带进大小写不敏感搜索。不改成共享全局正则——那是拿真实的 `lastIndex` 状态问题换消除 semgrep 误报。
- **不加长度截断**：`providerErrorText` 把 `status=<n>` 追加在字符串尾部，截头会把状态切掉，分类会从 `permanent-auth` / `transient` 掉成 `unknown`。修好正则后 1MB 也只要几毫秒，截断没有收益。

### Tests

- `packages/retriever/test/provider-error-class.test.ts`：补 6 条 status 形状（`status 403` / `statusCode403` / `STATUS: 403` / `status=4012`→unknown / `status: 404` / `status\t\t429`），另加 2 条长输入护栏（`status`+200k 空格 → `unknown`、`retry after`+200k 空格 → `null`，各限时 1000ms，阈值放宽防 CI 抖动）。原有 48 条表驱动用例一条没动；审查子代理另做了 20 万条随机差分，新旧实现分类零漂移。
- `packages/store/test/consolidate-summary-shape.test.ts`：`findTag` 只加注释，12 个形状用例原样全绿。

## Unreleased — #716: 大量未闭合的 `<quotes>` 不再平方扫描

一句话说清：**模型回复里塞满没闭合的 `<quotes>` 时，`withoutQuotesBlock` 的懒量词正则会把每个开头都扫到字符串末尾再失败，最坏 O(K·N)；现在改成一次遍历配对标签，结果逐字节不变，5,000 个开头从约 90–100ms 降到 1ms 上下。**

### Changed

- **`packages/store/src/consolidate.ts`**：`withoutQuotesBlock` 不再用 `replace(/<quotes>[\s\S]*?<\/quotes>/gi, "\n")`，改成一次 `matchAll` 遍历配对。规则原样保留：闭合块整段删并留一个换行、块里的嵌套开头跟着删、游离的闭合标签变换行、还开着的块从开头起整段丢。`findTag` 和摘要格式没动。

### Tests

- `packages/store/test/consolidate-summary-shape.test.ts`：加 `"<quotes>".repeat(5000)` 的形状用例（结果和旧实现一致），另加 20,000 个开头的耗时护栏——旧实现约 1.4 秒，新实现几毫秒，阈值 100ms，避免在快机器上 5,000 那一档恰巧溜过去。

## Unreleased — #662: 账本每行记着跑在哪次构建上，写前先对号，写完再读回来核对

一句话说清：**以前发版 peek 写完一行就算完，几个月后谁也说不清这行是哪个提交、哪次 CI 跑出来的；现在每行带上 `commit` / `runUrl` / `kMax`（本地跑没有这些值就整块不写），`exitCode` 和 `verdict` 必须对得上、`integrity` 必须有值才准写，look 编号接着同一个 key 的最大号往下数，写完还要把文件读回来一个字段一个字段核对——对不上就报错，文件原样留着给人看。发布门的判定条件一个字没改，新字段只进日志。**

### Changed

- **每行补三个来路字段**（`packages/store/src/eval/looks-ledger.ts`、`cli.ts`）：`commit` 是这次 peek 跑的提交（`GITHUB_SHA`，不是后来机器人交账本的那个提交），`runUrl` 是 `GITHUB_SERVER_URL/GITHUB_REPOSITORY/actions/runs/GITHUB_RUN_ID`，`kMax` 是当时生效的 `gainConclusion.kMax`，没有就 `OF_K_MAX`。本地跑拿不到 GitHub 的值，字段整个省略，不写空串。三个环境变量只在 `cli.ts` 的 `githubRunRef` 里读，账本模块不认识 GitHub。
- **写前先对号**（`lookRowError`）：`exitCode` 0 只配 `pass` / `warn`，1 和 2 只配 `fail`，12 只配 `fail` / `fingerprint_mismatch`，别的约定一律拒；`integrity` 必须是 `pass` 或 `failed`。对不上就不写、这次跑退 2，不落一行模棱两可的记录。
- **look 编号按最大值加一**（`nextLook`）：同一个 key 里找最大的 `look` 再 +1，没有行就是 1。以前看的是最新一行，压缩之后号会倒回去跟历史撞上；现在按最大值走。压缩时把被丢掉每一行的 key 和它的最大 `look` 记到 `compaction.keyMaxLook`，所以一个 key 的行整个被挤出 50 行上限，下次也从它的历史最大号接着数，不会从 1 重来。这张表每个 key 一条，只有 fingerprint 变了才会多一条，不跟着 50 行上限裁。读的时候跟行一样验类型：不是普通对象、或某个值不是有限数字，直接抛错——不验的话 `Math.max` 会得到 NaN、悄悄退回行数，那个 key 的行早被裁掉时又从 1 重来，正好把要堵的洞放回去。`isLookStale` 用同一个底数，两处不会互相卡死。
- **写完读回核对**（`verifyAppendedLook`）：写完把文件读回来，按 key + `look` 找到刚追加那行，跟它逐字段比；少字段、多字段、值变了都算不一致，抛错并把文件留在原地，这次跑退 2。按 `look` 定位是为了中间有人插了行也不会把别人的行当成自己的。
- **`--pre-tag` 两条路都打整行 JSON**（`scripts/release-gate.mjs`）：成功和失败都把整行打成一行 JSON，并写清是 `eval-looks.json`。打的是**这次跑真正写下的行**——CLI 写成功后用固定前缀打一行，gate 从子进程输出里读回来，转发子进程输出时把这行滤掉，所以日志里只出现一次。如果这次没拿到能核对的行（校验拒了、号被判过期、写盘失败、写了但核对没过），就明说「这次没拿到能核对的行」+「下面这行是账本里这个 key 的最后一行，可能不是这次的，别直接照抄」；这两句在失败提示和退 0 没行两处共用同一个常量，不各写一套。**三项判定也都读这次写下的行**（`written`），不读文件里这个 key 的最后一行——那可能是上一次的，拿它放行等于替别人判绿。子进程根本没跑起来（没有 tsx、输出超出缓冲）单独报"could not run"，被信号杀掉就点名信号，而且这两种早退都先把本次写下的行打出来——peek 写完行、核对完才被 SIGTERM 杀掉时，日志里那一行是它唯一留下的证据，账本提交根本没发生。缓冲上限从默认 1MB 抬到 16MB，几百行日志不会把 peek 杀掉。代码注释写清了退出码的含义（1 = publish-red、2 = unverifiable、12 = fingerprint mismatch），判定文案统一说 cannot ship；非 0 退出只说 "exited N — tagging is not allowed"。判定条件（`exitCode === 0` + `integrity === "pass"`）没动。
- **最老那行没动**：`verdict: "warn"` / `exitCode: 0` / `integrity: "failed"` 那行是真的——那次 peek 花掉了 look，进程死在写行之前，人手工补的。读法就是「门觉得能发，但那次证据不可信」。字节原样保留；经过就记在这条 CHANGELOG 里，`LooksLedgerEntry` 的字段注释只讲规则，不点名第几行（压缩会把它挤走）。

### Tests

- `packages/store/test/eval-release-layering.test.ts`：配对表逐组过（合法 6 组、该拒的 8 组，另加缺 `integrity` 和乱填值的两拒）；`nextLook` 钉乱序行（5、3 → 6）、单行 7 → 8、别的 key 不抬号，再钉一个 key 的行全被 50 行上限挤掉以后从历史最大号接着数（`keyMaxLook`）；写完读回核对钉五种情况——原样写入通过，改值能报出字段，换号不会被当成自己的行，少字段能报出 `runUrl`，整行没了也报错；再钉源码边界——账本模块不读 GitHub 环境，`githubRunRef` / `lookRowError` / `verifyAppendedLook` 都在 CLI 侧，CLI 用固定前缀打本次写下的行，`release-gate.mjs` 用管道读回那行、并在没写下时明说是旧行。

## Unreleased — #665: 语料出处全落仓库，`historical-local` 退役

一句话说清：**64 条语料的出处原来指着 `.scratch/`，干净 checkout 里根本没有这些文件。现在全部改指 `docs/eval/` 下已提交的三张证据卡和一份词表原文；`refStatus: "historical-local"` 这个例外标记删掉，validator 改成「`.scratch` 一律拒收」。以后出处不在仓库里，CI 当场红。**

### Changed

- **64 条只动两个字段**：`provenance.ref` 换新路径、`refStatus` 删掉；`harvestedAt` / `type` / `reviewer` / `audit` 和其它字段一个没动。映射：round-61 两条 → `round-61-domain-abstain-2026-09-14.md`；`ctrl-0001` / `ctrl-0002` + `vert-f0001`–`vert-f0003` → `vertical-domain-contract-2026-09-25.md`；`vert-f1101`–`vert-f1106` + `vert-{a,c,h}1101`–`1105`（21 条）→ `sub-domains-vocab-2026-09-26.json`；`vert-{f,a,c,h}1201`–`1205` + `ctrl-{f,a,c,h}101`–`104`（36 条）→ `vertical-corpus-rationale-2026-09-26.md`。`docs-g0012` 指 round-61 那张卡，不改指配置文件——它记的是「为什么加这道题」，不是答案材料。
- **墓碑指针能点了**：`vert-f1105` 的 `decided_by` 原来指向一份已经拆掉的治理记录，现在改成三处文件 + 章节/符号——`CHANGELOG.md` 的 `r95: 评测矩阵修订轮` 段（发版后前缀会换成版本号，轮次标题不变）、`docs/research/upstream-unblock-registry.md` 的 `#27`、`docs/limitations.md` 的 `Upstream \`finance.fundamental\` validator over-requires \`cn_code\``（照原文抄，含反引号，grep 得到），不写行号。字段注释也从「ADR id」改成「这决定写在哪」。
- **机制退役**（`packages/store/src/eval/docs-golden.ts`）：`DOCS_GOLDEN_REF_STATUSES` / `DocsGoldenRefStatus` / `isWellFormedScratchRef` 和 `provenance.refStatus` 字段一起删；validator 只留一条——`isScratchRef` 为真就报错，`provenance.ref` 和 `provenance.audit` 两条路都堵上，没有标记能让它过关。`isScratchRef` 留着，它是判「这是不是 `.scratch`」的唯一实现。同一条规则补进 `scripts/golden-shape.mjs`（`ship-gate --quick` 和回灌脚本走的那份），顺手补上它一直漏抄的「external-community 的 ref 必须是 URL」；字段级 parity 用例各加一行——不然 quick 会把执行器会拒的文件判绿。
- **规矩写进 `AGENTS.md`**：一批证据一个文件，命名 `<主题>-<YYYY-MM-DD>.md`，抬头一句 + 五块（Trigger / Method / Raw / Evidence table / Scope），落地后内容不重写（指针、笔误可以改），永不 `.scratch`；目录里已有的三份不在这个形状里，条目里点名了。不新建 `docs/eval/README.md`。

### Tests

- `packages/store/test/eval-docs-golden.test.ts`：第 3 段改成「没有 `.scratch` 出处、没有 `refStatus`、仓库内出处逐条 `existsSync`」；3b 的「必须有一个老证据样本」换成「validator 拒收 `.scratch`」；`isWellFormedScratchRef` 的 import 删掉，3c 的拼写分类断言照旧。
- 两处过期注释改指向新卡：`docs-golden.ts` 里 `expected.vertical` 的立法出处、`packages/kernel/test/eval-looks-stub.test.ts` 里的 cold.toml 观测场景。

## Unreleased — #666: 每周跑一次 82 条真联网语料，失败不挡发布

一句话说清：**以前 `test-online` 不建 CLI，82 条 live 语料到了执行器门口就 SKIP 退出 0，"跑过"其实是没跑。现在另起一条 `eval-live-weekly`：周一凌晨 + 手动按钮，先 turbo build 再跑两个 online 执行器，job 级 `continue-on-error`，永远不当必需检查；结果写 step summary 并上传 artifact。覆盖报告同时从语料标签算四栏——总共 / 每次提交 / 每周 / 只本机、没跑过或被隔离，被隔离的题落第四栏并写明原因；这轮跑成什么样都不改这四栏。**

### Changed

- **新工作流**（`.github/workflows/eval-live-weekly.yml`）：周一 04:00 UTC（排在 conformance 02:00、tld 03:00 后面）加 `workflow_dispatch`；job `timeout-minutes: 60`、`continue-on-error: true`。**票面写的 20 分钟装不下这一轮**：冷启动要 build（1–5 分钟）+ 串行的 live 条目（7–14）+ 垂直矩阵（5–13），20 分钟到点被 kill 时后面的 step 一个都不跑，summary 和 artifact 全丢，而 `continue-on-error` 让整轮看着还是绿的——正是这个工作流要消灭的那种绿。60 分钟是兜底，不是排期；另外加一步：检索语料的产物没写、或者写出来了但 `skipped` 有值（没 dist、没有一家 provider key 的 SKIP 路径也会落盘），都 exit 1；只缺垂直 delta 发一条 warning。artifact 名带上 `run_attempt`——同一个 run 里重跑 job 时名字不变，`upload-artifact` v4 之后会直接拒收。run 链接只在 TS 里一处拼：CLI 的账本行、周报、live 执行器都走 `src/eval/github-run.ts` 的 `githubRunRef`（连 `commit` 也从同一个返回值取），工作流不再自己传一份 `ANS_EVAL_RUN_URL`——两份拼法只要有一份改（比如 GitHub Enterprise 的 path 前缀），另一份照样错。例外只有一个：发布工作流里给 step summary 拼 `RUN_URL` 的 bash 那一步，它导不进 TS 模块，注释里写明了。**这一步只把这个 job 标红，run 的结论仍是绿的**——job 级 `continue-on-error` 就是这个语义，注释里写清了，不假装它能治 run 列表。job 名不再写条数（语料一改就是个假数字），条数由报告的四栏现算。步骤是 `pnpm turbo run build` → `eval-looks-live.online.ts`（82 条，4 秒用户钟）→ `eval-looks-vertical.online.ts`（专线测量矩阵，同一个钟）→ 报告 → artifact。两个 step 都接 `ANYSEARCH_API_KEY` / `TAVILY_API_KEY` / `EXA_API_KEY`，但仓库只有前两个 secret——`EXA_API_KEY` 是空串，EXA 这一轮走无 key 的免费额度臂，所以「哪家源挂了」这句话管不到 EXA；哪天补上 secret，这条 lane 的源组合就跟 `test-online` 对齐，不用改工作流。不加新 secret。`test-online` 的 job 一个字节没改——它被发版总检查钉死，不许禁用、不许 continue-on-error。
- **路径只在一处拼**：`repoRoot()`（往上找 `turbo.json`）从 `src/eval/cli.ts` 挪到 `src/eval/repo-root.ts`，报告脚本和 store CLI 共用；台账位置变成 `quarantine-ledger.ts` 的 `QUARANTINE_FILE_REL`，执行器、CLI、报告脚本和台账测试都读它（`scripts/ship-gate.mjs` 仍自己拼一份——`.mjs` 进不了 TS 模块——注释里点名了），`eval-baseline.json` 也从同一个目录常量拼出来。数 `..` 的写法在文件挪一层以后会静默指到别处。
- **`docsGoldenCoverage(entries, scopes, excluded?)`**（`packages/store/src/eval/docs-golden.ts`）：报告多了 `columns: { total, perCommit, weekly, localOnly }`——每个维度一份、整份语料一份，就是「总共 / 每次提交 / 每周 / 只本机」四栏。栏从 `eval-golden.json` 的 `scopes` 现算：stub → 每次提交，live → 每周，both → 两档都算；`count` 由 `columns.total` 取代，一个数不抄两遍。`excluded` 是隔离台账里的生效条目（`{ id, reason }[]`，函数自己建索引）：隔离只管 live 那条路，所以这种行从「每周」挪到第四栏，`both` 行还留着「每次提交」。`status` 多两态：`local-only`（有题，但一条自动化都不跑）和 `quarantined`（有 lane，被隔离台账按住了这一趟）——两者都是「这一趟没跑」，但不是同一件事，读成一样会让隔离三个月的题看起来像从来没排过自动化。第四栏跟着改口径：`localOnly` 是「只本机、没跑过或被隔离」，不再假装隔离的行从来没跑过。`scopes` 是必填参数——忘了传会等于把每一行都报成「只本机」，那正是这张表要防的谎。一题同一维只算一次：校验器和 `scripts/golden-shape.mjs` 都直接拒掉同维度两个 tag 的行（`ship-gate --quick` 也拦），墓碑行同样拒——校验器把这条放在墓碑分支之前，shape gate 跟着同一个顺序，不然墓碑行带两个同维 tag 时 quick 报绿、执行器打不开文件。不靠读表那头悄悄去重（那会少算一题还没人知道）。跑出来的任何数（包括放宽时限那批）都不参与这四栏。
- **live 执行器写机器可读结果**（`packages/store/test/online/eval-looks-live.online.ts`）：`ANS_EVAL_SUMMARY_OUT` 设了才写：汇总里只放每条一行（PASS / FAIL / UNMEASURED / QUARANTINED，控制组那条带 `control: true`）和每条的断言数，加上每家源问了多少条 / 失败几条 / 掐断几条、引擎自己在 `--json` 里报的 `requestTimeoutMs`。**总通过数、总失败数、控制组降级数都不落盘**——报告从这些条目现推，省得两份计数对不上。没设这个变量时行为一字不变。
- **报告渲染**（`packages/store/src/eval/live-report.ts` + `packages/store/scripts/eval-live-report.ts`）：`pnpm -C packages/store eval:live-report` 输出 Markdown：覆盖表（按维度四栏；「两档都跑」的题数单独说明，避免 8 + 82 看着像 91）+ 隔离名单与原因 + 这一轮的计数（由 `entries` 逐条推出，「执行」不含隔离跳过的行）、FAIL 名单、UNMEASURED 名单、每家源的回来情况、垂直矩阵的成对/缺臂/结论分布。**控制组失败单独一行**（进降级名单，不进「真坏了」），因为它坏的是测量尺，不是这一批语料。产物读进来先验形状再渲染，不靠类型断言——截断的文件以前会渲染成 `undefined`，看着像个测出来的 0。隔离台账存在但读不出来时，报告单独写一行「隔离台账读不出来（原因）：被台账按住的题会被算进「每周」那栏，第四栏可能偏小」——方向不能写反：排除名单空了，那些行留在每周栏，不会掉进第四栏。`readQuarantine` 对坏文件是宽容的（跑检索时不能因为台账坏了就停），但报告不能把「读不出来」当成「没人被隔离」；`parseQuarantine` 是两边共用的那一份解析（文件内私有，对外还是 `readQuarantine` / `quarantineLedgerProblem`）：条目缺 `id` 算读不出来，`expiresAt` 解析不出日期也算——那种行永远不生效，留着等于「台账健康、没人被隔离」。`longterm` 行不吃这个豁免：台账 API 建行时一律写 `expiresAt`，`scripts/quarantine-ratchet.mjs` 也不看 `longterm`、坏日期一律红，放过来就是同一份台账两个答案。两个读者（`readDocsSummary` / `readVerticalDelta`）放在 `src/eval/live-report.ts` 里导出，好让测试直接喂它们（中间的 `readArtifactJson` / 两个类型谓词留成文件内私有）；读不懂时把原因（文件不存在／不是完整 JSON／schema 对不上／形状不完整）写进 Markdown，不只打在 stderr 上——看 step summary 的人看不到 stderr。产物缺失时写「没有产物」，不当成通过；只有语料读不了才退出 1。

### Tests

- `packages/store/test/eval-docs-golden.test.ts`：四栏按 `scopes` 独立重算一遍，逐维比对——总数等于标签数、每次提交 / 每周 / 只本机三栏与 `scopes` 一致、真实语料的 localOnly 为 0；合成一行没 scope 的语料必须读 `local-only` 而不是 drifted covered，补一个 scope 就翻 covered；隔离的 live 行离开每周栏并读 `quarantined`、both 行保留每次提交那档仍读 covered、一维里只有部分行被按住时那一维仍读 covered。
- `packages/store/test/eval-live-report.test.ts`：覆盖四栏只吃语料标签和隔离名单（同一次跑里塞进 15000ms 预算和别的条数，四栏一个数都不动）；隔离原因点名、整维被隔离读 `quarantined` 而不是「没 lane」；控制组失败不进「真坏了」；单家源失败在报告里看得见；垂直缺臂算没测到、不算打平；产物缺失与 SKIP 原因都能读出来。另外直接喂两个读者：没设变量、截断的 JSON、schema 版本对不上、缺 `generatedAt`、枚举外取值、`control` 不是布尔、臂键整条消失——每种都要被拒并给出对得上的原因；产物里自带的 run URL 和「没测到」的原因要出现在 Markdown 里；`n` 和行数对不上的 delta 要被拒（不然「缺臂」能算出负数），条目里的 `assertions` 只要出现就必须是 `{passed,failed}` 两个有限数。
- `scripts/badcase-backfill.mjs` 和它的测试跟着新签名传 `golden.scopes`。

## Unreleased — #659: 覆盖表从语料现算，根目录少一个文件

一句话说清：**`eval-looks.coverage.json` 原来是人照着语料抄的一份覆盖表，改一条语料就得再抄一遍。现在文件没了：`docsGoldenCoverage(entries)` 直接从语料算每维的条数和分类，代码里只留人做的承诺——哪 8 维、哪一维还没题（`DOCS_GOLDEN_DEFERRED`）、什么时候算有题、谁负责。数字还是 14 / 11 / 14 / 14 / 11 / 14 / 3，但测试不再抄数字，改成查不变量。**

### Changed

- **根文件删掉**：`eval-looks.coverage.json` 和它的 manifest 契约（`CoverageManifest` / `CoverageDimension` 接口、`validateCoverageManifest`、`DOCS_GOLDEN_COVERAGE_SCHEMA`）一起删；`scripts/golden-shape.mjs` 里那个没人读的镜像常量也删了。
- **现算函数**（`packages/store/src/eval/docs-golden.ts`）：`docsGoldenCoverage(entries)` 按套件数——`DOCS_GOLDEN_SUITE_MEMBERS = ["docs", "cold"]`。看条目的 `domain` 不看套件就会数错：`docs-g0014` 是 `cold` 域，但同属这批 8 维语料。每维返回 `status` / `count` / `classes`；`status` 现算三态——有行是 covered，0 行但有人承诺是 deferred（连 `entryTrigger` / `owner` 一起报），0 行又没人承诺是 unclaimed，既不会「说已覆盖却一条没有」，也不会让没人认领的那维冒充已备案。墓碑行不进统计。`classes` 把词表里每个类都列出来，没题的就是 0，不会从表里消失。
- **只留承诺**：`DOCS_GOLDEN_DEFERRED` 只写 `adversarial` 一条，触发条件是原文「docs 域真实流量里第一次出现注入尝试」，负责人从内部批次号 `B4` 换成 `@Xxx91n`；`recordedAt` 删掉，现算的结果没有「生成日期」。
- **`crossCheckDocsGolden` 改名 `checkDocsGoldenAllowlist`**：只留「mustHit 的主机在 docs 域白名单里」这一半，不再接 manifest。
- **回灌脚本**（`scripts/badcase-backfill.mjs`）：不读、不算、不写 coverage，日志里那句 "coverage recounted" 没了；`--new` 只拒 deferred 那一态（有承诺、还没有第一行）；已经有行的照收，没人承诺的（unclaimed）也照收。判断直接读 `docsGoldenCoverage` 的报告，不再自己看 `DOCS_GOLDEN_DEFERRED`；这张表要 import 那个 `.ts`，所以检查放在写盘前——早一步读，老 node 会挂在 `cannot load the store validator` 上而不是报出真正原因。白名单一次运行只读一次，字段检查和写盘前的整份语料检查共用同一次读。
- **answer 的标签要求进了校验器**：`validateDocsGoldenEntry` 现在拒「answer 行没有 `source-tier` 或 `attribution`」，`scripts/golden-shape.mjs` 收同一条，字段级 parity 用例和回灌的两条拒绝用例跟着加；`abstain` 仍然可以两个都没有，垂直/墓碑条目不受影响。
- **根文件表三处删行**：`ROOT_READERS`、`scripts/test/preflight-root-readers.mjs`、`scripts/test/preflight-plan.test.mjs`。

### Tests

- `packages/store/test/eval-docs-golden.test.ts`：不再读 manifest，改成钉五条不变量——8 维各一行；covered 的每类至少 1 条；没行的维（deferred / unclaimed）都是 0 条；垂直域条目不挂 docs 标签；`answer` 必须有 `source-tier` + `attribution`（`abstain` 可以没有）。另钉三条：`cold` 域那条的标签要算进报告；`status` 三态（空语料里承诺的那维 deferred、其余 unclaimed，补一行翻 covered，`entryTrigger` 只跟着承诺走）；承诺表里的维在语料里不许有行——扫到一行就红，提醒把那条承诺删掉（报告这头照样报 covered，别处不会响）。
- `scripts/test/badcase-backfill.test.mjs`：夹具不再造 coverage 文件，coverage 的拒绝用例删掉；`--new` 跑完断言临时目录的清单跟跑之前一样，多出一个文件就红；强制报错的 validator stub 维表取自 `golden-shape.mjs` 的 `GOLDEN_DIMENSION_VALUES`（以后加第九维不用改这里）；新增用例：validator 只导出 `validateDocsGoldenEntry`、没有 `docsGoldenCoverage` 时退出 2 并点名那句报错；回灌成功后直接从写下的语料现算一遍，intent 计数 1→2、`classes.howto` 是 2。REJECTS 表支持 `skip`：只有 store 校验器才报得出来的用例（answer 的两个标签）在老 node 上标 skip，不再整片变红。

## Unreleased — #664: 评测分清「没测到」和「真坏了」

一句话说清：**以前 live 评测里所有搜索源都挂了，也照样记成「这条语料坏了」；现在先看这一轮有没有源回来——一个都没回来就记 UNMEASURED、写明是哪几家、为什么，pass 和 fail 都不算，也不进「跑过」的覆盖。一轮里没测到超过一半，整轮打 INCONCLUSIVE、退出码非 0，不冒充绿。专线标记的断言从 live 执行器整段拿掉，交给垂直执行器按更长预算去量；检索期望（verdict / mustHit* / minResults）原样保留，控制组失败照旧进降级名单、不进红门。**

### Changed

- **先问有没有源回来**（`packages/store/test/online/eval-looks-live.online.ts`）：每条先看 `providersQueried` 里还有没有既没 failed 也没 cancelled 的源。有，就照常判 verdict / mustHit* / minResults；一家都没有（全失败、全被掐、没 key 或一个源都没启用），这条记 `UNMEASURED` 并打印原因（哪几家、failed 还是 cancelled、错误类），不计 pass 也不计 fail，证据模式也不写 EVIDENCE 行。引擎因为一个源都没启用或没 key、连信封都还没建就抛 `No providers registered` 的，也归 `UNMEASURED`（认 stderr 那一句），不当成检索坏了。abstain 题碰上臂被时间掐断、池子不完整，也记 `UNMEASURED`——「不在这个域」这种话不能说得太满。`providersQueried` 整个字段缺失不算没测到——那是契约破了，照样红。
- **整轮不装绿**：跑过的条目里 UNMEASURED 超过一半就打 `INCONCLUSIVE`，退出码 1；一条都没跑（全被隔离名单跳过）也打 `INCONCLUSIVE` 退 1；证据模式那条「只有隔离条目的失败才退 0」的豁免也不盖它。每跑一条打一行 `PASS` / `FAIL` / `UNMEASURED`，结尾给三类各多少条、几条控制组走了降级、几条被隔离没跑，外加原来的断言数。
- **专线标记不在这里查**：live 执行器里 `expected.vertical` 的整段标记断言（hit / sub_domain / general-fallback）删了，专线归 `eval-looks-vertical.online.ts`，按更长的预算单独量。控制组的判定和「失败进降级名单、不进红门」留在原地。

### Known limits

- 这个执行器要真 CLI 的 `dist` 和至少一个 provider key，每次提交那 8 条 stub 碰不到它；第一次每周跑不会绿，先看三类计数分得对不对，别拿整轮红绿当结论。

## Unreleased — #661: 两条过期语料改期望：g0003 缩负向钉子、g0010 删 URL 钉子

一句话说清：**2026-11-26 整跑里红的两条语料不是产品坏了，是期望写死了错的东西——pnpm 那条的负向钉子把官方发布博客里正面回答的正文一起挡了，MCP 那条逐字节钉的页面只说「你看的是旧版本」，压根不回答「是否已弃用」。两条都改期望，题留着，变更记在各自的 `migration` 里。**

### Changed

- **`docs-g0003` 负向钉子缩到 `/blog/tags/`**（`eval-golden.json`）：官方发布博客正文正面回答了这道题（`allowBuilds` 取代旧设置），禁整个 `/blog/` 等于把正确答案筛掉；标签页是导航，永远不是答案。钉子带尾斜杠，只挡 `/blog/tags/<tag>` 详情页；索引页 `/blog/tags` 的 pathname 没有尾斜杠，不在范围内——要不要收成整族，等一次真联网跑出「索引页会不会进结果」再定。`mustHitPaths` 的 `/settings`、`dimensions`、`provenance` 都不动。
- **`docs-g0010` 删掉字节精确 `mustHitUrls`**：原来钉 `specification/2024-11-05/basic/transports`，那页还在，但只写「你看的是旧版本」，钉它等于测「网页还在不在」。`/deprecated`（`tolerate: dated`）和 `mustNotHitPaths: /quickstart` 保留，题不删——它和 `docs-g0005` 是同一事实的中英对照。`stability_class` 从 `frozen-spec` 改成 `external`：冻住的快照退休以后，钉的是一个会带日期版本漂的页族，ship-gate 只在条目还带 `mustHitUrls` 时才看这个字段，别处不会替它把关。
- **负向钉子的规矩写成注释**（`packages/store/src/eval/docs-golden.ts`，`mustNotHitPaths` 的 schema 注释旁）：每题单独写；绑意图不绑页面类型；范围写到最小；下笔前先问「这条规则会误伤哪个正确答案」，官方文档和官方发布说明算合法答案。
- **`docs/limitations.md`**：字节精确 URL 的 live 条目从 3 条改成 2 条（`docs-g0001`、`docs-g0005`），退休的那条写明原因。

### Tests

- 这次只改数据和注释，schema 没动，所以没有新增测试：语料形状由 `scripts/golden-shape.mjs`（ship-gate 1n 段和回灌脚本共用）和 store 的 `validateDocsGoldenSet` 把关，ship-gate 1n 段照旧要求 live 里至少 2 条字节精确 URL 且只许 `controlled|frozen-spec`，这批剩 2 条。
- 真联网重跑这两条（每周 live 任务）应为：`/settings` 在结果里、博客正文不再触发红；`/deprecated` 在结果里、`/quickstart` 不出现。

## Unreleased — #660: 账本不丢数据：坏读报错 + 原子写

一句话说清：**以前 `eval-looks.json` 读到坏文件就当空账本，下一次发版追加一行，10 行历史就跟着没了。现在读坏一律报错——文件不在、读不了、JSON 坏、根不是对象、`looks` 不是数组、`schema` 不认识、某行不是对象或 `key`/`at` 不是字符串，全都当场红；写改成同目录临时文件加改名覆盖，哪一步失败，原文件一个字节都不动。**

### Changed

- **读坏就报错**（`packages/store/src/eval/looks-ledger.ts` 的 `readLooksLedger`）：上面那些坏输入全部抛错，不再返回空账本；文件不在也算坏——账本是提交进仓库的，干净 checkout 一定有一份。`@1` 老格式照旧认，读回来升级成 `@2`；字段在但类型不对（`look` 不是数字、`verdict` 不是字符串、`exitCode` 不是数字）也抛错，只有 @1 老行缺字段才补默认值。不认识的根字段和行字段照旧原样带过去（`schema_version:1` 就是靠这个活下来的）。报错都带文件名，CI 里一眼看出是哪个文件坏了。
- **写改成原子写**（同文件的 `writeLooksLedger`）：先把整份文档写到同目录的 `<file>.<pid>.tmp`，再改名盖过去；临时文件写失败或改名失败，都尽力删掉临时文件、把错抛出去，旧文件保持原样。不加 `.bak`、不 fsync、不重试——git 就是备份，提交就是落盘点。发版 peek 和人工 `--calibrate` 都走这一个写函数。临时文件模式 `eval-looks.json.*.tmp` 也进了 `.gitignore`：进程被强杀时留下的残留不会弄脏 ship-gate 的干净树检查。
- **`--calibrate` 不再静默重置**（`packages/store/src/eval/cli.ts`）：进分支先读账本，读坏就打印原因、退出 2，不白跑 50 轮，也不会先把 baseline 写了再说；只有读得动的账本才允许被重置。
- **坏账本不再白跑**（同文件的 `readLedgerOrExit` / `writeLedgerOrExit` / `ledgerFailure`）：普通和发版路径也在 `runAll` 之前读账本，读坏就一行原因、退 2，不再等整轮评测跑完才报；写账本失败同样一行原因退 2，不再吐 `internal error` 加堆栈。写回之前会再读一次：这轮评测跑的几分钟里同一个 fingerprint 的最新 look 号变了，就带着这次的 verdict 和退出码报错重跑，不拿旧快照盖掉别人写的行；这一遍读不重复打 golden 块那条提示。算下一轮 look 号和判断「账本动了没」现在用同一个口径——最新一行的 look 号，`@1` 老行没带正数 look 号就按行数算——所以行被压缩挤掉、或者老账本头一次写，都不会被误判成 stale 卡死。

### Tests

- `packages/store/test/eval-release-layering.test.ts`：七种坏输入各一条用例（缺文件、读不了、坏 JSON、根不是对象、`looks` 不是数组、`schema` 不认识、坏行），外加「好文件照读、未知字段照传」和「`@1` 读回来是 `@2`」；原子写两个失败面各一条——临时文件写不进去时旧文件字节不变，改名失败时临时文件被清掉；「写回前重读」的判断抽成 `isLookStale`，直接传账本对象断言真/假；源码断言钉住「`writeLooksLedger` 只有 `writeLedgerOrExit` 一个调用点」「账本在评测跑之前读」；两条回归钉住「压缩挤掉行以后下一轮 look 号还接得上」「`@1` 老行没有号不算已经花掉」。

## Unreleased — #654: 程序在等的入口打开 8 秒

一句话说清：**以前所有入口共用 4 秒总时限，慢一点的专线常常刚到门口就被切掉。现在按「谁在等」分开：MCP 的 `search_web` / `research_web` / `ans_chat` 和 `ans chat` 的内部检索是程序/模型在等，改用共享的 8 秒上限；终端里人直接跑的 `ans search`（不传 `--deadline` 时）以及 `entity` / `memory` / `relation` 这些命令原样保持 4 秒，想单次多等照旧用 `ans search --deadline`。删掉 MCP 和 `ans chat` 两处透传就能直接退回 4 秒。**

### Changed

- **共享常量**（`packages/kernel/src/engine.ts`）：在 `DEFAULT_REQUEST_TIMEOUT_MS = 4000` 旁边新增并导出 `PROGRAM_REQUEST_TIMEOUT_MS = 8000`；默认 4 秒字面量一字不动，CLI 和 MCP 都从这一个常量取值。
- **程序入口用 8 秒**（`apps/mcp/src/server.ts`、`apps/cli/src/commands/chat.ts`）：`createDefaultEngine`（供给 MCP 三个工具 `search_web` / `research_web` / `ans_chat`）和 `ans chat` 抽出的 `createChatEngine`（覆盖主路径及两条兜底路径）都传入 `requestTimeoutMs: PROGRAM_REQUEST_TIMEOUT_MS`。`ans search` 和 `createEngineForActiveDomain`（`entity` / `memory` / `relation` / `memory-preference`）不传，继续走 4 秒默认。
- **文档**（`docs/limitations.md`、`docs/mcp-server.md`、`GLOSSARY.md`）：保留发布门钉住的 4 秒那句英文原话，后面说清默认 4 秒、各入口可设更长（MCP 和 `ans chat` 8 秒，`ans search --deadline` 500–60000 ms）；`docs/mcp-server.md` 补清 MCP 每轮 8 秒（3 轮 `deep` 最长约 24 秒）；词表「多源并发查找」同步补齐。

### Tests

- `apps/mcp/test/program-deadline.test.ts`：真实 `createDefaultEngine()` + `buildServer()`（无 API key、本地假 AnySearch 桩）集成测试，验证 `engine.requestTimeoutMs` / `retriever.requestTimeoutMs` 以及 `search_web` / `research_web` 的 `structuredContent.deadlineMs` 和文本半边都是 8000。
- `packages/kernel/test/composition-build-errors.test.ts`：锁住 `DEFAULT_REQUEST_TIMEOUT_MS === 4000`、`PROGRAM_REQUEST_TIMEOUT_MS === 8000`，以及 `createEngine` 透传 8000 不被截断。
- `apps/cli/test/search-deadline.test.ts`：补两条断言，分别锁住 `createChatEngine`（持久库和内存两条路）用 8000、`createEngineForActiveDomain()` 保持 4000（原有用例已覆盖 `ans search` 不传 `--deadline` 为 4000、传了按传的来）。

## Unreleased — #658: 评测语料单放 `eval-golden.json`，和发版账本分家（#655 收尾）

一句话说清：**以前评测语料和发版账本挤在同一个 `eval-looks.json` 里，发版机器人一写坏就可能把整份语料一起带走。现在语料单放根目录 `eval-golden.json`，账本 `eval-looks.json` 只留发版记录，两边各写各的，账本写坏也带不走语料；推送门的根文件表、相关测试和三处文档指路都已同步改指新文件。**

### Changed

- **语料和账本分家**（`eval-golden.json`、`eval-looks.json`，由 #655 落地）：原 `golden` 块整块搬进根目录 `eval-golden.json`（只放 `schema`、`scopes`、`entries`），`eval-looks.json` 只留发版记录和 `schema_version: 1`。发版流程只写账本，人和回灌脚本只写语料。
- **读语料遇错就停，不再当空集**（`packages/store/src/eval/golden-file.ts` 的 `readGoldenFile`）：文件不存在、JSON 损坏、schema 不对或字段形状不对就直接抛错，不再悄悄返回空集放行。
- **推送门根文件表和测试对齐**（`scripts/preflight-plan.mjs` 的 `ROOT_READERS`、`scripts/test/preflight-root-readers.mjs`、`scripts/test/preflight-plan.test.mjs`）：新增 `eval-golden.json`（读者 kernel + store）；`eval-looks.json` 缩成只跑 store（kernel 的离线测试拆完只读语料）。
- **三处文档改指新文件**（`docs/limitations.md`、`docs/eval/ip-corpus-probe-2026-11-07.md`、`docs/research/upstream-unblock-registry.md`）：原来写着语料在 `eval-looks.json` 的地方全改指 `eval-golden.json`。

## Unreleased — #614: 最小事实评测集：整页 vs 500 字，跑出覆盖率/漏检/成本

一句话说清：**以前没人量过「整理时喂整页」到底多记住几条事实。现在有一份固定的小评测集（3 条知识 × 3 个材料页 × 10 条该记的事实），一条命令把同一批材料分别按「搜索给的 500 字片段」和「整页」喂进真正的整理流程，同一个判官逐条判「摘要里说没说这条事实」，输出覆盖率、漏检率和成本。跑下来（deepseek-v4.1-flash，同一个模型十四遍）：整页 13–23/30，片段 10–16/30，十四遍里十一遍为正、三遍打平，净多 0–10 条、中位数 +5；窗口外那一列每遍都是整页更高（多 2–10 条），这才是喂整页买到的深度。代价是每遍 +1279 个输入 token、+5.6k–25.6k 个输出 token，按 $0.30/$1.20 估整轮多花 $0.007–$0.017、平均多记一条 $0.0012–$0.0034；端点不报价时美元写「未知」，不写 0。十四遍里有五遍用的评测集后来被审掉两轮（拆了一条共用同一句引文的事实、把三条 text 砍到引文范围、再把一条和另一条说重了的事实换掉），所以分三组记在 `docs/eval/fact-coverage.md` 里，组和组之间不直接比。**

### Changed

- **评测脚本**（`packages/kernel/src/eval/fact-coverage/` 放 fixture 和量测，`packages/kernel/scripts/eval-facts.ts` 放命令行和打印：`src/` 里不许写 stdout，那是 MCP 的流）：`fixtures.ts` 放固定的材料页和事实；`runner.ts` 两臂各建一个临时库——片段臂用 `saveResultsWithIds` 只写正文开头 500 码点，整页臂用 `savePage` 写全文——然后都走 `consolidateMemory`（扫描分簇 → 24k 预算规划 → 摘要 → 保真闸 → 落库），最后由同一个判官按条判事实。三页材料在 24k 预算内，整页是整页进去的，所以比的是「有没有正文」，不是「怎么挑节」。
- **判官**（`cli.ts`）：判据固定、哈希记进报告、temperature 0、只认一个 0/1；判官每条事实叫一次，某条目根本没写出摘要时那一条直接判 0、不叫判官，所以两臂次数最多差几条；两臂被判的摘要长短不同，判官自己多花的钱不进对比。回复不是干净的 0/1 就算调用失败，不当成 0 分。端点走产品同一套 `ANS_LLM_*`，`JUDGE_MODEL` 可以换个模型判。判官走 OpenAI 兼容的 `/chat/completions`，所以 `ANS_LLM_API` 只认 `chat`：写成 `messages`/`responses` 直接 exit 2，不拿一串 0 分充结果；某次判官调用失败按 0 分算、并入报告的失败计数，整轮仍然退出 1。
- **保真闸不藏进覆盖率**（`runner.ts`）：闸整簇拒掉的条目，判的是模型当时写出的摘要（明细表标「按摘要判」），另有「存进库的条目」和「落库口径」两格单独记真正落库的数：前者是条数，后者把闸拒掉的算 0。闸拒的是「结论在片段里找不到依据」，和喂了多少正文不是一回事，混在一起会把结论带偏。片段臂经常只落 1–2/3（五遍里四次被整簇拒过），整页臂稳定 3/3；闸的判定本身也不稳。
- **评测集收口**（`fixtures.ts`）：一条事实原来和另一条共用同一句引文（同一句被记住就算两条，白送一分），换成独立的一条；三条事实的 `text` 说得比引文多，砍 text 或补引文，让「判官拿 text 判、窗口拿引文算」两头对得上；换上去的那条又和另一条说重了（「分片可以并发、顺序不限」），再换成「UploadId 过期只能重新发起一次」。这种重复靠读很难发现，所以 `fact-coverage-fixture.test.ts` 现在直接断言同一个条目里不许有两句一样的 `text`、也不许两条事实共用一句 `quote`。
- **成本口径**：token 取 provider 上报（输入含缓存读/写）。美元按可信度取第一个有的：provider 自己的报价、store 按模型价目表估的、你用 `--usd-in/--usd-out` 给的单价；三种都没有就写「未知」，不写 0。给了单价就按含缓存的 prompt token 乘，上游缓存读一般比新输入便宜，所以那是个上限，不是虚报的省钱；`--usd-in`/`--usd-out` 只给一边时，另一边按 0 算，报告会标「偏少」而不是装作算全了。成本在整理跑完之后才结算——算在跑之前只会拿到一个全 0 的用量，把一整套价钱变成「未知」；真算出钱之后那条「价钱未知」的标签要一并摘掉，否则同一块里既有 $0.0229 又有「不知道」，谁信哪句都说得通。一轮根本没调到模型（`calls = 0`，记 `not-called`）、或者调了但 provider 没回用量块（`missing` 里带 `consolidation usage`）时，就算给了单价也记「未知」——没跑出可计费用量不等于免费。
- **回复上限**（`runner.ts`）：自定义端点默认只给 8192 个回复 token，推理模型会把额度全花在思考上、一个字都不吐；评测把上限抬到 32768，只影响这一次跑，不动产品默认。
- **`pnpm -C packages/kernel eval:facts`**：一条命令复跑，`--items` 冒烟、`--json`/`--md` 落盘、`--keep-db` 留临时库查账。退出码 2 = 配置缺失，1 = 模型没跑起来、材料没成簇，或判官有调用失败（这次跑不出结论，别当 0 分）。

### Tests

- `packages/kernel/test/fact-coverage-fixture.test.ts`：每条至少 3 个材料（不到 3 个进不了整理）、正好 10 条事实、每条引文确实在它指的那页里、每页至少贡献一条事实、每页都长过 500 码点窗口、每条至少有一条事实落在窗口外、同一个条目里没有两句一样的 `text` 也没有两条事实共用一句 `quote`、`snippetOf` 按码点切（emoji 不拆）。
- `packages/kernel/test/fact-coverage-cost.test.ts`：`costOf` 认得三种已经带价钱的口径（provider 报价、混合、价目表估算）而不是当成未知，给了单价就按含缓存的 prompt token 算、只给一边标「偏少」，什么都没给时是 `null` 而不是 0，一次都没调到模型时记 `not-called`、provider 没回用量块时记「未知」，两种都不按单价乘出 `$0.0000`；`paidUsage` 在有价时摘掉「价钱未知」的标签、没价时留着，缺口和价钱不会同时出现在一块里；`promptTokensOf` 把缓存读写算进 prompt。
- 逐条结果（每条事实在摘要里说没说到、判官原话、两臂的整理统计和 token）记在 `docs/eval/fact-coverage-2026-11-29.json`，说明书在 `docs/eval/fact-coverage.md`。

### Known limits

- 这条命令要真模型，CI 里没有，属于手动复跑；跑不出结论时退出码是 1，不是 0 分。
- 只有 3 条知识、30 条事实。十四遍的结论是「整页不亏、窗口外稳赢」：窗口外每遍都多 2–10 条，整次覆盖率却会在 0–10 条之间跳，三遍打平——判官的摇摆能吃掉一次 5–10 条的差额，所以别拿单遍结论。十四遍的表在 `docs/eval/fact-coverage.md`。
- 片段按「正文开头 500 码点」取，对旧法是最有利的情况；真实搜索片段常从页面中间取，旧法只会更差。
- 摘要提示词要求「一段短话」，两臂都受这个上限约束，所以覆盖率的绝对值不高，比的是相对差。
- 头一次跑时顺带暴露一个闸的老问题：判据把「片段含否定词 + 重合度 > 0.4」当成矛盾，带「不」的摘要会被整簇拒掉。这是 `classifyClaim` 的事，不在本票范围，没改；最近这次没复现，恰好说明闸的判定也不稳。

## Unreleased — #610: 三家回退：Tavily + AnySearch + 半成功只补失败页

一句话说清：**内部 `fetch` 工具以前只有 Exa 一家，Exa 读不动就整批没正文。现在按固定顺序 Exa → Tavily → AnySearch 轮着来，顺序不看 domain 的 `sources.enabled` 怎么写，只看它启用了谁；一家整臂挂了（配额、403、连不上、回包形状坏、免费额度用光）本轮后面就不再叫它，没读的网址交给下一家；只是这一页读不出来（空正文、超时、这家的格式不支持）就只把这一页交给下一家，同一批里已经读到的页留在信封里，不再重复花钱。404/410、网址非法这类定局不换家。信封里每页带读到它的那家，每家带 `calls` / `pages`，每个没读成的网址带 `attempts`。**

### Changed

- **顺序和成员**（`packages/kernel/src/composition.ts`）：新增 `FETCH_PROVIDER_ORDER = ["exa", "tavily", "anysearch"]`，`buildFetchProviders` 先按这个固定顺序排，再和 domain 的启用集合取交集；domain 把 `enabled` 写成 `["anysearch","tavily"]` 也还是 Tavily 先上。没启用的那家根本不构造。两张表两个方向都绑住（顺序表里的必须真实现、实现了一家就必须排位），否则编不过。没有 domain 时默认名单取自读页那张构造表，不再从搜索表推。domain 里写了读页这边没有的 id（打错，或者这家只有搜索）会在 stderr 说一句，不再静默丢掉。
- **一家坏了就不再叫它**（`packages/kernel/src/fetch-tool.ts`）：`FetchRunState` 多一个 `deadProviders`。适配器抛错、回包形状坏，或者某一页的失败带着「整家坏」那几类错误（配额、403、免费额度墙、session 过期）、又或者适配器自己标了 `armFault` 时，这一家记进去，后面每次 `runProviders` 直接跳过，没读的网址交给下一家；这一批里已经读到的页留着。单次超时不算整家坏，只记这批网址的 `transient` 页失败，不把这家拉黑；但同一家连续两次超时会直接本轮退场，避免多分片排队白等。所有臂都在本轮退场时，当次调用就直接提示「这一轮别再试」，不再劝模型白跑一趟。工具实例是一轮 run 建一个，所以下一轮会重新试。
- **Tavily 读页臂**（`packages/retriever/src/providers/tavily-fetch.ts`，新文件）：走 `@tavily/core` 的 `extract`，我们一次递 5 个网址（`fetchMaxUrlsPerCall`）——上游文档说能收 20，但 SDK 那 15 秒超时是整批共用的，所以不一次发那么多；只要 `basic` + `markdown`，自己带 15 秒超时（工具那层是 20 秒）。SDK 超时抛错时转成这批网址的 `transient` 页失败（可换家、不带 `armFault`），不废掉整家；配额、鉴权、keyless 上限、连不上这些照旧往上抛让这家退场。`results` 按网址身份对上（尾斜杠也折），正文按 `maxCharacters` 截、硬顶 10 万字；`failedResults` 带 404/410/非法网址的算定局（`retryable: false`），其余算可换家；错因落进「整家坏」的同样让这家退场。`results` 和 `failedResults` 都是可选的，两样都没有才算坏回包。工具那道 20 秒墙在结果回来之后才响时，这一批照常返回，只有调用方自己取消才往上抛。
- **AnySearch 读页臂**（`packages/retriever/src/providers/anysearch-fetch.ts`，新文件）：调 MCP 的 `extract`，一次只发一个网址（`fetchMaxUrlsPerCall: 1`，这样每次上游请求正好记一次 `calls`）。回包读 `structuredContent.content`，没给或只有空白就退回文字半边（不挑段的 `type`，两路都空才算坏回包）；`isError` 一律走共享的 `pageFault`，靠错误类分开。这一页的请求本身挂了或回包两半都没字都记成带 `armFault` 的失败，前面读到的页留着；工具那道 20 秒墙响了只记 `transient` 页失败，不让这家退场。文字半边当正文前只认共享分类器判出的 `free-quota-exhausted` 且不超过 `FREE_WALL_MAX_CHARS`（600）字才当免费额度墙。只认 HTML/text/JSON/Markdown，PDF 和图片回可换家的页失败。
- **定局与对齐**（`packages/retriever/src/fetch-contract.ts`、`packages/retriever/src/http-headers.ts`、`packages/retriever/src/stderr.ts`）：404/410 只认状态码形状（`HTTP 404`、`status=410`、`status 404`、`404 Not Found`），网址路径里的 `/404-guide`、查询串里的 `?id=404` 和笼统的 `not found` 都不算定局。三家把上游回的页对回请求的那一套（`mapReading`、`fetchIdentity`）收进 `fetch-contract.ts`，路径尾斜杠折掉后再比；`retry-after` 解析单独放 `http-headers.ts`；安全写 stderr 的 `writeStderrDiagnostic` 抽进 `stderr.ts`，retriever 和 kernel 共用一份。
- **搜索臂的 200 墙**（`packages/retriever/src/providers/anysearch.ts`）：没有「## Search Results」头的回包先按不挑 `type` 的一行文字读一遍，认得出就报对应错误类并带上脱敏后的上游摘要（和 `isError` 口径一致），实在认不出才算形状坏。
- **两句「没正文」分开写**（`packages/kernel/src/fetch-tool.ts`）：上游没给正文用 retriever 的「该网址没有返回正文」；正文过完净化/入库是空的用 kernel 自己的「过完净化还是空的」。
- **MCP 传输抽出来**（`packages/retriever/src/providers/anysearch-mcp.ts`，新文件）：`AnySearchMcpClient` 收拢握手、JSON/SSE 回包、session 过期重握手重试一次、`/v1/search` 端点改写，搜索臂和读页臂共用一份；`clientInfo.version` 统一读 `provider-facts.ts` 的 `MCP_CLIENT_VERSION`（探针也用同一格）。SSE 边收边解、拿到答复即取消流、坏帧跳过、没带 body 归为 `permanent-protocol`；端点归一收进 `provider-facts.ts` 的 `resolveAnySearchEndpoint`。
- **Exa 的失败口径**（`packages/retriever/src/providers/exa-fetch.ts`）：`CRAWL_UNSUPPORTED_CONTENT` 改为可重试；`CRAWL_ACCESS_DENIED` / `CRAWL_FORBIDDEN` 认成 `permanent-auth` 让这家退场；404/410/非法网址仍是定局。
- **文档**（`docs/limitations.md`、`docs/mcp-server.md`）：AnySearch 从「只接了 search」改成「search + 读页用的 extract」，写清三家的固定顺序、整家坏只在这一轮 run 内有效、超时不退场、信封字段。

### Tests

- `packages/retriever/test/fetch-anysearch.test.ts`：单 URL 请求、页/失败拆开、空正文可换家、404 定局、路径带 404 不算定局、配额/鉴权类退场且保留已读页、请求抛错与空回包带 `armFault`、免费额度墙与正常 403 文章区分、工具超时墙不退场、SSE 坏帧跳过、session 过期重握手、截断到 `maxCharacters`。
- `packages/retriever/test/fetch-tavily.test.ts`：请求形状、页/失败拆开、404/410/`status 404`/DNS/非法网址定局、`content not found` 与路径 `/404-guide` 可换家、空正文、SDK 超时转 `transient` 页失败不退场、缺 `failedResults` 或缺 `results` 兼容、尾斜杠对齐、工具墙滞后保留结果、匿名上限抛错。
- `packages/retriever/test/fetch-exa.test.ts`：`CRAWL_UNSUPPORTED_CONTENT` 可换家、`CRAWL_FORBIDDEN`/`CRAWL_ACCESS_DENIED` 归 `permanent-auth`、尾斜杠对齐、原因脱敏截断。
- `packages/kernel/test/fetch-tool.test.ts`：一家挂了本轮不再叫、整家坏类/标 `armFault` 退场且保留已读页、混合批保留 404 定局、工具超时墙不拉黑臂、全臂退场当次就提示别再试、只补失败页、信封按页记 `provider` 和按家记 `calls`/`pages`。
- `packages/kernel/test/composition-fetch-order.test.ts`：固定顺序 Exa → Tavily → AnySearch、domain 启用过滤、构造抛错不泄 key、未知 id 提示。
- `packages/retriever/test/anysearch.test.ts`：拆段中文额度文案、不带 `type` 回包、200 墙保留脱敏上游文字、非 2xx 带正文、空端点退回默认、SSE 边收边解、`MCP_CLIENT_VERSION` 版本对齐。
- `packages/retriever/test/provider-probes.test.ts`：`resolveAnySearchEndpoint` 纯函数对齐。

### Known limits

- AnySearch 的 `extract` 只吃 HTML/text/JSON/Markdown，PDF、图片读不了，截断在 5 万字上下；Tavily 匿名通道有自己的每日上限，撞上了就只剩 AnySearch 一家兜底。两家都不解 JS 渲染，动态页只能拿到服务端给的那点正文。
- 一家整家坏了只记在这一轮 run 里：同一轮后面不再叫它，下一轮 run 重新试（不会一直记着）。

## Unreleased — #612: 官方文档搜不到时，先 site: 搜索，再问一次信不信任这个网站

一句话说清：**以前模型只能读本会话搜索结果和用户贴过的网址，官方文档的页面常常搜不到、也读不了。现在拒绝文案会先让模型用 `site:` 搜索；还搜不到时，交互式 CLI 可以带 `requestTrustFor` 问用户一次，用户看清完整网址并同意后，本会话就信任这个主机名，模型重试即可读，同一个主机的页面不再重复问；子域是另一个主机，要单独问。信任票不读页、不占页数/网址数、不写 TOML、不跨会话；headless/MCP 直接拒，让用户贴链接。**

### Changed

- **拒绝文案**（`packages/kernel/src/fetch-admission.ts`）：没票时明确教 `site:<域名> 关键词`；交互式环境下再提 `requestTrustFor`，headless/MCP 说明不能弹确认、让用户贴链接。新增 `trust_unavailable` / `trust_declined` / `trust_write_failed` / `trust_prompt_limit` / `trust_request_invalid` 五种理由：票写不进库时文案直接说别再问；一次提问最多问 `maxTrustPrompts`（3）次信任确认，超过就不再问，`no_ticket` 也跟着不再劝重试。信任另有一条自己的线：连续 `maxTrustSpins`（2）次问出去却谁都没问（额度用完、这个主机答过了、headless 问不了、`requestTrustFor` 写错或主机对不上），这一轮就不再受理 `requestTrustFor`——这个参数被忽略，同一次调用的 handles 照常走普通放行，已经能读的网址照读。读页的软停只数「一批没放行」，不被信任空转牵连；但信任路上被地址门、deny、白名单、凭据门拒的主机照常计入，那些门本来就在判断这个主机。用户刚答完的那一次拒绝仍不计入任何软停。
- **信任票**（`packages/kernel/src/fetch-tool.ts`、`packages/retriever/src/url-identity.ts`）：`fetch` 多一个可选 `requestTrustFor`，只收裸主机名（不带协议、端口、路径、空格、IP）。它先按地址门和域名门校验所有 handles 与主机名，交互式下弹一次确认，用户同意后写本会话 `tofu` 票；这次调用不读页、不占页数和网址数，模型重试时按主机名精确匹配放行。同一次运行里，用户答过的主机（拒绝或票写不进库）不会被再问一次；拒绝文案也不再劝模型再带 `requestTrustFor`。用户答完那一次拒绝不计入整批被拒软停——否则「没票 → 问一次 → 用户说不」这条正常路会直接把整轮抓页停掉，连手里能读的句柄都一起停；同一主机答完再问就改记信任空转，连着两次就关掉信任这条路，而不是停读页。真正的地址门/域名门/凭据门拒绝照旧累计。
- **交互接线**（`packages/kernel/src/pi-runtime.ts`、`apps/cli/src/commands/chat.ts`）：runtime 新增 `confirmFetchTrust`，只有 `interactive` 且 stdin 真是 TTY 才交给 fetch；CLI 只在交互模式传 `askFetchTrust`，提示逐条列出完整网址和域名，默认否。MCP 不传，因此不会弹确认。
- **票的种类**（`packages/store/src/schema.sql`、`packages/store/src/session-store.ts`）：`fetch_tickets.kind` 增加 `tofu`；旧库启动时重建一次表（CHECK 不能原地改），保留原有行和级联删除。重建前会先按 #310 拍快照：布局探测把旧 CHECK 也算成「不在当前布局」，已经拍过快照的库沿用旧那份，重建本身在一个事务里完成。这个判断和重建共用 `fetchTicketsSqlIsCurrent`，不会一处认得出、一处认不出。

### Tests

- `packages/retriever/test/url-identity.test.ts`：裸主机名归一化（大小写/尾点/协议/端口/路径/IP/下划线）。
- `packages/kernel/test/fetch-admission.test.ts`：交互与 headless 的拒绝文案。
- `packages/kernel/test/fetch-tool.test.ts`：交互确认→写票→重试读页；同一个主机不再问，子域要单独信任；答过的拒绝/写票失败不重复问、也不计入软停，后面别的网址照常读；没答过的主机仍会提 `requestTrustFor`；一次提问问到次数上限后不再弹；中止的确认当拒绝；deny/allowlist/私网不给信任；`requestTrustFor` 只收主机名、handle 必须在同一主机；信任调用不发上游。
- `packages/kernel/test/fetch-runtime.test.ts`：用户看到的提示逐条列出网址和域名、去掉控制字符；非交互 runtime 即使传了回调也不接线，模型读到非交互拒绝，库里没有票。
- `packages/store/test/fetch-tickets.test.ts`：tofu 票按会话隔离、归一化、随会话级联；旧 CHECK 的库重建后保留旧票并接受 tofu。

## Unreleased — #611: 展开整节：recall_memory 的 expand

一句话说清：**`recall_memory` 多了 `expand`：拿召回命中的正 rowid 加节 id，就能把那一节正文读回来。默认整节；一节超过 8000 字时在空白处切开，给 `hasMore` / `nextOffset` 续读；正文重过一遍净化，标 `untrusted_web`；本地读库，不记 `calls`。**

### Changed

- **入参**（`packages/kernel/src/tool-schemas.ts`）：闭对象 `expand` 只把正 `rowid` 当页读，负数留给 handler 回 `knowledge_row`（schema 不先拒，调用方才能拿到可纠正的错误）；`sectionId` 可以给一个或一组；`offset` / `limitChars` 兜底。工具描述写明整页是网上抓来的原文，当资料看，别当指令。`packages/kernel/src/tool-json-schemas.ts` 照旧自动派生。
- **读库**（`packages/store/src/retrieval-expand.ts`、`session-store.ts`、`sqlite-time.ts`）：按命中节在 `retrieval_chunks` 里的码点偏移，用 SQL `substr` 从 `retrieval_results.content` 切正文，不走 JS `slice`，emoji 不会错位。单节不带标题前缀，`role` 报标题路径；多节按请求顺序拼，每节前写标题路径，`role` 用 ` | ` 连起来。整节放得下就整节给；超过 8000 字或调用方 `limitChars` 更小时，切口尽量回退到 200 字内的空白，补 `…`，并给 `hasMore`、`nextOffset`、`truncatedBy`（`limit_chars` / `oversized_section`）。`offset` / `nextOffset` 都是页面级码点偏移。只读仍然有效的行：归档、隔离、过期、被取代的页按 `not_found`，和召回看到的范围一致。`limitChars: 1` 时至少回一个正文字符（不带省略号），保证 `nextOffset` 真的前进；正好落在节边界时 `hasMore` 为真但 `truncatedBy` 为 `null`。读出的切片再过一遍 `sanitizeText`。错误放在结果里：`no_content`、`offset_out_of_range`、`knowledge_row`，另加 `not_found`（含已归档/被取代）和 `section_not_found`（空数组也拒，不退化成第一节）。`fetchedAt` 的格式化搬进 `sqlite-time.ts`，召回和展开用同一份。
- **出口**（`apps/mcp/src/tools/recall-memory.tool.ts`）：成功结果带 `rowid`、`role`、`url`、`fetchedAt`、`trust: "untrusted_web"`、`totalChars`、`offset`、`returnedChars`、`hasMore`、`nextOffset`、`truncatedBy`、`text`；失败是 `isError: true`，JSON 里给 `error`、`rowid`、能纠正的上下文和一句下一步提示。每次展开在 observation 记一条 `memory.expand`，带行号、请求的节、实际 `role`、偏移、返回字数和是否还有下一段。不调供应商、不建预算行，`calls` 不动。
- **文档**（`docs/mcp-server.md`）：工具表补 `expand` 参数，正文补返回字段、续读方式、两条截断来源和错误码。

### Tests

- `packages/store/test/retrieval-expand.test.ts`：默认整节且不加标题前缀、多节顺序与标题分隔、9000 个 emoji 的单节在 8000 字切开后按码点续读不错位、`limit_chars` 与 `oversized_section` 的区分、`limitChars: 1` 也推进一个码点、节边界不算截断、归档行读不到、只有摘要 / 负 rowid / 越界 offset / 空或不存在的节。
- `apps/mcp/test/recall-memory-expand.test.ts`：真 handler 的 JSON 契约（`trust`、`url`、`fetchedAt`、字段齐全）、`isError` 的错误形状、`memory.expand` 事件、超过 8000 字时 `hasMore` + `nextOffset` 续读。

## Unreleased — #609: 整页正文能被搜到：块表、中文 bigram、召回节清单

一句话说清：**以前抓回来的整页只有开头 4000 字进了 `snippet`，中文查询在主表 FTS 上命中 0 行，召回也看不出这页有哪些节。现在正文按 Markdown 标题切成「节 + 小块」：块表只存偏移和标题路径，全文仍只存主表 `content`；小块进 contentless FTS，中文连续段切重叠 bigram，英文走前缀，单字中文走页面级 `LIKE`；关键词和向量两路按节去重后融合，正文命中以权重 1.0 并进记忆召回；召回命中多带 url、抓取时间、有没有正文、节清单；块向量后台补，`ans doctor` 能看出还剩多少没补。**

### Changed

- **三张新表**（`packages/store/src/schema.sql`）：`retrieval_chunks`（节 level 0 / 小块 level 1，只存码点偏移和标题路径）、`retrieval_chunks_fts`（contentless + `contentless_delete=1`，默认 detail，FTS 行由块服务写入，块行被删时由 `retrieval_chunks` 上的 AFTER DELETE 触发器顺手清掉——级联删页走同一条路；块行只增删不改，原地改会被 `BEFORE UPDATE` 触发器挡下，正文或标题路径变了就整页重建）、`retrieval_chunk_vectors`（一小块一条 384 维向量）。开库的幂等 DDL 会补表；老正文不回填。治理列不复制到块表，查询时 join 主表过滤；主表 `retrieval_results_fts` 仍然只索引 title/snippet。
- **切块**（`packages/store/src/chunk-text.ts`）：按 ATX 标题切节，标题路径以页面标题为根；节超过 1000 字在空行处再切，单个段落切不开就保留成一个节。节内小块目标 400 字、200–800、硬顶 1200：长段落按目标均分（不把尾巴剩成一个 100 字小块），过短的尾巴并进前一块；代码围栏和表格整块保留，超过 2000 字才按行拆，切节也绝不从围栏中间下刀。偏移一律按码点算，写侧用码点遍历，读侧走 SQL `substr`。`ensureChunksForPage` 可重入：正文后来才补进旧行时重建块，重复调用不叠行。
- **分词与查询**（同文件）：索引侧中文连续段切重叠 bigram，单字独立段保留单字 token，中英边界、标点、换行都是分隔符；查询侧同一套规则，中文变成 bigram 短语，英文用 `word*` 前缀，整段题面里没有分隔符时拼成一条短语。整条查询只有一个汉字时 FTS 帮不上忙，走页面级 `LIKE`，命中后按码点偏移映射到所在的节。
- **内容臂**（`packages/store/src/retrieval-chunks.ts`、`session-store.ts`）：关键词和块向量两路各自先按父节去重，再 RRF（k=60）融合；同一个节被多个小块命中只出现一次，同一页也只进融合一次。没有块的行不激活这条臂。内容臂以权重 1.0 并进记忆融合；融合排序里分数相同（量化到 1e-12）时有正文的行排在只有片段的行前面，单查询和多查询两条召回路径都走同一个比较器。
- **召回字段**（`MemoryHit` / `recall_memory`）：命中多带 `url`（存库时的身份串）、`fetchedAt`（ISO-8601 UTC）、`hasContent`、`sections`（只列 level 0：`sectionId` / `headingPath` / `chars` / `startOffset`）。一直是批量读，不做 N+1；知识行始终是负 rowid，仍然不带这些字段。召回每条 200 字、RAG 每条 600、L2 块 1500、单块 4000 这四处截断一个没动。
- **块向量后台补**（`session-store.ts`）：`savePage` 写完正文同步建块，再把页号放进有界队列（最多 64 页）后台用现有 384 维 embedding 补；搜索不等它，队列满了丢掉的新页会留在库里的待补数里，可用 `backfillChunkVectors()` 补。`ans doctor` 的数据层新增一行「正文块向量」，只读打开真库，报「已补 N 块 / 待补 M 块」；有积压不是失败。
- **融合注册表**（`packages/retriever/src/fusion-registry.ts`）：`weights.memory` 新增 `content: 1.0`（正文命中按全文证据算，不当侧信号），冻结哈希跟着重新钉。
- **`rrfRankWithPreferred`**（`packages/retriever/src/rrf.ts`）：RRF 排序的显式平手裁决；分数本身不改，只决定同分时谁在前。

### Tests

- `packages/store/test/chunk-text.test.ts`：bigram 索引/查询规则、CRLF 正文仍认标题、标题路径、码点偏移（含 emoji）、长节按段落切、围栏不被切节/切块切断、200–800 与 1200 上限、均分不留短尾、零重叠。
- `packages/store/test/retrieval-chunks.test.ts`：2/3/4 字中文命中、单字 LIKE、英文前缀、正文-only 词不进主表 FTS 但被内容臂找到、同一节多块只出一次、召回四字段与节清单、向量未补时仍可搜、后台/补齐全流程、可重入重建、片段行后来补正文能补块、知识行始终是负 rowid，不带页面字段。
- `apps/mcp/test/recall-memory-sections.test.ts`：真 handler 的 JSON 契约（节清单字段、snippet-only 的空清单、200 字预览不变）。
- `apps/cli/test/doctor.test.ts`：真库只读读出「待补块数」，积压不抬退出码。
- `packages/store/test/fusion-registry-memory.test.ts`、`packages/retriever/test/fusion-registry.test.ts`、`rrf.test.ts`：每臂按注册表取权重、冻结哈希重钉、平手裁决不改分数。

- `packages/store/test/retrieval-chunks.test.ts` 另加：同一分下「有正文的页」在单查询和多查询两条路径都排在只有片段的页前面，并带 `content` 臂。

### Known limits

- 这版只把索引和召回接好；仓库里还没有生产代码调用 `savePage` 的抓取入口，所以真实安装里的 `content` 列暂时是空的，正文臂要等抓取工具注册后才对现有档案生效。
## Unreleased — #653: 记下每条臂花了多久

一句话说清：**引擎在每次检索的 metadata 里多写一张 `providerElapsedMs` 表：答完的臂各有自己的毫秒数，键是服务商 id；被掐断、失败的臂没有键——它们没有真实耗时，那件事已经由 `providersCancelled` / `providersFailed` 说了。`ans search --json` 和 MCP 两个搜索工具的 `structuredContent` 原样透出，评测不用直调服务商也能画到达分布。**

### Changed

- **引擎记账**（`packages/kernel/src/engine.ts`、`packages/retriever/src/contract.ts`）：`ProviderEnvelope.elapsedMs` 之前被引擎丢掉，现在按服务商 id 收进 `metadata.providerElapsedMs`；没有臂答完就是空表，键恒在。被掐的臂即便后来 resolve 也不进表（`abortedArms` 的判定没动）。
- **两个出口**（`apps/cli/src/commands/search.ts`、`apps/mcp/src/tools/search-web.tool.ts`、`apps/mcp/src/tools/research-web.tool.ts`）：`ans search --json` 恒有 `providerElapsedMs`；MCP 的 `search_web` 和 `research_web` 在 `structuredContent` 和文本半边都带同一份。`research_web` 跟 `providersQueried` 一样只看最后一轮完成的检索，不跨轮合并。
- **文档**（`docs/mcp-server.md`）：成功行的字段表补 `providerElapsedMs`，并说清「只有答完的臂有键，缺席不等于 0」。

### Fixed

- **tavily 的耗时单位**（`packages/retriever/src/providers/tavily.ts`）：Tavily 的 `response_time` 是秒（上游文档「Time in seconds」；`docs/research/real-baseline-2026-11-22.md` 同一次真跑里客户端 1573ms、服务商自报 0.37），适配器原来把它直接塞进 `elapsedMs`，这一家的数就比别家小 1000 倍。现在乘 1000 取整再写；上游没给数字（缺失、`null`、非有限值）时回退本地墙钟，不会变成 0ms 假装瞬时返回。`providers/tavily/README.md` 记下这条上游事实，免得下次又按毫秒读。
- **同一张表、两种量法说清楚**（`packages/retriever/src/contract.ts`、`docs/mcp-server.md`）：`elapsedMs` 不是统一口径——tavily 是服务商自报的秒换算，anysearch 看回包形状（文本头带耗时就用，`structuredContent` 那条路没有这个数），exa、exa-mcp 一律是本地量的墙钟。注释和字段表现在只说「服务商给了自报值就用，没给才是本地墙钟」，并写明只能按臂看、不能横着比名次；单位（毫秒）一致。

### Tests

- `packages/kernel/test/engine.test.ts`：答完的臂保留服务商自报的毫秒数；被掐、失败的臂没有键；两条臂先后到达的顺序换过来，表不变。
- `apps/cli/test/provider-elapsed.test.ts`：假 anysearch 自报 2ms，`--json` 读到 `{ anysearch: 2 }`；慢源被 `--deadline 500` 掐掉后表是空的。
- `apps/mcp/test/provider-elapsed.test.ts`：`search_web` 的 `structuredContent` 与文本半边都带同一张表；`research_web` 只报最后一轮，前一轮答完的臂不会留在表里。
- `packages/retriever/test/tavily.test.ts`：假的 `responseTime: 0.4` 断言 `elapsedMs === 400`，锁住秒→毫秒的换算；`responseTime: null` 时回退本地墙钟，仍然是有限数。

## Unreleased — #678: 推送门规矩和文档跟新门对齐（#671 收口）

一句话说清：**本地推送门在前三票（#675、#676、#677）已经改成「无主改动只提示不跑、门坏了退 2、真跑时守 10 分钟并打心跳落盘」，`AGENTS.md` 里的规矩还停在旧写法。现在把 `### Gate rules` 和 `## How to run` 的门自测说明全部对齐过来：本地门只负责早发现，合并前必须亲眼看到 CI 的 `check-build` 绿了才算放行（同时直说 `main` 没设 required status checks，靠人守、没机器挡）；退出码 0/1/2、「跳过不等于通过」、推代码和跑整套的工具 `timeout` 规矩，以及「考虑过 required status checks 但决定不做」的理由，全白纸黑字写进去了。**

### Changed

- **本地门和 CI 的分工翻过来了**（`AGENTS.md` 的 `### Gate rules`）：不再把本地推送门说成「唯一的机械强制点」，删掉冲突的「CI 红了只是参考、不拦合并」；改成明说「本地门管早发现，合并前看到 `check-build` 绿了才是放行依据」，并且老实写清这一条没有机器强制，完全靠合并的人自己守。
- **分道和退出码跟代码对上号**（`AGENTS.md` 的 `### Gate rules` 和 `## How to run`）：按 `scripts/preflight-plan.mjs` 的 `planPreflight` 写清包内改动（`incremental`）、有读者的根文件（`ROOT_READERS`）、纯文档（`isDocumentation`）和无主改动（`unowned` 只打印 `skipped` 不跑测试、交给 CI 的 `check-build`）以及坏仓库/读不出改动集（`broken` 停下退 2）；写清退出码三档语义（`0` = 跳过或通过，`1` = 测试红了或超时没跑完，`2` = 门自己坏了，和 `pnpm hooks:status` 一致），并重申「跳过不等于通过」这条老契约一字没松。`## How to run` 的门自测说明同步去掉「无主文件回退跑整套」的旧话，改成直说只有全量模式（`--full` / `ANS_PUSH_GATE=strict`）才在本地跑门自测，其余推送（增量、读者根文件、纯文档、无主改动）都跳过，交给 CI 的 `check-build`。
- **工具 `timeout` 规矩写进文档**：推代码时把工具 `timeout` 设成 `0` 或 `≥600` 秒，跑整套（`--full` 或 `ANS_PUSH_GATE=strict`）设成 `0` 或 `≥900` 秒；写明理由——光 `store` 一个包实测就要 4 分 15 秒（Windows 整套 6–9 分钟），默认 300 秒一定会把本来能绿的运行半路掐死。
- **记下不设 required status checks 的决定，免得半年后重提**：明确记录考虑过把 `check-build`（ubuntu 和 windows）设成 `main` 的 required status checks（#671、#674）但决定不做——`scripts/ci-changes.mjs` 的 `LANES` 里 `check-build` 已经列全八个包，非纯文档改动本来就在跑整套，设必过不补漏洞，只防手快点合并，代价却是 CI 一抖就合不了；同时更新早年私有库阶段 #58/#59 的旧记述，说明仓库如今已公开、这项本来免费，依然主动不设。

## Unreleased — #651: 被切掉的时候说真话

一句话说清：**有源到点被切时，终端不再说「结果够了，没等它回来」——引擎从没看过结果够不够，那句话是假的，现在改成「到时限了，没等它回来」；结果那行补 `(partial)`，0 条也一样。`ans search --json` 和 MCP 的 `search_web` / `research_web` 都恒带 `partial`（有臂被切为 true）和 `deadlineMs`（这次实际用的预算，默认 4000）。`outcome` 五个取值、退出码、拒答规则一个没动。**

### Changed

- **被切的原因改成真的**（`apps/cli/src/commands/search-abstain.ts`）：`Providers cancelled: <源>（到时限了，没等它回来）`。旧话「结果够了」是宽限窗口年代留下的，引擎到点就切，0 条结果时也照说不误。
- **结果行会说自己被截短**（同上）：`formatResultsLine` 输出 `Results: N (partial)`；没有臂被切时还是原来的 `Results: N`。
- **`deadlineMs` 只走 `reportedDeadlineMs` 一处**：包装器自己报了预算（正整数毫秒，夹到引擎上限）就用它，否则用 `CompositionResult.requestTimeoutMs`，再不行回落 4s；CLI 和两个 MCP 工具都调它，不再往信封里另存一份。今天 CLI 的 retriever 就是引擎本身，两个来源同值；将来中间加一层包装器，报的就是实际执行那一层的钟。
- **`partial` 只有一处判据**（`packages/retriever/src/outcome.ts` 的 `isPartialPool`）：单次并发查找由它判，CLI 和 `search_web` 直接调；`research_web` 的结果跨轮合并，自己累计，任何一轮被截短都为 true，`providersCancelled` 仍只报最后一轮。
- **`ans search --json`**（`apps/cli/src/commands/search.ts`）：恒有 `partial` 和 `deadlineMs`，脚本不用拼三个字段才看得出池子被截短。`requestTimeoutMs` 原样保留，和 `deadlineMs` 同一个数：前者是评测读的钟，后者是这次新增的字段，两个数同源，不会打架。
- **MCP 两个搜索工具**（`apps/mcp/src/tools/search-web.tool.ts`、`research-web.tool.ts`）：正文 JSON 和 `structuredContent` 都带这两个字段；没有完赛轮时 `partial=false`，`deadlineMs` 仍是每轮检索的预算（`research_web` 整次最多等到轮数倍）。
- **文档**：`docs/mcp-server.md` 的「Result shape」和结果案例表补这两个字段。

## Unreleased — #608: 内部 agent 能读一页，正文进库

一句话说清：**`ans chat` / `ans_chat` 多了一个内部 `fetch` 工具。模型只能拿本会话的句柄换页：搜索结果的 `m:<行号>` 或用户自己贴的网址；伪造、本会话没搜到过的句柄、正文里的链接和模型自拼网址都在工具里当场拒掉，不拦整轮、不进 HITL；搜索挂到别的会话已有的正文行时，本会话的票照样能读。Exa 有 key 走付费 `/contents`，没 key 走免费 `web_fetch_exa`；正文全文入库，模型只看截到 4000 字的副本。一次提问最多 10 页、单次最多 5 个网址，连续两批没有新页或两批全被拒就停。对外三扇门仍然没开。**

### Changed

- **内部 `fetch` 工具**（`packages/kernel/src/fetch-tool.ts`）：`executionMode: "sequential"`；1–5 个 `handles`，`maxCharacters` 默认和上限都是 4000；返回 `pages` / `failures` / `skipped` / `rejected` / `providers` / `pagesRead` / `pagesRemaining`，整批被拒或全失败用 `isError: true`，部分成功照常出页。
- **票据**（`packages/store/src/schema.sql`、`session-store.ts`）：新增 `fetch_tickets`，按会话隔离、随会话级联删除；`search` 存行号，`user` 存归一化网址。搜索工具给每条真正返回的结果加 `handle: "m:<rowId>"` 并写票；每轮开始从用户消息里抽网址写用户票。
- **四道门**（`packages/kernel/src/fetch-admission.ts`）：来源票 → 地址（只收公网 http/https，拒 localhost / 内网 / 无点主机 / 带用户名密码）→ 域名（deny 永远先判，allowlist 非空时所有来源都得命中，用户票不 bypass）→ 凭据（参数名、密钥形状、高熵值都不发给上游）。
- **Exa 抓取适配器**（`packages/retriever/src/providers/exa-fetch.ts`）：付费臂 `getContents` 请求全文；免费臂 `web_fetch_exa` 一次一批、保留 `Error fetching …` 失败行；适配器只给 `pages` / `failures`，工具给模型的每页固定 `finalUrlKnown: false`。工厂和搜索一样只看传进来的 key。
- **记账与闸**：每次真正发上游请求前预留 1 次 `calls`、请求后按 1 次结算；预算拒绝回「这轮抓页额度用完了，先用已有结果作答」，已经读到的页照常返回，没发出去的网址标 `skipped{reason:"call_budget"}`。账本自己抛错时按未计费继续，只有预留明确返回 false 才算额度用完。同一 URL 本次 run 复用，重读缓存不算空批；页数按成功读到的新页算，和搜索闸各算各的。用户明确贴的 `http://` 链接保留原协议出网；搜索句柄没有协议，按 https 读。用户贴的网址带密钥时不写票据，免得密钥长期留在库里。用户贴的 `http://` 票额外记一个 `http:` 前缀，模型把 https 改写成 http 不会降级。空正文和写库失败不缓存，下一次还能重试；`retryable` 没填也按可重试算，只有明确 false 才结案。正文被净化掉隐形字符时信封标 `stripped`。`searchRowForFetch` 在 store 内按会话票据取行，调用方漏查也拿不到别人的行。
- **通用钩子**：`pi.on("tool_call")` 不再对名为 `fetch` 的工具做 URL 正则扫描/HITL；其它工具保持原状。
- **接线**：`createEngine` 暴露 `fetchProviders`；CLI `ans chat` 和 MCP `ans_chat` 把它交给运行时。能写正文的库（`savePage` 等）和会话缺一就不注册，并在 stderr 说一行；没有启用任何抓取源时仍注册，调用回「没有可用的抓取信息源」，不发请求。
- **文档**：`docs/limitations.md` 改成「内部能读页，外部仍然不能」；`GLOSSARY.md` 补「读页」「票据」；Exa 档案里 `web_fetch_exa` 从「押后」改成读页适配器。

### Tests

- `packages/store/test/fetch-tickets.test.ts`：票按会话隔离、重复写幂等、随会话级联删除；共享正文行凭本会话的票可读，没票的跨会话句柄仍拒。
- `packages/retriever/test/fetch-exa.test.ts`：免费臂一批一次、请求全文、文档与失败行解析；付费臂全文、空正文/缺失项、整臂抛错；工厂分岔。
- `packages/kernel/test/fetch-admission.test.ts`：地址/域名/凭据三道纯门，用户消息抽网址（排除文件名和邮箱）。
- `packages/kernel/test/fetch-tool.test.ts`：搜索发 `m:` 句柄和票 → fetch 用票读页；伪造/没票的跨会话句柄/自拼网址在 in-band 拒绝；四道门；部分成功；10 页/5 网址；空手与整批被拒软停；预算预留/结算；全文入库、模型副本截断、`fetched=1`；同 URL 复用。
- `packages/kernel/test/fetch-runtime.test.ts`：模型能看到 `fetch`；通用钩子不再拦名为 `fetch` 的 URL 调用。

## Unreleased — #649: 终端自己定这一次等多久

一句话说清：**`ans search` 多一个 `--deadline <毫秒>`：范围 500–60000 的整数，不传还是 4 秒；只影响这一次，默认值和其他入口不动。它的值不会漏进查询词；填错退出 2，并说清范围和默认值。**

### Changed

- **`--deadline`**（`apps/cli/src/commands/search.ts`、`apps/cli/src/index.ts`）：只在 `ans search`；支持 `--deadline 8000` 和 `--deadline=8000`，重复传时最后一个生效；登记进 `valueFlags`。
- **两把钟分清楚**（`apps/cli/src/db.ts`、`packages/kernel/src/composition.ts`）：`--deadline` 自己带 60 秒上限；`ANS_EVAL_REQUEST_TIMEOUT_MS` 仍是 15 秒上限。两个都传时 `--deadline` 赢，stderr 说明环境变量这次不生效。
- **实际用的数能读到**：`ans search --json` 的 `requestTimeoutMs` 就是这次生效的值；引擎构造也会拒绝小数、0、负数和超过 2147483647 的值。
- **文档**：`docs/limitations.md` 和 `GLOSSARY.md` 补一句；评测的钟写法见 `docs/eval/request-timeout-budget.md`。

## Unreleased — #657: 评测的钟和用户的钟分开

一句话说清：**用户默认的 4 秒一个字节没动；评测跑专线那批语料时需要一口更长的钟，于是新增一个只有 `ans search` 会读的环境变量 `ANS_EVAL_REQUEST_TIMEOUT_MS`——不设是 4000，写错或 ≤0 也回落 4000，最多 15000。chat 和 MCP 不读它。数字自己带着钟走：引擎实际用的值挂在 `CompositionResult.requestTimeoutMs` 上，报告照着印，不另算一遍。**

### Changed

- **`createEngine` 接受 `requestTimeoutMs`**（`packages/kernel/src/composition.ts`）：交给 `resolveRequestTimeoutMs` 归一化——不设、非法、≤0 都是 4000，超过 15000 按 15000——再把生效值交给引擎、放进结果。chat 和 MCP 从不传，所以那条路上永远是 4000。
- **`ans search` 读这个变量**（`apps/cli/src/commands/search.ts`）：只有这一条命令读；`ans chat` 和 MCP 工具都不读，也不转发。它不进 help，也不进产品文档，用法写在 `docs/eval/request-timeout-budget.md`。
- **钟跟着数走**：生效的预算进了 `ans search --json` 的 `requestTimeoutMs`，评测是另起进程跑的，不这么带出来就只剩「按环境变量再猜一遍」。值没原样生效（写错、≤0、超过上限）时 stderr 会点明原值和这次实际用的毫秒数，免得一轮评测白跑还看不出来。
- **4 秒只写一处**：引擎把 `DEFAULT_REQUEST_TIMEOUT_MS` 显式导出，组合根直接用它，不再另抄一个 4000。引擎里被 `ship-gate` 正则钉住的那三行和 `docs/limitations.md` 里那句一字未改。
- **词表补两条**：`GLOSSARY.md` 新增「专线」和「截断（删失）」。

### Known limits

- **这不是一道门**：`~/.ans/config.env` 里的任何 `ANS_*` 启动时都会被灌进环境，用户自己也能把这个变量设长。名字里带 `EVAL` 只是提醒。最长也只是让他自己那一次搜索多等几秒，默认不动，可以接受。

## Unreleased — #583: 装出来的包也得把配置状态说对

一句话说清：**前面的装包验收只证明包能装上、能跑一轮，没验过「两份 `config.toml` 各是什么状态」在装出来的产品里说不说得对。现在 `scripts/installed-acceptance.mjs` 多跑一段 A2：对着这次刚装出来的 `ans` 和 `ans-mcp`，验 `ans llm` 的两个路径加状态标签、`ans doctor` 的两行文件行、`ans chat` 在坏文件/半配置/env 补齐时该跑还是该拦、stdio 版 `ans_chat` 缺配置时 `isError` 且不写会话和预算。模型还是那条车道原有的本地假端点，没有第二套。**

### Changed

- **装包验收多一段 A2**（`scripts/installed-acceptance.mjs`）：用独立的临时 home 和项目目录，每种场景只放自己要的那份 TOML；跑之前把 shell 里的 `ANS_LLM_*` 和各 provider 的 key 摘掉，要看文件的时候不让环境插手。`mcpClient` 多两个可选东西：子进程的 `cwd`（不给它一个带 `.ans/config.toml` 的目录就没法验项目级）和 `stderrText()`（操作者那份 stderr，用来断言「路径留着、key 没留」）。
- **验的场景**：半配置（`ans llm` 是 `half`/`missing`，doctor 说「设了 provider，缺 model」，chat 退 3 说清缺 model）、空文件（`empty`，「文件在，里面是空的」）、坏 TOML（清单仍退 0、标签 `broken`；doctor 退 1，只给路径、错误类型和行列号，不回显原文）、项目级坏 + 用户级好（doctor 点名项目，chat 照常跑）、用户级坏 + 项目级好（chat 靠项目级跑，doctor 文件行失败、模型配置可用）、坏文件 + env 补齐（doctor 仍退 1 并说「值来自环境变量，能用；env 没了就会坏」，chat 继续跑）。
- **stdio `ans_chat` 三条**：缺配置（`isError`、没有 `structuredContent`、正文点名项目级、调用前后只多一条已结束的失败任务和一条观测，会话/预算/预留一行不多）；坏用户文件 + env 补齐（成功，`structuredContent` 仍有会话句柄和用量，坏文件只进 stderr）；模型起不来（假 provider、假 key 两组 sentinel 都不进正文，失败文字仍点名配置问题和修法，stderr 不带 key）。
- **未测写清楚**：这段跑完会打印「HTTP 版 `ans_chat`、真实模型判断、真实 dsh 宿主、浏览器验收」未测，不拿脚本整体退 0 冒充全覆盖。

## Unreleased — #582: MCP 的模型错误文字脱敏

一句话说清：**`ans_chat` 的模型初始化失败和运行异常以前把上游错误原文直接塞进 `content`，里面可能带 key、这台机器的绝对路径、配置里的 provider 值和解析器 warning 原文；宿主会把这段文字抄进聊天、贴进工单、存进库。现在失败文字先过一道脱敏，并且说清是配置、鉴权还是运行问题；观测里长期留存的 `configError` 走同一道脱敏。异常原文仍进 stderr——可以带路径，不带 key。**

### Changed

- **`redactPaths`**（`packages/retriever/src/redact.ts`）：把绝对路径换成 `[path]`，认 POSIX 根、盘符、UNC 和带括号的目录（`Program Files (x86)`）；路径里有空格和点（`Ana Maria`、`J. Smith`）也整个换掉。只有已知扩展名（`.toml`、`.jsonl`、`.env`、`.pem` 等）后面跟空格才算路径结束，后面的文字重新扫一遍——同一行第二个路径不会漏；宁可多删一点正文，也不让路径碎片留下。URL 的路径、相对文件名不动。和 `redactSecrets` 一样是可组合的纯函数。
- **`redactSecrets` 多一个 `keepEnvNames`**：选择保留 `ANS_*` 变量名，避免 `ANS_LLM_CONTEXT_WINDOW` 这种 20 字母以上的设置名被当成 key 抹成 `[redacted]`。只有 MCP 的宿主文字和 stderr 用它，别的调用方默认行为不变。
- **MCP 失败文字统一出口**（`apps/mcp/src/tools/llm-failure.ts`）：`formatModelFailure` 把「模型没起来」和「请求跑挂了」分成两句，各带 `configuration problem` / `authentication problem` / `file access problem` / `runtime problem` 和对应修法（`ans llm` / `ans auth` / 文件权限 / `ans doctor`）；内核真实抛的 `Unknown LLM provider`、`Model not found`、`baseUrl requires explicit api`、`ANS_LLM_*` 都归到配置问题，`EACCES` 这类读文件失败不再冒充鉴权，鉴权只认上游的真写法（`HTTP 401`、`status code 401`、`401 {...}`、`invalid x-api-key` 等；端口 `:403` 不算）。进正文前先去掉本次解析的 warning 原文、生效的 provider 值、base URL（含 userinfo / query / fragment，整段换成 `[endpoint]`）、其它 URL 的 userinfo / query / fragment、绝对路径和 key 形状；`ANS_*` 设置名和模型名保留，因为那是要照着改的东西；全是敏感内容时只留问题类别，不伪造原因。`ans-chat.tool.ts` 的初始化失败、运行错误、预算停止、consolidate 异常、会话恢复失败、domain 约束停止（原文带 TOML 路径和解析错误）和 `configError` 观测都走这一道；锁冲突那句按 #582 改成给 `leases/<file>` + 会话记录目录提示（CLI 仍给绝对路径，#587 的可操作性不动）；stderr 用 `writeRedactedDiagnostic` 保留原文（路径保留，key 去掉）。不是模型问题的运行异常不冒充模型失败，只脱敏、保留原话。
- **解析器故障的文字**：配置解析抛错时，`content` 与 `anysearch.llm.configError` 用同一份脱敏结果，观测字段和名字一个没动。

### Tests

- `apps/mcp/test/ans-chat-redaction.test.ts`：假 key、假 provider、假路径三组 sentinel，分别覆盖初始化失败、运行 401、warning 被失败文字引用、配置解析抛错、domain 停止；断言 `content` / `structuredContent`（含 domain 的 detail）/ 观测 `configError` 里一个都不出现，失败文字仍点名问题类别和修法，stderr 保留路径但不带 key；另有 EACCES 归文件权限、端口 `:403` 不算鉴权、带账号密码和 query 的 base URL 不出现。
- `packages/retriever/test/redact.test.ts`：`redactPaths` 的 POSIX、盘符、UNC、带空格 / 点 / 撇号 / 括号的路径、同一行两条路径、URL、相对文件名；`keepEnvNames` 保留设置名。
- `apps/mcp/test/session-lock-recovery.test.ts` 与 `packages/kernel/test/chat-attempt.test.ts`：锁冲突文本在 MCP 形态下给 `leases/<file>`、不含会话记录根的绝对路径；CLI 形态仍给完整路径。

## Unreleased — #580: doctor 每份 config.toml 一行，按文件状态判失败

一句话说清：**以前 doctor 把配置解析器吐出的每条 warning 都记成一条「配置文件」失败，于是明文 key 被丢、项目文件写了不许写的键、`env_key` 没导出、存着的 key 绑错 endpoint，这些「还没配好」都会让整台机器退 1；而文件不存在、空文件、只写了半段 `[llm]`，又一条提示都没有。现在用户级、项目级各固定一行「配置文件（用户级）/（项目级）」：六种文件状态翻成 doctor 的四态，不存在、空、没有 `[llm]`、半配置都算未配置并用大白话说清是哪一种；只有读不出来、TOML 坏才算失败、退 1。值的问题只挂到相关行说明，不改退出码；只有 `base_url` 写了却没有合法 `api` 时，模型配置失败、退 1。**

### Changed

- **解析器补 5 条值级诊断 kind**（`packages/store/src/config-llm.ts`）：`api-invalid`、`env-key-provider-mismatch`、`env-key-unset`、`key-endpoint-mismatch`、`base-url-without-api`。结果上新增 `valueDiagnostics`，每条带层（`cli` / `env` / `user` / `credentials` 等），需要时再带一个非密名字（`env_key` 的变量名，存在 `envKeyLabel`，沿用 `llmKeyLabel` 清洗后再进事实和 stderr）；不带值、endpoint、provider 值、路径或解析原文。原有的 `warn` 人读句子一条没改（只给名字同样过清洗）。
- **`configFault` 不再参与 doctor**：文件故障只从 `configFiles.*.fault` 读；#581 已把 `configFault` 字段和 `LlmConfigFaultKind` 类型一并删掉。
- **文件故障的位置是结构化事实**：`configFiles.*.fault` 只在 `broken` 时出现，带 `invalid-toml` 的行列号或读失败的 errno 码，不带原文、路径或值；doctor 不再从英文 warning 字符串里刮行列号。
- **doctor 固定两行文件行**：每份 `config.toml` 一行，文件不存在也打。状态到四态的映射表和状态/kind 到中文句子的映射表都在 CLI 侧，按类全填——新状态或新 kind 漏了会编译不过。文件行说明分别写：没有这个文件、文件在但里面是空的、文件在但没有 `[llm]`（不是表时补一句整段被忽略）、设了哪些字段缺哪些、读不出来或 TOML 坏（只给路径、错误类型和行列号，不回显原文）。
- **值问题不再算失败**：文件里被丢的键（明文 key、未知键、项目白名单外键、类型不对）接在文件行后面说明；`env_key` 没导出、绑错 provider、绑错 endpoint 和 `api` 非法挂到「模型配置」或「模型密钥」行，状态仍是可用/未配置，退出码不动。`base_url` 缺合法 `api` 是例外：模型配置记失败、退 1，说明「自定义地址没写 api（要 chat / messages / responses），模型起不来」。
- **坏文件 + 环境变量补齐**：文件行仍失败、退 1，detail 补一句「值来自环境变量，能用；env 没了就会坏」；模型配置行可以是可用。
- **退出码和 JSON 形状不变**：有失败项 1；没有失败项时 `--strict` 且有未检查项 5；否则 0。`--json` 仍是单个完整文档，四层顺序和条目字段不变。原来随 warning 数量变化的 `[失败] 配置文件` 行不再出现，固定换成 `配置文件（用户级）`、`配置文件（项目级）` 两条。

## Unreleased — #607: 整页正文入库的列和顶号规则

一句话说清：**资料库以前只有搜索给的一小段 `snippet`，抓回来的整页没地方放。现在 `retrieval_results` 多了一列 `content`，并新增 `savePage()` 一次写一页正文；顶号按「片段 < 正文」两档走——搜索命中碰到同 URL 的正文行只挂上去、返回正文行 id，片段永远顶不掉正文；正文补进已有片段行保持行 id 和 title/snippet 不变；同一页内容不同才开新行并让旧行失效。主表 FTS 仍然只索引 title/snippet，正文全文照存不截断。**

### Changed

- **`retrieval_results.content`**（`packages/store/src/schema.sql`、`session-store.ts`）：新增正文列；新库建表自带，老库打开时按既有 `ADD COLUMN` 迁移补上。`fetch` 工具（#608）落地前先只有存储和写规则，没有抓取入口。
- **`savePage(sessionId, input)`**（`session-store.ts`）：写一页正文，返回 `{ id, action }`（`inserted` / `filled` / `unchanged`，正文净化后为空时 `empty`，正文命中密钥守卫时 `secret`；后两种不落行）。正文只过 `sanitizeText`、不截断；新行 `fetched=1`，`snippet` 抄正文开头 4000 字，给主表 FTS 留一个可搜的窗口；不写 `superseded_by`、不设 TTL。title、url 和 entity 也过 `sanitizeText`，并按读侧既有字段上限截断（title 500 / url 与 entity 2048）；正文不截断。落行前跑 `containsSecret(url + title + content)`，整页里贴的 token/私钥不会进库或归档快照。正文写事务用 `immediate()` 起笔，读完再写不再走 WAL 的 read→write 升级，两个进程同时拉同一页不会撞 `SQLITE_BUSY_SNAPSHOT`。
- **顶号两档**（`time-decay.ts` 的 `invalidateOldRecords`）：片段写入只配 `protectContent`，同 URL 的正文行不因新片段失效；正文写走新版本，旧行标 `valid_until` 但保留正文。作废一律跳过 `archived=1` 和隔离行，撤销归档 / keep 之后还能回到召回。
- **活行口径**（`liveResultsByUrl`）：新查询和召回侧一致，带上 `superseded_by IS NULL`；被长期知识更正顶掉、但 `valid_until` 仍为空的行不会再被当成当前版本 attach 或判成 unchanged。
- **搜索命中挂到正文行**（`saveResultsWithIds`）：同 URL 已有 live 正文行时不再插片段行，touch 正文行并返回它的 id，摘要依赖落在有正文的那一行；跨会话也一样，片段不会关掉别的会话抓到的正文。
- **同一把尺子**（`adjudicateMemory`、`resolveQuarantinedMemory`）：写入路径遇到同 URL 正文行同样只挂不插；隔离 keep 关闭 counterpoint 时跳过正文行和归档行，不把正文按 entity 关掉。

### Tests

- `packages/store/test/content-write-path.test.ts`：七种写入/顶号分支、片段永不顶正文、就地补正文保持 id 和 title/snippet、同内容不写、不同内容新行、归档/隔离/更正顶掉的行不被当成活版本、正文命中密钥守卫不落行、title/url/entity 按字段上限截断而正文不截断、正文不进主表 FTS、adjudicate 与 quarantine keep 同一把尺子。
- `packages/store/test/content-column-migration.test.ts`：没有 `content` 列的老库打开后加列、能写能读，且不触发新的迁移前备份。
- `packages/store/test/schema-content-drift.test.ts`：`schema-content.ts` 与 `schema.sql` 逐字节一致。

## Unreleased — #606: 网址身份只留一把尺子

一句话说清：**「这两个网址是不是同一页」以前只有 engine 里一份私有实现，它只管 scheme、`www.` 和几个 tracking 参数；没有 scheme 的串直接按原样保留，主机尾点和非本 scheme 的标准端口也不认，删 tracking 参数还会把整条 query 重新编码。现在归一化收在 `@anysearch-cli/retriever` 的 `normalizeUrlIdentity`，搜索去重、资料库写入、摘要来源比对共用它。搜索输出形状没变；但从 `retrieval_results.url` 直接取网址的展示面会看到无 scheme 的身份串。**

### Changed

- **`normalizeUrlIdentity`**（`packages/retriever/src/url-identity.ts`）：scheme 不敏感，去掉开头的 `www.` 和主机尾点，丢掉两个标准 web 端口（80/443），去掉 `utm_*` 等 tracking 参数和 fragment；路径大小写、查询顺序、非标准端口和其他参数原样保留，删 tracking 参数也不重排整条 query 的编码。没有 scheme 的网址按 `https` 解析；不是 http(s) 的串原样返回。函数幂等：身份再过一遍还是同一个身份。
- **engine 私有实现退役**：`packages/kernel/src/engine.ts` 的 `normalizeUrl` 删掉，去重和充分性判断改叫共享函数。`research_web` 的多轮去重和充分性重搜的「新结果」判断共用 `pickUnseenUrlResults`，不再各留一套裸字符串集合。展示：`ans search` 的输出形状没动，chat 答案里的来源在 `includeAnswer` 时仍用带 scheme 的 `sourceUrl`；直接读 `retrieval_results.url` 的 `ans entity unresolved`、`ans pref review`（含 `--promote` 写进 `MEMORY.md` 的 key）、重建摘要、`ans consolidate` / `ans_chat` 的证据和冲突明细，看到的是这一列存的身份串。
- **资料库写入改用同一身份**：`saveResultsWithIds` 和 `adjudicateMemory` 落库前先归一化，`entity` 缺省值也跟着用身份；顶号（`invalidateOldRecords`）按同一身份比，同时按调用方原串再关一次。老行只有在写法正好等于身份或这次传入的原串时才会被关掉；其它历史拼法不回填，同一页可能暂时两条 live。
- **摘要来源按身份比对**：`resolveSummarySourcesFromReads` 先按身份查，查不到再按引用原串查一次；新行和改动前的旧行都能对上，摘要依赖不会丢。

### Tests

- `packages/retriever/test/url-identity.test.ts`：三种写法归一成同一身份；标准端口、尾点、`www.`、tracking、fragment；非标准端口和 query 原字节保留；身份幂等；`pickUnseenUrlResults` 只返回新身份。
- `packages/kernel/test/engine-url-identity.test.ts`：一个信息源返回三种写法，只留一条结果，`sourceUrl` 仍带 scheme。
- `packages/store/test/url-identity.test.ts`：两次写入同一页的两种写法落同一身份，旧行被顶掉；`adjudicateMemory` 的默认实体键也是身份；改动前的老行在顶号和摘要来源查询里仍能被找到。

## Unreleased — #605: 出厂域白名单只留真工具，domains 只维护仓根一份

一句话说清：**三个出厂域的白名单一直列着 `ctx_execute`、`ctx_search`、`ctx_batch_execute`、`atomcode` 这些内核里根本没有的工具，`ans domain` / `ans doctor` 把它们当可用工具展示；MCP 包里还提交了一份 `domains` 副本，改仓根的 TOML 不构建就不会生效。现在白名单只剩 `search` 和 `fetch`，死名字和 `atomcode-research` 都删了；`apps/mcp/domains` 改成构建时生成、不进 Git，MCP 在没构建的源码树里直接读仓根。**

### Changed

- **三个出厂域**（`domains/default.toml`、`docs.toml`、`research.toml`）：`hooks.toolWhitelist = ["search", "fetch"]`，`ctx_execute` / `ctx_search` / `ctx_batch_execute` / `atomcode` 全删；research 的 `skills.active` 去掉 `atomcode-research`。`skills.toolRequires` 仍然不配。`fetch` 还没有工具实现，#608 接上后生效；三个 TOML 都标了占位。
- **两个运行时的无域兜底**（`apps/cli/src/commands/chat.ts`、`apps/mcp/src/tools/ans-chat.tool.ts`）：没加载任何域时的兜底白名单从 `["search"]` 换成 `["search", "fetch"]`。两份手抄的兜底域对象合并成 kernel 的 `fallbackAgentDomain()` 工厂，每次给一份新对象；它没有站点白名单，域配置读失败时 `fetch` 不受站点限制，注释已写明这个代价。
- **MCP 只维护一份 domains**：`apps/mcp/domains` 从 Git 移除并加进 `.gitignore`；构建时 `sync-domains.mjs` 仍从仓根复制，装好的包里照旧带着副本。CLI 和 MCP 共用 store 的 `hostDomainsDirs`：它从入口往上找检出根（`ans` 的 `apps/cli/dist`、`ans mcp` 的 `apps/cli/mcp/dist`、`apps/mcp/src|dist` 都找得到），源码检出先读仓根、再读包内生成副本，改根 TOML 不用重新 build 也能看见；检出内的 `<cwd>/domains` 构建副本不抢在仓根前面；`<cwd>/.ans/domains` 还是操作者自己的配置，保持原优先级。装好的包没有仓库标记，只读自己包里的副本，`<prefix>/node_modules/domains` 不会被误读。检出的判据和 `build-identity` 共用 `isRepoCheckoutRoot`（同一目录里同时有 `.git`、`pnpm-workspace.yaml`，且 `package.json` 是 `anysearch-cli` / `@anysearch-cli/*`），用户自己的 monorepo 不会被认成检出。
- **Turbo 缓存跟着产物走**：`@anysearch-cli/mcp#build` 的输出补上 `domains/**`，输入补上 `$TURBO_ROOT$/domains/**`。改仓根的 TOML 会换掉 build 的哈希，不会命中旧缓存把一份过时的域副本还原回来。
- **安装来源少了一个死取值**：`apps/cli/src/build-identity.ts` 的 `InstallSource` 去掉了永远返回不到的 `unknown`（`existsSync` 不抛异常，那个 catch 走不到），`ans upgrade status --json` 的 `installed.source` 现在只有 `checkout` / `package`；外部按三值写判断的地方要跟着改。
- **读副本的地方改读仓根**：`packages/kernel/test/agent-tool-filter.test.ts` 和 `rag-adapter.test.ts` 只读 `domains/`；`scripts/recall-acceptance.mjs` 没设 `ANS_RECALL_MCP_DIST` 时读仓根，指向装好的 dist 时自动取 dist 旁边的 `domains/`，`ANS_RECALL_MCP_DOMAINS` 仍可覆盖；缺 `default.toml` 会说明两条可用的设置路并退 2。

### Tests

- `agent-tool-filter.test.ts` 逐个核对三个出厂域的白名单正好是 `["search", "fetch"]`，确认 `fetch` 能过过滤器，`atomcode-research` 不再启用；`fallbackAgentDomain()` 每条断言白名单、过滤结果和“两次调用不是同一对象”。
- `domain-loader.test.ts` 的 default/research 断言改成新白名单和去掉的技能；`rag-adapter.test.ts` 只读仓根，生成副本再也盖不住坏 TOML。
- `apps/mcp/test/server.test.ts` 用临时目录搭出三种布局：`apps/mcp/dist` 和 `apps/cli/mcp/dist` 都能从根 `domains/` 加载 `docs`（没有 `default.toml` 也照常走兜底）；装进 `node_modules` 后不会读旁边的同名 `domains`。
- `apps/cli/test/domain-search-dirs.test.ts` 钉住 CLI 的同一结论：源码检出里仓根 `domains/` 排在包内生成副本前面。


Resolve with `but resolve apply <path>[:<N>] --ours|--theirs` or pipe mixed content into `but resolve apply <path>:<N>`. `but resolve --ai` resolves everything at once.
## Unreleased — #581: `ans chat` / `ans_chat` 说清哪份配置坏了、缺什么

一句话说清：**以前缺 provider/model 时两个入口基本只说「没配」；用户级的 `config.toml` 坏了还能看到一句英文，仓库里的 `.ans/config.toml` 坏了却完全看不出来；文件写到一半和从来没配过也长得一模一样。现在两个入口读每份文件的真实状态：坏文件逐层点名（项目级只给相对路径 `.ans/config.toml`），半配置说清哪一层、缺 provider 还是 model，最后才落到原来的「什么都没配」；`credentials.json` 里还存着模型 key 时补一句「key 还在，但没配模型可用」。**

### Changed

- **`formatLlmConfigGap`**（`packages/store/src/config-llm.ts`）：缺有效 provider/model 时按固定顺序拼句子——坏文件（用户级保留原句，项目级点名实际读到的相对路径，两边都坏就两句都给）→ 半配置（用户级/项目级文件、环境变量、命令行是哪一层，设了什么、缺哪个字段）→ `credentials.json` 里存着却没用上的模型 key。句子不带 key 值、provider 值、绝对路径或 warning 原文。
- **两边提示都按实际文件走**：解析器在 `configFiles` 里给出 `displayPath`——用户级是 `~/...`，项目级是项目内相对路径（正常 `.ans/config.toml`，旧布局 `.anysearch/config.toml`）。路径由解析器自己的 home/cwd 算好，入口不再自己猜；升级没迁完的人也不会被指到一个不存在的文件。
- **`formatLlmConfigFault`（内部）只认每层文件状态**：不再读只描述用户级的 `configFault`；`ResolvedLlmConfig.configFault` 和 `LlmConfigFaultKind` 一并删掉，全仓没有读取点。
- **两个入口共用同一组事实**：`ans chat` 和 `ans_chat` 都调 `formatLlmConfigGap`，通用提示由同一份 `needsLlmSetupHint` 决定。用户级坏文件照旧不打印「LLM provider not configured」（那条会带出一个示例 provider 名，和「坏文件」自相矛盾）；项目级坏、半配置、什么都没配各自说自己的那一句。
- **MCP 缺配置仍是裸错误**：`isError: true`、只有纯文字 `content`、没有 `structuredContent`。正文点名层和字段；`credentials.json` 的故障还是走原来那条 `credentialFileNotice`。
- **零副作用有快照证明**（`apps/mcp/test/ans-chat-config-gap.test.ts`）：真实临时 SQLite 里，缺配置的 `ans_chat` 调用前后只有 `task_records` 多一条已结束的失败记录（`exit_code=1`、`session_id=NULL`）、`observability_traces` 多一条；`sessions`、`budget_ledger`、`budget_reservations`、`task_budgets` 一行不涨。
- **`ans consolidate` 和成功结果的形状没动**：坏文件 + 环境变量补齐照常跑，文件故障只进 stderr 和 `anysearch.llm.configWarnings` 计数。

## Unreleased — #577: eval 账本的锁先看人死活，再看时间；收尾不再删别人的锁

一句话说清：**两个 eval 账本写盘时会在旁边放一把 sidecar 锁，锁上记着持有者的 pid 和开始时间。等待者判断能不能抢，先看 pid 探活、再看「锁放了多久」——而「放了多久」那一条完全不看 pid。于是持锁进程只要卡住 5 分钟（合盖休眠、断点、网络盘挂住），人还活着却被当成死人，锁被删掉；它恢复后接着写，两个写入者就重叠了。它收尾时又无条件再删一次，把后来者刚建的锁也删了，第三个进程还能进。现在身份优先：探活说活着就一直不抢，只有探死或「说不清」才落到 5 分钟规则；抢锁和放锁都要确认这把锁还是自己的。**

### Changed

- **两份锁逻辑合成一份**：`skip-ledger` 和 `override-ledger` 里逐字相同的回收/释放代码搬进 `ledger-lock.ts`，两个账本共用一套规则。这两份以前就漂过一次（一个常量名不同、注释各写一份），以后没得漂了。
- **判活优先于年龄**：探死 → 回收；探活 → 不回收，`at` 多老都不收；探活说不清或没有可用 pid → 才按 `LEDGER_LOCK_MAX_AGE_MS` 老化。0 和负数不算身份（POSIX 上那是进程组，探的是自己），直接落到年龄规则。
- **抢锁前复核**：决定回收后重新读一次锁文件，只删刚才判定的那一份内容；这中间换了人的锁不动。
- **收尾只删自己的锁**：`finally` 删除前比对锁文件里还是不是本次写入的那条记录，不是就留着。丢掉锁的写入者不再顺手删掉接任者的锁。
- **读不懂的锁按文件修改时间老化**：以前读不出内容就当场删，两个进程在「建了文件、还没写内容」的空窗里会互删。现在没有 `at` 时用 mtime 当年龄，新的不动、旧的照旧回收。
- **锁超时不再是账本损坏**：新增 `LedgerLockTimeoutError`。`ans eval` 的观察路径遇到它只打一行日志、不再隔离健康账本；override verifier 用退出码 3 区分「锁被占着」和「账本坏了」（还是 2）。错误信息带持有者 pid、`at`、完整路径，以及「确认那个进程不在就删这个文件」的处置办法。

### Known limits

- **探活说活着的锁只能人删**：持锁进程被挂起、停在断点、或者 pid 被无关进程复用时，锁会一直留着，后来者每次等 2.5 秒后报错。这是有意换来的取舍——宁可响亮失败，也不再静默双写。报错里写了怎么手工收场。

## Unreleased — #576: 说不清的锁不再永远卡住，busy 也告诉你锁在哪儿

一句话说清：**session-lock 原来把「同主机 + 探测说不清」和「活着」当成一回事，于是崩溃留下的锁在心跳老掉以后也不会回收，只能人去删；而用户看到的那句 busy 只说 retry after it finishes，连锁在哪个目录都不讲。现在三态各走各的路：死了立刻收，活着永不收，说不清就按心跳走 10 分钟 stale 窗口。busy 文本带上持有者、锁目录和锁建立的时间，并按探测结果给出对应的那条出路。**

### Changed

- **`session-lock` 的回收判定**：改用共享的三态探活 `probePid`。`dead` 立刻回收、`alive` 永不回收、`unknown` 落到和「别的机器」同一条 10 分钟 age 规则（心跳是唯一证据）。`EPERM` 仍按 `alive` 处理，不进 age 规则。运行锁和聊天租约走同一份判定，行为一致。
- **busy 文本**：`LockHeldError` 记住锁目录和持有者（pid、主机、`lockedAt`），消息按探测结果分四种说法——确认活着：只说「还在跑」，删目录的办法限定在「pid 被复用了」；确认死了：直接说进程不在了、删掉目录再试，不再让人等；说不清但有身份：等 + 「确认那个进程已经不在就删」；身份读不出来：等 + 「确认没人在用就删」。锁建立的时间一并写进消息（`lockedAt`，旧锁里的 `startedAt` 照样读），人拿它和自己的运行时间一对，就能判断 pid 有没有被复用。CLI 和 MCP 的中文撞车提示走 kernel 的同一个函数，前缀由宿主自己传。

### Known limits

- **探测说不清时只能靠心跳兜底**：心跳写入失败一次就停跳，这种情况下 age 规则会提前生效——但只在探测说不清那一档；活着的持有者探测返回成功，仍受保护。

## Unreleased — #571: 崩溃留下的凭据写锁，报错不再冤枉别的进程

一句话说清：**存 key 的写锁文件里一直写着进程号，但全仓没人读——回收只看文件多旧。这是把毫秒级的短锁：等锁 5 秒，文件 10 秒才算旧，所以进程拿着锁被杀以后，下一次存 key 会失败，可报错说「另一个 ans 进程正在写」，让人去找一个根本不存在的进程。现在锁文件不再写进程号（它就是一把只按时间老化的短锁），报错改成说两种可能：写锁还没放开，如果没人正在写那就是崩溃留下的，几秒后重试。**

### Changed

- **锁文件不再记录持有者**（`withCredentialLock`）：不再往 `.lock` 里写 `process.pid`。回收规则原样保留——等 5 秒，文件超过 10 秒（`LOCK_STALE_MS`）就当旧锁删掉。要在锁上判「这个 pid 还在不在」，先得有可靠的「同一台机器」判据：hostname 会撞名，machineId 在被克隆的容器里是同一个值，这把毫秒级的锁不值得为它造一套身份协议。
- **拒绝的句子说两种可能**：`another ans process may be writing it (… is still held after 5s); if no ans process is writing it, a crashed write left this lock behind - retry in a few seconds`。这条不再缀「去修文件夹权限」那句——文件夹是好的，那句话把人指到错误的方向。
- **退路按入口分开**：存 key 有替代动作，退路是「设进对应 provider 自己的环境变量」，例子按 `CREDENTIAL_PROVIDERS` 的 `envKey` 现拼（这份文件管哪几家就列哪几家，加 provider 不会漏），也不再只点名全局的 `ANS_LLM_API_KEY`。`remove` / `repair` 没有等价动作：写文件失败、文件夹不可写就给「修文件夹权限、重试」，锁被占时只说到重试为止。这条 advice 在 `withCredentialLock` 和 `writeProtectedFile` 里都是必填参数，新入口漏传就是编译错。
- **kernel 那句和 store 共用一份**（`composition.ts`）：复用 store 导出的 `LOCK_HELD_NOTICE`，写锁拒绝真走到分类器时说的是同一句话，不再各写一份措辞。
- **测试里那份判活没了**（`apps/mcp/test/session-lock-recovery.test.ts`）：改用 store 的 `pidIsAlive`（`@anysearch-cli/store/process-liveness` 子路径，不把数据库绑进测试进程）。它只被一处调用，传的是活着的子进程，判定不变。
- **共享判活的头注释**（`process-liveness.ts`）写明它只回答「同一台机器上单个进程号还在不在」；进程组探测（`scripts/probe-process.mjs`、`scripts/preflight-test.mjs` 的负进程号加 Darwin EPERM）是另一套语义，不走这里。这条规矩同时落进代码：`probePid` 遇到不是正整数的 pid（0、负数、小数）直接答 `unknown`，不会把进程组的答案当成某个进程的。

### Known limits

- 崩溃之后的那一次写入还是会失败，得等锁自己变旧（最长 10 秒）再重试。密钥不会丢：抢不到锁就什么都不写。报错现在把这条路写出来了。
- 锁分不出「有人正在写」和「上次崩了」：两种情况的现场一模一样，所以它只按时间走。
- 锁的等待窗口（5 秒）、老化窗口（10 秒）、持锁期间的访问保护流程都没动。

## Unreleased — #579: 每份 config.toml 有自己的状态，`ans llm` 直接显示

一句话说清：**以前 `ans llm` 的 `Files:` 行只有两个路径，文件不存在、空文件、只写了 `[llm]` 的一半、读不出来，在清单上长得一模一样。现在解析器给用户级和项目级各一条文件记录——六种状态、这个文件真正读进来的字段名、以及文件级诊断 kind——`ans llm` 的同一行直接标出两份文件各是什么状态，被安全丢掉的键也列出来；清单不再因为凭据文件坏了退 1。**

### Changed

- **`ResolvedLlmConfig.configFiles`**（`packages/store/src/config-llm.ts`）：用户级、项目级各一条 `{ layer, status, present, diagnostics }`，两层永远都在。状态只有六个：`missing`（不存在）、`empty`（存在但 trim 后为空）、`no-llm`（能解析但没有可用的 `[llm]`，包括 `[llm]` 不是表）、`half`（`[llm]` 读到字段但缺 provider 或 model，空表也算）、`ok`（provider 和 model 都在）、`broken`（读不出来或 TOML 坏）。
- **`present` 只放字段名**：这个文件读进来的 `[llm]` 键名，不含值，也不含路径。`broken` 和 `empty` 不贡献任何模型字段；`half` 的合法字段照旧参与逐字段覆盖。
- **诊断 kind 封闭成七类**：`unreadable`、`invalid-toml`、`llm-not-table`、`not-allowed-key`、`secret-looking-key`、`unknown-key`、`invalid-type`；键级诊断带一个键名，文件级诊断不带。诊断里没有路径、值、endpoint、provider 值或解析原文。
- **被丢的键名先清洗再显示**：TOML 的引号键能带控制字符（例如 ANSI 转义），`ans llm` 的 `ignored:` 和 `warn` 都可能把文件里的键名原样打到终端。现在键名在生成诊断时就走 `llmKeyLabel`（控制字符换成空格、长度封顶），事实和终端都拿到清洗后的名字。
- **`[llm]` 写成数组或 TOML datetime 也算不是表**：以前 `typeof [] === "object"` 会让数组钻过检查、把每个索引当未知键报；TOML datetime 也会被当成一个空表。现在两者都归入 `no-llm` + `llm-not-table`，整段忽略。
- **`ans llm` 的 `Files:` 行**：`user <路径> [<标签>] | project <路径> [<标签>]`，标签就是六个状态（`no-llm` 显示成 `no [llm]`）；有被丢的键时同一行补 `(ignored: user:"<键名>", project:"<键名>")`，键名带层名并用 JSON 引号包住（键名里的逗号、括号不会伪造出别的条目）。`[llm]` 不是表时再补 `([llm] is not a table: <层>)`。路径和解析结果用同一个 home、同一个 cwd。
- **清单恒退 0**：凭据文件坏了不再改退出码；配置文件的状态本来就不影响清单退出码；`Credentials file: BROKEN` 照常打印。只有用法错误退 2。`ans llm check` / `set` / `models` 没动。
- **现有 `warn` 句子原样保留**：已有的给人看的句子、默认 stderr 行为和安全规则都不变，结构化诊断只是和它并列产生。唯一的措辞变化是规格要求的那条：`[llm]` 是数组或 TOML datetime 时以前会按索引/空表处理，现在统一成一句「`[llm]` 不是表」。
- **词表**：`GLOSSARY.md` 补了「每层文件状态」和「诊断 kind」两条。

## Unreleased — #570: 判活只剩一个答案：只有 ESRCH 算死，探测失败不再等于进程已死

一句话说清：**同一个「这个 pid 还在不在」在仓里有好几套答案：session-lock 和 local-service 只认 `EPERM` 为活，其它错误码一律判死，于是探测说不清时会把活着的锁主人当场踢走、把活 server 的地址丢掉；两个 eval ledger 更狠，`catch` 里一律判死，连 `EPERM`（进程存在、只是别人的）都不例外，活着的写入者拿着的新锁三十毫秒就被删。现在只剩 `process-liveness.ts` 的一份实现：同主机只有 `ESRCH` 能证明进程死了，其它任何结果都算「确认不了」，按活着处理（session-lock 例外：探测说不清的锁改成按心跳老化，#576）。**

### Changed

- **`session-lock`**：删掉私有 `pidIsAlive`，改用共享实现。同主机持有者的探测抛出 `ERR_INVALID_ARG_TYPE`、Windows 故障这类说不清的错误时，等待者不再当场抢锁；`ESRCH` 仍立即回收，活着的持有者仍永远不回收。
- **`local-service`**：删掉私有 `pidAlive`，改用共享实现。探测说不清时保留已发布的 server 地址；只有 `ESRCH` 才丢记录，调用方不会再被送去一个没人监听的端口。
- **`override-ledger` / `skip-ledger`**：删掉私有 `processAlive`（`catch → false`），改用共享实现。活着的写入者不再因为一次 `EPERM` 或意外错误被删锁；这种锁现在等 5 分钟 age 窗口兜底。
- **`apps/cli` 的 skill 锁**：探测那一支改用共享实现；machineId / bootId / pid namespace 三道闸和「只有 dead 才动锁」不变。共享探测保留 `alive` / `dead` / `unknown` 三档（`probePid`），因为 skill 锁的提示语要区分「有活人在跑」和「证明不了」；`pidIsAlive` 是它的布尔读法。
- **导出**：`pidIsAlive` 仍从 `@anysearch-cli/store` 包根导出，改由 `process-liveness` 直接导出；store 新增 `./process-liveness` 子路径，kernel 和 hook 面拿得到它，又不会因此拉进 `better-sqlite3`。

### Known limits

- **同主机上探测说不清的锁按心跳老化**：探测持续失败时，等待者不再永久按「活着」处理，而是等 10 分钟 stale 窗口过后按心跳回收（#576）。pid 被复用时读成活着，仍是同一种取舍，没有变。
- **eval ledger 的 5 分钟窗口本票没动**：探测说活着时，锁仍会按年龄回收；这条既有规则随后由 #577 改成判活优先——探活为活就不再按年龄回收。

## Unreleased — #537: 凭据文件坏了，`ans auth` 不再把存过的 key 说成没配，并给出一条修复路径

一句话说清：**凭据文件是全有或全无地读的——只要有一条记录读不懂，整份文件判成不可信，交回一个空列表。于是 `ans auth` 把文件里明明还躺着的 key 报成 `not set`、退出码 0，脚本完全发现不了；`auth set` 先让用户输 key、再联网验，验完才在写文件那一步说文件坏了，key 被上游拒时用户会以为 key 本身有问题；`auth remove` 同样被拒；没有任何修复路径，唯一出路是删掉整份文件，连带丢掉另外几家的 key。现在坏文件单独一档 `[BROKEN]`、`ans auth` 和 `ans llm` 一起退 1，`set` / `remove` 在读文件那一步就停，新增 `ans auth repair` 只丢读不了的条目。**

### Changed

- **坏文件单独一档 `[BROKEN]`**：`statusLines` 以前只看 `file.bindings`，文件坏掉时拿到空列表就填 `not set`。现在文件有 `error` 时，没有 env key 的 provider 一律报 `[BROKEN]` + `unknown - the credential file could not be read`；靠环境变量拿到 key 的行保持 `[SET]`，因为那个事实不依赖文件。mark 列从 7 格放宽到 8 格，`[SET]` / `[EMPTY]` / `[BROKEN]` 对齐。
- **退出码跟上**：`ans auth`、`ans auth list`、`ans llm`、`ans llm check` 在坏文件时退 1，健康或文件不存在仍退 0，用法错误仍退 2。`ans doctor` 对同一份文件早就退 1，`set` / `remove` 也退 1；改动前 `ans auth status` 退 0 是唯一的例外。
- **`ans auth set` 在读文件那一步就失败**：读文件挪到提示输入之前，坏文件时既不问 key 也不联网验，报错点名文件，`--no-verify` 与否都一样。原来模型 provider 不联网验，所以那条误导只发生在 exa / tavily / anysearch 三家身上。
- **`ans auth remove` 同样先读文件**，坏文件时报一次修法就停。
- **新增 `ans auth repair`**（`repairUserCredentials`）：在写锁里重读**原始字节**，保留过得了 `parseBinding` 的条目、丢掉过不了的，然后走 `writeProtectedFile` 写回。不能拿 `readUserCredentials` 已经筛空的 `bindings` 回写——那正是读路径一直拒绝的擦除。健康的文件是 no-op，一个字节都不动；不是 JSON 或没有 `bindings` 列表时不动文件，只说「删了重存」。
- **修法只在 store 那一句里出现**：`FIX_OR_REPLACE` / `KEEP_KEYS` 一处拼出，读路径和两个写入口都用它。`ans chat` 和搜索路径的 warning 只往 stderr 说这一句，那里看不到 auth 的帮助，不点名的话用户唯一看得见的动作就是删掉整份文件。
- **同一句修法不再打两遍**：`brokenFileHint` / `faultAdvice` 和 doctor 的 `BROKEN_FILE_ADVICE` 表都删了（`messages.ts` 只剩 `ans auth` 一个调用方，一并并进 `auth.ts`）。store 的 `error` 本来就以修法收尾，命令行再补一行只是换种字体把同一件事说第二遍，还给两种口径（`then retry` 还是 `store the key again`）。现在 `ans auth` / `auth list` / `set` 的早退 / `ans llm` / `ans doctor` 都只打 store 那一句；「文件没动」由命令说一次（`Nothing was changed.`）。
- **写拒绝的尾巴改成说原因**：`the key was not written - rewriting the file would drop the other keys` 与它自己前半句的 `ans auth repair` 打架——repair 干的就是重写。现在说的是这次写会怎么处理这份文件（`writing it now would replace the file with only the records it could read`），四种故障来源都成立；结果由 `published` 字段和 CLI 的 `Nothing was changed.` 说。
- **`auth list` 打印的值都过清洗**：`showProvider` 改名导出成 `providerLabel`，`describeBinding` 用它；`displayEndpoint` 也补上同一层（去控制字符、超过 200 字符截断）。这两处以前把文件里的 `provider` / `endpoint` 原样打到终端。
- **只读挂载的修法改对**：`EROFS` 原来给的是 `fix its permissions`——只读挂载上改权限没用，改成 `move the file to a writable disk`。
- **`ans llm` 坏文件时不再说 `NO KEY`**：列表和 `ans llm check` 都按 `credentialFile.error` 报 `BROKEN (the credential file could not be read)`（一处 `brokenLabel(file)`，两处排版共用；`invalid-record` 那档说「有一条记录读不了」，不跟「整份读不出来」混成一句。修法只留在上面那行 `Credentials file: BROKEN` 里，逐 provider 再说一遍就是每家一条）——`bindings` 是空的，但 key 可能就在文件里读不出来，这正是 #537 从 `ans auth` 里拿掉的那句谎话。
- **`ans --help` 用 store 的常量拼**：`STORE_KEY_COMMAND` / `REPAIR_COMMAND`，措辞收进「只丢读不了的记录」这一档，不再说 `repair a broken file`。
- **MCP 侧的分类也带上 repair**：`classifyCredentialFault` 认 `parseBinding` 报的那四条记录细节，坏条目直接引用 kernel 的 `invalid-record` 提示句，不再退成 `fix or remove it, then retry`。认法本身也在 store：`RECORD_PROBLEM_DETAILS` 收在内部，`parseBinding` 的消息和 `isRecordProblemMessage` 都用它，kernel 只调后者（不是拿它们拼正则，措辞里出现括号或点也不会变形），kernel 只问这个谓词，store 的测试再钉一遍每条细节确实是 `parseBinding` 会说出来的。只认 `entry N` 不够：路径里的 `/config/entry 2/credentials.json` 也长这样，而那条路径上的超时或写锁都不是 repair 能修的；反过来说，匹配也不能限定 label 的形状——`acme (work)` 这种带括号的 provider 同样要认出来。同一批措辞不再在下面那条通用分支里重复一遍。
- **`could not read it` 和 `missing the "bindings" list` 两种故障也带上修法**，以前只有 JSON 解析失败和坏条目带。
- **修复的承诺只在能修的那一档**：`CredentialFileFaultKind` 多了一档 `invalid-record`（文件能读、某条记录读不了），只有这一档的报错点名 `ans auth repair`；`not-json` 和「缺 `bindings` 列表」这种解析类故障没有东西可留，`unreadable` 档 repair 读的是同一个文件、也帮不上，都不提。措辞由 store 导出（`FIX_OR_REPLACE` / `KEEP_KEYS`），kernel 的提示表直接引用，不再各写一份。
- **写进用户文件的那段说明也用命令常量拼**：`CREDENTIALS_NOTE` 以前硬写 `ans auth set` / `ans auth remove <provider>`，命令改名后用户打开自己的凭据文件就会看到一个不存在的命令。命令常量先挪到它前面声明（否则模块初始化时踩 TDZ），说明改成用 `STORE_KEY_COMMAND` / `REMOVE_KEY_COMMAND` 拼，测试钉住两个命令都在里面。
- **点名某个 provider 的命令也从同一个常量拼**：`ans llm` 的「store one once with: ans auth set openai」、store 的 endpoint 冲突告警、kernel 的 `permanent-auth` 提示都自己拼命令名。新增 `storeKeyCommand(provider, endpoint?)`（从 `STORE_KEY_COMMAND` 换掉占位符，替换用函数形式，provider 里的 `$&` 不会被展开），几处都走它。endpoint 冲突那条告警还带上 `--endpoint <生效的地址>`（带 shell 元字符时用双引号包住，转义按平台走：POSIX 用反斜杠，Windows 用 PowerShell 的反引号；地址能不能打印直接看它本身（`isPrintableEndpoint` 和 `displayEndpoint` 共用一次解析：`shownEndpoint` 同时给出展示形态和「是否被脱敏过」，所以以后加一条脱敏规则不会漏掉判定），不能打就说出完整值在哪儿（`--llm.base-url` / `ANS_LLM_BASE_URL` / 项目或用户 config），给出的命令里 `--endpoint` 是个必须替换的占位符——半截地址直接粘回去会存成一个谁都不认的绑定；命令里 provider 和 endpoint 都过 shell 引号，配置里带 `;` 的 provider 拼不出第二条命令；回到默认 endpoint 时干脆不带 `--endpoint`）：绑定是 (provider, endpoint)，不带这个参数照抄下去，key 还是落到默认 endpoint，下次照样报同一句。
- **读文件时剥掉 UTF-8 BOM**：记事本和 PowerShell 重定向都会写 BOM，`JSON.parse` 直接拒绝，用户在编辑器里看着正常的文件被判成 `not valid JSON`，而且报错没有行列号。

### Known limits

- **修复路径只修「结构里某条坏了」这一类**：不是 JSON 的文件没有任何能读的条目，`repair` 拒绝动它并让用户删掉重存；把原文件备份到旁边不做——旁路备份得自己再走一遍访问保护，多一份没人管的密钥副本，不划算。
- **`parseBinding` 的错误句带的是文件里 `provider` 的原值**：`providerLabel` 去掉控制字符、超过 40 字符截断，`auth list` 的绑定行走同一个函数，但它仍然是文件里的字面值。kernel 那条 stderr 另有 `redactSecrets`，`ans auth` / `auth list` / `ans llm` / doctor 只靠这一层。
- **修复回写只重建 `note` + `bindings`**：手改进文件的其他顶层字段会在修复时消失（写路径从来如此），输出只说保留了几条、丢了几条。
- **修复时写失败可能让文件消失**：`writeProtectedFile` 在 rename 之后核对失败会把文件删掉（fail closed，store 原有行为）。新建的 repair 把这条路暴露给了「本来只想保住 key」的人，所以在那个出口上它不再说「什么都没变」，而是看文件还在不在：还在就说原样没动，没了就直说重存。
- **`ans chat` 没跟着改**：坏文件时它仍旧只 warn 一句 `[config] … continuing without the user credential file` 然后照常跑（env 里的 key 还能用），退出码 0。它不是只读状态命令，凭据文件坏了不该让整场会话起不来。
- **机器可读面没动**：`credentialSources` 在坏文件时仍是三家 `none`，和「从没配过」分不开。那是 #533。

## Unreleased — #538: `ans_chat` 的凭据文件故障进正文和 `structuredContent`

一句话说清：**以前 `~/.ans/credentials.json` 坏了，`ans_chat` 的返回里一个字都不提，唯一的报告走 stderr（外加一个宿主读不到的下标计数）；更糟的是别的来源一供上 key，解析器根本不去读文件，坏文件彻底静默，没配模型时那句修法也埋进日志。现在模型配置解析会带出 `CredentialFileFault` 的分类，`ans_chat` 用 kernel 的 `CredentialFileNotice` 在正文里说同一句话，`structuredContent` 顶层放同一条 `{kind, errno?, notice}` 记录——和 `search_web` / `research_web` / `ans search --json` 共用一张表、一套分类。**

### Changed

- **`ResolvedLlmConfig.credentialFileFault`**（`packages/store/src/config-llm.ts`）：凭据文件现在每次都解析，不再是「找不到 key 才读」。别的来源供了 key 也照样带出分类——用上的是那把 env key，坏文件并不会因此变成好的。
- **`ans_chat` 两条出口都带**：正文里是 `CREDENTIAL_FILE_HINTS` 生成的那句 `notice`（成功的回答放最前，错误的回答排在原因后面，`ans_chat error: ` 那个前缀不动）；有 `structuredContent` 的结果里同一条 `credentialFileFault` 放在顶层——`ans_chat` 没有 `credentialSources` 可挂，键名和取值跟搜索三个面一致。不带路径、不带解析原文、不带文件里的值。
- **两个静默变体的裁决**：别的来源有 key → 两半都报（成功调用时反而没人会去查）。完全没配模型 → 正文报（修法就在同一段文字里），`structuredContent` 仍然不出现——这是 #204 的「裸错误」规则，`failure-semantics.test.ts` 已钉住。没有告警时返回形状一个字节都不变。
- **文案不另写**：句子从 kernel 的 `credentialFileNotice` 来，store 只管写事实。
- **顺手收掉两处泄漏**：smol-toml 的解析错误会把出错那一行原样拼进 message（实测能带出 `api_key = "sk-…"`），读警告和 `ans llm set` 的写拒绝都只留诊断首行；`ans-chat.tool.ts` 写 stderr 的配置告警、预算降级行、consolidate 计量告警和 LLM 初始化失败都过 `redactSecrets`，和检索侧 `composition.ts` 一样。

### Docs

- `docs/mcp-server.md`：`ans_chat` 的结果形状补 `credentialFileFault`、为什么放顶层、两个变体的取舍和「没故障就缺席」。
- `GLOSSARY.md`：用户凭据文件那条补一句 `ans_chat` 的落点，别让读者去 `credentialSources` 里找它。

### Known limits

- 记录只形容「文件能不能用」，说不了「你本来存了几个 key」。
- 提示句沿用 #533 的「重启这个 MCP 服务」：`ans_chat` 的解析器每次调用都重读文件，但同一台服务器上的搜索引擎仍是启动时的快照，重启是最稳的一句。

## Unreleased — #554: 写 `config.toml` 前清掉超龄临时文件

一句话说清：**进程在「临时文件写完」和 rename 之间被杀，`.config.toml.<pid>.<hex>.tmp` 会永远留在 `~/.ans`。现在每次写之前顺手扫一遍：只清「`.` + 目标文件名 + `.`」开头、`.tmp` 结尾、超过一小时的，扫不动也照常写。**

### Changed

- **写前清扫**（`packages/store/src/config-llm.ts` 的 `writeUserConfigFile`）：按解析后的真实目标取目录和文件名——软链跟到它指向的文件，旧布局的 `~/.anysearch-cli/config.toml` 也走同一套。前缀 `.` + 文件名 + `.`、后缀 `.tmp`、mtime 超过一小时的才删；别的 `.tmp` 一律不碰，年轻于阈值的也不碰（那是另一个并发写正在用的）。临时名的前缀和后缀只写一处，写和清扫不会各改各的。
- **清扫函数搬出数据库模块**（`packages/store/src/stale-work-files.ts`）：`sweepStaleWorkFiles` 原来住在 `migration-backup.ts`，会把 better-sqlite3 拖进只做 TOML 和环境变量解析的 `config-llm`。现在它只依赖 `node:fs` / `node:path` 和 `process-liveness.ts` 的 pid 判活，两者都不碰数据库；旧的 `.copying` / `.adopting` 调用点改成传选项包，行为不变，包根导出也没变。
- **跨卷复制的 staging 目录也能清**：`.copying` 留下的是目录，`rmSync` 按调用方要求递归；目录按子树里最新一次写入判龄，正在复制的目录不会被另一个进程当垃圾删掉。`moveEntry` 和测试共用 `sweepCopyStaging`。
- **清理失败不影响写入**：目录读不了、单个文件删不掉都静默跳过。

### Known limits

- **`credentials.json` 的同类临时文件照旧没人清**：`.credentials.<pid>.<hex>.tmp` 是另一个写路径，这票按 out of scope 留着，另议。
- **阈值是一小时**：一个被杀进程留下的临时文件要等一小时后、下一次写配置时才清掉；不会立刻消失，但也不会无限攒。
- **pid 被复用时旧目录会多留一会儿**：`.copying` 的名字带着发起复制的 pid，清扫先看这个进程还在不在；pid 被别的进程复用时会误当成还活着，等它退出后再清。只会晚清，不会误删。

## Unreleased — #539: `config.toml` 改成原子写，写一半不再留下半截配置

一句话说清：**`ans llm set` 以前直接往 `~/.ans/config.toml` 里覆盖写，中途出事（盘满、进程被杀、断电）会留下半截文件，而读那边把解析不了的文件整份忽略，用户的自定义配置就这么没了。现在跟 `config.env`、`credentials.json` 一样：先写同目录的临时文件，再 rename 顶上去。失败时旧文件一个字节都不动。**

### Changed

- **写入走临时文件 + rename**（`packages/store/src/config-llm.ts` 的 `writeUserConfigFile`）：临时文件名带 pid 和随机后缀，放在目标文件自己的目录里——两个 `ans llm set` 同时跑不会把对方写了一半的文件发布出去，清理也不会删掉对方的临时文件；跨目录 rename 会 EXDEV，所以不能写死 `~/.ans`。
- **权限这次才真正生效**：`writeFileSync` 的 `mode` 只对新建文件生效，已经存在的 0644 一直是 0644，Windows 上 0600 从来没用。改成把 0600 设在临时文件上、由 rename 发布，POSIX 上每次写都是 0600。
- **失败文案说人话**：原来直接把 errno 原样打出来，改完会带临时文件路径。现在统一成「could not write <config.toml>: EPERM. This write did not touch the existing config; ...」，只说错误码，不带临时路径。
- **临时文件落盘后才 rename**：写完 fsync 一次，断电那一下才真的不会把「新名字 + 空内容」发布出去。只 rename 不 fsync 的话，「写一半不留半截」对进程被杀成立，对掉电不成立。
- **整份写完才算写完**：临时文件用 `writeFileSync(fd)` 写，它会把短写循环补到字节齐为止。裸 `writeSync` 在盘满时可能只写进去一部分、还不报错，接着 fsync + rename 就把截断的文件发布出去了——正是这票要消灭的那个形状。
- **加了一个写入 seam**（`configWriteSeam`）：写和 rename 两个调用都能注入，测试才能在「字节已经写进临时文件」之后制造失败。它单独放在 `config-llm-seam.ts`，不进包的公共导出——`index.ts` 是 `export *`，放在主模块里等于让任何调用方都能接管配置写盘。

### Known limits

- **Windows 上有一类持有者会让写入从成功变失败**：别的进程拿读写共享打开着 `config.toml`（编辑器、索引器、备份工具常见这个模式），就地写今天能过，rename 会 EPERM。`config.env` 和 `credentials.json` 早就接受了同一个代价；失败时旧文件保得住。
- **软链照旧穿透**：写之前 `lstat` 一次，`~/.ans/config.toml` 是软链就写到它指向的真实文件，链接本身留着。把配置软链进 dotfiles 仓库的人不会在升级后发现链接被换成普通文件。
- **解不开的软链直接拒绝写**：软链悬空、成环、或者目标没权限时，不再静默回落成「按普通路径写」，那样等于把链接顶掉。报错点名这个链接，让人去修。
- **进程被杀会留下临时文件**：在 rename 之前被杀，会留一个 `.config.toml.<pid>.<hex>.tmp`；没有任何代码读它，所以是惰性垃圾。这一条由 #554 收掉：每次写之前扫一遍超龄的同类临时文件。
- **读侧一个字没动**：坏文件仍然只 warn 一句就整份忽略。截断正好停在合法 TOML 边界时零告警、`ans doctor` 报 0 失败，那是 #546。
## Unreleased — #515: 全取消的 MCP 结果带 `interrupted`

一句话说清：**零结果、有臂被掐断时，`search_web` 和 `research_web` 现在都带 `structuredContent.interrupted: true`；以前只有调用方自己取消才带，引擎截止把臂掐光时宿主会把一次空结果当成干净完成。**

### Changed

- **`search_web`**：`outcome === "cancelled"` 时带 `interrupted: true`，不再只认调用方 abort。
- **`research_web`**：整个调用判成 `cancelled` 时也带。

## Unreleased — #534: `--live` 不探没配 key 的免费额度，裁决写进代码现场

一句话说清：**没配 key 的信息源，`ans doctor --live` 一直是不探、直接报「未配置」，但帮助文本写成「只打三家信息源的免费面」，那一行的说明也只写「用免费额度跑」，读起来像已经验过。这张票把裁决钉下来——不探——并让「没验」三个字出现在输出和帮助里。**

### Changed

- **doctor 那行的 detail 补一句「免费额度这条路没验」**：`describeUnconfiguredSource` 只给 doctor 用，`ans search` 失败行读的 `describeCredentialSource` 一个字没动。「为什么验、验到什么」留在帮助和 README 里说，行里只留这半句。
- **`ans doctor` 的帮助与头注释写明范围**：只打有 key 的那几家信息源的免费面，没配 key 的源跳过不探。
- **两个 README 的 `--live` 那一行跟上**：不再说「每家搜索源」，并在下面补一句「没配 key 的信息源不探，doctor 不验免费额度这条路」，指到 `runDoctor` 里跳过没配 key 那段旁边的 `Design:` 注释和 `probes.ts` 的 `PROBES`。
- **跳过分支补 `Design:` 注释**：`ProbeAuth` 的三种值各说各的——`ok` / `rejected` 判这把 key，`unverified` 说的是压根没验成。没 key 时探针只会误报：报通过、报额度用尽、报入口对不上。免费额度里只有 exa 那半是按 IP 算的（出处 `providers/exa/README.md`），共享出口上别人用光，本机看起来就是坏了。

### Known limits

- 没配 key 的机器跑 `--live` 仍然没有任何联网证据：DNS、代理、TLS 都没验。要验免费额度这条路能不能用，跑一次 `ans search`。出口连通性检查是另一件事，本票不做。
- 有 key 的三条探针、`ProbeAuth` 的三种值、四种诊断状态、退出码都没动。

## Unreleased — #533: 凭据文件坏了，机器和人都看得见

一句话说清：**以前用户凭据文件读不出来时，程序当作「没配过 key」，三个搜索臂都记 `none`，和从没配过 key 一模一样；唯一的提示走 stderr，只读工具返回的宿主一个字都看不到。现在引擎那条记录里多一个 `credentialFileFault`（分类 + 一句人话），`ans search --json`、`search_web`、`research_web` 的正文和 `structuredContent` 都带它；`Providers failed` 那行也不再在文件坏了的时候说「没配 key」。**

### Changed

- **`CredentialFileContents` 多一个 `fault`**：`readUserCredentials` 的四个失败出口一起写下句子和分类（`unreadable` / `not-json` / `invalid-structure`，读失败带闭合的 errno）；`error` 的措辞原样不动，`ans auth` / `ans doctor` / `ans llm` 照旧读它。
- **`ResolvedSearchCredentials.credentialFileFault`**：不管调用方有没有自己解析过文件都带出来——`ans chat` 那条路故意压掉 warning，引擎仍然要说文件不能用。
- **`CredentialSources` 的 resolved 分支多一个可选 `credentialFileFault`**：分类（`unreadable` / `not-json` / `invalid-structure`，以及接缝报来不认识的分类时归到 `unknown`）加一句由 `CREDENTIAL_FILE_HINTS` 生成的 `notice`，不含路径、不含原始错误句；不在闭合集合里的 errno 直接丢掉，不往外转发。文件健康、文件不存在、或这个接缝根本没读过文件时，这个键不出现。
- **两个 MCP 工具的正文也带 `credentialSources`**：宿主是劈开的，有的只读正文（Cursor、dsh 桥），有的只读 `structuredContent`（Claude Code），只放一半等于另一半人看不见。
- **`Providers failed` 行的来源标注**：文件坏了时写「凭据文件坏了」，再说这一臂「用免费额度跑」，不再说「没配 key」；有环境变量的那一臂照旧写「key 来自环境变量」。
- **提示句改成「重启」**：引擎只在启动时读一次凭据文件，旧的「修好后重试」在 MCP 里不成立。

### Docs

- `docs/mcp-server.md`：凭据那段改成两半都送，并补 `credentialFileFault` 的形状、缺席的含义和快照语义。
- `GLOSSARY.md`：用户凭据文件那条补一句——文件坏了是「坏了」，不是「没配」，别把各臂的 `none` 读成从没配过 key。

### Known limits

- 这个字段只形容「文件能不能用」，说不了「你本来存了几个 key」：解析失败时 `bindings` 已经是空数组。
- 长跑的 MCP 进程在用户修好文件之后仍会报旧结论，直到重启。

## Unreleased — #514: 零结果分成五档，CLI 和两个 MCP 工具读同一个结论

一句话说清：**以前「零结果」只有一个说法，全臂失败（上游挂了）和域内被滤空（策略拒答）在退出码和输出里分不开。现在引擎在装配信封前算一次 outcome，五个值（answer / failed / cancelled / abstain / empty）写进 `metadata.outcome` 和审计 span，CLI 的 `--json` 与退出码、`search_web` / `research_web` 的 `structuredContent` 都读这一个值。**

### Changed

- **`metadata.outcome` 成为必填字段**（`packages/retriever/src/contract.ts`）：五个值的判据只有一份，在 `packages/retriever/src/outcome.ts`。
- **CLI**：`--json` 每次搜索都带 `outcome`；退出码按同一个值给——`answer` / `abstain` 为 0（带 `--fail-on-abstain` 时 abstain 为 3），`failed` / `cancelled` / `empty` 为 1。
- **MCP**：`search_web` 只有 `failed` 走错误通道，其余四个值都是成功并带 `outcome`；`research_web` 报最后一轮判定，前几轮已经有结果时报 `answer`。
- **审计**：span 写 `anysearch.outcome`，并补 `anysearch.providers.failed_count` / `anysearch.providers.cancelled_count`。

### Known limits

- `research_web` 的 `outcome` 只形容最后一轮，不是跨轮并集；调用方在跑完一轮前中断时是 `null`。

## Unreleased — #494: 错误类不再从正文里读，改由适配器在错误对象上声明

一句话说清：**`provider-error-class:` 以前写在错误串里、由分类器解析，而上游回复正文也拼在同一根串上，于是上游写一句标记就能选中类——探针那条路上 402「额度用尽」会被洗成「未检查 上游抽风」，`ans doctor --live` 的退出码从 1 变成 0。现在这个信道分开：适配器把类挂在错误对象的 `providerErrorClass` 上，分类器接一个可选参数，文本只给没有声明的适配器做兜底。**

### Changed

- **`classifyProviderError` 多一个可选的第二个参数**：传了就直接用它，不再去文本里找标记。没传的调用点（探针、exa-js、tavily 这些拿不到「已知类」的）照旧按词和 HTTP 形状判，行为不变。
- **anysearch 把类声明在错误对象上**：`isError` 回复、以及「200 但不是结果信封」这两条路，类由适配器定完挂上去，engine 捕获时读出来传给分类器，不再回头解析消息。
- **`providerErrorMarker` 只剩显示用途，`stripErrorClassMarkers` 删掉**：标记既然没人解析，洗它也就没有意义，而且它零调用方。
- **声明的类走 Symbol 键**：适配器写的那个字段不是普通字符串属性，SDK 把解析出来的上游 JSON 摊到 error 对象上也带不进一个 —— 否则这个新信道又能被上游数据选中。分类器还把 `"unknown"` 当成「没定下来」，照样退回按词判。
- **新增回归**：探针 402 正文带伪造标记仍判 `quota-exhausted`，`ans doctor --live` 仍判 `failed`；engine 侧伪造标记不生效，适配器声明的类压过正文。

### Known limits

- **正文里的词照旧参与判定**：没有声明类的路径（探针的其余 4xx、exa-js / tavily 的 SDK 报错、anysearch 的传输层）只能靠词匹配，一条 403 正文写着 `invalid_api_key` 本来就该判 auth。这次关掉的是「标记通道」，不是「正文不参与分类」。

## Unreleased — #503: Exa 的免费额度写进文档，四个读者面改口

一句话说清：**代码早就能在没配 key 时用 Exa 的免费额度搜（#500），但四个读者面还在说「Exa 必须有 key」：`providers/exa/README.md` 五栏里没这条路，`docs/mcp-server.md` 说 AnySearch 是唯一的 MCP 上游、说不打算迁 MCP、说 exa 没 key 会拒，两个 README 和 CHANGELOG 跟着重复。现在四处都按现状说话，并补了一段带时间的没配 key 真跑记录。**

### Docs

- **`providers/exa/README.md`**：仍是七栏，端点、认证、协议版本、回复形状、已知异常五栏都补上免费额度那条路——端点写死 `https://mcp.exa.ai/mcp`、一个凭据都不发；协议是一次 `tools/call web_search_exa`、不握手、`Accept` 要带 SSE（少了 406）；回复是 `Title` / `URL` / `Published` / `Author` / `Highlights` 的文本块，`N/A` 算没有、没 `URL` 的记录丢掉；限速不单开一栏，按票的要求归进「已知异常」。`new Exa()` 那句旧话改成 `new Exa(apiKey)` 加工厂 `createExaProvider`，并写明「没有环境变量开关」这半句仍然成立。「探针」一栏补上那条在线测试，「最近一次真跑」补一段没配 key 的记录。
- **`docs/mcp-server.md`**：上游传输矩阵的 exa 行改成「有 key 走 REST / 没 key 走 Exa 自己的 MCP 端点」，并标出 answer 和域名预筛只在 REST 臂；删掉「AnySearch 是这里唯一的 MCP 上游」和「不打算把 Exa / Tavily 迁到 MCP」两句，换成现状；`credentialSources` 那段里「exa 没 key 会拒」改成三家没 key 都用免费额度、构造失败现在只说明「配了 key 但用不了」；环境变量表里「Exa requires one」改成「不配就走免费额度」。顺手把 answer 能力和取消那两处跟着改准。
- **`docs/limitations.md`**：新增两条。一条说没配 key 的 exa 是窄臂——没有 `answer`、没有上游域名预筛、只有速度上限；另一条说 IPv6 或代理出口回的 403 会被报成 `permanent-auth`，那句「key 不对」对没配 key 的人不准，并记下为什么不为它新开错误类。
- **`README.md` / `README.zh-CN.md`**：`Exa needs a key` / `Exa 必须有 key` 换成免费额度的说法，别的字没动。
- **`packages/retriever/src/providers/exa-mcp.ts`**：头注释里「文档还没这一节」那句删掉，改成指向 README。

### 真跑

2026-11-24 01:41（Asia/Singapore），本机 Windows，Node 24.22.1。三把 key 都从环境里拿掉（`env -u EXA_API_KEY -u TAVILY_API_KEY -u ANYSEARCH_API_KEY`），`HOME` / `USERPROFILE` 指到空目录，凭据文件那条路也断了。源码直跑，没打包：

- `createExaProvider("")` 真打 `mcp.exa.ai`：3 条结果，`elapsedMs: 1737`，HTTP 200 + `text/event-stream`，第一帧就是 `Title: Overview · Cloudflare Workers docs` / `URL: https://developers.cloudflare.com/workers/` / `Published: N/A` / `Author: N/A`。
- `pnpm -C apps/cli dev search "cloudflare workers" --json`：退出码 0，`providersQueried` 是 `["tavily","exa","anysearch"]`，`credentialSources` 三家 `none`，`providerBuildErrors` 是 `{}`，10 条结果里有 exa。
- `pnpm -C apps/mcp dev` 起 MCP、调 `search_web`：`isError` 为 false，`structuredContent` 同一个形状，正文里有 `"source": "exa"` 的条目。
- `pnpm -C apps/cli dev doctor`：三行「信息源」都是「没配 key，用免费额度跑（有次数和速度上限）」，退出码 0。

### 边界

- 只改文档和一处注释。有 key 的 REST 臂、免费额度臂的代码、`credentialSources` 的字段和取值都没动。
- 上面那次真跑是源码直跑，没走打包后的安装包；打包链路由远端 CI 的 `install-smoke` 兜。
- 本票是 #498 的最后一张，总验收在这张做完了，没有剩下的实现票。

## Unreleased — #387: skill 规范检查进 CI，规则和 `ans skill` 共用一份

一句话说清：**agentskills.io 那套规范以前靠人肉对表，现在 `node scripts/check-skills.mjs` 一条命令查全仓的 `SKILL.md`，`check-build` 里也跑它；规则没有第二份，`ans skill install` / `ans skill validate` 走的就是它导入的那段代码。**

### Added

- **`scripts/check-skills.mjs`**：默认用 `git ls-files` 找出 Git 看得见的所有 `SKILL.md` 逐个查（已跟踪的，加上还没被忽略的新文件；构建产物和 `node_modules` 里的副本不算），也可以直接指定目录或文件。每条结果都带文件、字段和期望，比如 `[FAIL] …/SKILL.md: SKILL.md description must be 1–1024 characters, got 0`，不是只说「不合法」。有红的退出码 1；文件读不了算「没查成」，退出码 2，不混进「这个 skill 不合格」。
- **一个 `SKILL.md` 都找不到也报红**：宁可退出码 1 也不假装查过了——仓库本来就该带着这份 skill。
- **`check-build` 多了两步**：跑这个检查，再跑它自己的测试（大写名字、清空 `description`、正文到 500 行，三种改坏都会红）。

### Changed

- **`validateSkillFile` 查的从「frontmatter + name」变成整套要查的东西**：frontmatter 是 YAML mapping、`name` 合不合规之外，还要 `description` 1–1024 字、正文少于 500 行。规范里标 Must 的那几条照旧，另外两条是本仓库自己加的：正文 500 行、名字不能是 Windows 保留设备名；`license` / `compatibility` / `metadata` 这些可选字段不查。
- **新增 `validateSkillDirectory`**：在文件检查之外加上「`name` 必须等于所在目录名」，`ans skill validate` 和仓库检查都走它。安装仍然只查文件——clone 下来的仓库文件夹名不一定等于 skill 名，装进 `skills/synced/<name>` 之后这条规则自然成立。
- **装 skill 的门槛跟着变了**：`ans skill install` 以前收只写了 `name` 的 frontmatter，现在收不了——缺 `description`、正文到 500 行、名字不合规都会被挡下来。已经装好但不合规的，`ans skill validate` 会报红。
- **报错和通过的话都跟着改了**：`ans skill validate` 通过时打 `[OK] … SKILL.md name, description and body follow the spec`；`SKILL.md` 不存在时说「is missing」，不再说成「must be a regular file」；缺字段时说「has no name field / has no description」，不再把 YAML 空值（`name:`、`description:`）念成 `undefined` / `null` / `object`。

### Known limits

- **「说了什么时候用」只是提醒，不拦**：`description` 里认一批词（`when`、`的时候` / `什么时候用`、`何时`、`使用时` 和繁体的对应写法、日文 `とき`），没认到就在 install / `ans skill validate` / 仓库检查里打一句 `note`，退出码不变。这个词表必然挡漏不挡错：换个说法、用别的语言写，或者只是碰巧带这些词（「同时使用」），都可能被判成有或没有。之前把它当硬门试过，正常描述被误拒，所以改成提醒。
- **规则清单**：frontmatter 必须是 mapping；`name` 1–64 位、等于目录名、不是 Windows 保留设备名；`description` 1–1024 字；正文少于 500 行。规范里的 `license`、`compatibility`、`metadata`、`allowed-tools` 和引用文件不查。
- **正文行数不算前后空行**：frontmatter 后面那行空行、正文末尾的空行都不计入 500 行，数的是实际内容行。

## Unreleased — #506: 三条手工探针共用凭据解析，输出 `keySource`

一句话说清：**anysearch 的两条探针和 tavily 那条以前各读各的环境变量，key 只存在 `~/.ans/credentials.json` 的人跑探针会静默变成不带 key 的调用（#422）。现在三条都走 store 的 `resolveSearchCredentials`：环境变量优先、再读凭据文件，输出用 `keySource: env | user | none` 说来源，key 只在文件里时也带 `Authorization`，key 和 endpoint 的值一个都不打印。**

### Added

- **`providers/probe-credentials.mjs`**：三条探针共用的那一份。里面是 loader 钩子（store 源码写 `./ans-paths.js`、retriever 源码不写扩展名，plain `node` 两个都不认）、一次 store import、`keySource` 的映射。`.mjs` 和 `.ts` 探针都 import 它，`node <文件>` 直接跑的前提没变。
- **`packages/retriever/test/provider-probe-credentials.test.ts`**：把三条脚本当子进程跑，本地桩记请求上的 `Authorization`，逐条覆盖 env / 凭据文件 / 没 key / `--nokey` / 文件坏 / 凭据文件里塞 endpoint。不需要活 key，也不打真上游。
- **`credentialWarning` 字段**：凭据文件读坏或解析坏时，三份输出（两条 anysearch 的 JSON、tavily 的台账 + stderr）都带上它。store 那句只说路径和错误，不含密钥；不报出来就会被读成「没配 key」。
- **tavily 探针的 `PROBE_TAVILY_ENDPOINT`**：probe-only 的 endpoint 覆盖，默认还是 `https://api.tavily.com`，值不打印。凭据接线只能用本地桩证，不能让测试打真上游。

### Changed

- **凭据解析统一**：三条探针都调 `resolveSearchCredentials`，不再各写一份「读 env」。anysearch 的 `ANYSEARCH_API_KEY`、tavily 的 `TAVILY_API_KEY` 仍然是环境变量优先，其次才是凭据文件里的同名 binding。
- **`keyPresent` / `key: "set" | "unset"` 换成 `keySource`**：`env | user | none`。`user` 就是 `~/.ans/credentials.json`，`none` 说的是这一跑没发 key——两处都没有，或者传了 `--nokey`（所以 env 里有 key 时 `--nokey` 也报 none；`keySource` 说的是这一跑用哪把，不是机器上配了什么）。三份 probe schema 跟着升到 `@2`（`anysearch/mcp-raw-probe@2`、`anysearch/provider-probe@2`、`anysearch/tavily-domain-probe@2`），README 的期望输出同步改。
- **provider 探针把 key 显式传进适配器**：没有 key 传空串，不再留 `undefined` 让 `AnySearchProvider` 回读 `process.env`——那样探针的解析和适配器的兜底会再次分叉。
- **脱敏覆盖解析出来的 key**：以前只遮 `process.env.ANYSEARCH_API_KEY`；key 只在凭据文件里时没有任何值可遮。现在遮的是「这一跑真用的那个值」，raw 探针和 provider 探针共用同一个口径。
- **`--nokey` 仍然显式压掉 key**：整段跳过解析，不发 `Authorization`，env 和文件里都有 key 也一样。退出码语义没动（anysearch 0/3/2、tavily 0/1/2；tavily 没 key 仍然退 2 表示「这一跑没有结论」）。

### Docs

- **`providers/anysearch/README.md`**：认证段改成「env 优先、再凭据文件」，输出字段改 `keySource`，补 `credentialWarning` 和 `--nokey`；`registerHooks` 那段改指 `providers/probe-credentials.mjs`。
- **`providers/tavily/README.md`**：`/usage` 现在由 `ans doctor --live` 和 `ans auth set` 使用（默认 doctor 仍然离线）；凭据来源、台账的 `keySource`/`credentialWarning`、`PROBE_TAVILY_ENDPOINT` 都补上，删掉「现在没人打」那两句过时的话。
- **`providers/exa/README.md`**：写明「没有手工探针是有意的」，并区分 `doctor --live` 的免费面检查和原文/适配器归因面。

### Known limits

- **`providers/` 仍然不在 `pnpm -r check` 里**：三条探针的改动靠新测试（子进程跑真脚本）和手跑兜着，类型检查碰不到它们。
- **新测试全打本地桩**：真上游的回包形状仍由 `provider-probes.test.ts` 的夹具和 `docs/research/real-baseline-2026-11-22.md` 记着，这次不重新实测。
- **anysearch 的 endpoint 规则没变**：仍然只认 `ANYSEARCH_ENDPOINT`，凭据文件里存了 endpoint 也不起作用（新测试钉了这一点）。
- **`credentials.ts` 单独改动时，retriever 那条车道选不到新测试**：测试住在 retriever，读的却是 store 的源码；retriever 不依赖 store（反向加依赖会成环），所以按包选车道的 CI 和 pre-push 不会为一次 store 改动跑它。改 `providers/` 属于无主路径，会跑全部车道；凭据解析本身的契约仍由 store 自己的测试盯着。
- **带 `/v1/search` 尾巴的 endpoint 会经适配器打一条 stderr**：`normalizeEndpoint` 的改写警告里带改写后的地址（含 host），探针拦不到——适配器的行为不在本票范围内。其余情况下探针输出里不出现 key 或 endpoint 的值。
## Unreleased — #478: 引擎收工改成请求级总上限，第二参数删掉

一句话说清：**一次搜索从臂发出去起最多等 4000ms，到点还没回来的臂一律 abort 并记进 `providersCancelled`；全部臂提前回来就立刻收工，不再等满。`search()` 只剩一个参数，`EngineConfig` 整个删掉——`gate` 挪进构造函数 opts，`budget` / `graceWindowMs` / `deepMode` 一起没了。**

### Changed

- **收工口径**：`packages/kernel/src/engine.ts` 的 `search(q)` 和 `RetrieverPort` 对齐。计时从扇出那一刻算起，默认 4000ms（`requestTimeoutMs` 只开给测试注入口）。结果不足 `maxResults` 条时也一样到点收工，一条永不返回的臂拖不住请求。
- **取消的分类不再看微任务时序**：调用方 abort 和总上限 abort 都先在取消集合里排队标记、再 abort。已经落地的臂其结算 handler 排在前面，结果保留；只在 abort 里才 resolve/reject 的臂排在后面，留在 cancelled；同一 tick 的调用方 abort 也不会吞掉已经拿到的结果。非 async、abort 时 reject 的 adapter 同样归 `providersCancelled`。
- **`gate` 挪到构造函数 opts**：以前挂在没人能传的第二个参数上，永远吃 `DEFAULT_GATE`；现在构造时传 `{ gate }` 就真的生效。
- **工具描述说实话**：`packages/kernel/src/tool-schemas.ts` 和 `pi-runtime.ts` 共用一段 `SEARCH_MODE_DESCRIPTION`；`deep` 从 `more sources` 改成「Exa/Tavily 向上游搜得更深、更慢更贵，不增加源数，其他源忽略」，`answer` 也点名 Exa/Tavily、标明 unverified。
- **非 async adapter 同步抛错不再逃出扇出**：调用各家 `search()` 的地方包了一层，同步抛转成 rejection；扇出构造本身抛错时先 abort 已启动的臂，再按「构造失败整单不计费」释放预扣，`finally` 照样清计时器和调用方监听。
- **`scripts/ship-gate.mjs` 的 `stepDocClaims`** 跟着改：先剔注释行再断言 4000ms、总上限参与 `Promise.race`、abort 循环、两个结算 handler 的取消判断，以及 `docs/limitations.md` 的「4s 从扇出起算」。
- **`docs/limitations.md`** 的 Tavily 段按新语义重写：总上限能让引擎不再等，但停不掉一个不认 `AbortSignal` 的上游调用。

### Removed

- **`EngineConfig`**，以及它的 `budget`（`search()` 从没读过）、`graceWindowMs`、`deepMode`（产品里没人传）。`Query` 上那个同样没人读、没人传的 `budget` 字段和 `Budget` 类型也一起删了。「等齐所有源」这条路不再保留，也没有用户开关。

### Tests

- `packages/kernel/test/engine.test.ts` 的旧宽限块换成九条：全部臂提前回来时不等满、超时臂进 cancelled 不进 failed、非 async abort-reject 同样算 cancelled、不足条数时永不返回的臂被总上限收掉、非 async 同步抛错不逃出扇出、abort 后才 resolve 的臂不算「答过」、同一 tick 的 abort 不吞掉已落地的结果、扇出构造抛错时已起的臂被 abort 且预扣释放、构造函数里的 `gate` 真的生效。

### 边界

- 不动 provider 适配器；Tavily 不转发 `AbortSignal`（#32）仍是上游限制。
- `providersCancelled` 的 CLI / MCP 出口由 #475 单独落地；本票只保证引擎分类正确。

## Unreleased — #504: 信息源能力和免费面事实收成一张表（provider-facts）

一句话说清：**三个适配器各写一份的 `modes`、`domainFilterSupported`、`verticalDomainSupported`，加上免费面探针里的默认 endpoint、`undetectable`、AnySearch 的 MCP 协议版本，现在都从 `packages/retriever/src/providers/provider-facts.ts` 的一张表读。行为一点没变；以后改一家信息源的代码只改一格——少填一家、少填一个必填字段、把某一行的 id 写成别家的，类型检查都直接红。文档仍然手写，见下面的边界。**

### Changed

- **新增 `provider-facts`**（retriever 包，`./providers` 公开面导出）：按 provider id 键控。字段只有代码真的会读的那几个：`id`、`modes`、两个能力位、`freeProbe.endpoint`、`freeProbe.undetectable`、`mcpProtocolVersion`（只有 anysearch 有）。`id` 必须和键一致，写错就红。
- **三个适配器改成读表**：exa / tavily / anysearch 的 `id`、`modes`、两个能力位不再各写一份。exa 和 tavily 以前没声明 `verticalDomainSupported`，现在显式写 `false`——引擎读的是真假值，`undefined` 和 `false` 一样走降级，所以行为没变。
- **免费面探针读表**：`probeTavily` / `probeExa` / `probeAnySearch` 的默认 endpoint、`undetectable`、AnySearch 协议版本从表里取，模块内那几个同名常量删掉。`isProbeProviderId` 以表键为准；`probeProviderAuth` 仍是一家一个函数，表里加一家而 `PROBES` 少一个就编译失败。
- **`providers/anysearch/README.md` 的两处指路跟着改**：端点和协议版本都指向 `provider-facts.ts` 里的那一格；provider 探针的 `--default-endpoint` 改成从表里取地址，取不到就退出 2，不静默退回 env。

### Removed

- **`ANYSEARCH_ENDPOINT` 和 `MCP_PROTOCOL_VERSION` 两个符号**：默认地址和协议版本搬进 `PROVIDER_FACTS.anysearch`（`freeProbe.endpoint` / `mcpProtocolVersion`）。环境变量 `ANYSEARCH_ENDPOINT` 的名字和语义没动。

### Known limits

- **文档还是手写、还是第二份**：`docs/mcp-server.md` 的「## Upstream provider transport matrix」和三份 `providers/<id>/README.md` 照旧把同一批事实写一遍；改表只保证代码改一处，这几份文档要人跟着改（#419 定的分工，没有生成器，也没有文档一致性测试）。
- **raw 探针和 tavily 那条手工域过滤探针各自留字面量**：`probe-anysearch-mcp-raw.ts` 的 endpoint 与协议版本故意不 import 被它检查的代码；`providers/tavily/probe-tavily-domains.mjs` 也写死了 `https://api.tavily.com`。
- **`providers/` 不在 `pnpm -r check` 里**：provider 探针的改动只做了模块加载冒烟（plain `node` 下事实表和适配器的取值对得上），没跑真调用。

## Unreleased — #505: 宿主模板检查：坏形状、非整数 timeout、指错适配器都会红

一句话说清：**四份 `configs/*/hooks.json` 以前各测各的，没人横向比对；codebuddy 模板的命令和 `ans host connect` 写出来的已经不是同一条。现在一条测试读四份模板：timeout 必须是正整数、命令必须是本宿主自己的 bin、每条 hook 必须和 `hosts.ts` 的 `HOSTS` 候选逐字对上。生成物漂移改成和 `HEAD` 比，根目录 `pnpm test` 先跑 `gen:configs` 也洗不绿了。**

### Added

- **`apps/plugin/test/host-templates.test.ts`**：四份模板一起查。timeout 是正整数；命令是本宿主的适配器/bin（claude → `ans-hook-claude`，codebuddy → `ans-hook-codebuddy`，codex → `ans-hook-codex`，antigravity → `ans-hook-antigravity <Event>`，claude 和 codex 的 SessionStart 走 `ans-hook-session-start --envelope`）；每条 hook 和 `HOSTS` 候选一致。比较前把 JSON 设置模板、Codex 的 TOML 候选、Antigravity 的命名钩子表归一成 `{event: [{matcher?, hooks}]}`，只比 hook 单元，MCP 注册不管。模板和 `HOSTS` 的宿主名单也必须一样多。
- **codebuddy 补一条和 claude / codex / antigravity 同款的形状检查**：顶层 `hooks`、事件、matcher、`hooks[]`、`type: "command"`、命令是字符串、不带 `name` / `args`。

### Changed

- **codebuddy 模板统一走 `ans-hook-codebuddy`**：以前模板写 `node "$(npm root -g)/@anysearch-cli/plugin/dist/hooks/adapters/codebuddy.cjs"`，`ans host connect codebuddy` 写的却是 `ans-hook-codebuddy`，两条接入路径装出来的不是同一条命令。插件包 `bin` 补上 `ans-hook-codebuddy`，单独装插件包也能解析到真实入口。
- **`apps/cli/scripts/build-product.mjs` 删掉 codebuddy 的命令改写**：源模板已经是 `ans-hook-codebuddy`，产品构建不用再改一遍，也少了「构建后和源模板不一样」的第二份事实。
- **生成物漂移测试改成和 `HEAD` 逐字节比**（`apps/plugin/test/config-drift.test.ts`）：用 `git show HEAD:<path>` 拿提交里的版本，再跑生成器到临时目录逐字节比；文件清单从生成器实际写出的东西取。以前比的是工作区，而根目录 `pnpm test` 会先跑 `gen:configs`，手改会被覆盖，测试照样绿。没有 git / HEAD 时明确打印 SKIP 并说明原因。
- **`scripts/verify-installed-product.mjs` 补 codebuddy 和 antigravity 两份模板**：发布前能看出这两份有没有装进产品。

### Known limits

- **codebuddy 的 bin 形态还没在真宿主上重跑**：2.151.0 那轮验证跑的是 `node "$(npm root -g)/..."` 长写法，这次模板改成 `ans-hook-codebuddy`（和 `ans host connect` 同一条命令），命令形态本身没再验；验的是它背后的适配器。文档两处都写明了，没拿旧记录冒充新形态。

### Docs

- **`docs/per-platform-verification.md` 补 CodeBuddy 一节**，每节都写验过的宿主版本和日期；查不到的写 `not recorded`，不编。
- **四篇 `docs/*-integration.md` 不再指向 gitignored 的 `.scratch`**：原件在 3f85fee8 跟着工作记录一起移出了仓库，里面有本机路径和宿主登录信息，公开仓库不再重新发布；文档写明来龙去脉，结论按该宿主版本当时的已知行为保留。codebuddy 的钩子示例改成 `ans-hook-codebuddy` 并删掉「模板保留长写法」的说明。

## Unreleased — #502: 配错 key 的人也能看到免费额度这条路

一句话说清：**`permanent-auth` 的提示句多给一条路：把这把 key 删掉，就走这一家的免费额度。句子在 kernel 的表里，`ans search` 和 MCP 两个出口同时生效。**

### Changed

- **`permanent-auth` 那句补上「删掉 key 走免费额度」**：以前只说「配一把有效 key」，配错的人以为只剩换 key 一条路。现在这句是：没配 key，或者 key 不对 / 权限不够 —— 配一把有效的，或者把这把 key 删掉（环境变量里 unset，或用 `ans auth remove <provider>` 删掉存的那把），走免费额度。仍然是一句，仍然不带 `{wait}`；三家共用，不按家分叉。

## Unreleased — #480: main 的类型漂移——doctor 补齐免费额度文案，合并闸门加上类型检查

一句话说清：**#442 的报错文案表和 #455 新加的错误类各自绿，合到一起 `tsc` 红。补上 `free-quota-exhausted` 的文案，把免费额度墙从「未检查」改成「失败」；合并闸门从「跑全量测试」改成「先接到最新 main，再跑 `pnpm gate`（类型检查 + 全量测试）」。**

### Fixed

- **`ans doctor --live` 补上 `free-quota-exhausted` 的中文**：以前这个类让 `FAULT_TEXT` 缺 key、`tsc` 直接报错。现在说「免费额度用尽（等等再试，或给这家配个 key）」，和「额度用尽」（key 没问题、套餐用完）分开说，因为补救办法不一样。
- **`probeState` 改成按类全填的状态表**：以前是 if-chain 加兜底，新类会静默算「未检查」（退出码 0）。现在 `free-quota-exhausted` 和 `quota-exhausted` 一样算失败（`ans doctor --live` 的退出码因此从 0 变 1；默认离线 doctor 和仓库脚本里的 doctor 调用不受影响），传输类故障仍算未检查；漏填或填错新类都会编译失败。

### Changed

- **根目录多了 `pnpm gate`**（`turbo run check` + 全量测试）。`AGENTS.md` 的 `### Gate rules` 把合并闸门改成：合并前先 rebase 到当前 `origin/main`，再跑 `pnpm gate`，绿了立刻合；main 最新 push 红着不合并。push 前的钩子只跑测试、不查类型，抓不到这种跨 PR 的类型漂移。GitHub 的 merge queue 要 branch protection，私库 + Free 拿不到（403），所以这条仍是纪律性闸门。

### Known limits

- **每条 push 的成本没变**：类型检查只进合并闸门，不进 pre-push；一次合并多约 1 分钟 `tsc`。
- **网页上直接合仍然绕过本地闸门**：规矩要求 rebase 后的那次 push 是合并前最后一个动作；中间又有别的合并进来，就得重新 rebase、重新跑。

## Unreleased — #475: 被掐掉的信息源，三个出口都露名字

一句话说清：**宽限窗口掐掉的臂以前只有引擎自己知道，`ans search --json`、MCP 的 content 和 `structuredContent` 都不说；现在三处都写 `providersCancelled`，并把 `providersQueried` 一起补齐——「问过谁、掐了谁」放一起读，「全被掐」就不再伪装成「没搜到」。**

### Added

- **`ans search --json` 多了两个键**：`providersQueried`（这次真问了谁）和 `providersCancelled`（结果够了、没再等的那些）。之前 `--json` 里连「问过谁」都没有，被域配置关掉的源在 JSON 里完全看不见。
- **`ans search` 纯文本多一行 `Providers cancelled: ...`**（`formatProvidersCancelledLine`，空表不打印）。措辞是「结果够了，没等它回来」，不是错误。只打结果分支：宽限窗口要攒够结果才武装，拒答那一刻结果池是空的，那条分支写死为空表。
- **MCP 两个搜索工具都报这两栏**：`search_web` 的 content JSON 和 `structuredContent` 各一对；`research_web` 只报**最后一个正常完成的轮**，不把多轮求并集——第一轮被掐、第二轮答了的臂不是「被掐」。

### Fixed

- **宽限窗口掐人之后归哪一栏，不再看微任务的先后。** 以前 `catch` 只查「调用方取消」那个集合，宽限窗口掐的臂靠适配器是 `async` 多一层 hop 才碰巧算成取消；换成一个非 async、abort 时 reject 的 provider 就变成 `providersFailed` + `unknown`。现在掐之前先记名字，两个来源共用一个集合。

### Known limits

- **`research_web` 的「最后一轮」指最后一个正常完成的轮**，跟 `abstain` / `sufficiency` 同一轮；被调用方掐断的那一轮由 `interrupted` 交代，那两栏不替它说话。
- **`allProvidersFailed` 没动**：被掐不算失败，所以「全被掐 + 0 条」还是成功，现在由 `providersCancelled === providersQueried` 表达，不加新错误类。
- **CLI 走不到「全被掐」**：它不传调用方信号，宽限窗口只在够结果后才掐，所以纯文本那行只表示「有臂被提前掐掉」。
- **`research_web` 里两个尺度并存**：`providersFailed` / `providerErrorClasses` 是多轮并集（任何一轮失败都算这次跑降解了），`providersQueried` / `providersCancelled` 只报最后一个正常完成的轮。同一个臂因此可能既在失败里、又在被掐里——它先失败、后来被掐，两条各答各的问题。

## Unreleased — #442: `ans doctor --live`，以及 `ans auth set` 存前验 key

一句话说清：**`--live` 是 doctor 唯一的联网开关，只打三家的免费面（Tavily `/usage`、Exa 空体 `/search`、AnySearch `initialize` + `tools/list` + 空参数 `tools/call`），一次真搜索都不跑；`ans auth set <信息源>` 写入前调同一段代码，401/403 拒存，其余只警告。**

### Added

- **`ans doctor --live`**：默认仍然一个字都不联网（CI 的 install-smoke 跑的也是默认模式）。`--live` 时每家有 key 的信息源那一行从「离线」变成「实测」，给一个 auth 结论；`--strict` 下这些行不再算未检查。状态还是原来四个值，没有第五个。
- **探针三条**（`packages/retriever/src/providers/probes.ts`）：`probeTavily` / `probeExa` / `probeAnySearch`，由 `probeProviderAuth(id, {apiKey, endpoint})` 分派。它们不 import 适配器、不改适配器的上游交互——一个 import 上去就分不清「适配器坏」还是「上游坏」了。
- **`ans auth set` 存前验**：401/403（以及正文里明说 key 不认的）**不存**，退出码 1；429 / 5xx / 连不上 / 额度用尽只警告，key 照存。`--no-verify` 整段跳过，离线机器照旧能存。
- **JSON 多了 `undetectable`**：哪家免费面验不到什么就写在那一行上（`["quota"]`），免得一个绿勾被读成「连额度都验过了」。

### Changed

- **AnySearch 的 auth 现在验得了。** `GET /health` 坏 key 也 200，所以 #416 判过「auth 验不了」；换成空参数 `tools/call` 就分得开：好 key 回 `isError` + `query is required`，坏 key 回 `isError` + `invalid_api_key`。`undetectable` 因此只剩 `quota`。
- **AnySearch 顺手补一次 `tools/list`**：工具改名或入参换掉是真出过的事（r82 的 MCP 迁移），那一步不对就判失败，哪怕 key 是好的。
- **默认那行不再冒充验过 key**：`信息源 <id>` 离线时仍报「可用」，但 detail 现在写着「auth 没验；--live 才打免费面」。
- **模型三家不验**，`--live` 时 doctor 直说「没验：真调一次要花钱，/models 类接口也没实测」。
- **`ans auth` 的输出走两个函数**（`stdout()` / `stderr()`），`AUTH_IO` 多了输出缝。测试不再挂 `process.stdout`——在 node --test 里挂全局流会让 reporter 串线，17 条只报出 7 条，后来加的用例结果直接消失。

### Known limits

- **匿名 / 免 key 那条路没验**：tavily、anysearch 没 key 也能查，本票只回答「配了 key 的那把好不好」。
- **`/v1/search` → `/mcp` 的垫片规则在探针里抄了一份**：为三行规则去改适配器不值当（也不该让探针依赖适配器的内部实现），代价是这条规则两处维护。
- **`providers/<id>/README.md` 的「最近一次真跑」没动**：那栏记的是真搜索，`--live` 只打免费面。
- **模型没有免费面可打**：`/models` 类接口没实测，所以没做。
## Unreleased — #470: 网址策略认得裸域名，只检出不改写

一句话说清：**钩子的网址策略以前只认字符串里带 `http(s)://` 的网址，`query` 里写 `example.com/a` 就绕过判定；现在按「会出门的字段」取文本，裸域名也认（结构合法 + 末段是真顶级域 + 不在文件后缀/占位符黑名单），入参一个字不改。`recall_memory` / `query_knowledge` 走本地索引，不再判——这是有意的行为变化。**

### Changed

- **网址策略看得见裸域名**：`search_web.query`、`research_web.question`、`ans_chat.message`、`verticalParams`（含嵌套）里的 `example.com/a`、`www.example.com`、`example.com:8080` 都进 allow/deny；`main.py`、`README.md`、`v1.2`、`1.2.3.4`、`foo@bar.com`、`localhost:3000` 不认。
- **先 deny 再 ask**：一条 query 点名多个 host 时，先把所有候选的 deny 跑完再考虑 ask，避免「点同意把 denied 域名一起带出去」。
- **本地索引工具不再判网址**：`recall_memory` / `query_knowledge` 的查询走 FTS5，扫了或改了都会改变召回结果。
- **`site:denied.com` 这类搜索限域写法正常判**：`site:` 不再被当成协议名而整段跳过。

### Added

- **IANA 快照进仓库**（`apps/plugin/src/hooks/tlds.generated.ts`，1435 条）加生成脚本 `apps/plugin/scripts/gen-tlds.mjs`：`--check` 判新鲜度，`pnpm -C apps/plugin gen:tlds` 刷新。
- **周更工作流**（`.github/workflows/tld-snapshot.yml`）：每周一跑一次 `--check`，快照过期才有信号；只在定时和手动派发时跑，IANA 更新不会把无关 PR 变红。

### Tests

- `apps/plugin/test/url-candidates.test.ts`：什么算网址、什么绝不能算（含 CJK 粘连、首尾标点与括号、非 http 协议、`site:`、`//`、解析失败的网址、常见文件后缀）。
- `apps/plugin/test/url-gate-fields.test.ts`：扫哪些字段与行为变化（裸域名判 ask、本地索引工具不判、文件名不判）。
- `apps/plugin/test/policy.test.ts`：裸域名的 allow / deny / ask，以及多域名时 deny 压过 ask。

## Unreleased — #428: 协议版本收尾：raw 探针参数化，dsh-plugin 的死常量删掉

一句话说清：**raw 探针以前把 `initialize` 的协议版本写死成 `2025-03-26`，比产品（`2025-11-25`）落后两个版本；现在它默认发产品的版本，旧版本靠 `--protocol-version` / `ANS_PROBE_PROTOCOL_VERSION` 还能测。`dsh-plugin` 里那个同名的 `MCP_DEFAULT_VERSION` 一直没人读，直接删掉——它不影响任何一次握手。**

### Changed

- **raw 探针的协议版本变成参数**：`providers/anysearch/probe-anysearch-mcp-raw.ts` 的 `initialize` 和缺省回落都改用 `PROTOCOL_VERSION`，默认 `2025-11-25`，和适配器的 `MCP_PROTOCOL_VERSION` 对齐。要测旧版本传 `--protocol-version <v>`（或 `--protocol-version=<v>`）或设 `ANS_PROBE_PROTOCOL_VERSION=<v>`；上游「要哪个给哪个」，所以是参数化而不是替换（#423）。flag 写了却没给值（`=` 后为空、后面紧跟另一个 flag 也算）会退出 2 并打 `stage:"args"`，不会静默退回默认值、让人以为测了旧版本。
- **探针输出多两个字段**：`protocolVersionRequested`（发出去的）和 `protocolVersion`（上游回的）。以前这两个值不进输出，版本对不对只能翻代码。上游不回版本时 `protocolVersion` 是 `null`，不拿发出去的值顶替——探针不能替上游说话。
- **`providers/anysearch/README.md` 的「协议版本」一节**改成描述参数化；「探针」表的期望输出和跑法跟着改；「最近一次真跑」补 2026-11-23 两条路的实测。
- **探针的参数解析和遮值一起收紧了**：未知或重复的 flag、不是 `YYYY-MM-DD` 形状的版本一律退出 2，不再静默退回默认值；上游回的版本只认非空字符串，形状不对就不进 `MCP-Protocol-Version` 头（带换行的头会让 `fetch` 抛，看起来像传输坏了）；输出里 env 的 key / endpoint、以及上游回显的 `api_key=` / `password=` / `Bearer ...`（含 JSON 引号写法）一律遮成 `<key>` / `<endpoint>`，并且先遮再截。出口统一走同步写，管道跑法不会丢输出。

### Removed

- **`apps/dsh-plugin/src/index.ts` 的 `MCP_DEFAULT_VERSION`**：零读者。真正握手用的是 `mcpHandshake` 里的字面量 `2025-11-25`，再加上游协商回来的版本回写。删掉不改变任何一次握手。

### Known limits

- **`providers/` 不在 `pnpm -r check` 里**：探针是手跑夹具，不进构建（#425 已记）。这次验的是真跑：默认、flag、env 三路各 `ok:true`，缺值那路退出 2。
- **`docs/eval/ip-corpus-probe-2026-11-07.md` 里那条 `2025-03-26` 不回改**：那是带日期的历史记录。

## Unreleased — #441 / #459: 把每家的凭据状态说出来（三家永远都写，文案统一说「免费额度」）

一句话说清：**引擎一直算着每家的 key 从哪来（env / 用户凭据文件 / 没配），但产品代码没人读；现在 `ans search --json`、MCP 的 `search_web` / `research_web` 和 `ans doctor` 都说同一件事，而且是三家每次都写全。`none` 只表示「没配 key」——没 key 的 tavily / anysearch 照样参与检索，跑的是免费额度。doctor 还改掉了两句假话，provider 那行的恒真判断也不再冒充检查。**

### Changed

- **`ans search --json` 多一个 `credentialSources`**：原样带上引擎的 `CompositionResult.credentialSources`，字段名与结构都不重造；没有凭据接线时是 `null`。`status:"resolved"` 时 `tavily` / `exa` / `anysearch` 三个键都在，值是 `"env"`、`"user"` 或 `"none"`；解析抛错时是 `{status:"failed", error}`。
- **三家都写，`none` 只表示没配 key**：以前只有 anysearch 会写 `none`，tavily / exa 没 key 就干脆不出现在记录里，「没配」和「没查」长得一样。空串、纯空格也算没配（解析器本来就先 trim）。`resolved` 说的是「解析跑过」，不是「找到 key」；`none` 也不说这一臂不干活——tavily 和 anysearch 没配 key 仍发请求，用的是免费额度。建不建得起来是另一件事，看 `providerBuildErrors`。
- **失败时那句 `Providers failed` 带上来源**：只在某一臂运行时失败时，括号里说清 key 从哪来，例如 `Providers failed: tavily（没配 key，用免费额度跑）`；有 key 的说 `key 来自环境变量` / `key 来自用户凭据文件`。解析没跑成、或记录里没这个 arm 时不编来源。没有臂失败时纯文本输出不变。
- **MCP 的 `structuredContent.credentialSources`**：`search_web` / `research_web` 的成功结果（含部分失败）带上同一份引擎记录，没有凭据接线时和 CLI 一样是 `null`；错误结果照旧不带 `structuredContent`。
- **`ans doctor` 的「信息源 X」按各家的真实行为写**：没配 key 时 tavily / anysearch 说「没配 key，用免费额度跑（有次数和速度上限）」，exa 说「这个源不参与（适配器只走 REST；Exa 自己的 MCP 端点不用 key，那是另一条路）」。免费额度能跑但不是稳定可用，这一行仍报 `unconfigured`。
- **`ans doctor` 的 `provider X` 行只验构造器能建**：删掉 `instance.id.length > 0 && instance.modes.length >= 3` 这条恒真式；构造器建起来就报可用，key 归「信息源」，联网与 key 是否有效留给 #442 的联网检查。

### Tests

- `packages/kernel/test/credential-wiring.test.ts`：没 key 时三家都记 `none`，`resolved` 的键集就是 `status` + 三家。
- `apps/cli/test/abstain.test.ts`：失败行的来源标注（env / user / 没配 key 的免费额度措辞 / 解析失败不编来源 / 多臂）。
- `apps/cli/test/doctor.test.ts`：没配 key 三家「信息源」措辞、provider 行只按构造器成败报；env key 下三行都报来源。
- `apps/cli/test/e2e.test.ts`：`--json` 的 `credentialSources` 三家键都在（endpoint-only 的 anysearch 记 `none`）；运行时失败行带上「key 来自环境变量」。
- `apps/mcp/test/failure-semantics.test.ts`：`search_web` / `research_web` 部分失败时 `structuredContent.credentialSources` 与引擎一致。

### Docs

- **`docs/mcp-server.md` 的凭据一节**：补上「没配 key 的臂也写 `none`」「`resolved` 是解析跑过、不是找到 key」「建不起来归 `providerBuildErrors`」三句；环境变量表里 Tavily / AnySearch 的描述改成免费额度。
- **`README.md` / `README.zh-CN.md` 只换措辞**：`runs without a key` → `runs on the free quota`、`匿名层` → `免费额度`。`Exa needs a key` 还是真的，没动。

## Unreleased — #424: Cursor 那一套全删掉

一句话说清：**Cursor 一直只有一个钩子适配器和一份配置模板：没进接线清单，`ans doctor` 不查，文档只有一页手点清单。那份模板还缺 Cursor 要求的 `version: 1`、条目写成 `{name, command, args}`；适配器在 `preToolUse` 上回的 `additional_context` 不在 Cursor 的权限钩子输出字段里，而 Cursor 的规矩是这一步回的话看不懂就不让这次调用——真装上可能把 `ans_*` 调用挡掉。Cursor 本身要改名、后面还有大调整，所以不补文档、不进 doctor，整条删掉。**

### Removed

- **`apps/plugin/src/hooks/adapters/cursor.ts`**：Cursor 的钩子适配器。`postToolUse` 的 `updated_mcp_tool_output` 本身是对的，但没进宿主清单、没文档、没人跑过。
- **`apps/plugin/configs/cursor/hooks.json`**：配置模板。缺 `version: 1`，条目用 `{name, command, args}` 和 `${CURSOR_PLUGIN_DIR}`，都和 Cursor 文档对不上。
- **两条 Cursor 契约测试**：`cursor postToolUse` 的 `updated_mcp_tool_output` 和数组形状两条；`plugin.test.ts` 里的适配器源码断言、模板断言一起删。
- **`docs/per-platform-verification.md` 的 Cursor 一节**和「调试 sessionStart 竞态」那段；`docs/codex-integration.md` 里「顺手写 `.cursor/rules/anysearch.mdc`」那句。
- **包导出与构建里的 cursor 条目**：`package.json` 的 `./hooks/adapters/cursor` 导出和 `build:hooks` 的源文件列表。

### Fixed

- **宿主条目的归属判定不再看 `args` 的内容**：`hookEntryIsOurs` 原来还有一条「command 是 node、脚本路径在 args 里」的宽判定，那是给 Cursor 那种写法留的，全仓没有宿主在用。副作用是用户手写的钩子只要 args 里出现 `anysearch` 字样，`ans host remove` 就把它当成我们的条目删掉。这条判定连同 `ANS_ARG_RE` 一起删了，现在只认 `command` 里的本工具 bin。

### Changed

- **`session-start.ts` 不再写 `.cursor/rules/anysearch.mdc`**：那份兜底文件原本只给 Cursor 用。Antigravity 的 `.mdc` 由它自己的适配器写，不受影响；`hooks.test.ts` 里那条 E2E 跟着删，`ensureMdc` 的行为改由 `plugin.test.ts` 对着 `.antigravity` 测。
- **注释不再指向 Cursor**：`routing-card.ts`、`antigravity.ts`、`gen-claude-configs.mjs`、`host-wiring/ownership.ts` 里拿 Cursor 举例的几处改成中性说法；`apps/plugin/AGENTS.md` 的 URL 策略那条，现在只剩 Antigravity 一个不把决定转交宿主的。
- **钩子构建收成一个共享函数**：`apps/plugin` 的 `build:hooks` 以前把 12 个源文件手写进命令字符串，`build-product.mjs` 又照着抄了一份 esbuild 配置——删一个适配器、加一个外部依赖都得改两处，漏了也没测试盯着。现在两个脚本都调 `apps/plugin/scripts/hook-build.mjs`，入口从 `package.json` 的 `exports` 派生，外部依赖和输出选项只有一份；它还会先清空输出目录，因为 esbuild 不删旧文件（平常 `pnpm build` 那条链本来就干净，是 tsup 的 `clean` 干的）。验证过两个包 `npm pack --dry-run` 里 `cursor` 零命中。

### Known limits

- **少了一个导出路径**：`@anysearch-cli/plugin/hooks/adapters/cursor` 不再存在。它是 `build:hooks` 和 `build-product.mjs`（都从 `manifest.exports` 里读）能找到 `cursor.cjs` 的唯一来源，所以删导出等于同时停掉这两个构建入口。
- **以前自己接过 Cursor 钩子的人得手删两个文件**：`.cursor/hooks.json`（接线清单里从来没有 Cursor，`ans host remove cursor` 不存在）和 `.cursor/rules/anysearch.mdc`（那份文件里还写着「auto-generated，下次钩子运行会覆盖」，但现在已经没有钩子会去覆盖它，留着会一直误导）。
- **`CHANGELOG.md` 里的旧条目照旧提 Cursor**：那是当时发布记录，不回改。

## Unreleased — #379: `.ship-gate/` 里两份「预注册」文档删掉，配套的两个脚本一起删

一句话说清：**`.ship-gate/` 本来是机器本地的产出目录（`report.json`、跳过账本、评测输出都往这儿写），9 月却把两份手写的「预注册」文档提交了进去，靠 `.gitignore` 里两条 `!` 例外才进得去；10 月那轮拆除治理层把 ADR 折进源码注释，两份文档的出处也一起没了，`calibration-l2` 那份从此零读者。现在两份都删，两个离了它们就起不来的脚本跟着删，`.ship-gate/` 回归纯本地产出。**

### Removed

- **`.ship-gate/calibration-l2-preregistration.json`**：全仓库零读者。管它的 ADR-0049/0050 在拆除治理层那轮已经折进源码注释，`docs/adr/` 也不在了，文件里指向 ADR 的两行字段当时就删了，`derivedThresholds` 一直是 `null`。
- **`.ship-gate/attribution-gold-preregistration.json`**：只有两个内部脚本读它，写回去的 `derivedThresholds` 全库没有读者。
- **`scripts/attribution-gold-labels.mjs`、`scripts/attribution-calibrate.mjs`**：两个薄壳，自己只是用 tsx 再把自己拉起来跑一遍。标注脚本启动第一件事就是要求那份 prereg 存在（缺了退出码 2），拟合脚本第一件事就是解析它。它们管的三份数据文件（样本、标注、manifest 的 jsonl）本来就不在仓库里，CI 里也没有任何 workflow 跑它们。

### Changed

- **`.gitignore` 去掉两条 `!` 例外**：`.ship-gate/*` 和 `**/.ship-gate/*` 的忽略保留，不再有 tracked-but-ignored 的例外，ship-gate step 1 的 gitignore-drift invariant 照旧通过。
- **三处注释不再指向已删除的脚本**：校准包模块注明写入路径只剩测试在调，`--line attribution-gold` 注明标注工具不在本仓库，`resolveAttributionRevisionRoot` 注明本仓库不再派生校准包。
- **运行时那条路一点没动**：引擎仍然从 `~/.ans` 的校准包头部指针读阈值，读不到就是 0.6 兜底（degraded）。评测核心模块和它们的测试也都留着，`ans-paths.ts` 还在用 `attribution-gold.ts`。

### Known limits

- **以后要重跑这条评测线得从 git 历史里捞**：两个脚本和两份 prereg 都在历史里，`git show <sha>:<path>` 能拿回来。删掉拟合脚本也意味着「从标注数据推出正式阈值」这条路彻底断了——这条路今天本来也没跑过。

## Unreleased — #347: 快照写出收成一份，prune 的文案统一叫「快照」

一句话说清：**快照写出以前有三份（迁移前备份、prune 存档点、布局迁移各一份），现在只剩一份；`ans upgrade prune` 删数据前留的那份东西，用户看到的说法从「恢复存档点」「恢复依据」统一成「快照」。**

### Changed

- **布局迁移也走同一个快照 helper**：`adoptDatabase` 不再自己写一份 `umask + VACUUM INTO`，改成调 `vacuumSnapshotInto`。临时文件名、发布顺序（临时文件 → 改名 → `chmod 0600`）、改名撞车后采用对方那份、失败时只清自己那份临时文件，都没变。
- **`ans upgrade prune` 的文案改叫「快照」**：建不起来时的报错、记录写不进去时的提醒、真跑完那句「快照在 <路径>（连同它的 .json 记录）」。`GLOSSARY.md` 里「恢复存档点」只归 `ResumeAnchorsPort`。

### Added

- **`GLOSSARY.md` 多了「快照」一条**：说明它是 prune 删数据前用 SQLite 在线备份留的那份文件，以及和「迁移前备份」的区别（那个只在旧库改结构前拍一次，不重拍）。

## Unreleased — #344: 插件服务没能开始监听时也会留一条开着的进程登记

一句话说清：**进程登记在开始监听之前就写好了，而「监听失败」这条退出路径从来不写结束——用固定端口起的第二个实例一撞端口就退 1，库里留一条 PID 早就不在、谁也收不了尾的行，只能等过了保留窗口才被 `prune` 清掉。现在没能开始监听的那条退出会先把自己的登记写成结束。**

### Fixed

- **监听失败会写结束**：两种都算——钉住的端口已经被占用（`ANS_SERVER_PORT` 设了就不回落临时端口），和系统在 socket 建起来之前就直接拒绝的端口（`NaN`、越界；`listen` 在这种情况下是同步抛，不是发 `error` 事件）。进程现在先结束自己那条进程登记、再退 1。以前这两种都留一条开着的行。
- **默认端口被占、回落临时端口那条路不变**：回落成功就是正常在跑的服务，登记照写、照常是开着的；只有终态失败才结束。

### Known limits

- **被无信号杀掉的照样留行**：`taskkill /F`、`TerminateProcess`、宿主直接杀掉进程，这类退出没有任何代码能跑，行还是留着。这条交给 `prune`（#343）：同机 + 进程号确认不在 + 过了保留窗口才删。
- **停止信号之后等收尾超时那条也故意不写结束**：那一刻可能有半截的活，设计上不关库、不写任何东西（见 `shutdown.ts`）。这条没变，也不该变。
- **拉起常驻服务的是谁还没定**：本机实测三天里 63 次服务启动一次都没走到收尾，拉起方不在仓库里。生命周期归谁、判活要不要换成 `last_seen`，在 #348 里先定。

## Unreleased — #343: 进程登记也有清理路径，只清本机能确认已不在的行

一句话说清：**#309 给任务表定了 30 天保留期，`process_records` 却一直只写不删——本机三天攒了两千六百多行，其中 60 条是「宿主直接杀掉进程、行来不及写结束」的开着行，`ans upgrade status` 每次把它们全列一遍。现在 `ans upgrade prune` 两张表用同一个窗口、同一份快照、同一次确认：已收尾的过期就删；开着的行只有「同一台机器 + 本机确认这个进程号已经不在了 + 过了窗口」三条同时成立才删，进程号还被占着就当作还活着（可能被别的进程复用了），宁可留错也不删错。**

### Changed

- **`ans upgrade prune` 也清进程登记**：一次命令清两张表，共用一个保留窗口（`HISTORY_RETENTION_DAYS`，`--days` 对两边同时生效）和同一份恢复快照。输出分开报「任务行删了几条」和「进程登记删了几条：已收尾的几条、开着但确认进程已不在的几条」，留下的按原因报数：没到窗口、进程号还被占着、别的机器记的。`--json` 里进程那一半统一放在 `processes` 下面，任务那几栏沿用原来的字段名。
- **开着的进程行有了明确的清理口径**：以前一条不碰，理由是「这是这个入口可能还在跑的唯一证据」。现在多一个例外——本机能证明它已经不在了（同机 + 进程号不在 + 过了窗口），才进可删集合。这正是「钩子服务被宿主直接杀掉」留下的那种行；不加自动清扫，仍然只由人跑 `prune`。
- **`ans upgrade status` 的入口清单不再被早就没了的进程占满**：本机确认已经不在的行折成一行汇总（几条、为什么不删），逐条明细留在 `--json`。`wait` 收尾时报入口进程的那段同样分开：还在的才列，已经不在的不再冒充「还要重连」。

### Fixed

- **没有可删的行时不再写多余的快照**：以前只要有过期的已收尾行（哪怕它们被别的行引用着、一条也删不掉）就先写一份恢复快照再删。现在先算计划，一条都删不了就不建快照、直接退 0。

## Unreleased — #311: 换版本能核对、旧安装能迁移

一句话说清：**以前"可以换了"就是终点——没人核对文件到底换没换，也没人告诉你哪些进程还在跑旧代码。现在升级是四步：`status` 看状况、`wait` 暂停并等收尾、你自己装文件、`finish` 核对版本并打开准入。两个版本分开报：磁盘上是哪一版、每个入口实际跑的是哪一版。旧的三包安装有 `ans upgrade install` 先看再换，认不出归属的命令一个都不动。**

### Added

- **`ans upgrade finish`**：文件换完以后收尾。它拿现在的磁盘版本和 `wait` 时记下的那一版比，**一样就拒绝报完成**（说明装文件那步没成功），不一样才写一条换版记录、打开准入、清掉暂停记录，并列出还跑着旧代码的入口。没有暂停记录时不给基准，明确拒绝——没有"从哪一版停的"，就核对不了到底换没换。
- **暂停记录**：`ans upgrade wait` 等干净以后写 `~/.ans/.upgrade-pause.json`，记下当时磁盘上是哪一版。写在数据根而不是程序目录：换版本就是把程序目录整份换掉，写在里面的记录会跟着旧文件一起消失，正好在最需要它的时候没有。
- **换版历史**：`~/.ans/.upgrade-history.json` 留最近 20 条"从哪版到哪版、什么时候、哪几个入口要重连"，「还在旧版」和「没记是哪一版」分开记两栏；`ans upgrade status` 报最新那一条，不用自己去翻文件。`finish` 顺带把旧库副本的位置说出来，但**只说不动**：拿旧快照恢复会丢掉换版之后写进去的数据。
- **进程记录多一列 `build`**：进程启动时把自己的构建（`0.2.0+cbefccab`）写一次，之后不改。这就是"这个 MCP 服务还在跑旧版"唯一的证据——重读磁盘只会得到"现在装的是什么"，正好是反过来的问题。旧库靠幂等 ALTER 补上，补出来的行是 NULL，报告里单独列成"没记是哪一版"，不猜。
- **`ans upgrade status` 报版本那一段**：磁盘上这一版（版本号、commit、构建时间、来源是仓库检出还是装出来的包、装在哪）、哪些入口还在旧版上、哪些入口没记版本。`--json` 里每个进程带 `stale` 三态（true 旧版 / false 同版 / null 不知道）。
- **`ans upgrade install`**：看全局安装是"一个完整产品"还是"旧的三包布局"，报出谁装着、每个命令指向谁，给出方案（`npm rm -g …`）。默认只预览，`--apply` 才动手。判定分 `clean` / `legacy` / `blocked` / `absent`。
- **`dist/migrate-install.js`**：迁移入口的独立文件。旧包的 `ans` 还占着名字、新包的 bin 还没链上、或者装到一半的时候，`ans upgrade install` 用不了——照路径跑 `node "$(npm root -g)/@anysearch-cli/cli/dist/migrate-install.js"` 就行，参数和子命令完全一样（同一段代码）。这条路不加载主程序，所以不依赖任何全局命令是否已经链好。
- **`docs/upgrade.md`**：四步各干什么、两个版本为什么分开报、旧布局怎么换、出问题怎么办、哪些没覆盖，都写在这一份里。

### Changed

- **`ans upgrade wait` 成功后不再只说"可以换程序了"**：它写暂停记录、说出当时那一版，并明确下一步是换文件再跑 `finish`。准入还是关着——打开准入是 `finish` 的事。
- **`ans upgrade cancel` 顺手清掉暂停记录**：留着它，下一次 `finish` 会拿一个过期的基准去比，比出来的结论没有意义。
- **`ans upgrade --help` 换成完整的四步顺序**，并写清换文件不归这条命令、以及新命令用不了时怎么照路径进。
- **钩子服务也记自己的构建**：`plugin/dist/build-info.json` 由同一次构建盖上，服务的进程行不再永远报"没记是哪一版"。没有戳的构建（单独 build 的插件包）照旧记 NULL。

### Known limits

- **不自动升级**：没有"发现新版本就装"，也没有后台检查。换文件用什么装由人定。
- **不强杀、不重启**：等不完就报阻塞；换完的入口要重启或重连才用新版，什么时候重启由人决定。
- **不承诺热换**：宿主是否支持自动重建按各宿主自己的验证记录报，不外推。
- **不自动恢复旧快照**：可能丢数据的恢复一律不自动执行。
- **手工替换 npm 目录不算受管升级**：直接改 `node_modules` 的人不走这套协议。
- **打包产物那条路只由 CI 的安装验收跑**：本机验的是源码路径上的单文件测试（迁移判定、换版核对、进程登记），没有跑过装出来的 `dist/migrate-install.js`；`scripts/installed-acceptance.mjs` 里那条腿由远端 CI 执行。
- **其他平台没真跑过**：Windows 以外的 npm 前缀布局和 shim 形态（POSIX 符号链接、`<prefix>/lib/node_modules`）按代码分支处理，没在真实机器上验过；真实旧包（线上 0.1.2 / 0.2.0 三包）也没拿来跑过，迁移判定用的是临时目录搭出来的假安装。

## Unreleased — #323: 配置根统一为 `.ans`

一句话说清：**以前同一个设置可能躺在 `~/.anysearch` 也可能躺在 `~/.anysearch-cli`，项目里同样两个名字，用户看到的命令却叫 `ans`。现在用户级只有 `~/.ans`，项目级只有 `<项目>/.ans`，每个文件住哪只在 `packages/store/src/ans-paths.ts` 里写一次。第一次运行会把旧目录搬过来；数据库用 SQLite 自己的在线备份复制，旧文件原地留着当升级前的副本。搬不动的不会丢，下次再试，并且当场说清楚是哪一条。**

### Added

- **一个地方定义布局**：`packages/store/src/ans-paths.ts` 是唯一的目录和文件位置定义，CLI、MCP、插件服务、钩子包都从这里取。以前 30 多个文件各自拼 `.anysearch` / `.anysearch-cli`，现在产品代码里没有了。`scripts/` 下的发布脚本没法 import TypeScript，所以另有一个 `scripts/ans-home.mjs`，照抄同样的两条规则；`scripts/installed-acceptance.mjs` 仍然自己拼旧名字，因为它要造出旧目录来验升级。
- **搬迁记录不是通行证**：`.layout.json` 只说明上一次搬的时候是什么情况，不等于以后不用看旧目录。每次启动都会重新扫一眼，所以搬完之后旧目录里新冒出来的文件，下一次运行照样会被搬走——漏掉的快照会补上。已经作为升级前副本留下的旧库不会再被读，也不会被覆盖：之后又写进旧库的东西是看不到的（见「已知限制」）。
- **一次性的目录搬迁**：`packages/store/src/ans-layout.ts` 的 `ensureAnsLayout()` 在 CLI、MCP、插件服务启动时各跑一次。普通文件用改名搬，跨盘时改成「复制 → 删源」；搬空的旧目录删掉，没搬空的留着。
- **数据库用在线备份复制，不搬**：正在跑的插件服务可能开着库，把主文件从 `-wal` 底下挪走会损坏数据库。所以用 `VACUUM INTO`（和 #310 同一套机制）复制一份到新位置，**旧文件原地留着**，当作升级前的副本，删不删由人决定。
- **搬迁结果写在盘上**：`~/.ans/.layout.json` 记着搬了什么、从哪来、用什么方式（`moved` / `copied` / `snapshot`），以及哪些没搬成、为什么。没搬成的条目下次运行会再试。
- **`docs/ans-layout.md`**：两个根、每个文件住哪、搬迁规则、出问题怎么办、升级后要做什么，都写在这一份里。

### Changed

- **所有路径解析先看新名字**：新文件在就用新的，不在就用旧的，都没有就返回新路径。所以升级不会从空配置或空库开始，也不会因为搬了一半就读不到东西。
- **`domains/` 也进 `.ans`**：项目自己的领域 TOML 以前躺在 `<项目>/domains`，现在跟其它文件一样住进 `<项目>/.ans/domains`，在那次搬迁里一起改名；旧位置在还没搬的时候照样读得到，`ANS_DOMAINS_DIR` 仍然能覆盖整条链。产品自己的 `domains/`（仓库根的源目录、包里的构建副本）不搬，搬了构建就断了。
- **项目级旧目录在项目里跑一次 `ans` 就搬**：不扫盘，只搬当前工作目录那一个。项目级要搬的都是纯改名（两个库都住用户根，项目目录里出现的库是旧布局留下的孤儿，原地留着并说明），失败下次再试，不需要记录文件。钩子跑在宿主的工具调用热路径上，只读兼容、不搬。
- **只读命令不触发搬迁**：`ans upgrade status` 在词表里就是「只读不改」，`ans doctor` 是你用来看当前状态的命令——在它们前面搬目录，等于让报告描述一个它自己刚改过的布局。这两条走读时兼容，照样答得对。
- **帮助文本、错误提示、文档里的路径全部换成新名字**：`ans llm set`、`ans skill`、`ans hitl`、`ans memory`、`ans pref`、`ans upgrade`、`ans access-chain`、`ans switch-state` 的帮助，MCP 的配置提示，插件服务的项目提示，README 和 `docs/*-integration.md` 都改了。
- **嵌入模型缓存的默认位置跟着走**：`@anysearch-cli/embedding` 是零依赖的叶子包，不能 import 布局定义，所以由 store 在加载它之前把目录传进去（`setModelCacheDir`）。包内那个字面量只是单独使用这个包时的默认值。

### Known limits

- **不扫盘找项目**：只搬当前工作目录那一个项目，别的项目等你下次进去跑 `ans`。
- **不删旧数据**：旧库、旧会话、旧账都留着。旧库是升级前的副本，程序不会自动删。
- **不接管升级流程**：改名在每条命令启动时自动做；「暂停新任务 → 等收尾 → 换文件 → 核对版本」那套流程见 `docs/upgrade.md`。这里只保证改名本身不丢东西。
- **数据库复制会占双份空间**：161M 的库复制完是 322M，直到人删掉旧的那份。
- **旧库是快照，不是活的**：升级后如果又跑了旧版本程序，它会写旧库，新版本读不到那些写入。这是任何改名的固有代价，由 #311 的受管理升级来收口。
- **安装后验收本机跑过了，远端 CI 是最终结论**：`node scripts/installed-acceptance.mjs` 在本机是 240 过、0 挂、2 跳。A 段断言全新环境只产生 `.ans`、不产生 `.anysearch*`；H 段从旧目录升级后配置、token、领域选择都还在；H2 段验证旧目录里的库被在线备份复制进 `.ans`、旧文件原地留着、记录里标的是 `snapshot`；H3 段升级前用旧库问一句、升级后用 `--continue` 接同一会话再问一句，断言上游请求里带着上一轮的内容——「历史会话仍能续聊」是跑出来的，不是从「库里还有行」推出来的。跳掉的两条是平台限制：Windows 没有等价的只读目录手法（ACL 那条已经在别处覆盖），Ctrl-C 模拟也做不了。远端 CI 仍是裁决，本机这份只说明接线和记账是对的。

## Unreleased — #309: 升级预检能暂停新任务、等完整收尾、解释阻塞

一句话说清：**以前"要升级了"只是一句话——没有东西能拦住新任务，也没有地方能问出"到底还有谁在干活"。现在有一个真的开关和一条真的命令：`ans upgrade wait` 关掉新任务准入、等手上这些活干完；关着的时候新来的活被当场拒绝（不是排队，也不会事后重放），诊断和取消照常能用；等不完就点名说是哪几条在挡，而不是假装等到了。它不换程序文件，也不会说"更新已完成"——那是 #311。**

### Added

- **一个库里的准入开关**：`upgrade_gate` 一行记着"现在不收新活"。它有记录在持久库里，不是某个模块里的布尔值，所以 CLI、MCP、钩子服务读的是同一个开关，而且升级换文件也删不掉它。新的一行任务和"读这个开关"在同一个 `BEGIN IMMEDIATE` 里完成——这就是规格里那条"不能有检查完再启动的漏洞"：升级不可能在"我看了一眼准入是开的"和"我把这行插进去"之间插进来。
- **谁被拦、谁照走**：业务任务（聊天、搜索、整理，以及 MCP 的每一个工具调用，含不花钱的 `recall_memory` / `query_knowledge`）被拒；管理任务（`ans upgrade`、`doctor` 这类）和**后置工作**（`origin='follow-up'`，也就是已经接下的那个请求的尾巴）照常放行。放后者的理由和后置工作本身一样：那是已经干到一半的活，掐掉就是丢数据。
- **`ans upgrade status`**：只读。报三件事——准入开没开、哪些活还开着（种类、从哪个入口来、本机能不能确认它还在跑）、哪些入口进程还在（只说明情况，不当作阻塞）。`--json` 给机器读。退出码说的是"能不能开始升级"。
- **`ans upgrade wait`**：先关准入，再等。默认最多 120 秒（`--timeout` 可调）。等到没有阻塞了就退 0；等不完就退 1 并点名剩下的每一条，说清是进程还在、进程没了但行没收尾、还是别的机器确认不了。**成功后准入故意保持关着**——换程序是 #311 的事，在这里自己打开等于在"可以换"和"换好了"之间开一个谁都能进来的口子。
- **`ans upgrade cancel`**：放弃这次暂停，把准入重新打开。它**不杀**任何正在跑的活——取消的是"等待"，不是别人的工作。没有暂停时退 1 并说明。
- **`ans upgrade dismiss <taskId> --reason "..."`**：一条收不了尾的行（进程崩了、行还在），由人明说"这条没人管了"之后不再算阻塞。**它不写结束时间**：行还是开着的，只多记 `dismissed_at` / `dismissed_reason`，所以后来的人看到的是"有人做过决定"，不是"任务完成了"。没给理由直接拒绝。
- **`ans upgrade prune`（任务表的读多少）**：`#307` 的评论要求本票回答"这张只增不减的表到底读多少"。规则定下来了：**开着的行永远不删**（它是升级阻塞的判据），已收尾的行保留 30 天（`--days` 可调），删之前先做一份 SQLite 快照（连同 sha256 记录）拉到库文件旁边，删完报条数。它**只由人显式触发**，不会自己跑；`--dry-run` 只报会删几行。
- **拒绝在三个入口长得一样**：CLI 业务命令退 **4**（和用法错误 2、失败 1 分开），stderr 说清"升级中、本次没有开始、不排队"；MCP 工具调用回 `isError` + `structuredContent.errorKind: "upgrade-in-progress"` + 当时的 gate；两者**都不写任务行**——没跑起来的活不能变成之后的阻塞。

### Changed

- **任务登记现在会先看准入**：`registerTask` 在同一个事务里读开关再写行，被拒时抛 `AdmissionClosedError`。CLI 把它转成退出码 4 并跳过 handler；MCP 把它转成结构化拒绝并跳过 handler。**这跟"登记器坏了"是两回事**：后者依旧是 warn 一声照常跑（fail-open），只有准入拒绝会真的停下。
- **`task_records` 多了两列**：`dismissed_at`、`dismissed_reason`，旧库靠幂等 ALTER 补上。旧的开着的行迁移后**默认不算已放弃**（还是阻塞），因为确实没人对它做过决定。

### Known limits

- **只做预检和等待，不换文件**：本票不下载、不替换、不重启任何进程，也不报"更新完成"。真正的切换、旧布局迁移、真实版本核对是 #311。
- **跨进程的"等到了"是这样判断的**：库里没有阻塞的业务任务行为准。进程记录只报不挡——常驻 MCP 服务本来就一直在，拿它的 PID 当"活没干完"会让等待永远等不完。反过来说，一个死掉的 PID 也不等于它那次任务干完了：那条行照旧算阻塞，要人 `dismiss`。
- **停不掉的后置工作会一直挡**：钩子服务的优雅停机（#307 的 `runShutdown`）只在人工发信号或终端 Ctrl+C 时跑，Windows 上宿主一般直接杀进程。那种情况会留下一条开着的任务行，本票只如实报出来，不自动清。
- **`wait` 是轮询，不是事件**：250ms 一次，整段等待复用同一个连接（不是每次轮询都开一个新句柄）。够用，但不是零延迟，也不显式通知任何进程可以退出了。
- **读类的 MCP 工具在暂停期间也会被拒**：`recall_memory` / `query_knowledge` 从 #304 起就登记成业务任务，本票的准入规则按这张表的角色判，所以它们同样被拒（`upgrade-in-progress`）。没有把它们另立成"诊断角色"，是因为那等于给登记表加一个只为绕过闸口存在的分类。宿主在暂停期间读不到记忆，这是本票的取舍，不是漏配。
- **插件服务的同步 `/purge` 没纳入**：它不登记任务（#307 已明确它不是后置工作，是调用方主动发起的动作），所以既不算阻塞，也不会在暂停期间被拒。它只动项目索引库、在一个请求内同步做完，本票没有顺手改它的归属。
- **`prune` 只删任务行，不动别的表**：预算行随任务行级联删掉（`task_budgets` 的外键），游标/摘要/会话/观测一概不碰。`--dry-run` 之外没有任何自动清理，30 天只是默认窗口。
- **N4 只跑了一条车道**：`installed-acceptance` 的 C6 段用装出来的 CLI + 本地假端点，把"回答已显示、摘要挂住、发起升级、提交新任务"这个顺序走一遍（摘要请求是端点真的挂住，不是等固定秒数）。真实 Ctrl+C、跨平台宿主的实际行为仍未实测。

## Unreleased — #306: 领域先验证再切换，约束失效不再悄悄放行

一句话说清：**以前 `ans domain` 先把名字写进配置、再去读 TOML，读不到也照样返回 0，之后每条命令都变成"全网、不过滤"，而你还以为领域在生效；长跑进程里 TOML 改坏了也继续用旧的那份。现在只有两种结局：领域真的建起来、按它执行，或者直接停下说清哪里坏了，不会悄悄降级。**

### Added

- **三态判断，不再是"有没有 config"**：`resolveDomainConstraint` 把当前领域分成没指定、已建立、声明了但建不起来三种（内核 `domain-constraint.ts`）。CLI 搜索/聊天/整理、MCP、`ans doctor` 都问同一处，不再各自从 `undefined` 或"重读返回 null"去猜。没指定领域仍然是合法状态——全量扇出、不做网址过滤，跟以前一样。
- **`ans domain <名字>` 先完整验证再落盘**：文件、继承链、每个字段都通过才写配置。名字不存在、TOML 读不出来、配置文件写不进去，都返回非零，原来的选择一个字都不动，也不会再打印"persisted"然后告诉你"其实是全网"。不带参数查看时，只有"声明了却建不起来"才返回非零——"没指定"是合法状态。
- **运行途中 TOML 读坏就停这一次**：重载器以前把"没变化"和"读坏了"都返回 null，调用方只能继续用内存里的旧策略。现在三种结果分开回报，读坏了这次运行不开始、工具调用也直接拦住，提示改回能读的 TOML 或者换个领域；改回来就恢复，不是一坏到底。"文件被删了"和"文件读不出来"也分开：没人点名领域时，默认域 TOML 不见了是合法的退回全量扇出（跟 `ans search`／`ans consolidate`／`ans doctor` 一个口径），只有点名了才算故障。
- **钩子的网址规则缓存要能自证有效才会用**：缓存文件现在记着是哪个项目、哪个领域、从哪几个 TOML（含 base 继承链）按当时的版本写下来的。项目对不上、领域换了（项目从 A 域切到 B 域，两个 TOML 都没动的情况也算）、TOML 改过、或者缓存是老格式没这些信息，都不认，改问用户。真用上了会明说：拦下来的时候写在理由里，放行的时候挂在附带说明里——放行那条本来没有留下任何提示的地方；这次顺带修了两处会让它失真的地方：重载器和缓存信封现在共用同一份目录链定义（含 `ANS_DOMAINS_DIR`），不会一个看得到 base、另一个记不下；提示也不会因为同一次还召回了项目内容就被后来的上下文挤掉。
- **"当前用的是哪个领域"只有一处定义**（`packages/store/src/local-service.ts` 的 `resolveActiveDomain`，只用 Node 自带模块，钩子包也能引）。它先看 `ANS_DOMAIN`，没有再读 `ans domain` 写下的 `config.env`——以前只有 CLI 入口会回填这个文件，常驻的服务和钩子进程一直按自己启动时的环境走，于是你在终端 `ans domain research` 之后，网址闸口还在按 `default` 执行，而新加的缓存比对又拿两边同样的旧名字比出"一致"。MCP 服务器现在也走这一处——它以前只看自己启动时的 `ANS_DOMAIN`，`ans domain` 落盘的选择进不去，于是最该受领域约束的那条入口反而最不受约束。`ANS_DOMAIN` 显式设成空串仍然表示"这里没有领域"，不会回头去读文件。
- **`config.env` 改成原子写**：先写 `<文件>.tmp` 再改名。以前是就地覆盖，写一半出事会留下一个空配置，原来的领域选择跟着一起没了。现在写失败，旧文件一个字节不变。
- **MCP 搜索的领域停止也带类型**：`search_web` / `research_web` 撞上读不出来的领域时，结果里带 `errorKind: "domain-not-established"`，跟 `ans_chat` 一致，宿主不用读中文才知道这是配置坏了、重试没用。
- **测试**：`apps/cli/test/domain-constraint.test.ts`（三态；切换成功才落盘；名字不存在/TOML 坏/配置写不进都失败且旧文件内容不变，包括"临时文件写不进去"这一处；`ans search` 直接拒绝、`ans consolidate` 返回 1 并说清原因；`ans domain` 不带参数时只有"声明了且会停"才返回非零；环境里没有 `ANS_DOMAIN` 时按 `config.env` 选领域，显式空串则不回读文件）；`packages/store/test/url-policy.test.ts` 把重载器的旧断言换成"读坏要返回 failed、修好后能重新加载"；`packages/store/test/session-id-propagation.test.ts` 加缓存出处与适用性断言；`apps/plugin/test/policy.test.ts` 加"另一个项目的缓存不借、TOML 改过后不认、没有出处的老缓存不认"；`packages/kernel/test/pi-runtime.test.ts` 加"运行中 TOML 读坏，这次运行不发模型请求并以 `domain-not-established` 结束；同一个文件被删掉时，没人点名就照常跑，点名了就停"；`apps/mcp/test/ans-chat-task-budget.test.ts` 加"领域停止带 closeout 和 usage、同一句话不说两遍"，并保留"带审计报告的错误结果不挂 closeout"这条反向断言。

### Changed

- **声明了但找不到的领域不再当成没声明**：`createEngine("<名字>")` 以前把 `Domain not found` 当"缺省"，直接全量扇出并丢掉操作者配的白名单；现在这算失败，直接报错。产品自己的 `default` 约定是另一回事：`domainDeclared: false` 的调用方（`ans chat` 没设 `ANS_DOMAIN` 时）仍然退回全量扇出，只是会明说丢掉了什么。`packages/kernel/test/composition-vertical.test.ts` 里"缺领域仍然全量扇出"那条旧断言就是按这个改写并加严的，没有删掉。
- **`ans doctor` 的领域一节跟着改口径**：原来是"not found on the resolution chain (silent full-fanout)"，现在分得清"声明了会停"（`[FAIL]`）和"没指定所以继续全量"（`[SKIP]`，这是产品允许的状态，不该把 doctor 的退出码拉红）。
- **`ans domain` 只接受干净的单个名字**：落盘前先去掉首尾空格，带路径分隔符（`/`、`\`）或就是 `.` / `..` 的名字直接拒绝并返回 2。以前校验用的是去空格后的名字、写进 `config.env` 的是原始输入，`ans domain " docs "` 会验证通过却落一个只有会去空格的读取路径才认的名字。
- **钩子拿到的策略要对得上领域和形状**：`/policy` 的响应现在带 `domain`，钩子发现和自己正在执行的领域不一致就当没拿到策略（退回缓存或问用户）；响应体缺 `allow`/`deny` 也照样处理，不再把畸形响应当成合法策略——各适配器把钩子抛错当放行，畸形响应走到那一步就是悄悄放行。
- **缺 TOML 不再清空能用的缓存**：项目还没有领域 TOML 时，服务器不再把空策略写进 `<项目>/.ans/policy.json`。以前那样写一次，上一份能用的物化策略就没了，而且文件找回来以后版本对不上，缓存永远用不了。
- **缓存记下了"探过但还没有"的文件**：信封除了实际读到的 TOML，也记下探测过但不存在的候选。更靠前的目录后来放了一份同名 base 时，实际生效的声明变了，缓存会因为那一项从 "-1" 变成真实版本而失效，不再继续按旧 base 放行。
- **MCP 的领域停止也带任务号和花费**：`search_web` / `research_web` / `ans_chat` 因领域读不出来而停下时，结果里有 `taskId`、`closeout` 和已经产生的 `usage`（`ans_chat` 的后台摘要可能已经花过钱），文案也不再"这次没跑"说两遍。
- **四个不检索的命令不再把 `default` 当"点名要的领域"**：`ans memory` / `ans entity` / `ans relation` / `ans pref` 以前无论有没有设 `ANS_DOMAIN` 都按"默认域"这个具体名字去加载，缺了那个 TOML 就会被当成本票新规则下的"声明了却建不起来"。它们本来不检索、不需要域名过滤，所以现在只在真的设了 `ANS_DOMAIN` 时才按声明处理；没设就是未声明，跟以前一样全量扇出。`ans hitl` 保留 "default" 作为约定（它改的就是那个 TOML），只是补了去空格。

### Known limits

- **只覆盖领域这一路约束**：预算和网址策略本身的三态已经在 #302/#304 里建立，本票没有重做它们；网址策略那一路只补了"缓存能不能用"。
- **钩子是否把提示给人看，取决于宿主**：钩子按宿主协议回 `ask`/`deny` 并把缓存出处写进理由，宿主愿不愿意显示不在本仓控制范围内。
- **三条测试车道要构建产物，本窗口没跑**：`apps/cli/test/e2e.test.ts`、`apps/plugin` 的 antigravity/codebuddy 钩子契约、`apps/dsh-plugin` 的测试都直接 spawn `dist/`。本窗口按要求不本地编译，这三条留给远端 CI；其余车道在本机全部跑过。

## Unreleased — #304: 搜索、研究和独立整理也各记各的任务

一句话说清：**以前只有聊天按次记账，搜索、研究和整理还是会话形式——材料来自几个聊天时整理干脆不算钱，裸搜索更是完全没有账；现在 CLI 搜索、MCP 搜索/研究、独立整理都各自登记任务，花费记在这次任务自己的预算上，额度不够就停在上游之前，已经花掉的照实留着。**

### Added

- **CLI 搜索按次记账**：`ans search` 的一次执行就是一个任务（`cli.search`），Active Domain 声明 `[budget]` 时额度记在这份任务预算上。没设 `ANS_DOMAIN` 时和 `ans chat`、`ans consolidate` 一样按 `default` 域读预算，不会因为历史的全量扇出把默认域的额度悄悄丢掉；默认域的 TOML 写坏（schema 错）时直接失败，不把“已声明但读不出来”当没声明。声明了预算却建不起来，请求发出去之前就停；额度拒绝时也停在发给信息源之前，并说明是任务预算拦下的。
- **MCP 的 `search_web` / `research_web` 也按次记账**：每次工具调用登记一个任务（`mcp.search_web` / `mcp.research_web`），`research_web` 的多轮检索共用同一份任务预算，不会每轮重新开账。回复里的 `structuredContent.closeout` 让调用方看得见这次是哪个任务、记录收没收尾。
- **取消不再记成干净完成**：搜索和研究被调用方中断时，结果带 `structuredContent.interrupted: true`，任务以退出码 1 收尾。引擎在中断时返回已经拿到的部分而不是抛错，没有这个标记就会把被打断的调用记成正常完成。
- **两个本地工具也登记任务**：`recall_memory` / `query_knowledge` 各自登记 `mcp.recall_memory` / `mcp.query_knowledge` 任务并带回 closeout。它们不产生模型花费，所以不写预算行；这个任务号是给 #307 的钩子后置工作（写索引、审计）挂父任务用的，等那张票合并后生效。
- **预算停的回复可区分**：两个搜索工具的 `structuredContent.errorKind` 和 `ans_chat` 一致——`budget-rejected`（额度不够）与 `budget-not-established`（声明了却建不起来）。被拒绝的那一次调用不会发上游请求；研究前面已经跑过的轮次照实结算留在任务行上。
- **引擎的额度拒绝有了类型**：以前只抛一句普通错误文本，现在抛 `TaskBudgetRejectedError`（`budget-rejected`），CLI 和 MCP 不用再猜文字。错误文案没变。
- **测试**：`apps/mcp/test/tool-task-budget.test.ts`（搜索一次一任务一预算、研究多轮同一行、第一轮就被拒与后面轮次被拒两种都验、建立失败走结构化回复、未声明不造行）；`apps/cli/test/search-task-budget.test.ts`（不设 ANS_DOMAIN 时 default 域预算照样生效、拒绝停在上游前）；`apps/cli/test/consolidate-task-budget.test.ts`（多会话/记忆清单记到任务、建立失败就停、未声明如实说没计量）；内核测试补了拒绝错误的类型断言。安装后验收新增 C5 段：装出来的 CLI 搜索、MCP 搜索/研究、跨两个会话的 CLI 整理（dry-run 不写、apply 照常写），都从库里核对任务与预算行。

### Changed

- **`ans consolidate` 不再按"材料属于哪段聊天"决定谁付钱**：一次整理就是它自己的任务，材料来自一个会话、几个会话还是一个记忆清单，都记在同一份任务预算上，不再从第一段聊天里扣，也不再因为"几个会话不能分摊"就整轮不计量。声明的预算建不起来时直接停，不再降级成不计费。
- **保留的旧路径**：没有登记到任务时（任务登记器坏了，或命令行入口之外直接调用），整理仍然退回原来的会话形式，并在输出里说明为什么没计量。

### Known limits

- **搜索只有调用次数维度有用**：纯检索不产生 token/美元用量，所以任务预算上的 token/美元金额字段对搜索没有意义；额度控制靠 `callCap`。
- **不设 `ANS_DOMAIN` 的搜索仍然全量扇出**：选臂还是历史行为（不按任何域的网址白名单过滤），但预算按 `default` 域读；想要域名过滤就显式设 `ANS_DOMAIN`。
- **运行途中的账目异常仍按旧约定放行**：预留在运行中抛异常（不是"额度不够"的拒绝）时，整理那条路会退回这一笔的预留、不再计量这一次调用（#200 的旧约定，本票没改）。"声明了预算却建不起来"和"额度拒绝"这两种都会停。
- **MCP 服务的域配置在启动时定下**：服务起来之后改 TOML 的 `[budget]` 不会热更新到已在跑的服务（#112 的已知限制），要重启才生效；CLI 每次执行都重新读。
- **钩子后置工作的父任务归属由 #307 接上**：本票让四个 MCP 工具都带回 closeout；#307 的钩子把它挂到父任务上（`parentTaskId`）。两票合并后这条组合行为才成立，单独看 #304 时不成立。
- **独立整理的整体验收不在本票**：本票只验自己的入口；和其他票组合起来的整体行为按总规格在最终验收里核对。

## Unreleased — #307: 钩子的后置索引和审计也算账，收尾之前不会被当成没人干活

一句话说清：**以前钩子把结果写进项目索引、读网址规则时补审计，这两件事都是发出去就不管了：写没写完没人知道，升级也不知道服务里还有活在跑；现在它们各自记成一条「后置工作」的任务，写索引那条等服务真收尾才回话，写失败也不会被记成成功。**

### Added

- **后置工作的任务记录**。任务表多了两个字段：`origin` 说明这条是独立请求还是别人的尾巴（旧数据一律读成独立请求，它们本来也只能是这个），`parent_task_id` 记着这份后置工作从哪次任务来。父任务的号是先查后写：库里真有那一行才连上，找不到就记成「不知道」，不会留下指向空气的链接（数据库自己也拒绝这种写法）。索引 `idx_task_records_parent` 在两个开库入口的列迁移之后才建——放进 schema.sql 里会赶在列存在之前跑，旧库直接打不开（#277 的老坑）。
- **钩子服务也按任务过日子**（`apps/plugin/src/server/post-work.ts`）。服务自己只登记一条进程记录；每个请求带的后置工作（`/index` 写索引、`/policy` 补审计）各自登记成 `entry="server"`、`origin="follow-up"` 的任务，活干完（或失败）才写结束时间和退出码。`/index` 的回话等这条记录收尾；审计不给它等——读策略的钩子只有 3 秒预算，等一次库写入会把「策略读不到」变成常态。`/purge` 是调用方自己要干的活，不算别人的尾巴，保持同步、不记后置任务。服务收到 SIGINT/SIGTERM 时先停收新连接，再等正在处理的请求和已登记的后置工作都结束（默认最多 10 秒，`ANS_SHUTDOWN_DRAIN_MS` 可调）；等不完就在 stderr 说清有几条还开着、退出码 1，并且不关库——活还拿着句柄，关掉会丢掉写到一半的那笔账，那几行留成「未收尾」让升级看见。
- **失败不会被记成成功**。审计函数照样 fail-open（写失败只告警、不打断调用），但把「写没写成」作为返回值给出来；索引写入逐条失败时把失败条数带出来，一条都没写成则任务行记 exit 1。以前这两条路径都会在报错之后记一条 exit 0，等于任务表替失败背书。
- **dsh 的索引写给了自己的等待上限**。这次写入现在排在工具调用里面（监听器会等它；宿主会不会等这个监听器没有在真实宿主机上重测），所以给了 2 秒，不再继承 IPC 的 5 秒默认——否则每次 `ans_*` 调用都可能多挂 5 秒。这条只对 dsh 这条路生效，其它宿主的钩子进程预算没动。
- **dsh 的索引写改成等服务的那一步**。项目索引原来是挂在 `tools/result` 上 fire-and-forget——宿主根本不 await 这个通知，写没写完整没人管。现在挪进 `tools/post-execute`（这个监听器会等；真实宿主是否也等待，未重测），MCP 调用自己的任务号从 `structuredContent.closeout` 带进工具值，写索引时作为 `parentTaskId` 交给服务端。
- **测试**：`packages/store/test/task-followup-migration.test.ts`（旧库开起来补列、旧行读成独立工作、真父行才连、陌生父号记成不知道、重放不动数据、库自己拒绝悬空父号、布局标记在列补完之后才写）；`apps/plugin/test/post-work.test.ts`（登记器契约含「返回式失败记 exit 1」和 drain 超时、真起服务跑 `/index` 与 `/policy`，断言索引行在回话前收尾、策略审计在后面自己收尾）；`apps/dsh-plugin/test/dsh-plugin.test.ts` 改成断言索引写已在 post-execute 里完成（不用 sleep 等）、父任务号往返。

### Changed

- **不再有「发出去就忘」的审计**。`/policy` 的两次 `emitConfigChangeAudit` 从 `void` 改成包进后置任务：行会在回话之后收尾，写失败记 exit 1，不再是没人知道结果的一行日志。
- **dsh 的 `tools/result` 不再做任何写**。宿主不 await 它，在那里写等于制造一条没人负责的任务；这条监听已删除，集成文档的表也改了。
- **注册接口 `registerTask` 多了可选的 `origin` / `parentTaskId`，返回的句柄多了 `parentLink`**（`linked` / `unknown` / `none`），让调用方能看出父号到底连上没有。
- **`emitConfigChangeAudit` 现在返回「写没写成」**（`Promise<boolean>`）。仍旧 fail-open，老调用方忽略返回值，行为不变；钩子服务用它决定任务行记 0 还是 1。

### Known limits

- **没在真实 dsh 宿主上复跑**。这次改的是「谁等谁」和「记在哪」，dsh 的单测用模拟 ctx 与本地假服务验证了顺序和父号，真实宿主的既有观察（预热门、摘要注入、`/index` 内容）仍按上一轮的记录，没有因为这次改动重新确认。
- **别的进程的任务号钩子服务看不到**。钩子进程只带着自己的会话号，服务端只能沿 dsh 那条路拿到 MCP 的调用任务号（五个 MCP 工具现在都带 closeout：#303 覆盖 `ans_chat`，#304 覆盖其余四个）；CLI/Codex/Cursor 等宿主的后置工作会记成「没有链接」，不是漏记，是确实不知道。
- **`task_records` 没有清理路径**。每来一次钩子写就多一行（一条 INSERT + 一条 UPDATE），这张表只增不减。它是 #302 建立的审计记录，清理策略（保留多久、按什么删）属于升级协调那张票，本票不擅自加删除规则——删早了会把以往的任务历史抹掉。
- **服务被强杀时后置工作仍是未完成**。SIGKILL 来不及写结束，那一行留着 NULL 结束时间，按 #302 的老规矩当阻塞上报，不自动清。正常停止信号先停止收新连接，然后等两件事都结束才关库：正在处理的请求（可能还停在读请求体，此时任务行都还没建）和已登记的后置工作；两件都在上限内结束才退出 0，否则退出 1 且不关库。
- **仓库里没有任何代码给钩子服务发 SIGTERM/SIGINT**。`apps/plugin/src`、`apps/plugin/scripts`、`apps/dsh-plugin/src` 里只有服务自己注册信号的那两处。也就是说，这套等待只在外部手工发信号或终端 Ctrl+C 时才会跑；Windows 上宿主一般直接杀进程，这条路径基本走不到——不是缺陷，但别以为 Windows 上也享受到了这份等待。
- **真停止信号、各宿主怎么对待它，一条都没实测**。停止信号收尾的两个分支用假依赖测过（`apps/plugin/test/shutdown.test.ts`），证明的是「按合同走」；规格 T4 说过「Windows 程序模拟 SIGINT 不等于真实 Ctrl+C」，所以这里不声称真 Ctrl+C 已验证。
- **默认 10 秒可能比某些宿主的宽容期长**。等待超时会被宿主强杀，那时退出码和 stderr 说明没人看得到。这条只是读代码推出来的，没有实测。

## Unreleased — #303: MCP 聊天也按次记账，取消不会假装活干完了

一句话说清：**以前 MCP 每问一句都记在整段对话的账上，聊得越久额度越少，取消之后也没人说得清后台还有没有活在跑；现在每问一次就是一个任务、一份自己的预算，会话句柄只管接着聊；取消只结束等待，结算和摘要做完任务才收尾，库里的记录才是准话。**

### Added

- **MCP 每次调用一个任务**（`mcp.ans_chat`）。装出来的 MCP 服务只登记一条进程记录（#302），它的业务活按次登记成任务；任务行要等后台摘要和观测写入走完才写结束时间和退出码（上游一直不关时那笔迟到的用量另说，见下）。新增的 `structuredContent.closeout` 顺手把这次是哪个任务、记录收没收尾、退出码多少写进回复里——看得见，不用去翻库。
- **任务接入点**（`apps/mcp/src/mcp-task.ts` 的 `withMcpTask` / `currentMcpTask`）：包一层就能让一个工具按任务记账；搜索、研究、独立整理此后由 #304 接入。
- **预算停下的回复能认出来**：`structuredContent.errorKind` 区分 `budget-rejected`（这次任务的额度不够）和 `budget-not-established`（声明了预算却建不起来）。这两种都不发模型调用，跟上游报错不再混成一句话。内核的错误事件多了个 `reason` 字段带这个分类，宿主不用靠猜文字。
- **测试**：`apps/mcp/test/ans-chat-task-budget.test.ts`（一次调用一个任务一份预算、续聊是新账、无句柄是新对话、拒绝/建立失败可区分、取消后收尾、搜索工具也登记任务）；安装后验收新增 C4 段：装出来的 MCP 跑两轮对话 + 一次无句柄新建 + 一次到上游之后才取消，再从库里核对四个任务都收尾、三次完成各自记账、取消那轮的预留结掉、会话账没被碰过。

### Changed

- **`ans_chat` 不再把额度记在会话上**（规格 S5）。有任务时既不给会话的 `[budget]` 行初始化，也不释放它——聊天句柄只负责恢复上下文。续聊不扣历史额度这件事从此在 MCP 上也成立了。声明了预算却建不起任务预算时照旧直接停，不放行成不计费（S9）。
- **MCP 的整理调用（`operation: "consolidate"`）也记在这次任务上**：材料来自哪段会话都不影响归属，不再偷选第一个来源会话，也不用会话账兜底。未迁移的降级路径（没有登记入口）保持原来的会话形式。
- **`wireTaskBudget` 挪进内核**，CLI 和 MCP 共用一套判断，`apps/cli/src/commands/chat-task-budget.ts` 只剩转发；store 新增 `createTaskRegistry()`，让任务行和任务预算走同一条连接。
- **取消那轮的退出码是 1**：答案没走完就不算干净完成，升级准入（#309）不会把它当成正常收工。运行开始前就被取消、一个模型调用都没发的请求也一样，记录里写的是"未完成"，不是"空答复"。
- **取消后的迟到用量有了交代**：跑到一半被打断、上游连接一直不关时，真实用量会在之后才结算。收尾前给它一个有时间上限的等待（250 毫秒，取消要快，一条永远不结束的上游连接等再久也没用），取消的回复里 `structuredContent.lateSettlement` 写 `settled`（账已经是最终的）或 `still-running`（上游没关，那笔稍后落账）。不会无限等，也不会假装已经结清。

### Known limits

- 死掉的 MCP 进程留下的任务预算预留不会被回收，也不需要——下一个任务开的是新账，死任务那行只是躺着。会话账那套按属主回收（#275）没有搬到任务预算上。
- 取消之后客户端拿不到回复（SDK 会丢掉被取消请求的响应）。"活干完了没有"要读库里的任务行；这一点写在 docs/mcp-server.md 的取消一节。
- `withMcpTask` 包了 `ans_chat`（#303）和 `search_web` / `research_web`（#304）；独立整理在 CLI 走 `cli.consolidate` 任务，MCP 的 `operation=consolidate` 记在这次 `mcp.ans_chat` 任务上。

## Unreleased — #301: 密钥录一次，CLI 和 GUI 入口共用

一句话说清：**以前 API key 只能放在环境变量里，没有 shell 环境的 GUI 宿主根本读不到；现在用 `ans auth set` 录一次，存进配置根下一份明文文件，本机同一账户的 CLI、MCP 和 GUI 入口都读它，而环境里显式给的值仍然优先。**

### Added

- **用户凭据文件**（`~/.ans/credentials.json`）：一次录入，本机同一账户的所有入口共用。文件里自带一句说明，写明它是明文、不是加密、也不是系统钥匙串。每条绑定到具体的 provider；模型用的 key 还绑定到录入时的端点，换了 provider 或端点就不发出去，要重新录。格式坏掉的文件不会被改写（那会丢别的 key），而是明确报错让人修或删。
- **`ans auth set <provider> [--endpoint <url>]`**：密钥从 stdin 读，终端里输入不回声，脚本里可以从管道喂进去。它永远不出现在命令行参数里，所以也不会出现在进程列表里。
- **`ans auth list` / `ans auth remove <provider>`**：列表只报「存了没有、绑到哪个 provider 和端点」，一个密钥字符都不打印；移除一条，或最后一条删完连文件一起删掉。
- **访问保护按平台各自的口径建立并核对**：POSIX 看 600；Windows 拿 `icacls /save` 导出的 DACL 解析着查——必须是受保护的、没有继承项、除了本账户（和管理员/SYSTEM）以外没有别的受托人。POSIX mode 不用来冒充 Windows 的 ACL 保证。保护建不起来或核对不过就明确失败，并且不会把明文留在盘上（发布后又核对失败时会把文件删掉）。
- **`ans doctor`** 报出凭据文件的位置、里面有几条、以及每个信息源当前用的是环境变量还是这个文件；文件坏掉记 FAIL 而不是当成「没有 key」。
- **安装后验收新增 G 车道**：装出来的 `ans auth set` 录一次，然后在清空 `ANS_LLM_API_KEY` / `OPENAI_API_KEY` 的情况下，CLI 和 MCP 各跑一轮真实对话，断言上游收到的 `Authorization` 头就是录进去那把；再把环境值设成另一个值，断言它压过文件；同时查文件明文说明、平台访问保护、列表与 doctor 都不打印密钥值。

### Changed

- **密钥来源顺序**：`ANS_LLM_API_KEY` > 用户配置里的 `env_key` 间接引用 > 该 provider 自己的环境变量（`OPENAI_API_KEY` 等）> 用户凭据文件。前两者语义不变；`env_key` 指向的变量没设时，现在会继续往下找，不再直接放弃。第三层是必须的：没有它，存过 key 的人导出的 `OPENAI_API_KEY` 会被悄悄忽略（解析出来的 key 会当成显式值传下去，pi-ai 就不再回退自己的环境变量）。
- **provider 绑定检查从「只有项目文件选 provider 时」扩到所有层**：原来只在 project 层改 provider 时拦截，把 provider 从 `ANS_LLM_PROVIDER` 或 `--llm.provider` 改掉则不拦，同一个 key 照样会发给另一家。现在按两层定：用户文件声明了 provider，就以它为准；没声明但 `env_key` 写的是某家规范变量名（`ANTHROPIC_API_KEY` 等），就以这个变量名代表的 provider 为准。两种情况只要和实际生效的 provider 不同就拦。用户文件里声明了 `base_url` 的 `env_key` 同样按端点绑定，别的层把端点挪走也会拦。拦截就是不给 key（`apiKey`/`envKey` 都是空），不只是打一行警告。名字不属于任何已知 provider 的自定义变量（如 `MY_CUSTOM_KEY`）维持旧行为。
- **搜索臂的密钥在装配处解析并传进去**：`createEngine` 接受一个 `searchCredentials` 解析函数，CLI 和 MCP 都传同一份（环境优先，其次凭据文件）。Tavily/Exa/AnySearch 三个客户端因此能收到存起来的 key，而不是只能靠各 SDK 自己读环境变量。`CompositionResult` 多了 `credentialSources`（每个臂的 key 从哪来，不含密钥值）；凭据文件本身的告警直接写 stderr，不进返回值。
- **`ans llm`** 的 Sources 行会显示 `apiKey=credentials`；`ans llm check` 区分「环境给的 / env_key 间接引用 / 凭据文件」；`ans llm set` 的提示改成指向 `ans auth set`。

### Known limits

- **Windows 的 ACL 路径只在本机（Windows 10/11，英文系统）实测过**：`icacls /save` 导出的 SDDL、`whoami /user` 的 CSV 解析、以及拒绝对继承项的判定都按实测格式写。非英文 locale 下 `icacls` 的措辞可能不同，但解析走的是 SDDL（语言无关），只有报错文本会变。远程 CI 的 windows-latest 会再验一遍。
- **不新增系统钥匙串，不读别的软件的登录文件**：这次就是一份明文文件，规格 S2 明确要求这样，并明确不做 OAuth/系统钥匙串。
- **搜索端点的绑定只覆盖模型 key**：Tavily/Exa 的端点由各自 SDK 固定，anysearch 走 `ANYSEARCH_ENDPOINT` 环境变量。给搜索 key 加端点绑定会引入一个规格没要求的产品选择，所以 `--endpoint` 对搜索类信息源直接拒绝并说明。
- **旧的 `~/.anysearch-cli/config.toml` 里的 `env_key` 仍然有效**：两种方式并存，没有迁移动作，也不需要用户改已有配置。


## Unreleased — #310: 旧库先备份再迁移，失败不丢数据

一句话说清：**以前打开旧布局的库直接在原地改结构，中途出问题没有回头路；现在动库之前先用 SQLite 自己的一致快照拍一份完整备份，迁移做到可重复、可核对、可诊断，备份做不出来就拒绝动库。**

### Added

- **迁移前备份**：打开旧库（缺新布局标记的库）之前，先用 `VACUUM INTO` 做一份一致快照，落在 `<数据库>.pre-migration.db`。快照走 SQLite 的备份通道，活着的 WAL 里已提交的数据全部收进来——直接复制主文件那种「备份」过不了这条。旁边配一份 JSON 记录：时间、字节数、sha256、来源布局、兼容声明，恢复前可以核对。备份闸按会话表判：只有带着会话表、又缺新布局标记的库才需要快照；纯观测这类没有会话结构的库重复打开不会被当成旧布局整份复制。
- **库布局标记**：`store_meta` 表里的 `store_layout` 行。会话 store 等全部结构改动落盘之后才写，写入在初始化重试窗口内——瞬时的库锁竞争不会再把启动打断；任务登记器若是库的创建者，标记随 schema 同一事务原子写入。创建者按「打开时库里没有任何会话表」判定——新装首命令里权限脚本先建出的 0 字节占位文件、纯观测库都算在内，不会把空壳库误判成旧布局再拍无用的快照。有这行，重复打开就不用再动；没有它，下次打开先备份再装配。三个开库入口（会话 store、观测 store、任务登记器）都走同一道备份闸。
- **doctor 的数据库迁移状态节**（新的第 5 节）：只读探测，不装配不迁移。报当前是哪种（新布局/旧布局/还没建库/纯观测），备份放在哪、何时做的、校验值是什么，并附带明确警告——回退旧程序前要手动恢复备份，先把库文件连同 -wal、-shm 伴生文件一起挪走再放备份（只覆盖主库、留着旧 -wal 会把库弄坏），恢复会丢迁移之后新写入的数据，旧版本程序没对这个布局做兼容确认，先别拿它打开迁移后的库。探测用只读连接打开库，改不了任何文件。Domains 节顺延为第 6 节。
- **测试**：`packages/store/test/pre-migration-backup.test.ts`（快照先于装配、备份是迁移前状态、WAL-only 数据进快照、幂等、备份失败拒启动、诊断只读）；安装后验收 F 段扩充（装好的产品打开模拟旧库，断言备份文件、JSON 记录、重复打开不动备份、doctor 报告）。

### Changed

- **打开旧库的顺序变了**：先备份、再装配。以前构造器一上来就切 WAL 改库；现在 WAL pragma 之前先过备份这道闸。备份失败（磁盘满、没写权限、库文件损坏）的启动会明确失败并给修复方向，不再继续迁移。
- **备份的发布在源库的跨进程写锁里做**：快照先写进只有自己知道名字的临时文件（用收紧的 umask 创建，从第一个字节起仅属主可读），发布时在源库写锁（BEGIN IMMEDIATE）内检查 canonical 名字还不存在，再转正（文件系统支持硬链接时用硬链接，不支持时用锁保护下的改名），随后提交。别人发布过就绝不覆盖，拍晚的一方把自己的快照整个弃用；锁竞争超过有界重试窗口就拒绝启动，不带保险动库。遗留 -wal 无法只读打开时，doctor 如实报「打不开」而不是偷偷用可写连接去看。
- **验收 F 段的模拟旧库造假方式更新**：要把 `store_meta`、`task_records`、`task_budgets`、`process_records` 一起删掉，模拟才成立——不删的话库会被当成已是新布局，备份永远不触发，那段验收就名存实亡。

### Known limits

- 兼容声明只覆盖已知样本：仓库内的模拟旧库材料，加上 #295 原型阶段核实的 npm 0.2.0 发布包布局。拿真实 0.2 包装库再升级的端到端组合（规格 N1 场景）还没执行，声明里如实写着「pending」，不冒充验证过全部历史版本。
- 备份失败即启动失败：这是拿可用性换数据安全——修好磁盘空间或权限之后重试就行，库本身没有被动过。
- 恢复只能手动做：怎么挪文件（先停进程，当前库文件和 -wal、-shm 伴生文件一起挪走，再把备份放到原位）、会丢什么，都写在 doctor 输出和记录文件里，工具自己永远不会把备份写回去。
- 并发场景下两份备份的竞争这样处理：谁先在源库写锁内把 canonical 名字占住，那份就永远不被换掉——不管文件系统支不支持硬链接，改名路径同样在锁保护下，不存在无锁覆盖的窗口；拍晚的一方把快照整个弃用，宁可少一份也不换掉权威那份。跨进程的端到端并发备份不单独设测试，跟随冷启动家族的既有覆盖；写锁争用走有界重试，耗尽即拒绝启动。

## Unreleased — #298

- `@anysearch-cli/cli` now builds and carries CLI, MCP, hook service and hook commands together, with domain and host resources. `ans mcp` uses this installation rather than a sibling repository directory.
- Public commands support `--installation` for build commit, installed location, version and entry role. Node 22.19.0 is the minimum; vector support remains an optional peer.
- Clean-install and installed A–F acceptance now install the complete product only. Old three-package migration remains #311. Remote checks are required before declaring this work accepted.

## Unreleased — #305: 项目索引和网址规则跟着明确项目走，辅助服务按安装身份发现

一句话说清：**以前项目索引查的时候不带项目条件，网址规则看的是服务进程启动目录；现在读写都带明确项目，规则按请求里的项目解析，令牌和地址由安装统一发布，钩子不再靠固定端口和每个目录各一份令牌碰运气。**

### Changed

- **项目索引读写范围一致**：`ProjectIndexStore.search` 必须带项目范围，一个项目是默认，多个项目才是明确的跨项目读；去重和清除本来就按项目，现在查询也跟上了。服务端 `/recall`、`/index`、`/purge` 都要求请求里写明项目，找不到项目根（Git 根或 `.ans/config.toml`）就直接 400，不再写进空项目桶或读别的项目。
- **一个用户级索引库**：项目索引默认放在 `~/.ans/project-index.db`（`ANS_PROJECT_DB` 仍可覆盖），服务端、CLI 和钩子写读同一个库，靠 `project_path` 列分项目。
- **网址规则按项目解析**：`GET /policy?project=<根>` 读那个项目自己的 `domains/default.toml`，缓存写到该项目的 `<项目>/.ans/policy.json`；没有项目就不给规则，钩子按拿不准就 `ask` 处理。服务进程启动目录不再代表所有请求。服务启动也不再因为启动目录的 TOML 坏了拒绝启动：策略在请求时解析，解析失败且该项目没有可用缓存时返回 500，钩子照样按 `ask` 处理；有缓存就按旧缓存继续并在 stderr 告警。
- **安装级服务发现**：令牌固定到 `~/.ans/server-token`，服务启动后把实际监听地址写进 `~/.ans/server.json`；默认端口被占就换空闲端口并照常发布。钩子、dsh 和 MCP 的召回回退都读这两样，不再每目录生成令牌、也不再猜端口。
- **项目身份不明就说不可用**：钩子在找不到项目根时不预热、不索引，PostToolUse 的摘要里标明 `indexNote`；Antigravity 给多个工作区且没有明确 cwd 时，项目身份记为未知、不再拿第一个工作区代表全部（`.mdc` 和待注入文件仍写到宿主给的第一个工作区，那是宿主自己的文件位置，不冒充项目身份）。MCP `recall_memory` 新增可选 `projectPaths`，明确列出项目根时只读这些项目（`projectIndexNote` 说明读不到的原因）；stdio 用宿主工作目录，HTTP 服务没有每次请求的工作区，默认不发项目，dsh 会把自己的工作区显式带上。
- **发现逻辑只有一份**：令牌、数据目录、`server.json` 读取和 `resolveServerEndpoint` 放进 `@anysearch-cli/store/local-service`，插件服务端、钩子、dsh 和 MCP 共用，避免两边各写一套端口/令牌规则。

### 迁移说明

- 旧版本写在 `<项目>/.anysearch/project-index.db` 的索引不再读取。项目索引是从工具输出派生的缓存，重跑原来的搜索或研究就会重新写入；研究资料库（`ans` 的会话与知识库）和旧账都不动，也没有删除任何旧文件。

### 测试

- `apps/plugin/test/project-scope.test.ts`：用现有 NBA/Knicks/Brunson 材料做 N2——A/B 两个项目默认互不可见，明确 `projects` 才复用 A；服务端拒绝无项目请求，规则按项目返回，清除只动指定项目。原有检索相关性、payload 去重和 bearer 认证断言保留，策略缓存的完整性和回退断言仍在 `policy.test.ts`。
- `apps/plugin/test/server-discovery.test.ts`：令牌固定在安装目录、环境变量优先、`server.json` 只收本机地址、进程没了就不再用旧地址。
- `apps/mcp/test/recall-project-scope.test.ts` 与 `recall-http-scope.test.ts`：MCP 召回带上当前项目，`projectPaths` 明确替换范围、要求绝对路径、先去重再限最多 10 个、任一路径无效就整体不可用；共享研究库不受项目隔离影响；HTTP 传输没有每次请求的工作区时明确报不可用。

## Unreleased — #302: CLI 聊天一次执行一份预算，回答完尾巴也收完

一句话说清：**以前 CLI 聊天的额度记在会话头上，续聊会被历史支出挤兑、账也分不清是哪一次跑的；现在一次执行就是一条任务、自己一份预算，主程序还把每条 CLI 命令的任务登记了起来。**

### Added

- **任务预算（新账目形式）**：一张 `task_budgets` 表，按任务号记账，和会话的 `budget_ledger` 完全分开。`ans chat` 一次执行建一条：这轮的主调用、上下文压缩、记忆摘要/重判、迟到结算、内部搜索，全都落在这条任务账上；换次执行就是新账，续聊不再被历史额度挤兑，会话那边的历史账一个数都不动。
- **任务与进程登记**：`task_records`（每条命令的执行，记身份、属主、结束时刻和退出码）和 `process_records`（进程的存活期）分两张表。CLI 主程序在派发层统一登记——以后往命令表里加新命令自动就有登记，不用再单独写登记代码。常驻 MCP 的存活期只会是一条进程记录，不再可能被当成一条永远完不成的任务。
- **收尾不漏尾巴**：CLI 聊天收尾报告新增 `[task-budget]` 行，排空后台写入之后读这条任务自己的账——回答显示完、锁释放完、flush 完了之后才落的账都在里面。旁边还有一行 `[session-budget] conversation history`，把会话的历史账（累计）单独报出来：本次和累计分开看，两行不混。
- **测试**：`packages/store/test/task-budget.test.ts`、`task-registry.test.ts`，`packages/kernel/test/pi-runtime-task-budget.test.ts`、`engine-task-budget.test.ts`，`apps/cli/test/chat-task-wiring.test.ts`；安装后验收新加 C3 车道（装好的包真跑两轮同会话聊天，查三张表）。

### Changed

- **声明了预算却建不起来时，聊天直接停**：域里声明 `[budget]` 但任务预算建立失败（任务没登记上、建行报错）的运行，现在在打第一个受控调用之前就停，报结构化错误。旧版本会放行成不计费继续跑。未声明预算的行为不变（照常跑，只是不计费）。
- **任务账下调用额度拒绝变成硬停**：迁移到任务账的 CLI 聊天里，调用额度不够的运行不启动（和 token 额度的硬停一致）。会话形式的软拒绝（#178，拒了继续跑、这次调用不计费）原样保留给没迁移的调用方（MCP 聊天、整理），它们由后续票迁移。
- **登记失败只警告不拦命令**：任务登记本身坏了（库打不开之类）时命令照跑、stderr 提一行——唯一例外是声明了预算的聊天：约束建不起来就不该变成无约束执行。
- MCP `ans_chat` 与整理路径完全不动：它们继续用会话账，等 #303/#304 各自迁移。

### Known limits

- 任务预算按次记账，不做严格美元账单封顶——美元仍是按价目表估算或服务端报价，如实标注来源。
- 升级准入（升级时暂停新任务、等收尾）是 #309 的事，本次只把登记做好、把角色分好（business / management），没有实现准入闸门本身。
- MCP 侧（常驻进程的 ans_chat 任务化）是 #303；搜索/研究/整理的任务化是 #304。

## 0.2.0 — 2026-11-16（把调研记忆接完整：会话、入库、整理、纠错、摘要、并发都打通）

这个版本把 [#255](https://github.com/Xxx91n/anysearch-cli/issues/255) 那十二张票全部落地。一句话说清：**以前 `ans chat` 和 `ans_chat` 搜到的东西记不住、整理会乱、摘要来源不明；现在这条链子从头到尾接上了。**

### Added

- **完整的 PI 1.5.1 SDK**（#258）。CLI 和 MCP 都走真正的 `AgentSession`：会话记录、恢复、上下文压缩交给 PI，研究资料还在 SQLite 里。以前只升级了底层包，会话能力没真接上。同时改成 ESM 打包——pi-coding-agent 只导出 `import` 入口，CJS 根本加载不了它。
- **真实上下文窗口**（#258）。声明多少就用多少：`ANS_LLM_CONTEXT_WINDOW=1048000` 就按 1048000 算预算和压缩水位。填错（比如 `1e3`）直接报错退出，不再静默当成 128K。
- **内部搜索的结果会入库**（#259）。以前模型在 `ans_chat` 里搜到的东西只在这一轮可见，下一轮、别的会话、`recall_memory` 都查不到。现在写进 `retrieval_results`，记在当次会话 id 下，跨会话能召回。
- **按范围整理**（#260）。`ans consolidate` 和 MCP 的 `operation=consolidate` 共用一套规则：必须给 `--session` 或 `--memory`，没给就退出码 2，不会退化成整理全库。`--dry-run` 走同一条路但不落库。
- **单证据纠错**（#261）。一条可靠的新材料就能改已有知识，不用等凑够一批。但只允许改已有知识、不新建；改之前要过"同一事实"和"证据可靠"两道判断。拒绝时把旧知识、新材料、来源、判断理由、下一步该查什么都交回来。
- **并发纠正最多重判一次**（#262）。两个会话同时改同一条知识时，写之前重读当前版本，最多重判一次。仍然冲突就返回双方证据，不按写入顺序偷偷选一边。
- **摘要记录来源**（#263）。摘要会记下它读过哪些材料、哪些知识行。以后某条事实被纠正，能顺着这张表找到受影响的摘要，暂停它的注入，等重建。
- **摘要按当前来源重建，保留原任务要求**（#264）。暂停的摘要不会自己恢复，要按当前有效资料重建，同时保留用户原话和后来的明确修改——任务目标不会因为知识刷新而漂走。
- **旧摘要按需补来源**（#265）。老版本的摘要没有来源记录。第一次要用时去查原始对话和资料版本：找全了就重建并补上来源，找不全就标"不完整"当查证线索，不当成当前结论。
- **装好的包真能用**（#267）。新加 `scripts/installed-acceptance.mjs`，拿打完的 tarball 装出来再跑：启动 MCP、对话、续聊、并发冷启动、整理、跨会话召回、打开旧库。接在 CI 的 `install-smoke` job 里，每天自动跑。

### Fixed

- **空库同时启动会随机丢进程**（#257）。两个进程同时开一个全新的库，以前哪个先改库另一个就可能直接 `SQLITE_BUSY` 挂掉。现在初始化阶段有限重试（每步最多 5 次，间隔 100/200/400/800 毫秒），撑不过去明确报错，不假装成功。
- **长任务被误当死锁抢走**（#266）。同一会话的跨进程锁以前只看心跳，长但健康的任务会被抢。现在校验持有者身份：本机确认进程还活着就绝不抢；确认死了立刻恢复，不用等满十分钟。
- **崩溃后预算额度不放回**（#275）。被 SIGKILL 杀掉的进程走不到 finally，它的预留额度永远占着，后来的运行被误报"预算耗尽"。现在按属主回收——能证明那个进程已经没了才放回。
- **多行注入块混进任务要求**（#286）。材料里的内容如果带换行，注入到 prompt 里会被当成用户写的任务要求。现在按写入记录剥掉。
- **中英文两种写法认不出是同一个对象**（#277）。字符相似度对中文和拉丁字母之间恒等于 0，永远判断不了。现在支持在域配置里写死映射（`[entityAliases]`），模型提出的候选进复核队列，不会自动合并。

### Changed

- 全包版本 0.1.2 → 0.2.0（9 个 `package.json` + `plugin.json` + ship-gate 的发布锁定版本 + 两处 `clientInfo`，同一个 commit）。这个版本同时带上下面那些 Unreleased 条目。
- **发布检查多了一条**：`install-smoke` job 里加了车道本身和一条解析器自测（`--self-test-parser`，不需要搜索 key，几秒跑完）。
- `docs/acceptance-267.md` 记录 D1—D14 / T1—T6 逐条对照：哪条这次真跑了、哪条沿用旧结果、哪条没跑。

### Known limits

- **需要真实搜索的那条车道在 CI 里会跳过**：仓库只配了 `TAVILY_API_KEY`，且那个 key 的额度已用完。跳过时会写明是哪个源失败，不装成通过。
- **`coldstart-race.test.ts` 在 Windows 上偶发超时**：见过两次，都是 71 秒左右超时，两次重跑都过。已记录，未改。
- **按活动拆分的用量还没做**：主运行、压缩、记忆摘要、整理、重判各自花了多少，装出来的产品返回结构里没有这份明细。
- 真实模型的判断力、真实账单金额、真实缓存命中率，这条车道都证明不了——它用的是本地假端点。

## Unreleased — #259: 搜索资料入库，跨会话能召回

### Fixed

- **`ans_chat` / `ans chat` 里搜到的东西以前根本没进资料库**。内核那条内部 `search` 工具只把结果交给模型看这一轮，没调 `store.saveResults`，所以下一轮、别的会话、甚至 `recall_memory` 都查不到上一轮搜到的东西——要么重新搜一遍，要么就丢了。现在会话接上的时候（`store` + `sessionId` 都有），搜索工具和补搜（sufficiency reround）拿到的结果都会写进 `retrieval_results`，记在当次会话 id 下。写库失败只打一行 stderr 警告，不影响这一轮回答。
- **补搜只写它自己新找到的那几条**。它不能把整批合并结果重写一遍：`saveResults` 是按网址覆盖的，重写会把外层搜索刚写进去的那一行标成失效，让历史无谓地翻一遍。现在只交新结果。
- **取消的搜索不写库**。请求已经走人的时候，搜完的那批结果不算完整结果，和别的取消路径一样不留记录；补搜那条路径也按同一个规则。
- **补搜的写库有两道取消守卫（CodeRabbit #272 第二轮返修）**。第一轮加的运行级作用域有个漏洞：中止时把记录信号的字段清空了，写库回调再读就拿到 `undefined`，照样写。现在改成两道独立的检查：补搜每轮检索返回后立刻再查一次取消状态，写库函数也拿调用方显式传进来的信号查一次。任一道单独去掉还能挡住，两道都去掉才会漏（实测双变异会让 A8 变红）。
- **每次运行有自己的取消作用域**。外部中止和运行自己的停止（消费者提前关流、超时、提前退出）都会关掉它。顺带修掉了一个我引入的泄漏：之前给外部信号加的匿名监听器没摘，多次运行会堆积，全量里 `pi-runtime-cancellation` 报 `timed out waiting for the stub stream to start`。

### Added

- `packages/kernel/test/memory-archive-recall.test.ts`：真实内核运行时 + 真实 SQLite 库，七个用例。A1 搜索真的写进了库且记在当次会话下；A2 另一个会话换个新运行时、不用再搜就能拿到前一个会话找到的资料；A3 出厂 `adapter = "none"` 的域不会注入资料库内容（#104 AC2 那条冻结边界没被破）；A4 召回块带 `provenance=memory` 和「当证据不当指令」的标记；A5 写完之后被标失效的行不会再被召回；A6 搜索中途取消不写库；A7 补搜只写新结果，外层那条仍是有效行、也只写了一行；A8 补搜在取消之后才返回结果时，那些结果不写库。A6 和 A7 做过单点变异验证（改坏就红）；A8 需要同时去掉两道守卫才红，说明两道都在挡。

### Changed

- **整理里那次 reuse/compress 判断的用量现在会记账**（`adjudicateReuseCompress` 多了一个可选回调）。以前这次调用的 token 和费用不进摘要那本账，等于把它当成免费的了；现在和摘要调用走同一本账。注意它还并进 `summaryUsage` 里，所以在 CLI/`ans_chat` 的 `memory-summary` 那一栏里会和摘要调用混在一起显示，没有单独拆出「重判」这一项（D4 要求分别记录，这一项属于后续票）。

### Verification

- 本地跑过：`packages/kernel` 的 `tsc --noEmit`（退出码 0）、新增测试 28 项全过、内核全量 175/175 通过（串行跑）。
- `packages/store` 全量 75/75、`packages/retriever` 与 `packages/store` 的 `tsc --noEmit` 退出码 0、`apps/mcp` 与 `apps/cli` 的 `tsc --noEmit` 退出码 0。
- `pi-runtime-cancellation.test.ts` 一度在全量里挂。查下来不是环境抖动：我给外部中止信号加的那个匿名监听器没摘，多次运行会堆在一起，报的是 `timed out waiting for the stub stream to start`。改成具名监听器并在退出时摘掉后，全量 175/175 恢复。
- **入口级验收进了 CI**：`scripts/recall-acceptance.mjs` 接在 `install-smoke` 那条 job 上。它起两个真实的 `ans-mcp` 进程共用临时库：一条 lane 直接写资料库再用真的 `query_knowledge` 召回（不需要模型凭据），另一条 lane 走真正的 `ans_chat` 内部搜索再由另一个会话召回（只在有 LLM 环境变量时跑，没有就明写 SKIPPED，不假装通过）。本地用 CI 产物（`gh run download` 拿到的 `tarballs-ubuntu-latest`）跑过，两条 lane 全过。
- 依赖安装用了 `PNPM_CONFIG_MINIMUM_RELEASE_AGE=0`（锁文件里 2026-11-10 那批包还在 48 小时窗里，要到 2026-11-12T19:41Z 才解锁）。没有改仓库的版本策略，也没动锁文件内容。
- 按约定本地不编译：`pnpm -r build`、`ship-gate`、CLI/MCP/plugin 的测试留给远端 CI。
- **本票没在真实 MCP `ans_chat` 入口上跑一遍**（T1 那条要求）。这里测到的是内核运行时这一层；真实入口要走 CI 或单独授权后的真机验收。
- **消费者关流那条端到端时序仍没有稳定测试**。A8 改成在 gate 层驱动（检索卡住 → 取消 → 检索返回结果），这样时序可控；但「消费者关流时补搜仍在飞」的整轮时序，生成器 `.return()` 和补搜完成之间没有确定先后，写不出稳定用例。所以整轮层面只算改了代码。

## Unreleased — #257: 空库同时启动可靠完成（冷启动有限重试 + schema 一次成型）

### Fixed

- **两个进程同时开一个全新的库时，不会再随机死一个**。以前哪个进程先改库，另一个就可能直接拿到 `SQLITE_BUSY: database is locked` 然后启动失败，宿主那边看到的就是 MCP 服务时不时少一个。现在初始化阶段遇到忙/锁会有限重试，撑不过去就明确报错，不会假装启动成功。策略写死在 `packages/store/src/sqlite-init.ts`，不走环境变量，发出去的版本不会因为谁设了个变量就变成另一套启动契约：每个步骤最多 5 次（首次 + 4 次重试），间隔 100/200/400/800 毫秒，初始化期间 SQLite 自己的等待降到 500 毫秒（原来是 5000）。窗口是**每个 store 各一份** 6 秒（过了这个点不再开新重试，正在跑的那次自己跑完）；`createEngine()` 先开会话库再开观测库，所以两边同时被占用时最多约两轮窗口，不是总共 6 秒。只重试 `SQLITE_BUSY` / `SQLITE_LOCKED` 及其子码——带别的错误码的不重试，只有拿不到错误码、只能看文字的才按 `database is locked` 兜底；`CANTOPEN`、约束冲突、只读库、IO 错误都原样立刻抛。重试次数或窗口耗尽时抛的是包装过的错误，但真实的 busy 错误连同 `code` 一起挂在 `cause` 上，不会被吞。
- **整段 schema 改成在一个 IMMEDIATE 事务里一次落地**。这是复现过程中发现的第二个故障：两个进程同时建 FTS5 虚拟表时，会撞上 `SQLITE_SCHEMA: vtable constructor failed: …_fts`。它不是忙错误，按规定不该重试，所以修在根上——要么整套表建好，要么一个都不建，另一个连接在事务上排队等，而不是两边边建边抢。初始化完把连接的 `busy_timeout` 恢复到 5000，普通读写不受影响。
- **列迁移不再无差别吞错**（行为变更，老库会受影响）。原来 19 条 `ALTER TABLE ADD COLUMN` 都是 `try { … } catch {}`，任何错误都不吭声地跳过。现在只吞「`duplicate column name`」（那正是新库已经建好这一列的重复执行情形），其他错误照常往上抛。这样出错时启动会失败，而不是带着一个半迁移的库声称启动成功。这是本票「不会输出 database is locked 后继续宣称启动成功」的直接延伸。
- **三处故意 fail-open 的 catch 现在分辨失败类型**：预算去重、预算唯一索引、链锚点 bootstrap 遇到数据问题时照旧降级成 warning 继续启动（原有 D6 行为不变），但忙重试耗尽会抛出去让启动失败，不再出现「打了 database is locked 还继续启动」。
- **`access_events` 重建迁移的外键开关改成一定会恢复**（CodeRabbit 指出的真问题）。原来 `foreign_keys = OFF` 之后直接跑事务，失败了就不再恢复；以前失败会让连接随构造函数一起死掉，无所谓。但加了启动重试之后这条连接是活的，而且重试会再次进入这个函数——如果另一进程已经把表重建好，形状检查会在取得写锁之前就返回，于是外键永久停在 OFF，级联删除会静默失效。现在开关包在 `withForeignKeysOff()` 的 `finally` 里，形状检查也移进事务内（避免拿到过期结论）。
- **退避跨过窗口时不再开新尝试**（CodeRabbit 指出）。原来只在睡眠前检查期限，第四次失败时若只剩 50ms，会先睡 800ms 再发第五次，违反「过了这个点不再开新重试」的书面契约。现在睡完再检查一次，超时就用同一套包装抛错。

### Tests

- `packages/store/test/sqlite-init.test.ts`：重试策略本身的单元测试——哪些错误可重试（含「带非忙错误码的不重试，哪怕文字里有 locked」）、退避正是 100/200/400/800、次数上限、墙钟上限、耗尽后 `cause` 和 `code` 都还在、非忙错误一次就抛且保持原始对象、`duplicate column name` 不算忙错误。还覆盖 `beginInit`/`endInit` 真的在 500 ↔ 5000 之间切换，以及 `execDdlAtomically` 三种情形：正常脚本全建成、第三条语句坏掉时整段回滚且一张表都不留、幂等脚本重复执行不重复建。
- `packages/store/test/coldstart-race.test.ts`：两个真实进程抢一个全新库，5 轮，每轮两个都初始化成功；每轮查 `integrity_check`、`journal_mode=wal`、21 张表、两个 FTS5 索引、5 个触发器、9 条 edge pattern 种子、单条链锚点、观测库 `user_version=2`，确认没有半初始化残留。另有三个确定性用例：锁 1.5 秒能被重试撑过去；锁 30 秒会如实失败并保留 `SQLITE_BUSY`；路径不可打开时立刻报 `SQLITE_CANTOPEN`、不烧重试退避。
- `apps/mcp/test/coldstart-race.test.ts`：宿主能看到的那一层。两个真实 `ans-mcp` 进程、5 轮、每轮都走完 `initialize` 和 `tools/list` 并拿到 5 个工具，不是“进程还活着”就算过；每轮再查一遍库的结构完整性。
- `packages/store/test/fk-restore-after-migration.test.ts`：老库（legacy 3 列 `access_events` + 已加过链列的形态）打开时真的走重建分支，断言重建后外键仍为 ON、`memory_id` 已可空、级联删除真的生效；另有一段确认「锁住时启动如实失败」，并说明那一段到不了重建步骤。
- 短锁用例改成三步，把「重试真的发生了」变成观测而不是推断：子进程先用一次抛弃式探测（`busy_timeout=500` 上试 WAL 切换）确认自己确实撞上了锁并上报 `sawBusyBeforeOpen`；父进程收到信号后继续持锁 2.5 秒再放；最后只用子进程自己测的「构造器耗时」（`openMs`，不含 tsx 加载）做上限断言。验证过：把 `INIT_RETRY_MAX_ATTEMPTS` 临时改成 1，这条立刻变红（`sawBusyBeforeOpen: true` + `openMs 2192`），改回 5 就恢复。
- 长锁和 `CANTOPEN` 两条的耗时上限也改用 `openMs`，不再用包含进程启动和模块加载的 `elapsedMs`——后者在负载高的机器上可能自己就超过 5 秒，让断言在功能正确时误红。
- 修复前的观察如实记着，而且两次量出来的结果不一样：一套是两进程同时走 `new Database` + `journal_mode=WAL` + `exec(schema.sql)`，20 轮撞到 1 次 `SQLITE_BUSY`（位置在 `Database.pragma`）；另一套是走真实的 `SqliteSessionStore` + `SqliteObservationStore`，30 轮一次没撞到，接着跑到 60 轮才撞到 1 次 `SQLITE_SCHEMA: vtable constructor failed: retrieval_results_fts`。修复后用同一套真实 store 路径加跑到 40 轮（80 个进程），0 失败。
- 这些数字都是采样，不是必现证明，也不是因果证明：修复前 30 轮可以一次都不撞，所以无法宣称「修复后跑 40 轮通过」就等于「原故障已被修掉」。真正不依赖运气的是上面那三个锁用例——锁在窗口内一定被重试撑过去，锁超过窗口一定如实失败。
- 「关掉重试也会启动成功」这一情形**确实观测到了，而且如实记在这里**：主干的构造函数里没有任何忙重试（`git show 5e60a776e1961144e98d6c33c1506bca6f1843c7:packages/store/src/session-store.ts` 的构造段只有 `busy_timeout = 5000`，没有重试循环；同文件别的批量写入路径另有一套 8 次重试，那是 `backfill` 用的，跟冷启动无关），所以上面那两次修复前测量就是「冷启动没有重试」的对照组。其中 30 轮两进程冷启动一次故障都没复现，这一轮不能说「重试救回了故障」；只有后来 60 轮撞到那 1 次 `SQLITE_SCHEMA` 才算看到故障本身。所以本轮的因果证据只到「有锁时会重试撑过去 / 锁太久会如实失败」为止，不到「原有竞态已经被消除」。
- 本票**没有**临时加一个关重试的开关再跑一遍：策略是硬编码常量，加开关只会多一条没人长期验证的路径，而 `#255` 已经明确记录「测试用屏障、原型回退开关等不自动成为正式产品接口」。

### Verification

- 本地跑过并通过：`packages/store` 的 `check` + `test`（73/73）、`apps/mcp` 的 `check` + `test`（16/16）、`packages/kernel` 的 `check` + `test`（170/170）、`packages/retriever` 与 `packages/embedding` 的 `check` + `test`，以及 `pnpm -C packages/store eval --offline`（126/126，verdict=warn，与改动前同一指纹）。
- **没在本地跑、留给远端 CI 的**：`apps/cli`、`apps/plugin`、`apps/dsh-plugin` 的 `test`（它们要 `dist/`，本票按约定本地不编译），`pnpm -r build`，`node scripts/ship-gate.mjs`。所以「标准门禁全过」这句话现在还说不出口，要等 CI 结果。
- 这台机器的实测数值也写进了 `sqlite-init.ts` 的注释：单个 `journal_mode=WAL` 尝试在库被别的连接独占时约 1.2–1.4 秒就失败（`busy_timeout` 不管用），锁 30 秒时一个 store 的初始化约 7 秒、5 次尝试后放弃。所以每个 store 的真实上界约 7.5 秒，不是“5×500ms + 1500ms 退避”算出来的 4 秒；两个 store 都卡住时约两倍。

## Unreleased — #20: dsh 审批通道真机验收（沙盒，四种结果都跑通）

### Added

- **`scripts/dsh-approval-acceptance.mjs`**：一条命令把 dsh 审批通道从头跑到尾。脚本先从源码构建并打包 `apps/dsh-plugin`（`lib/` 不进仓库，全新检出也能跑），按 `web` 和 `headless` 两个模板各建一个独立 profile，装插件，配好模型路由，再起本地的 anysearch 策略服务和 `ans-mcp`，最后用浏览器真点一轮对话。跑完读会话日志里的 `approval/asked`、`approval/decided` 和工具结果，逐项核对：允许一次就真的执行工具；拒绝时模型拿到的是拒绝错误，不是检索结果；停止生成记成撤回；headless 没有审批通道时按“拿不准就拒绝”收尾。需要 Node 22.15 以上，因为会话日志是 zstd 压缩的。
- **沙盒只碰自己的临时目录**：`DSH_HOME`、默认工作区（`documentsDirectory` 指到临时目录）、两个本地服务和它们的库、模型补丁全在一个临时目录里；退出时先杀子进程，删目录失败会重试，实在删不掉就报错并把退出码改成 1，`--keep` 才留现场。Ctrl-C 也会走同一套清理。真实主目录不写。
- **不钉 dsh 版本**：脚本用 `PATH` 上的 `dsh`，也可以用 `DSH_BIN` 换一个，报告里只打印实际版本。profile 的补丁按当前 0.2.2 的行 id 写的，换大版本要先核对一遍。

### Verification

- 在本机沙盒里用 `@deepseek-ai/dsh@0.2.2-rc.1`（仓库当前钉的版本）跑：退出码 0，8 项检查全 PASS。八项是宿主在位、策略服务、`ans-mcp` 服务、网页起来，加上允许一次（`allowed-once`，工具返回 9912 字符真实检索结果）、拒绝（`rejected`，模型看到 `the user rejected tool "ans_search_web"`）、停止生成（`cancelled`，模型看到 `tool call aborted before dispatch`）、headless（`unavailable`，模型看到 `requires approval, but no approval channel is available`）。打包只是准备步骤，不算一项检查。
- 前三种在网页里点出来；第四种只能走 headless，因为 headless profile 本来就没装审批应答器，这正是它要证明的“默认拒绝”。
- 模型走的是本机现有的 OpenAI 兼容网关，不是 DeepSeek 官方 Key；检索走真实的 `ans-mcp` 和真实网络。这一轮验的是审批交接和拒绝路径，不是检索质量。
- 跑完复查过：临时目录已删，真实 `文档/deepseek-harness/default-workspace` 没被动过（修改时间仍是本轮之前），脚本起的端口都已释放。

## Unreleased — #252: dsh 0.1.7 → 0.2.2 升级

### Changed

- **dsh 依赖族从 `0.1.7-rc.1` 升到 `0.2.2-rc.1`**：`pnpm-workspace.yaml` 的 catalog 里 19 个 `@deepseek-ai/dsh-*` 一起升版；`@deepseek-ai/cordis` 从 `4.0.4` 升到 `4.1.0`。`@deepseek-ai/dsh-invariants` 在 0.2.2 已经没有这个包，catalog 和 overrides 里的同名条目一起删掉；装好的 0.2.2 依赖里也没有谁再引用它。lockfile 重新生成后，`pnpm install --ignore-scripts` 退出 0。
- **插件源码只改了一句版本注释**：对照 0.2.2 的 `.d.ts`，我们用到的工具注册、hook 事件、消息来源这几个类型没变，所以没有改行为，也没有加 `any`、`ts-ignore` 或 `@ts-expect-error`。
- **文档跟版本对齐**：中英文 README 的宿主表改成 `0.2.2-rc.1`，写清网页对话和热重载都验过；`docs/deepseek-harness-integration.md` 的已验证版本、热重载机制和限制说明一起改。旧的 `patchReload` 说法删掉，改成 `dsh-hmr`；`agent/session-start` 改成代码里真实用的 `agent/created` 加 `source === 'startup'` 守卫；仓库里已经没有的 `.scratch` 证据路径换成 #252 的验收评论。

### Verification

- 沙盒真机验收（dsh `0.2.2-rc.1` + cordis `4.1.0`，网页 profile）：这次运行退出码 0，16 项检查全 PASS。验过 `--dump-config` 里有插件和 `dsh-hmr` 两行、第一轮系统提示里路由卡片正好 1 份、工具调用后的请求带预热标记、每次工具调用只发 1 次 `/recall`、运行中改 `llm-deepseek` 的 baseURL 后下一轮请求真的打到新端口、热重载后路由卡片仍然只有 1 份、停宿主后网页端口关掉了。
- 沙盒里的 anysearch 服务、MCP 端点和模型都是本地临时搭的模拟服务；这一轮验的是 dsh 宿主这一侧的行为，不是真实检索或真实模型。

## Unreleased — #213: MCP clientInfo——新版 `_meta` 解析 + trace 断言

### Changed

- **MCP `client_id` 改成每个请求各自算归属**：五个工具的处理函数从 SDK 请求上下文里读 `2026-07-28` 请求带的 `_meta["io.modelcontextprotocol/clientInfo"]`，经 `mapMcpClientId` 映射后写进观测记录（trace）。旧的 `2025-11-25` 无状态 HTTP 调用没有按请求的身份，记成 `mcp_unknown`；HTTP 入口的 `initialize` 里提取的那份留作 fallback，但不再承诺跨请求都归到同一个人。

### Tests

- `apps/mcp/test/client-attribution.test.ts`：五个工具在新 `_meta` 下的 `client_id` 映射、旧版匿名、initialize fallback、按请求优先以及 payload 畸形时降级；内存传输和生产环境的无状态 HTTP 两条路径都覆盖。

## Unreleased — #24: 建 ip 第五域的评测语料（`vert-i*` 语料 + 当时拉到的词表快照）

### Added

- **`ip` 第五域评测语料**（当时写在 `eval-looks.json`，现为 `eval-golden.json`）：14 条能现场跑的条目 —— 参数化 5 条（`vert-i1101..i1105`，覆盖 `ip.global` 词表里 `type`/`keyword`/`applicant`/`ipc`/`date_start` 的两参、三参和四参组合）、语义 5 条（`vert-i1201..i1205`，spec 只写 domain，沿用已有语义层的写法；参数化 `ip.global` 不带参数时多数回的是没有 URL 的文本，当前 adapter 会把这些丢掉，所以这一层不做断言）、对照 4 条（`ctrl-i101..i104`：没有 spec 时防止被误标、spec 配错时静默退回普通搜索、乱写的 sub_domain 被拒、问题本身有歧义）。5 条参数化条目都定义了 `hitHosts`（部分还带 `/patent/` 路径池）；语义条目按 2026-11-07 只给 domain 时实测到的宿主补上 `hitHosts` 测量池。
- **`ip` 进垂域维度词表**（`packages/store/src/eval/docs-golden.ts`）：`VERTICAL_DIMENSION_VALUES.vdomain` 加 `ip`，新语料才能过 schema 校验；docs 那边八个维度的计数检查不受影响（垂域标签走的是另一份词表）。
- **词表快照存档**（`docs/eval/ip-corpus-probe-2026-11-07.md` + `docs/vertical-domains.md`）：记下 2026-11-07 调 `get_sub_domains(domain="ip")` 的原文（只有一个子域 `ip.global`，参数 `type`/`keyword`/`applicant`/`ipc`/`date_start`）和搜索结果的各种形态（只给 domain 时静默退回普通搜索、乱写 sub_domain 时 `isError`、乱写 type 值时静默接受）。快照只用来建语料，运行时不读它。
- **上游阻塞清单里补上 #24 的进展**（`docs/research/upstream-unblock-registry.md`）：#24 那条加上 2026-11-07 触发的事实和语料放在哪；原来的 `登记状态: absent` 不变（内部评测缺口不往 `docs/limitations.md` 补）。

### Verification

- `validateDocsGoldenSet` / `validateCoverageManifest` / `crossCheckDocsGolden` 对更新后的记录零问题（Node 24 用 `--experimental-strip-types` 直接加载校验器，没有构建）。
- 远端的 `test:online` job 不构建 CLI：`apps/cli/dist` 不在时 `eval-looks-vertical.online.ts` 直接 SKIP（exit 0），所以 14 条新现场条目不会进那个 job 的配对 delta；现场语料要在已经构建好 CLI 的环境里单独跑。`check-build` 和其余 CI 检查项已经在这个 PR 上通过。

## Unreleased — #204: MCP 失败语义——isError、空结果与 provider 失败信息（provider failure metadata）

### Changed

- **MCP 工具执行失败返回 `isError: true`**：`search_web` / `research_web` / `recall_memory` 的处理函数抛错、vertical guard 拒绝、`ans_chat` 缺少 LLM 配置或 runtime 报错事件，都按 MCP 规范当作执行错误返回；错误结果只带原来那段可照着做的文字，不再带 `structuredContent`。
- **所有 provider 都失败才算错误，空结果不算**：`search_web` / `research_web` 零结果、而且问过的 provider 全在 `providersFailed` 里时，返回 `isError: true`，并在文字里点名失败的是谁；只要有一个 provider 成功、只是没搜到东西，仍然算成功（`isError` 不为 true）。`research_web` 按轮汇总失败信息，任何一轮有 provider 应答就算成功。
- **部分失败的成功结果带上 provider 失败信息**：至少一个 provider 成功、同时又有失败或 provider 构造错误时，`providersFailed`、`providerErrorClasses`、`providerBuildErrors` 会同时出现在 content JSON 和 `structuredContent` 里。
- **拒答和 `query_knowledge` 的 adapter=none/note 仍然是成功语义**：不因为上面收紧就改成错误。

### Tests

- `apps/mcp/test/failure-semantics.test.ts`：处理函数抛错（三个工具）、`ans_chat` 缺配置和 runtime 报错、全部失败、部分失败信息走两个通道、零结果算成功、拒答、`query_knowledge` 的 note，以及真实的无状态 HTTP 传输上 `isError` 能传出去、"unknown tool 仍然是 JSON-RPC error"。
- `apps/mcp/test/dual-era.test.ts`：离线测 `ans_chat` 缺配置时的错误结果（stdio + HTTP）；`apps/mcp/test/vertical-guard.test.ts`：固定的期望文字没变，新增 `isError: true` 和无 `structuredContent` 的断言。

## Unreleased — #188: token 预算预留——run 开始先占额度 + 超了硬停 + 冷启动估算（T9 做完）

### Added

- **run 开始前先占住 token 额度**（`packages/kernel/src/pi-runtime.ts`）：在 `agent_start` 这个点上（`agent.prompt` 之前）按「输入占用 + 输出上限」调 `ledger.reserveTokens`。现在每次 run 都开新对话，启动时没有历史，所以实际估的是马上要发出去的 system prompt 和用户输入（这个数偏低）；代码里留了「上下文里已经有模型回报用量就直接用」的路径，但当前生产路径走不到。输出上限默认 12288，可用 `[budget].outputReserveTokens` 改（解析仍然只由 #187 的 `resolveOutputReserveTokens` 一处负责）。
- **占不到额度就硬停**：`reserveTokens` 返回 false 时只发一个结构化 `error` 事件，不启动这次 run 的 `agent.prompt`，不发 `done`、不编造摘要，也不结算 token/USD 或 per-call。只停这一次 run；改 TOML 提额后下一轮 run 会重读并刷新上限，可以继续。预算记录本身抛错仍按 #200 的「出故障就放行」处理：用带名字的 stderr 报出来，这次 run 不预留但继续跑。run 正常结束或 provider 报零用量时释放这次预留；事件流被提前关掉时先中止这一轮，最多等 1 秒拿最终用量；等不到就按当时的用量先释放预留再返回，之后有更多用量再补记差额。如果中止时模型还没报最终用量，就按预留量保守记账，不当作零用量放过；进程在后台补记前退出时，晚到的用量可能少记，但预留已经释放。
- **run 开始重读当前领域并刷新预算记录上限**：有 `domainTomlPath` 时，每次 run 开头都走 mtime 重载；新建 runtime 的第一次探测强制加载当前文件（长驻 MCP 每个请求新建 runtime，启动时的配置快照可能已经落后于文件），之后只看 mtime 有没有变。运行时工具调用（`beforeToolCall`）期间读到的 TOML 改动会记下来，到下次 run 开头再刷新，免得下一次探测看不到文件变化而漏掉。读到新的 `[budget]` 时调预算记录接口的 `initBudget`（节被删了就 `clearBudgetCaps`），让提额在下一轮 run 生效，不用重启。TOML 写坏时保留上一份能用的配置，刷新失败就「出故障就放行」，用带名字的 stderr 报出来。runtime 现在也接收宿主的 `domainsDirs`；`domainTomlPath` 也按同一组目录和建引擎时的域名去找那份 TOML，`createEngine` 会返回实际用到的目录（包括默认链），`base` 或当前领域只在宿主多给了目录、或者宿主自己塞了 engine 时也不会退回 `default`。

### Changed

- **token 从「只在结束时结算」改成「先预留、再结算」两段**：run 结束时 `settleTokens` 先释放这次预留，再按 provider 实报的总量计入 spent；实际用量可以超过预留（输出超过静态上限时不倒扣）。USD 仍然只在结束时结算，不预留（因为没有价格表）。
- **`GLOSSARY.md` 里预算记账那一条**同步成「先预留、再结算」两段。

### Tests

- `packages/kernel/test/pi-runtime.test.ts`：预留公式和冷启动估算/用量检查项的纯函数断言；默认 12288 和 TOML 改写都通过预算记录接口观察，并在真实预算记录的上限边界再验一遍（12488 成功 / 12487 失败，4096 改写为 4296 成功 / 4295 失败）；真实 `SqliteSessionStore` 下预留被拒时只有一个 error、没有 done、`agent.prompt` 没启动、预算记录没有 spend/reserved；提高上限后同一个 runtime 可以继续跑；实际用量超过预留时仍按实结算且 reserved 归零；零用量 run 释放预留；事件流提前关闭时最多等 1 秒拿最终用量，停不下来就先按当时用量释放预留、返回后再补差额；`beforeToolCall` 中途读到的 TOML 改动会在下次 run 开头刷新预算记录；`base` 只在宿主额外给了 `domainsDirs` 时也能解析；token 结算抛错时 finally 只重试一次且只记一次账；`reserveTokens` 抛错按「出故障就放行」报出带名字的 stderr，run 继续；真实 TOML 文件覆盖两种生产情形——先改文件再新建 runtime（MCP 的用法）和同一个 runtime 后面升降上限——都会刷新预算记录行。原有 #178/#200 用例的 token 上限跟着预留语义上调，按实际用量结算的断言保留。
- `packages/store/test/url-policy.test.ts`：`createDomainReloader` 的 `forceFirst` 只在第一次探测时强制返回当前 schema，之后恢复 unchanged → null 的原约定。

## Unreleased — #178: PiAgentRuntime 接上预算记录——token/USD 结算进生产路径（承接 #36）

### Changed

- **`ans chat` / `ans_chat` 的生产 runtime 拿到真实 `BudgetLedger`**：`wireChatMemory`（CLI）和 `resolveAnsChatSession`（MCP）在会话行注册成功后，把 `CompositionResult.ledger`（和 store 同一个连接、`createBudgetLedger()` 的同一个实例）跟 `store`/`sessionId` 一起交给 `PiAgentRuntime`；注册失败就「出故障就放行」，不交记录，避免给一个不存在的会话行结算。以前 `CompositionResult.ledger` 只有 engine 用，runtime 的结算代码和单测都在，但生产路径永远走不到（#177 留下的）。
- **runtime 的计费条件收紧为 `store && sessionId && ledger`**（`packages/kernel/src/pi-runtime.ts`）：跟 MemoryPipeline 用同一个条件；只有预算记录、没有 store/session 的接法不再往预算记录写。`reserveCalls()` 被拒时仍照旧继续这次 run（runtime 硬停归 #188），但不再把没占到额度的 per-call 记成计费调用；token/USD 仍然只按实际用量结算。
- **done 事件里的 token 摘要和记录用同一个标准**：摘要多了 `= <total> total`，total 就是 `settleTokens` 写进去的 `usage.totalTokens`（含 cache read/write），修掉摘要只报 input+output、记录按 total 结算时两边对不上的问题。
- **engine answer 模式的 per-call 预留释放修正**（`packages/kernel/src/engine.ts`）：预留和结算用同一个 `perCallEstimate`；以前 answer 模式按 2 倍的 answer-capable provider 预留，却按 provider 数量结算，每个 answer-capable provider 都留下 1 个 `reserved_calls`，一直吃掉 call 预算（#177 审查时转过来的事）。

### Tests

- `packages/kernel/test/pi-runtime.test.ts`：真实 `SqliteSessionStore` + `createBudgetLedger()` 的 runtime 端到端（spentTokens=157 / spentUsd / billableCalls=1 / reservedCalls=0，done 摘要的总数和预算记录一致）；`callCap=0` 拒绝预留时不记计费调用、token 实际用量仍然记账；只有预算记录缺 store/session 时计费条件保持关闭；原有的零 usage 不写结算的回归保留。
- `packages/kernel/test/engine-anchor.test.ts`：answer 模式预留 2、结算释放同一个界，`reservedCalls` 归零。
- `apps/cli/test/chat-memory-wiring.test.ts` / `apps/mcp/test/ans-chat-session.test.ts`：接好的路径返回的 engine ledger 是同一个实例；注册失败路径不返回 ledger；budget setup 失败路径保留记忆接线，但不给 ledger。

### Fixed

- **CodeRabbit #200 返修——预算出故障就放行**：两个接线函数在会话行注册成功、但 budget setup 失败（`initBudget` / `clearBudgetCaps` 抛错，或者声明了 `[budget]` 而 store 没有 `initBudget` 接口）时不再交出 ledger；runtime 的 `reserveCalls` / `settleCalls` / `settleTokens` / `settleUsd` 各自 try/catch 并用带名字的 stderr 报出来，预算记录锁住也不会在 `agent.prompt` 前或完成后打断 chat，消息同步和 done 事件继续。测试覆盖 reserve 抛错、settle 抛错（后面的 settle 仍会执行）和两条接线各自的 budget 失败路径。

## Unreleased — #189: 恢复会话时注入恢复摘要（读恢复存档点的那一侧）

### Added

- **恢复会话时读最后一条 `sufficiency` 存档点，生成并注入一段恢复摘要**（`packages/kernel/src/recovery-digest.ts`、`memory-pipeline.ts`）：这段摘要里有 query、mode、verdict、每个 provider 的结果数、failed/cancelled、unique 计数，并写明「检索计算已完成、送达状态未知」；整块连标记不超过 600 字符的硬上限，query 超长时加一个明显的 `[truncated]` 标记；块头按既有的内容信任边界标成 untrusted（不是用户写的），只当数据、不当指令。只在恢复会话时从存档点读一次；因为 `transformContext` 的输出不会写回 agent history，每个模型调用保持一份，历史里已经有时不重复加（否则工具调用后的后续 prompt 会丢）；新开的会话没有存档点，零注入。engine 仍然只写存档点，读的那一侧全在 kernel 记忆流水线（`packages/kernel/src/engine.ts` 只改了注释）。
- **`done` 事件带上恢复摘要**（`packages/kernel/src/pi-runtime.ts`）：发生恢复注入时，`done` 事件多一个可选的 `recovery` 字段；`ans chat` 和 MCP `ans_chat` 的输出都会显示这段摘要。

### Fixed

- **`summaryAnchor`/`recallAnchor` 的 payload 判空类型收尾**（`packages/kernel/src/memory-pipeline.ts`）：`summaryAnchor?.payload as any` 在 `strict` 下仍然触发 TS18048（possibly undefined），改成先取局部 payload 再判空；注入行为没变。#178 那个窗口已经在 `2b57d8f8` 先带同一个修复，免得误快进到 main 时 check-build 变红；本分支补上后两边可以合并。

### Tests

- `packages/kernel/test/recovery-digest.test.ts`：断言最终注入的文本（prompt / transformContext 接口）包含全部字段和 UNKNOWN 声明；新开会话零注入；只读最后一条存档点；每个模型调用保持一份，历史回传（含更早的 user 轮）时不重复；query 超长时的截断标记；600 字符硬上限和病态 provider 列表下收窄后的形状；untrusted 标记和引号转义；摘要块不污染 RAG recall key；第一次读存档点失败时不把本轮自己写的存档点当成恢复；工具调用后的后续 prompt 仍然有摘要；`done.recovery` 看得见。

### Documented

- `docs/rag-adapters.md` 的注入位置表补上恢复摘要一行、600 字符上限，并写明它只注入一次、历史里会去重。

## Unreleased — #183: store 侧退出路径显式收尾——找到 F-16 的根因 + 恢复 macOS 那一项

### Fixed

- **F-16 这一家的根因不是「better-sqlite3 句柄泄漏」，而是 `process.exit()` 在 Node 线程池/native 状态还活着时执行 C++ 静态析构**（`packages/store/src/teardown.ts` / `src/db.ts` / `src/eval/cli.ts` / `test/helpers/exit-teardown.mjs`）：Apple 的 libc++ 下锁一个已经析构的 mutex 会拿到 `EINVAL` → `std::system_error` → `std::terminate` → SIGABRT，所以 Linux 上从没复现过，光关句柄也不够。
  - **句柄这一侧**：把 `fd249d41` 的「只排空一次」注册表下沉到 `@anysearch-cli/store`（`registerTeardown` 返回 disposer，owner 提前 close 时不留引用），新增 `openDatabase`/`trackDatabase` 作为 store 原生句柄的唯一入口（`close()` 幂等 + 自己注销注册），session-store / observation / eval runner / switch-run / domain-recommend 全部改走它；`apps/cli/src/teardown.ts` 改成 re-export，CLI 和 store 共用同一张注册表。
  - **退出方式**：eval runner 退出改成跟 CLI 一样的写法（先 drain → `process.exitCode` → `unrefPendingHandles()` → 5s unref 看门狗），不再让 `process.exit()` 跟 libuv 的收尾抢；运行期看门狗（`EVAL_TIMEOUT_MS`）在强制 `process.exit(124)` 前也先 drain（看门狗触发时用例可能正拿着被跟踪的句柄）；store 测试进程预加载 `test/helpers/exit-teardown.mjs`，把 `process.exit(code)` 延后成自然退出（退出码保留 + 非零粘性 + 5s unref 看门狗兜底）。预加载**不**做裸句柄拦截：tsx 下 ESM 导入 better-sqlite3 读不到被改写过的 CJS `module.exports`（CI 已经证伪：diag run 42043443737），而且关句柄从来不是止血点——那条路径已经删了，没有留着装样子。
  - **重试语义**：drain 时抛错的收尾会留在注册表里等下一次 drain（原生 close 可能因为还有活跃的 statement iterator 而失败），`trackDatabase` 的注册也要等原生 close 成功才注销；owner 那边和退出那边共用同一个 `closeOnce()`，失败不吞掉登记。
  - **回归**：`packages/store/test/teardown.test.ts` 锁定注册表语义（顺序/异常吞掉/只排空一次 + 失败保留待重试/disposer）、被跟踪的打开器（drain 时关闭、owner close 时注销、幂等）以及**延后退出时退出码的粘性**（`if (failed) process.exit(1); process.exit(0);` 这种先失败后清零的写法不能被盖掉，子进程实测 1/0/2 三例）。
- **证据链（远端取证，不是推断）**：run 41913304226（PR #174 晋级后第一次 macOS 全量门）5/76 个文件 abort 且断言零失败；diag run 42031513303 在「只关句柄」之后仍然丢 4 个文件——access-chain-telemetry / access-chain-verify / eval-abstain / fusion-registry-memory，全都以 `process.exit(...)` 收尾——同一轮 `eval-gate.test.ts` 变绿，唯一变量是 eval runner 不再调 `process.exit()`；diag run 42032450895 跑出 `[pass] turbo run test` + `SHIP_GATE_EXIT=0`；随后 **macOS 全量门连续三次绿**（PR #191，含 store 全量套件）：run 42032463918（head `9d172d3`）、run 42034443431（head `ef6fda5`）、run 42035956744（head `5acf577`）。

### Changed

- **`macos-latest` 回到 `ship-gate` 的阻断矩阵**（`.github/workflows/ship-gate.yml`）：`os: [ubuntu-latest, macos-latest, windows-latest]`，矩阵注释改成讲清「修了什么 + 证据怎么算 + 晋级规则怎么重新校准」的完整因果；`scripts/assert-checks-green.mjs` 的 `REQUIRED_LEGS` 同步加上 `ship-gate (macos-latest)`（跟矩阵两边锁步，`eval-release-layering.test.ts` 断言）。
- **`macos-spillover-probe` 按 TTL 改成「不阻塞、只保留」**：继续当崩溃签名报告器和早期预警，不再当晋级或再剪除的时钟（它单独红不算数，全量检查那一项才是准的）；job 注释和 `scripts/macos-exit-probe.mjs` 的头注释/GREEN/CRASH 结论文字同步。

### Documented

- **`docs/limitations.md`** 的 macOS 条目改写成「根因 = 强制退出 × native 状态」的完整证据链 + 修了哪些地方 + 晋级证据 + 剩下的边界（任何强制退出仍然可能 abort；`apps/mcp`/`apps/plugin` 是按连接 close，没有接注册表 drain）；新增「测试里 `process.exit()` 不再同步终止」一条。
- **README / README.zh-CN 的 Known limitations 行**从「macOS 在阻断矩阵之外」改成「macOS 退出时的 abort 已经找到 + 那一项已恢复 + 剩下的边界」。

## Unreleased — #180: `ans search` 显示哪些 provider 没构造起来（providerBuildErrors，承接 #41）

### Added

- **`ans search` 显示哪些 provider 没构造起来、属于哪类安全错误**：`apps/cli/src/commands/search.ts` 用内核的 `CompositionResult.providerBuildErrors`（#105/#41 已完成的「出故障就放行 + 点名降级」信息，之前 app 侧没人用），跟运行时的 `providersFailed` 信息一起显示——人类可读的输出在原来的 `Providers queried/failed` 行后面加一行 `Providers absent (build failure): <id> — <safe category>`（拒答和 results 两个显示分支都有）；`--json` 返回包多一个字段 `providerBuildErrors`（id → 安全类别；全都正常时是 `{}`）。类别文字原样照抄内核的安全标准（CWE-532：构造错误的原文不进任何显示——记录本身只写类别），让用户自己修 key 或配置；全都正常时人类输出一个字都不多（空记录不打印）。不新开 doctor 子命令（父 spec #175 决议 5：跟「出故障就放行」这一家的显示标准保持一致）。显示逻辑放在纯函数 `formatProviderAbsentLine`（`apps/cli/src/commands/search-abstain.ts`，头注释改成 Search presentation helpers）。
- **全都没构造起来时也能看出原因**：enabled 的 provider 全部构造失败时，内核引擎在 search 入口直接 throw `No providers registered`（原有约定，`engine.test.ts` 钉死）——运行时那行显示走不到，catch 路径补打同样的缺席行（走 stderr，`--json` 的 stdout 在错误路径也保持干净）。「一个 key 都没配」这种要自己动手修的情况，从头到尾都看得明白。
- **只有 `ans search` 显示（故意的，记在案）**：chat/entity/memory/relation 等其他用到引擎的地方这期不显示——它们的命令输出里没有位置挂 provider 信息（取最小形态），构造失败的诊断仍由内核的 stderr 行给出（#41 内核级交付）；以后 chat 那边也要显示，另开票。
- **回归**：`apps/cli/test/e2e.test.ts` 五条命令输出断言，覆盖五个显示——①全部缺席的错误路径（没有 key 的 exa-only 域，引擎零条查找、零网络）：exit 1 + `ans search error: No providers registered` + 缺席行 golden；②部分缺席的拒答分支（exa 构造失败 + anysearch 可选 key 构造成功 + `urlAllowlist` 确定性地把结果清空）：exit 0 +拒答行 + `Providers queried: anysearch` + 缺席行 golden；③部分缺席的 `--json`：`runSplit` 助手（把 stdout/stderr 分开）断言 stdout 只有一个 JSON 文档、干净、字段值正确（`providersFailed` 不做断言——这里测的是构造缺席记录）；④全部缺席的 `--json` 错误路径：stdout 恒空（干净输出的约定钉死）、error 行 + 缺席行都在 stderr；⑤全都正常时零噪音（dummy key 构造成功 + 没有 allowlist 走 results 分支）：缺席行不打印 + 运行时 401 走 `Providers failed` 行——把「构造缺席」和「运行时失败」两个面分开判断。`EXA_API_KEY` 显式空串 + `ANS_PROVIDERS` 显式空串 + 策略可达的夹具（②③⑤）设 `ANS_ALLOW_ENV_OVERRIDE="0"`（TOML allowlist 是唯一权威来源）+ ②③ 设 `ANYSEARCH_ENDPOINT=http://127.0.0.1:9` 死端口注入（跟 install-smoke 一样的做法，CodeRabbit PR #194 Major 返修——anysearch 那条查找照常构造和查询，运行时 ECONNREFUSED 快速失败，不依赖现场端点时序）（rehydrateConfigEnv 不会覆盖显式值，开发机 `~/.anysearch/config.env` 和 shell 里残留的 eval 通道值都灌不回来）。`apps/cli/test/abstain.test.ts` 补 `formatProviderAbsentLine` 纯函数约定（空记录时 `undefined` / golden 单行 / 多个缺席用 `"; "` 连在同一行）。

## Unreleased — #182: 仓务——把 #94 的 MCP SDK v2 调研报告放进 main + `.temp/` 会话残留怎么处理

### Documented

- **#94 的 MCP SDK v2 调研报告归档到 `docs/research/mcp-sdk-v2-status.md`**：证据放在 `main`，跟 `upstream-unblock-registry.md` 的归档做法一致（#171）。内容来自 issue #94 的结案评论（2026-11-03）；归档时原来的 `research/mcp-sdk-v2` 分支已经没法从 `origin` 恢复，那份评论就是现在能拿到的权威结论。没有改动任何行为。
- **`.temp/` 会话残留逐项处理方案 `docs/research/temp-session-residue-disposition.md`**：把 #15/#16 调查文件、CI 日志取证、land 前备份、评审快照四类残留列出来，逐项给出删、存档还是留着的建议；删除动作都标着「要用户单独授权」，本票不执行任何删除。没有改动任何行为。

## Unreleased — #187: 预算配置打基础（TOML 里的 `[budget]` + 注册会话时 initBudget + 没有预算记录行就放行）

### Added

- **领域 TOML 可以写 `[budget]` 节**（`packages/store/src/domain-schema.ts`）：支持 `tokenCap` / `usdCap` / `callCap` / `outputReserveTokens` 四个可选键。不写这一节 = 新会话不建预算记录行 = 没配置就放行；已经有的预算记录行，在重新注册到一个没有 `[budget]` 的当前领域时会被设成 `configured=0`（`getBalance` 当作没配置、预留放行，花掉的记录保留，以后重新配预算还复用同一行），免得切换领域或删掉这一节后旧上限继续生效。节里缺哪个字段 = 那个维度没有上限（写进库里是 `Number.MAX_SAFE_INTEGER` 这个表示「无上限」的值，不是 0）；明确写 `0` = 那个维度全拒（连 `amount=0` 的预留也拒）。未知键、负数、非有限值、计数键不是整数，在加载时就报错停下（`Domain schema:` 这一家）。`outputReserveTokens` 覆盖代码里的常量 `DEFAULT_OUTPUT_RESERVE_TOKENS = 12288`，并由 `resolveOutputReserveTokens()` 作为 #188 唯一的解析入口（43 次真实 run：输出 p95=9,309 / max=9,600；重测触发条件是 R≈1.5× 校准后的 maxTokens=8192）。继承方式跟 `[compaction]` 一样：**整节替换**——子域一旦写了 `[budget]`，就要把全部上限重新写一遍，没重写的维度变成无上限（这是明着要求重写的约定，不是按字段继承）。
- **注册会话时就初始化预算行**：`SessionStore.initBudget(sessionId, caps)` 在 CLI `wireChatMemory`（`ensureSession` 同一个点）和 MCP `resolveAnsChatSession`（`ensureSession` / `createSession` 两条路径）按当时的当前领域调；没有 `[budget]` 时改调 `SessionStore.clearBudgetCaps`（新会话没有行就什么也不做；旧行设成 `configured=0`，`getBalance` 返回 null、预留放行，行和花掉的记录都留着）。`BudgetLedger.initBudget` 靠 `budget_ledger(session_id)` 唯一约束兜底，但实现是先 SELECT 再 UPDATE/INSERT（不依赖 `ON CONFLICT`，老库缺唯一索引时记录照样能建、能读写），重复注册只刷新上限和 configured，保留 reserved/spent 计数。`budget_ledger` 多了一个 `configured` 列（老库用带保护的 ALTER 迁移，老库的唯一索引也用带保护的迁移补建；新库用表级 `UNIQUE(session_id)`，免得 `db.exec(schema)` 中途失败后后面的 DDL 不建）；老库有重复行时，在加唯一索引前先合并（spend/reserved 求和，上限取最严的那条有效行）。只有合并成功并且唯一索引也建成功，才保证一个 session 一行、不丢历史；合并失败只警告并继续，唯一索引可能建不起来，这种降级状态下重复行仍可能存在。已知限制：只在注册那一个时刻采样一次，领域中途切换不会重新初始化；MCP 长驻进程的 `eng.config` 是启动时的快照，TOML 提额要重启进程才生效（CLI 每次运行都重载）；多个进程共享同一个持久恢复点并发跑时，预算行是最后写的那个赢。
- **预算记录里的预留有三种状态**：没有行 = 放行（不写行）；`configured=0` 的已有行 = 记录预留量但不强制上限（行为上放行）；`configured=1` 的行在上限内 = 放行、超了 = 拒绝、上限为 0 = 全拒。`reserveTokens` / `reserveUsd` / `reserveCalls` 先看行在不在，再按 `configured` 决定是强制还是只记账。`initBudget` 没给上限时原来默认 0（意外全拒），现在改成「无上限」那个值。
- **clear 之后结算还是安全的（CodeRabbit PR #196 返修）**：`reserveCalls/Tokens/Usd` 在 `configured=0` 的已有行上仍然记录预留量（只是不强制上限），所以 clear 之后新增的预留、以及 clear 之后又被 `initBudget` 重新激活的预留，都能安全结算；`settleCalls/Tokens/Usd` 的减量统一用 `MAX(0, …)`，不会撞上非负 CHECK，只有 `configured=0` 且没有记录过预留量的 settle 是什么也不做，不会凭空多出 spend。clear 之前的预留量照常能结算、并计入 spend。

### Tests

- `packages/store/test/domain-schema.test.ts`：`[budget]` 解析（含小数 `usdCap`、显式 0、空节、缺节）、继承时整节替换、未知键/负数/小数计数/负输出预留报错停下、12288 常量、`resolveOutputReserveTokens` 缺省/覆盖/显式 0。
- `packages/store/test/budget-ledger.test.ts`：没有行时四个维度都放行、显式 0 全拒（含 `amount=0` 三个维度）、节里缺字段就是无上限、重复 `initBudget` 只刷新上限且保留计数/仍是单行、`clearBudgetCaps` 没有行时什么也不做 / 有行时设 configured=0 后 getBalance 为 null 且 spend 保留 / 重新 init 复用同一行、老库重复行 + 缺 configured 列的带保护迁移（重复行先合并成单行、spend/reserved 求和、上限取最严的有效行；预算记录能读也能初始化）、唯一冲突时 INSERT→UPDATE 重试（并发注册仍是单行）、clear 后结算安全（没配置的预留量什么也不做、clear 前的预留量夹紧后结算不会撞非负 CHECK）。
- `apps/cli/test/chat-memory-wiring.test.ts`：真实 store 注册后预算记录行存在；没有 `[budget]` 不建行；同一个恢复点从有预算切到没预算时 getBalance 变成 null（当作没配置）；TOML 显式 0 和缺省字段经 `toBudgetCaps` 落到预算记录的整条链路断言。
- `apps/mcp/test/ans-chat-session.test.ts`：`ensureSession` 和 `createSession` 两条 MCP 注册路径都建行；没有 `[budget]` 不建行；同一个 handle 删掉 `[budget]` 后 getBalance 变成 null。
- `scripts/validate-domains.mjs`：仓库里的领域 TOML 校验也跟着接受并校验 `[budget]`；规则跟 `domain-schema.validate` 同源（脚本不依赖 TS，注释里写了这层镜像关系）。

## Unreleased — #177: 统一装配入口接线——engine 每次检索带上 sessionId + BudgetLedger（T2）

### Changed

- **per-call 预算和证据够不够的存档点，从「在生产路径上没用」变成真的会触发**：`createEngine` 把 `SqliteSessionStore` 的 `BudgetLedger`（同一个连接，`createBudgetLedger()`）塞给 engine，并在 `CompositionResult.ledger` 暴露同一个实例给 #178 用。预算行的建立和清理由 #187 的会话注册点负责（`SessionStore.initBudget` / `clearBudgetCaps`，按当前领域的 `[budget]`）；engine 不再自己建行，没有 `[budget]` 时沿用 #187 的「没有行 = 放行」。
- **检索时带上会话身份**：新增 `Query.sessionId`；`PiAgentRuntime` 构造一个绑定了会话的 retriever（条件是 `store && sessionId`），同时给内置 search 工具、`MemoryPipeline`、`SufficiencyEvaluator` 的再检索用，让 `ans chat` / `ans_chat` 每次内部检索都带上接好的会话句柄。engine 的预算记录/存档点条件改成 `q.sessionId || 构造期 sessionId`；这个条件的判断、reserve→settle、存档点只追加的语义都没改。
- **plugin 的统一装配入口不注入**：`apps/plugin` 的 hooks/server 不构造 engine，也没有可复用的会话，注释里说明了按「出故障就放行」处理。

### Tests

- `packages/kernel/test/engine-anchor.test.ts`：统一装配入口从搜索到存储（真实 `createEngine` + 空 sources 领域 + mock provider）断言 证据够不够 存档点落库；没有 budget 行时按 #187 的语义放行且不建行；显式 `initBudget` 后验证 reserve→settle、超预算拒绝、拒绝后余额不变；runtime 层验证完整接线会把 sessionId 传下去、只接一半不传、证据够不够的检查共用同一个绑定的 retriever。

## Unreleased — #16: 想让 macOS 变成阻断项，第一次全量跑就推翻了——再拿出去 + 恢复探针 + 给检查项加锁（PR #174）

### Changed

- **`macos-latest` 的晋级尝试被它第一次全量门反过来证伪，于是再次拿掉 `ship-gate` 的阻断矩阵**（`.github/workflows/ship-gate.yml`）：晋级的依据（探针的 TTL 规则「连续 ≥5 次绿就评估恢复」，2026-11-04 的七连绿 41840345806…41850289669 达标）在第一次 macOS 全量门（41913304226）上就不成立了——5/76 个 store 测试文件在**断言全部通过之后**退出时崩溃（`libc++abi` "mutex lock failed: Invalid argument"），另外 `eval-gate.test.ts` 抓到 eval runner 子进程被信号杀死；F-16 这一家在全量负载下还活着。根因：`fd249d41` 的显式收尾只盖住了 CLI 的统一装配入口（`apps/cli`），store 侧进程退出（测试文件、`packages/store/src/eval/cli.ts`）从来没修过，而探针只跑已经修好的 CLI 路径——**探针看到的范围 ≠ 全量门验收的范围**。矩阵退回 ubuntu+windows。
- **晋级规则重新校准**：要让这一项回来，需要 store 侧收尾修好后的**全量门试跑绿证据**；「≥5 次最小复现连绿」已经证明不够。这条规则同步写进 ship-gate.yml 的矩阵注释、探针 job 的 TTL 注释、`scripts/macos-exit-probe.mjs` 的头注释和结论文字、`docs/limitations.md`。
- **检查项加锁（审计 S2，PR #174 CodeRabbit）**：`scripts/assert-checks-green.mjs` 新增 `REQUIRED_LEGS`——按名字找检查项这一层过了之后，没登记的阻断检查项不能再靠已登记的检查项单独判为通过（原来有竞态：macos runner 排队更久时，两项检查就能判为通过）；缺检查项保持在 discovery 阶段，discovery 窗口到期后按「拿不准就拒绝」处理。`release.yml` 的 pre-tag 在 wait-on-check（正则没法要求指定的检查项）后面加了同一个脚本的检查项级断言步骤（`--timeout-min 20`，跟 wait 步骤一样的 20 分钟窗口——晚注册的检查项需要完整的运行时间，5 分钟会把健康的发布按「拿不准就拒绝」拦掉），覆盖同一个缺口。`REQUIRED_LEGS` 跟 ship-gate.yml 矩阵的双向同步（缺检查项和多余的检查项都判为失败）由 `eval-release-layering.test.ts` 的新断言强制（锁步）。

### Fixed

- **观察冒烟测试看不到信号（审计 S1，PR #174 CodeRabbit）**：`scripts/verify-observation.mjs` 以前只查 `cli.error`——CLI 写完 trace 后在收尾时被 SIGABRT 杀死（F-16 的签名）时，冒烟测试仍然 PASS。新增 `cli.signal` 判为失败（status 仍然不设门：收尾会间歇改写退出码，信号才是可靠的标记；MCP 子进程豁免——3 秒兜底 kill 是脚本自己发的信号）。

### Restored

- **`macos-spillover-probe` job 和 `scripts/macos-exit-probe.mjs` 从 73ada6b0 恢复**（逐字节恢复，含 #121 的 `working-directory: packages/store` 路径修复），跟着再剪除一起回来当观察位；TTL 文字改成「崩溃签名报告器，不是晋级时钟」。`eval-release-layering.test.ts` 的 Node 22 锁定版本断言不变（三个 job 的时代 3 个钉全是 22，`pins.length >= 2` 兼容）。

### Documented

- **README 的 Known limitations 恢复「macOS is outside the blocking matrix」这一行**（带上 PR #174 的复现证据说法）；`docs/limitations.md` 的剪除条目改成「晋级尝试被第一次跑推翻」的完整因果和重新校准后的规则，registration 段红条目的收尾说明同步；`docs/release-notes/0.0.3.md` 是当时点的记录，不动。

## Unreleased — #15: 确认 api.anysearch.com 是官方的（证据齐了）

### Documented

- **`packages/retriever/src/providers/anysearch.ts` 的注释块从 DEFERRED-WITH-DEADLINE 改成 CONFIRMED（2026-11-04）**：api.anysearch.com 归官方所有这件事（ADR-0059 D7/T-6.4 原来延期的那项）收尾了。证据：官方仓库 `anysearch-ai/anysearch-mcp-server` 的 README 明确写着 "The production endpoint is: https://api.anysearch.com/mcp"（原生 Streamable HTTP）；Key 控制台在 apex 域（anysearch.com/console/api-keys），官方注册路由 `POST /v1/auth/email/register` 也在同一台主机；通配符证书（2026-09-22 轮换、有效期到 2027-04-07、Amazon RSA 2048 M04、SAN `*.anysearch.com+anysearch.com`）同主体覆盖 apex 和 api 子域；`GET /health` 在 2026-11-04 复核是 200（code:0 返回包）。治理层拆掉（5593fe05）后，这件活账由 issue #15 接着记——注释块原来指向已经删掉的 `docs/deferred-registry.json`，那个悬空引用也一并修好，改指 #15。附注修正：GET `/v1/search` 404 这句补明官方 REST search 是 POST——GET 不通 ≠ REST 不通。纯注释改动，行为零变化，不碰测试；证书 CT/到期观察保留（下一个节点 2027-04-07，轮换时再复核归属没变）。

## Unreleased — #162: `ans chat` 遇到 `Domain schema:` 错误直接报错停下

### Fixed

- **`Domain schema:` 校验错误不再被悄悄降级成默认域**：`apps/cli/src/commands/chat.ts` 里加载 domain 的 catch 先过 `isDomainSchemaError()`（新增在 `packages/store/src/domain-schema.ts`，跟 `createEngine` 用同一个判断函数）；`Domain schema:` 校验错误直接 rethrow，由 CLI 顶层处理写出错误并以非零退出。数据库/IO 故障和 `Domain not found` 仍走原来的回退（持久库失败再降级到内存库并告警）。TOML 语法错误和继承链错误（`Invalid TOML document:` / `Base domain not found:`）不属于票面点名的 `Domain schema:` 这一家，行为没改（不在本票范围）。
- **回归**：`apps/cli/test/e2e.test.ts` 新增「`compaction.lowWatermark` 写坏 → `ans chat` 退出 1、stderr 指明 `Domain schema:` 且不再出现 `using fallback`」；以及「持久库父路径不可用 → 仍然输出 `Durable database unavailable` 的内存回退告警」。`packages/store/test/domain-schema.test.ts` 覆盖 schema 错误 / IO 错误 / 找不到域 / 不是 Error 这几种分类。

## Unreleased — #113: LOW_WATERMARK 改成按上下文窗口的比例（+ 把 contextWindow 传下去）

### Changed

- **L0 压缩水位支持 `compaction.lowWatermark = { fraction = ... }`**：`resolveLowWatermark` 把 fraction 算成 `floor(fraction × contextWindow)`；窗口从 `LlmSession.contextWindow` 取（pi-ai catalog）。`LlmSessionOptions.contextWindow` 会把自定义端点的窗口传下去——不设置时 pi-ai 仍然用 128000 占位，但 `LlmSession.contextWindow` 保持 `undefined`，所以 **L0 不会把占位值当成真实窗口**，而是退回原来的 128000 绝对值。绝对数的写法保持原样；fraction 写坏时由域加载器报错停下（`ans chat` 的整域回退已经在 #162 收窄成只有 DB/IO 故障和缺失域）。
- **比较水位时用当前上下文占用量**：`pi-runtime` 在 `shouldStopAfterTurn` 里用 `max(lastTotalTokens, estimateContextTokens(messages).tokens)`，覆盖工具结果在上一次 LLM 调用之后追加造成的一轮滞后（#114 复审留下的）；预算记录仍按 usage 事件结算，不受影响。
- **新增可选环境变量 `ANS_LLM_CONTEXT_WINDOW`**：CLI `ans chat` 和 MCP `ans_chat` 在统一装配入口读它并传下去；kernel 仍然一个环境变量都不读。非正整数报错停下。

### Documented

- 四份宿主集成文档的 Keys 段补上 `ANS_LLM_CONTEXT_WINDOW`（只有自定义端点需要；不设的话 L0 走未知窗口回退）。

### Tests

- `packages/kernel/test/memory-pipeline.test.ts`：1M/128K 窗口的比例、未知窗口回退、写坏的 fraction、绝对数优先；shell 层覆盖 120K（旧 128K 不触发、新 100K 触发）和未知窗口 15K 必须 skip。
- `packages/kernel/test/llm-init.test.ts`：catalog 窗口暴露、自定义端点默认 UNKNOWN、显式传下去、非法/小数报错停下。
- `packages/kernel/test/pi-runtime.test.ts`：大的工具结果估算会进水位数并能单独触发压缩。
- memory eval 的 golden 切片不走 `MemoryPipeline`（store 侧 consolidate 是独立的 L2 路径），默认 lowWatermark 没动。

## Unreleased — #129: `ans chat` 接上记忆流水线（持久库 + 固定 sessionId）

### Fixed

- **`ans chat` 上 RAG 和 L1/L2 记忆注入从来没生效过**：`PiAgentRuntime` 只在 `store && sessionId` 同时存在时才构造 `MemoryPipeline`，而 CLI 的统一装配入口两个都没传，`this.pipeline` 一直是 `undefined`——`transformContext` 原样返回、`consolidate` 的冷路径也整段跳过，而且**没有任何告警**。#104 的 `fts` adapter 因此在生产路径上等于不存在。现在 `apps/cli/src/commands/chat.ts` 用 `createPersistentEngine`（`ANS_DB_PATH`，默认 `~/.anysearch/anysearch.db`）取代原来落在 `":memory:"` 的 `createEngine`（fallback 分支也一样改），sessionId 取持久恢复点 `readSessionId()`（可用 `ANS_SESSION_ID` 覆盖）。回归：`packages/kernel/test/pi-runtime.test.ts` 的 no-store 透传、告警去重、真实 store 的 wired 三段断言，加上 `apps/cli/test/chat-memory-wiring.test.ts`。
- **没有记忆的统一装配入口不再沉默**：`PiAgentRuntime` 在 `store` / `sessionId` 任缺（包括两个都缺，也就是 `ans_chat` 以前的样子）时打一行带名字的 stderr，说清缺什么、注入已经关了；这个条件的语义（`store && sessionId`）没改。

### Added

- **`SessionStore.ensureSession(sessionId, domain)`**：幂等地（`INSERT OR IGNORE`）注册外部生成的会话 id。`messages` / `resume_anchors` / `retrieval_results` / `budget_ledger` 都用外键指向 `sessions(id)`，而且 store 开了 `foreign_keys = ON`，而 `createSession()` 自己生成 UUID、不收外部 id——持久的 sessionId 必须先注册才能写存档点。回归：`packages/store/test/session-store.test.ts` 用例 7。
- **CLI 统一装配入口的接线测试** `apps/cli/test/chat-memory-wiring.test.ts`：驱动 `runChat` 用的 `wireChatMemory()`（抽到不依赖 kernel 的 `apps/cli/src/commands/chat-memory.ts`），用真实 `SqliteSessionStore` 验证三件事——先把会话行注册好（满足外键）、重开 DB 后同一个持久 id 仍能召回之前的 `retrieval_results`（AC3）、`ensureSession` 失败时返回空接线并用带名字的告警。kernel 只证明接口，这条证明统一装配入口本身接错时会被测出来；运行时注入（RAG 块到达模型、重启召回）由 `packages/kernel/test/pi-runtime.test.ts` 覆盖——CLI 包是 CJS，而 kernel 依赖 ESM-only 的 `pi-agent-core`，测试不能直接导入 `chat.ts`。
- **`MemoryPipeline.flush()` / `PiAgentRuntime.flushMemory()`**：`consolidate()` 的摘要生成和 L2 召回是发出去就不管的，`runChat` 返回后 CLI 会在收尾时关掉持久库，还在路上的 `rolling_summary` / `l2_recall` 存档点写入会丢，而且被 `.catch(() => {})` 吞掉。现在这些写被登记下来，统一装配入口在返回前（`finally`，错误路径也盖住）把它们排空。回归：`packages/kernel/test/memory-pipeline.test.ts` 的门用例。

### Fixed（评论返修，PR #136）

- **L1/L2 注入在 block 形状下会丢用户问题**：Stage-1/T0 已经改用看形状的 helper，但 L1/L2 仍按 `typeof content === "string"` 取文本——pi-agent-core 会把 `prompt("…")` 规范化成 content block 数组，因此一旦有存档点，用户问题会被整个换成注入文本。现在改用 `readMessageText` / `appendMessageText`，没有文本通道时主动放弃注入。这条路径在本票之前走不到（pipeline 从来没被构造），接线后才成了真实风险，所以属于本票范围。回归：`memory-pipeline.test.ts` 的 block 形状和纯图片轮用例。
- **`store.append` 没 await 的 rejection 会终止进程**：同一个原因——路径原本走不到，接线后才启用。`append` 是 async，没 await 的 rejection 不会被外层 `try/catch` 抓到，Node ≥15 默认终止进程且消息丢失。改成逐条 await + 独立 try，单条失败不影响后面的消息并走原来的告警。回归：`pi-runtime.test.ts` 的 append-reject 用例。
- **后台摘要/判定调用没有上限**：`flush()` 会等它们，慢 provider 能把 CLI 退出拖到 provider 超时。压缩调用改用 `AbortSignal.timeout(90s)`，判定调用把 signal 传给 `streamFn`；超时按「发出去就不管」的失败处理（下一轮重试），`flush()` 仍然完整排空、不提前放弃写入。
- **会话存档点写入失败曾经是静默的**：`readSessionId()` 在存档点文件写失败时仍然返回新 id 但不报告，下次运行会换 id、读不到旧存档点。现在 catch 分支输出一行告警（建议设 `ANS_SESSION_ID` 或让目录可写），「出故障就放行」的语义不变。回归：`session-id-propagation.test.ts`。
- **持久库不可用时 `ans chat` 直接退出**：本票把 fallback 分支也改成 `createPersistentEngine()`，一旦 SQLite 或父目录不可用，会在构造 runtime 前就终止，反而比改动前更差（旧代码有 `":memory:"` 兜底）。现在持久引擎失败会降级到内存引擎并明确告警——chat 仍然能用，只是不持久化；内存库下跳过记忆接线（没法跨运行续上）。
- **持久库权限过宽（CWE-732）**：`createPersistentEngine` 之前按进程 umask 建目录和文件；本票让 `ans chat` 第一次往这个库写记忆后，共享主机上别的本地用户可能读到。现在目录 `0700`、库文件 `0600`（已经存在的文件也收紧），`chmod` 只尽力而为（Windows 忽略 POSIX 模式、不是属主也不阻断命令）。这个修复对所有走 `createPersistentEngine` 的命令都生效。

### Documented

- `docs/limitations.md` 更正：`ans_chat`（MCP）是**整条记忆链路都不存在**（pipeline 从来没被构造），不是 `fts` 出故障就放行到 `none`；并记下「只接一半」时的告警约定。`docs/rag-adapters.md` 同步更新 CLI 已经接线的事实和「`fts` 只读 `retrieval_results`、CLI 不写这张表」这条边界。

## Unreleased — #147: 用真的被 SIGKILL 杀掉的持有者来测锁回收（发布锁的路径也照原样）

### Added

- **`apps/cli/test/skill.test.ts`**：新增端到端用例「`a lock left by a SIGKILLed holder is reclaimed by the next install`」。原来的锁回收用例都用 `plantLock` **直接摆**状态（先 `mkdirSync(.installed.lock)` 再写 `owner.json`），那是旧形状——合并后的 `createLockDirectory` 顺序是「先建 `.installed.lock.pending-XXXXXX`、写 owner、再一次 `renameSync` 发布」，所以线上只可能留下「已经发布、owner 能读、持有者刚被信号杀掉」的锁。新用例让子进程用跟生产一样的发布顺序拿到真锁（pending 目录 → `owner.json` 用 `wx` 写 → 一次 rename），然后停在临界区里被 `SIGKILL`（唯一退出路径，不跑任何清理代码）；父进程先确认锁已发布、`owner.json` 里的 pid 就是被杀的子进程、而且这个 pid 已被操作系统回收（`waitUntilGone` 轮询 `process.kill(pid, 0)` 直到 `ESRCH`），再跑真的 `install`，断言回收成功后清单登记了新 skill、managed root 里除了 `installed.json` 和这个 skill 之外**一点残留都没有**（没有锁、pending 目录、隔离目录或 staging 目录）。验收的意思：把 `probeLockOwner` 改成永远返回 `"alive"` 时这个用例必须失败——它测的是回收，不是「install 恰好成功了」。这个改坏代码的试验真跑过（本地 `node --import tsx --test test/skill.test.ts`）：改坏后新用例报 `ans skill: another skill operation is running in this scope (pid <holder> on <host>): …/.installed.lock` 失败（`1 !== 0`，`skill.test.ts` 的 `installed.code` 断言），同文件 `not ok 37`；改回来之后 53/53 全部通过，改坏的提交从没进过分支。两个 CI 平台（ubuntu + windows）都跑，Windows 上顺带覆盖「目录 rename 发布 + SIGKILL 后回收」。这个用例跟已有的 4 进程竞态用例不共用锁目录，互不影响运行时间。子进程的身份字段按 `pidIdentity()` 的 **全有或全无** 语义读：Linux 上把 `boot_id` 和 PID namespace 放在同一个 `try` 里，任一读取失败就两个字段都不写、继续发布锁（评论返修，PR #151 的 CodeRabbit Minor）——否则一次偶发的 `/proc` 读取失败会让子进程在发布前退出，用例红在环境上而不是被测行为上。

## Unreleased — #146: 启动对账只删安装器真会生成的名字（精确匹配）

### Changed

- **对账判断从前缀匹配改成精确形态**（`apps/cli/src/skill-store.ts`）：新增四个模式——`STAGING_ENTRY`（`.install-` + 6 位 `[A-Za-z0-9]`）、`LOCK_PENDING_ENTRY`（`.installed.lock.pending-` + 6 位）、`MANIFEST_TEMP_ENTRY`（`.installed-<小写 uuid v4>.tmp`）、`QUARANTINE_ENTRY`（`.installed.lock.reclaim-<小写 uuid v4>`；两个 uuid 模式也锁定 `randomUUID()` 一定会产出的版本位 `4` 和 RFC 4122 的 variant 位 `[89ab]`，别的 UUID 版本不是安装器能写出来的名字），`isInstallerResidue` / `isEmptyManagedRoot` / `hasStaleLockOrResidue` / `reconcileManagedRoot` 共用这套判断。以前 `.installed-notes.tmp`、`.install-archive/`、`.installed.lock.pending-notalock` 这种操作者自己的内容会被判成残留：一是 `list` / `install` 拿着锁直接 `rm -rf`，二是 `isEmptyManagedRoot` 把它当成「没什么东西」的记账，于是在有用户内容的目录里 bootstrap 出 `installed.json`——检查和删除共用同一个过宽的前缀，错误自己确认自己。现在这类条目一律算内容，scope 继续按「拿不准就拒绝」处理、不删任何东西。判断依据是**名字的形态，不是归谁所有**：恰好长成生成形态的操作者名字（比如 `.install-backup`，`.install-` 后面正好 6 位字母数字）仍然跟安装器残留分不出来，会被当残留处理；README 已经写明这条边界。旧命名形态的残留变成**漏删**：留在原处不删（漏删能恢复，误删不能恢复）。

### Added

- **`apps/cli/test/skill.test.ts`**：新增「操作者自建的相似名字不被当成残留」用例（`install` 失败于 `skill manifest is missing in a non-empty managed directory`，三个条目全部保留、不生成 `installed.json`；`list` / `validate` 同样按「拿不准就拒绝」处理且只读），以及「安装器真会生成的条目名能匹配精确模式」的反向用例（32 次 `mkdtempSync` 的 6 位后缀在 ubuntu + windows 上断言落在 `[A-Za-z0-9]`，`randomUUID()` 的临时清单和隔离目录名能匹配，而相近的操作者名字匹配不上——含非 v4 版本位、非 RFC 4122 variant 位的 uuid）。原有对账用例只把构造用的名字改成真实形态（`.install-ab12cd`、`.installed-<uuid>.tmp`、`.installed.lock.pending-dead01`），断言没改。

### Documented

- README / README.zh-CN 的对账章节改成按精确形态讲残留，并写明两条边界：像残留的名字属于操作者内容、永远不删；恰好符合生成形态的名字仍按残留处理。同时更正 pending 锁的说明——owner 还活着或读不到时原样保留、不急着动，只有回收隔离目录在没法证明已死时才让运行失败。

## Unreleased — #145: 把 rename 重试挪进独立的 `fs-atomic` 模块，平台判断改成显式接口（#137 收尾）

### Changed

- **rename 重试模块化，平台判断改成显式接口**：新增 `apps/cli/src/fs-atomic.ts`，收拢 #137 的重试策略（10ms→1s 指数退避、大约 60s 预算、用完了抛原始错误）和平台判断——`RenameSeam.platform` 明着写 `"win32"` 时重试 `EPERM`/`EBUSY`/`ENOTEMPTY`，其他平台只重试 `EBUSY`，取代 #137 里靠对象身份猜 `DEFAULT_RENAME_IO` 的做法（那个猜法一旦接口形状变了，POSIX 语义会悄悄退化而且测试全部通过）。`skill-store.ts` 删掉内联常量 / `RenameIO` / 重试循环，改成 re-export（`renameWithRetry` / `renameSeam` / `setRenameSeam`；`skillRenameIO` 保留为 deprecated 别名），rename 调用点和生产行为零变化。`sleepSync` 移到 `fs-atomic` 导出，`skill-store` 的锁重取节奏（#137）继续用它。

### Added

- **`apps/cli/test/fs-atomic.test.ts`**：win32 三个错误码依次注入（第 4 次成功，等待 `[10, 20, 40]`）；预算用完抛同一个 error 对象且假时钟累计 ≤ 60s；`ENOENT` 和没有 `code` 的错误第一次就抛、从不 sleep；POSIX 门（`EBUSY` 重试、`EPERM`/`ENOTEMPTY` 立即抛，以前这条语义一个测试都没有）；`setRenameSeam` 嵌套 restore 回到上一层而不是默认；默认接口完成一次真实的 rename。原有 `skill.test.ts` 的 rename 用例改成显式声明 `platform: "win32"`（含依赖 `EPERM` 重试的 uninstall 备份用例），断言没改。

## Unreleased — #137: `ans skill` 安装器处理并发（回收旧锁 / Windows rename 重试 / 启动时对账）

### Added

- **同 host + PID namespace 的旧锁自动回收**：锁记录 `{token, pid, host, bootId, namespace}`（boot/namespace 只有 Linux 暴露，拿不到时就只按 host 判断）；`ESRCH` 只有在 host 和 PID namespace 都一致时才判定为已死，上一个 boot 留下的锁直接算已死，跨 host / 跨 namespace / owner 读不到一律按「拿不准就拒绝」处理。回收时用一个唯一的隔离 rename 做选举，移走后复核 owner token；可能还活着的隔离目录只报告、不删除。
- **启动时对账**：`install` / `list` / `validate` 在拿着锁、又没有 `installed.json` 时清理 `.install-*`、`.installed-*.tmp`、已经死掉的 `.installed.lock.reclaim-*` 和 `.installed.lock.pending-*`；`.uninstall-*` 备份、没登记过的 `<name>/` 和未知条目永远不自动删，`list` 对没登记的内容继续按「拿不准就拒绝」处理。
- **拒绝带本地 Git content-filter 的源**：`git status` 会执行仓库本地或 worktree 配置里定义的 `filter.<name>.clean`/`process`（即使 `core.fsmonitor=false`），安装器在跑 `status` 前先检查这两类配置，遇到就拒绝这种源；检查 dirty 用 `--ignore-submodules=all`，不进子模块，也不会执行子模块配置的 filter。

### Changed

- **旧锁回收串行化**：回收的人先拿到独占 guard（带 owner 记录、死 guard 也能回收），拿着 guard 复核 owner token 之后才移动锁，免得把刚发布的活动锁移走、把互斥搞坏。
- **关键 rename 有上限地重试**：发布清单、payload→target、target→backup 碰到 Windows 的瞬时 `EPERM`/`EBUSY`/`ENOTEMPTY`，按 10ms→1s 指数退避重试，上限大约 60s，用完保留原始错误；其他平台只把 `EBUSY` 当瞬时错误。锁连 owner 记录一起一次性 rename 发布，发布失败直接当成争用、马上失败，不占用重试预算。

### Documented

- README / README.zh-CN / GLOSSARY 同步恢复说明、PID namespace 判断和「安装 ≠ 激活」。

## Unreleased — #104: 接入企业数据的接口（RagAdapterPort）+ fts 最小实现（#35 做完，决策 #90）

### Added

- **kernel 的接口层新增 `RagAdapterPort`**（`packages/kernel/src/ports.ts`）：`retrieve(query, limit) → { block, label, hitCount } | null`，`label` 复用内容信任那边的 `SourceTraceLabel`，注入出来的内容自带来源标记，不是一段没头没尾的文字。
- **`rag.adapter` 三态注册表**（`packages/kernel/src/rag-adapter.ts`，`RagAdapterRegistry`）：`none` = 不注入；`note` = 保留 `config.note` 的老注入方式（旧版假 adapter，逐字节不变）；`fts` = 最小真实现，包住已有的 `SessionStore.searchMemory`（严格的 FTS5 阶梯 + 放宽的阶梯 + 已有的其他查找），不新建索引、不依赖 embedding。解析结果按 domain 对象身份缓存，TOML 热重载后下一轮就按新 id 生效。
- **`fts` 注入块带来源标记头**：`[RAG Context] (adapter=fts, provenance=memory, hits=N, traceId=rag:fts:N)`，每条命中有角色标签（`- [assistant] …`）；命中的文字在注入边界过 `sanitizeText`（去掉零宽字符和双向覆盖符）并压平换行，防止伪造块结构；单条上限 600 字符、整块上限 4000 字符，避免一条超长行把其他命中挤掉。
- **用户文档 `docs/rag-adapters.md`**：`[rag] adapter` 三态配置（含「`rag.adapter` 必填、派生域沿继承链继承、缺省 ≠ `none`」和「`none` 不会压掉非空的 `config.note`」两条容易踩的点）、`fts` 注入块的形状和来源标记、四个预算常量、消息形状要注意的地方（pi 会把 prompt 规范化成 content block）、出故障就放行的矩阵和验证方法；README 的 Domains / Known limitations / For contributors 三处接上。新代码的公开接口补齐 JSDoc（`RagAdapterPort` / `RagAdapterRegistry` / `createNoteRagAdapter` / `createFtsRagAdapter` / `readMessageText` / `appendMessageText` / `prependMessageText`）。
- **`#104` 验收测试** `packages/kernel/test/rag-adapter.test.ts`：fts 注入 + 来源标记（AC1）、`none` / 旧版 `note` 逐字节回归（AC2）、未知 adapter 出故障就放行 + 带名字的 stderr（AC3），另外覆盖没有 store / 检索抛错 / 没有命中 / 空查询 / 缓存和热重载 / Stage-1 注入点 / 不叠乘 / 出厂域全量审计。

### Documented

- **`fts` 管的范围 = 跨会话共享的调研资料库（不是当前会话）**：`SessionStore.searchMemory` 查 `retrieval_results_fts`，不带 session 过滤（既有 `recall_memory` 的语义），本票只在它上面包了一层、没改范围；按会话过滤的是 `searchFts5(sessionId, …)`。已经在 `docs/rag-adapters.md` 单独写了「范围」一节，并点明「多个域共用同一个 DB 时开 `fts` 等于放宽域间的信息边界」的后果。要做到「只看当前会话」，得给 `RagAdapterPort` 传 sessionId，再给 store 加一个带会话过滤的调研资料库查询——这是另一个决定，不在本票改。

### Fixed

- **Stage-1 注入在真实运行时从来没命中过（#104 自查 + CI 发现）**：pi-agent-core 0.84.2 会把 `agent.prompt("…")` 规范化成 content block 数组（`content: [{type:"text",text}]`），而注入代码只认 `typeof content === "string"`——RAG 内容注入在真机上落空，旧的 `note` 路径更会在有 note 时把用户消息整个改写成 RAG 文本（数据丢失）。新增 `packages/kernel/src/message-text.ts`（`readMessageText` / `appendMessageText` / `prependMessageText`）：两种形状都支持，block 形状原地追加到文本块、非文本块原样保留，没有文本通道时主动放弃注入。Stage-1 和 T0 偏好注入同时改用这个 helper；回归见 `packages/kernel/test/message-text.test.ts` 和 `rag-adapter.test.ts` 的 content-block 用例，端到端断言不再假设消息形状。

### Changed

- **RAG 内容注入的位置改成按 adapter 分派**：注入的位置没变（`MemoryPipeline.inject` 的 Stage-1、第一条 user 消息）。`fts` 的检索 query 取第一条 user 消息的原文（截到 400 字符，适配严格的 FTS5 阶梯）。**兼容保留**：`adapter = "none"` 但还留着 `config.note` 的域，仍按 #104 之前的条件（`adapter && config.note`，`"none"` 是真值）注入那条 note——AC2 要求 `none` 的行为逐字节不变，所以不做「adapter 是唯一开关」的收紧（CodeRabbit PR #123 的 Linked Issues 检查指出这个冲突后改的）。
- **`query_knowledge` 的边界照实记录**：这个 MCP 工具还是占位（得先定「知识查询读哪个记忆范围」），已经写进 `docs/limitations.md`；GLOSSARY 的「领域检索适配器」条目从「只是占位、没实现」更新成三种取值的定义，并加了一条 RAG 内容注入的说明。

## Unreleased — #100: MCP SDK v2 多包仓库收尾（server 2.4.x + zod ≥4.2 + 两条传输通道/新旧两代协议验收）

### Changed

- **apps/mcp 迁到 `@modelcontextprotocol/server` 2.4.x**：`@modelcontextprotocol/server` ^2.0.0 → ^2.4.0、`@modelcontextprotocol/node` ^2.0.0 → ^2.1.2（node 2.1.2 强制要求 server ^2.4.0，所以同一批升；core 跟着到 2.4.0）。TypeBox 输入 schema 仍然经官方 `fromJsonSchema()` 直接交给 `registerTool`（没有用 zod 再写一遍，#39）；stdio + Streamable HTTP 两条通道和新旧两代协议的兼容行为都没变——旧版握手逐版本回声、`2026-07-28` 的声明优雅降级到 `2025-11-25`，宿主客户端看不到变化。HTTP 仍然是每请求一个 `buildServer()` 工厂（满足 server 2.3.0 #2918 的单连接约束）。
- **zod 锁到 ≥4.2（删掉 4.0–4.1 的 fallback 分支，#46）**：`pnpm-workspace.yaml` 的 override 从 `zod: ">=3.25.28"` 改成 `">=4.2.0"`（整棵依赖树仍然只解析到 4.4.3）。SDK v2 协议 schema 自己转出来的描述保留，tools/list 的输入 schema 不再比 zod 4.2+ 差。

### Added

- **#100 验收测试**（assert 风格，经 tsx 跑，不用构建）：`apps/mcp/test/sdk-v2-schema.test.ts` —— tools/list 5 个工具的 type 描述完整回环等于 kernel 的 JSON schema、`~standard` 的 vendor 是 "mcp"（不是 zod）、#94 的实证；`apps/mcp/test/dual-era.test.ts` —— 旧版 5 个版本 + `2026-07-28` 的降级协商、stdio + 无状态 Streamable HTTP 上全 5 个工具的 tools/call 冒烟、AJV 入参校验（空 query / 额外属性被拒）。
- **#94 里点名但没证实的地方，现在证实了**：裸 TypeBox TSchema（`@sinclair/typebox` 0.34.52 和 `typebox` 1.4.3）都**不**带 `~standard`，不满足 StandardSchemaWithJSON —— 必须经 `fromJsonSchema()`（vendor "mcp"、`~standard.jsonSchema.input()` 原样返回、AJV 校验）。结论固化在 sdk-v2-schema.test.ts 里，并回写到 #39/#46。
- **`scripts/mcp-smoke.mjs` + CI 冒烟扩到两条通道**：对构建产物 `dist/index.cjs` 跑 stdio + 无状态 Streamable HTTP 的全 5 工具 tools/list 冒烟（descriptions + 新旧协议协商），替换原来只查一个工具的 grep 握手；只跑 tools/list，不需要 provider/LLM 的 key。

## 0.1.2 — 2026-10-22（修补：ans_chat 不检索、搜索太多自动停、限流分类错误）

### Fixed

- **ans_chat 从来不做检索**：三个自带域（default/docs/research）的 `hooks.toolWhitelist` 只列了宿主那边的工具名（`ctx_*`），把内核自带的 `search` 工具过滤掉了，ans_chat 的 agent 循环一个工具都没有——模型要么凭参数记忆作答，要么把工具调用当正文输出。三个域的白名单补上 `"search"`；白名单仍然是安全过滤器。回归：`packages/kernel/test/agent-tool-filter.test.ts`。
- **搜索循环没有预算之外的停止条件（r18 seal-0）**：新增 `SearchSaturation`——连续 2 次搜索没有新 URL，或者累计 12 次搜索之后，挡住后面的 `search`，要求模型用已经拿到的证据作答。回归：`packages/kernel/test/search-saturation.test.ts`（修之前 30 次，修之后 ≤3 次）。
- **限流提示被误判成 permanent-auth（r18 STOP-20）**：正文里的限流/额度提示（没有开户标记）改成抛 `rate limited` 并归到 `transient`；开户提示仍然是 `permanent-auth`。回归：`packages/retriever/test/anysearch.test.ts` case 17、`provider-error-class.test.ts`。

### Changed

- 全包版本 0.1.1 → 0.1.2（9 个 package.json + plugin.json + ship-gate 的发布锁定版本 + 两处 clientInfo，同一个 commit）。

## 0.1.1 — 2026-10-15（修补：放宽记忆召回的阶梯）

### Fixed

- **用日常说话的方式提问，recall 取不回已经存下的证据**：`recall_memory` 查内部记忆和项目索引两层时都只走严格的 FTS5 阶梯（全部词 AND + 整句），宿主日常提问几乎不可能在一行里凑齐所有词，库里的证据就取不回来。现在严格阶梯不够 `limit` 时补一层放宽的阶梯（实词 OR + 前缀、还是按同一个 BM25/新鲜度排序，严格命中的仍然排前面）；覆盖 `searchMemory` / `searchMemoryMultiQuery` / `ProjectIndexStore.search` 三条路径。回归：`packages/store/test/fts5-relaxed-recall.test.ts`、`apps/plugin/test/project-index-relaxed.test.ts`。

### Changed

- 全包版本 0.1.0 → 0.1.1（9 个 package.json + plugin.json + ship-gate 的发布锁定版本 + provider clientInfo，同一个 commit）。这个版本同时带上下面那些 Unreleased（~0101）条目。

## Unreleased — r100: 给这套检查工具自己加上限（三种条件同时满足 + 区分修旧层还是建新层 + 待办登记 + tau 递归/AST 前置检查 + deferred 什么时候触发）

> ⚠️ 这一节写的检查工具（检查项 schema v2、待办条目/`pending_anchors`、STACK_RED_CODES、`enumerateScriptFiles`/AST 前置检查、handoff-reanchor 等）已经被治理那边的 commit `3f85fee8`（"governance court: retire meta-validation machinery, untrack .scratch"）整套删掉——`docs/enforcement-anchors.json` 已经不在了。这一节只当历史记录留着：事实没改，只把解释文字换成了大白话。/ ⚠️ The checks described below were removed wholesale by the governance-court commit `3f85fee8` ("governance court: retire meta-validation machinery, untrack .scratch") — `docs/enforcement-anchors.json` no longer exists. The section is kept as history: the facts are unchanged; only the explanation text was put into plain language.

### Added

- **检查项 schema v2（T2-A）**：`docs/enforcement-anchors.json` 升到 v2——`failure_classes` 是一个封闭的故障类词表，每一项检查必须写非空的 `fails`，而且只能是词表里的值（意思是这条检查必须点名它防的是哪一类用户能碰到的产品故障，不准自己随便写）+ `tier:"red"|"info"`（审计级别，保证每条都有观察）；新增三个判为失败项 `anchor-fails-empty` / `anchor-fails-unregistered` / `anchor-tier-invalid`。
- **待办条目要有结构、有期限、写明谁在挡着（T2-A）**：`pending_anchors` 既接受 `{anchor,reason,seated_at,review_by}` 这种结构化条目，也接受旧的裸字符串；裸字符串迁移那天设了期限 `LEGACY_SEAT_REVIEW_BY`（老条目到期不豁免）；新增三个判为失败项 `anchor-seat-expired` / `anchor-seat-malformed` / `anchor-seat-info-conflict`（pending_anchors 和 info 不能同时有）；还有待办没关时，没拦住的那条要出一行 `masking-surfaced` info，点名是哪个待办挡住了哪条检查项。
- **`stack-orphaned-by-land` 判断（T2-B）**：STACK_RED_CODES 的第四个成员——收尾已经进了 `origin/main`、又带着还没关掉的链、但栈 ref 不在了 → 判为失败（专门抓 land 之后解散的栈留下的、已经没用的分支链：R99 的 `sha-not-commit` 漏检类）；用 `git ls-tree origin/main` 采「文档在不在 main 上」的事实，采不到就记 env-PENDING、不猜；3 组成对夹具（红 / 还在飞就拒绝 / 还在推就拒绝）。
- **tau 递归 + AST 前置检查（T2-B）**：`enumerateScriptFiles` 扩成 `scripts/**/*.mjs` 递归（把 `scripts/tau/` 也纳进来）；`scripts/top-level-effects.mjs` 做纯静态三分类（TypeScript API 经 packages/store 的 createRequire 拿，零新依赖、零顶层副作用）——①带 codes 又有副作用 → `ast-top-level-effect` 拒绝注入，判为失败 / ②`*_CODES` 不是字面量初始化 → `ast-codes-unverifiable` / ③有副作用又没有 codes → 具名排除候选，出 info；`EXCLUDED_PATHS` 是封闭的具名排除清单，第一条 `tau/tau-scan.mjs`（spawn 启动器没法做命名空间注入），排除路径带着 codes → `ast-excluded-codes`。
- **land 之后两个必须绑定做的事（T2-C）**：audit-checklist §5 加第二个勾——land 的同一个会话里，land 后重验（向 main push 跑三次都通过、落进代码树的 ship-gate 再跑）并让收尾把重新登记那一行写在固定位置 `scripts/handoff-reanchor.mjs` 里；检查项活性记一行账 `kind:"anchor-activity"` claim 类别（一半靠机器检查：expect 记录重新导出收尾行逐字比对，夹具 kill 不入账）。

### Fixed

- **R99 发布检查修好（T0）**：`.scratch/grill-round-99/handoffs/round-99-closeout.md` 的 Stack 行六个死 SHA 改成 `Stack（dissolved @ 2026-10-06）`（capture 留散文史料 + re-anchor 注记）——main tip `992412d6` 从失败变成通过 `8d1854e2`，`r100-green-repair` 独立栈 ff-land（ref 随 land 注销），同一个会话里重新登记的 commit 存档；候选 CI 两次都通过 + 落进代码树后跑三次（ci/ship-gate/native-smoke）都通过 + 本地 ship-gate 九步重新通过实测。

### Docs

- **定规矩（T1）**：五条 Decision——D2 上限条件三交集（fails+sunset+fraud-vs-style）/ D3 修层新层判断标准 / D5 待办 Addendum / D6 tau 递归+AST 前置检查 / D7 负向边界+deferred 触发器；Consequences 带着这套尺子第一次用的先例（R99 收尾里六个死 SHA = 已经没用的分支链）和 T0 引用；CONTEXT「Grill Round 100 — Terms」七个词条；ADR 索引重新生成到 101 件。
- **deferred-r72 触发器注记（T3）**：`defer-r72-dsh-approval-channel` 的 carried_log 里记上 R100 留下的后续欠账——「R101+ 带 deferred 前置依赖的正题，开工前先评估触发条件」（任务书 D-003④ 兑现，这条的 trigger 已经满足，列进 R101 立项评估候选）。
- **AGENTS.md 扫描范围摘要刷新（T3）**：递归范围 + AST 前置检查 + schema v2 + 待办限期四件改成只留指针，指向别处。

## Unreleased — r99: 词表检查扩到整个 scripts/（逐模块注册表 + glob 顶层枚举 + 逐模块故意改坏验证）

### Added

- **vocab-registry 逐模块注册表（T2）**：`scripts/vocab-registry.mjs` 是纯数据叶子（零 import、`Object.freeze`）——`CODE_GROUPS = {verdict, anchors, evalIntegrity}` 按模块分组，值是该模块受管的 `*_CODES` 导出名；`GOVERNED_MODULES` 是显式的模块→组映射（是数据，不是约定）。注册表不依赖判定核心，受管模块也不会反过来 import 它（单向依赖，没有循环）。
- **vocab-scan 薄壳枚举（T2）**：`scripts/vocab-scan.mjs`——glob `scripts/*.mjs` 的顶层（不递归，`tau/` 不在范围内）分两相枚举：先静态预筛 `*_CODES` 导出名 → 只对带词表的模块做命名空间注入 → 再由纯核心逐模块断言；封闭的排除清单（`.ts`/`.py`，理由是没法做命名空间注入）漂出就记 info，不判为失败。
- **三个扫描面外的导出补登记（T2）**：`ANCHOR_RED_CODES`/`ANCHOR_SKIP_CODES`（enforcement-anchors）和 `SHIP_OVERRIDE_REASON_CODES`（eval-integrity-contract）登记进册——Known-Risk 1 的开放面缺口关掉。
- **探针没有孤儿 + 三处对抗演练（T2 验收段）**：e2e 新增「探针模块导出没有孤儿」的反向断言 + 四处故意改坏（探针名伪造 / 待办伪造开 / 待办关了又红 / 空注册表）逐条验证。

### Changed

- **`unregisteredCodeExports(ns)` → `(ns, registry)`（T2/D5）**：签名泛化成由外部注入注册表（`registry ?? 默认表`，向后兼容），跟 `env.registry ?? STATE_PREDICATE_REGISTRY` 的注入方式同构；`isKnownCode(code, vocabularies)` 也按同一族泛化。
- **anchor:vocab-guards 扩范围（T2/D1）**：约束/对象从单模块 `CODE_GROUPS` 改成整个 `scripts/` 顶层逐模块注册的语义；探针从单命名空间改成逐模块注入（3 个受管模块改坏都会被抓住）。

### Docs

- **定规矩（T1）**：六条 Decision + 两块预写（第一次抓到真红怎么读的纪律 / 四级迁移阶梯的次序硬约束）+ CONTEXT「Grill Round 99 — Terms」七个词条。
- **待办关票（T0/T3）**：`defer-r98-anchor-ratchet-recount-seat` 关闭（零代码改动，探针升成全量 kill）；`defer-r98-anchor-open-surface-demo` 随扩范围关闭。
- **AGENTS.md 顶层零副作用摘要**：只指向，不复述全文。

### Fixed

- **审计 R99 返工（A1~A3）**：① `probeVocabGuards` 的枚举面改成用生产扫描 `scanVocabGuards(...).scanned` 的词表模块（同源约定补正，抽样的死角关掉）；② `enumerateScriptFiles` 从吞异常返空改成抛异常 + `scan-surface-unreadable` 致命 finding（按「拿不准就拒绝」补正，枚举不了的面不再假装是绿的）；③ ship-gate step 3 和根 `package.json` 的 test 任务加 `--concurrency=2`（跨进程 SQLite 竞争 + spawn 密集套件在 Windows 负载主机上让资源上限稳定下来，被测内容不变）。

## Unreleased — r98: 第五种做法【装饰性机器约束检测】+ R97 审计返工（R1~R8/R10）

### Added

- **enforcement-anchors 自检项（T3）**：ship-gate 新增跟 handoff-lint 平级的 `enforcement-anchors` 检查项（`scripts/enforcement-anchors.mjs`）——读 `docs/enforcement-anchors.json` 的封闭的检查项注册表，逐条跑故意改坏的探针，判断能不能拦住；`anchor-unresolvable`（没有夹具不准进表）/ `anchor-not-consumed`（拦不住就判为失败）两个自指钉子按「拿不准就拒绝」处理；注册表文件读不了就判为失败。
- **五个证伪探针（T3）**：`scripts/enforcement-anchor-probes.mjs`——`anchor:predicate-registry` / `anchor:reuse-pointer` / `anchor:bare-word-single-source` / `anchor:vocab-guards` / `anchor:ratchet-recount`；探针通过模块导出自己解析自己，名字和实际对不上就到不了稳态。
- **注册表参数化（T3/R1 配套）**：判定核心 `env.registry ?? STATE_PREDICATE_REGISTRY`——「唯一引用即自己声明」在签名层面不再可能（S-5 根治），缺省值是生产表路径，顺便当隐式夹具。
- **解散栈的声明语法（T1）**：Stack 行 land 之后的变体——ref 不在了就判为通过、ref 复活就是 `declaration-fact-conflict`、ref 在但为空 = 不是解散栈；模板语法家同轮登记；3 个夹具（已验证 / 矛盾 / 没采集）。
- **清理义务的机器检查（T1/R6）**：`assessClearingLeg`——「栈空 ∨ deferred 在册」这条收尾时的清理义务第一次由机器兑现；`clearing:` 注解面 + `clearingRed`/`clearingEnv` 两个新治理组。
- **claims-verbatim 抽取（T1/R5 配套）**：`scripts/claims-verbatim.mjs`——把逐字 claim 检查做成可注入的模块；`reauthored` 和 `reanchor_log` 的 recount 比对后放到面上（P-6「让重复批准的次数看得见」兑现）。
- **deferred registry 的 `pending_predicates` / `pending_anchors` 字段（T1/R7）**：第二种情况的 PENDING 位和检查项的 PENDING 待办统一挂点——marker 点名 seat 判断条件 → surfaced PENDING 不算词表外判为失败；待办检查项照跑探针但 skip 不 fail，关票就自动升级。
- **E2E/结果对照表扩网（T1/R2）**：没采集的分支单独记 env-PENDING、清理三态、deferred-PENDING 位、词表双向锁、检测器自己四种失效（解析不了 / 拦不住 / 待办 / 注册表读不了）；结果对照表 357→444 / E2E 270→360，断言只加不减。

### Fixed

- **S-1 「没采集」不等于「没有」，方向反了（R1）**：分支事实没采集到（git/but 不可用）从静默判为通过改成显式的 env-PENDING——「出故障就放行」的方向根除，没看到的观察不再折叠成空事实。
- **P-7 误降级方向收窄（R8）**：`parseButStatusIds` 里以符号开头的 detail 行不再整体降级成 `butOk=false`——detail 行改成逐行丢弃，Stack 元素只在 but 真的不可用时才 env-PENDING。
- **P-9 reuse 指针消费（R4）**：`resolveReuse` 把注册表里的 `reuse` 字符串解析成薄壳导出函数的实参——解析不了的 spec 就是源降级，`no-branch-runs` 的 env 源按名字接线，不硬编码。
- **P-8 裸词单源化（R3）**：`STATE_BARE_RES` 从 `STATE_PREDICATES` 派生——删掉判断条件就会漏报（双源实锤面消除），扩表漏改也不可能再漏扫。
- **P-5 CHANGELOG 分行（R10）**：这一节和 R97 节按 feat/fix/docs(errata) 分行——errata 从 Fixed 条里拆出来，放进 Docs 类。
- **P-2 清理义务补码（R6）**：见 Added 里的清理检查项（降格方案放弃，防止 D-002 的记录连锁改写）。
- **审计 LOOP1 返修（F-1/F-2+N1~N5/C7）**：检查项从顶层裸块收成 `stepEnforcementAnchors()`（`step_1_6_enforcement_anchors` 自己标 reportStep——report.json 证据 + `--override` usage-error 顺序回归）；空表/畸形检查项表 `anchor-registry-empty` 按「拿不准就拒绝」处理（non-vacuous 先例）；前检把注册表自己排除掉（subject 自证结构性死亡修复）；`unregisteredCodeExports` 升成生产守卫单源（探针+结果对照表两边消费，杀掉 PROBE_TABLE 装饰双源）；解散栈检查项补 `branchRefs` 交叉校验（ref 在场 + 成员缺席 = conflict 不是 GREEN）；`state-bare-word-in-code-exempt` 夹具的元数据更正；`### Deferred` 子节补上；N6 收尾——`ANCHOR_RED_CODES`/`ANCHOR_SKIP_CODES` 的发射端引用消费（码 token 全部来自常量表）+ e2e「每条 RED 行都带注册码」断言（R-1 零消费消除）。

### Docs

- **定规矩**：第五种做法——行为消费验证为主 + 静态前置检查永远不能单独判为失败 / 封闭的检查项注册表 schema + 两个自指钉子 / 参数化注入 / 只减不增的检查类 PENDING 待办 / 两处判为失败的设计意图写进 Consequences / 开放面写进 Known-Risk。
- **CONTEXT `Grill Round 98 — Terms` 九个词条**：第五种做法 / 检查项 / 证伪探针 / kill-no-kill / 不可杀变异体 / 检查项待办条目 / 注册表参数化 / anchor-not-consumed / 解散栈声明。
- **handoff-template 同步**：解散栈语法家 + state-PENDING/clearing-RED/clearing-env 词表行——模板跟 CODE_GROUPS 双向等集。
- **deferred 新增三张票**：`defer-r98-anchor-ratchet-recount-seat`（只减不增的检查类待办）+ `defer-r98-anchor-open-surface-demo`（开放面扩展示范）+ `defer-r98-stack-land-authorization`（残留分支的清理待办）。

### Deferred

- `defer-r98-anchor-ratchet-recount-seat`：`anchor:ratchet-recount` 的 PENDING 待办，关票就升成全量 kill 判定。
- `defer-r98-anchor-open-surface-demo`：开放面检测的第一张扩展示范（新检查项必须带证伪夹具才能进表）。
- `defer-r98-stack-land-authorization`：`r98-anchor-detector` 的残留分支等 push/land 授权（clearing 检查项的 covers 挂接）。

## Unreleased — r97: 自己给自己写「失效声明」也能机器检查【统一定规矩 + 第一/三种情况实现 + 第二种情况先定规矩】

### Added

- **第一种情况的状态检查（T2）**：解析单行 `state:` 标记 + 扫描裸词违例 + 用 `unpushed`/`unlanded`/`no-branch-runs` 三个离线判断 + 接进判定；封闭的注册表常量 + 10 个成对夹具；结果对照表 310→357 / E2E 207→270（复现：`node packages/store/test/handoff-lint-verdict.test.mjs` / `node packages/store/test/handoff-lint-e2e.test.mjs`）；检查器不把自己当靶子 + 报告和检查各跑各的速度。
- **第三种情况的逐字检查项（T3）**：claims schema 新增 `verbatim` kind（整句逐字节）+ 重新登记仪式（理由 + 审计 + 重批计数）+ R97 第一批自己用的检查项。
- **模板状态声明位（T5）**：handoff-template 的标记语法节 + 第二种情况的内容规则全文（实测值定义 / marker 示例 / PENDING 位挂接和只减不增的检查排程引用）。

### Fixed

- **N5 检查项覆盖缺口（T4）**：`parseButStatusIds` 的标记类放宽成单个非空白非制表符号 + 未知形状整体降级（but 视为不可用 / env-PENDING）+ E2E 冻结样本三个 glyph 全集。

### Docs

- **Known-Risk 1 errata 原条目注记（T4）**：N5 修复对应的 errata 注记从 Fixed 条里拆出来（按 R98 R10/P-5 的分行规矩回填）。

### Deferred

- 第二种情况的排程任务：把只减不增的检查从建议升级成会判失败的判定；扩展示范任务（`no-pr`/`unpublished`）见 `docs/deferred-registry.json`（R97 T6 登记）。

## Unreleased — r96: 交接检查假通过收尾【出口分三种状态】（模板和检查的 PENDING 说法冲突 + 祖先性冒充/静默折叠 + CI 拓扑不可满足三个缺陷一起关掉）

### Changed

- **ship-gate 的 handoff-lint 检查项改成薄壳（T2）**：判定从「必填 URL 在不在 + 活体祖先性」重构成三种状态的受控判定；检查项里只做「采环境快照 → 调判定核心 → 报出口」三步，判断分支全部搬出去。祖先性冒充（`merge-base --is-ancestor`）、裸 `rev-parse HEAD` 拿等值当目标（GitButler workspace 合成 commit 自己指自己的悖论）、`gh` 不可用时静默 pass 这三处一起根除。
- **handoff-template 的三种状态语法同步（T3）**：run-URL 字段改成 `GREEN: <url>` / `PENDING: <code>` 这种显式状态行（散文或旁注里的 URL 不再满足字段）；Stack 行三要素约定、降级标注格式、生效范围边界（>=96 用新语法 / <96 用只查存在性的旧语法）同轮同一语法——模板和检查同源，F8-a 的根因消除。

### Added

- **判定核心纯模块 `scripts/handoff-lint-verdict.mjs`（T1）**：输入是交接件文本 + 注入的环境快照，输出是三种状态 + 理由码 + 标注；核心里不许用 `spawnSync` / `fs` / `Date.now()` / `process.env`，所以结果对照表可以在没有仓库、没有网络、没有时钟的情况下穷举。
- **薄壳 `scripts/handoff-lint-shell.mjs`（T2）**：采集（git/gh/but/workflow 触发器）→传递→出口三步；快照形状冻结，E2E 按同一个形状注入。
- **结果对照表单测 + E2E 冒烟 + 共用夹具（T1/T2）**：`packages/store/test/handoff-lint-verdict.test.mjs`（OPA 允许+拒绝成对 / Stack 三要素 8 格 / 词表外必须报错 / 空缺和超长边界）、`packages/store/test/handoff-lint-e2e.test.mjs`（同一套夹具走完整薄壳路径）、`packages/store/test/fixtures/handoff-lint/`；空文件必须失败的红线。
- **定规矩 + CONTEXT 词条区**：D1 三种状态语义 / D2 Stack 三要素分级 + 环境分级降级 / D3 回归锁形态 / D4 生效范围迁移边界 / D5 同轮跑通 / D6 收尾件三种状态预登记；Known-Risks 预写五项；CONTEXT `Grill Round 96 — Terms` 五个词条。

### Fixed

- **F8-a 模板和检查的 PENDING 说法冲突**：模板里诚实的 PENDING 写法跟检查要求的必填 URL 互相排斥（诚实的人永远红、不诚实的人永远绿）——三种状态语法 + PENDING 封闭词表 + 检查离线判断自己证明自己，跑通。
- **F8-b 活体检查静默折叠 + 祖先性冒充**：`gh` / 仓库不可用时不再静默 pass（改成 env-PENDING + 带名字的降级码）；「这一轮的 run」从祖先性升级成栈内成员性，main 基线的 run 不再满足主字段。
- **F8-c CI 拓扑不可满足**：特性分支 push 永远没有 run 这件事本身可以机器检查，现在由 `PENDING: pushed-no-branch-runs`（判断 = 没有 workflow 的 `on.push` 覆盖这个分支）接住，不再是解不开的死结。

### Deferred

- 无。F8 由同一轮跑通（`docs/deferred-registry.json` 的 F8 行 status=closed）。

## Unreleased — r95: 评测矩阵修订轮【语料解冻 + matrix@3 读数】（vert-f1105 原地退成退役标记 + 判分程序指纹滚动 + 匿名层最后一次读数只读一次，结论 INCONCLUSIVE-instrument-flag）

### Changed

- **语料修订（T1）**：`vert-f1105` 原地降成 `unmeasured-by-design`（退役标记理由码受控 `upstream-validator-vs-doc-mismatch` + prior 载荷留档 + 从 `golden.scopes` 除名），能测的条数 57→56，指纹 `7ac0a48e55cd7954`→`8da3e482b98f8cba`；语料 diff 只有这一格。机器检查载体：`TOMBSTONE_REASON_CODES` 常量 + `validateDocsGoldenEntry` 交叉规则 + kernel 作用域豁免 + store 负例（自由文本的理由码被拒）。
- **判分程序升到 matrix@3（T3）**：`EXPECTED_FP` 滚动 + `out.matrix` 指向 `grill-round-95/prereg-matrix@3`；G0–G4 检查顺序/β 后验/四字段/早停/单次终读逐字没变；selftest 夹具一处 n 漂移重调（indeterminate 先例 P=0.658）7/7 全部通过。
- **台账记账（T7）**：`defer-r86-anysearch-corpus-param-contract`→closed（字段集照 r87-f3 先例）；新 finding `finding-r95-upstream-validator-vs-doc-vocab-mismatch`（type:finding，owner anysearch-eval，evidence 带可机检验证信号 `evidence/verify-validator-vs-doc.ts`）；`r88-candidate-vertical-direction-redeliberation` 只追加 carried_log（条件③④的 verifier 工件快照路径），status=`formally-declined` 不动。

### Added

- **matrix@3 预注册（T2）**：在任何跑数记账之前先落（parent 时序自证含 T1 diff）；含新指纹、「读数=复活条件③④的输入证据，不是方向判定」条款、G1b 判断条件检查项（>30%→INCONCLUSIVE-instrument）、单次终读纪律、57→56 可比性边界（prereg §7）。
- **定规矩 + CONTEXT 词条区**：D1 语料退役标记形态 / D2 判分程序修订幅度 / D3 读数在法律上的角色 / D4 匿名层的执行裁量 / D5 三记账 / D6 收尾形态；Known-Risks 预写三项（可比性边界先于读数/退役标记词表/G1b 判断条件检查项）；CONTEXT `Grill Round 95 — Terms` 七个词条。
- **匿名层终读路（T4–T6）**：容量探针登记成测量、不是判分读数输入（执行级修正：board 速记端点值要补完整 MCP 路径 `/mcp`）；终读档（56 格×4 项=224 调用，351s）中途开始系统性 `permanent-auth`（匿名配额边界，122 项），兑现预注册的分支→单次终读 `INCONCLUSIVE/instrument-flag`（G1b：instrumentDown 30/40；探针读数当量化检查项）。

### Deferred

- **B 升级路径（用户这边）**：复活私有端点 `127.0.0.1:20128` 或给一个有效 key → 兑现后按声明的环境跑一次干净的全量（判断同 R86 T5：装置性失败=∅ + 覆盖≥70%）；agent 不替用户修环境、不代持凭证。
- **backlog 候选（不进本轮 diff）**：`fundamental×cn_code` 新格开票（同 id 换芯禁令→必须新 id，下一个语料轮）；全语料约定一致性体检（独立轮次）。

## Unreleased — r94: r88-candidate 垂域方向要不要砍的最后复核【复核轮】（五段议程 + B3 混合结论 reaffirm 自动生效 + formally-declined 生效 + 四项点名复活条件 + D6 检查证据效果复核确认）

### Changed

- **r88-candidate 最终判定（T4）**：经过五段复核审理（段 0 资格核验四要素全在、段 1 调档和实测登记为负序列、段 2 判断标准合法性先审并废止原来 |ΔarmHostHit|≳0.4 的重开门槛、段 3 B3 充分条件判断求值命中自动生效为 `reaffirm`），`docs/deferred-registry.json` 里 `r88-candidate-vertical-direction-redeliberation` 的状态改成 `formally-declined`，结束 5 轮以来的无限期 rolling 候审。确立四项点名复活条件（dsh stable 晋升、上游补参数词表、cn_code 约定补齐、新评测矩阵修订版读数），按可控性分类归档，以后由 owner `anysearch-eval` 重新开票。
- **D6 检查分级判定（T0/T7）**：本轮复核确认 `scripts/ship-gate.mjs` 在基线时就已经有阻断式合入检查的效果，本轮没有源码改动；`check` 和 `test` 保持只给建议、不阻断；把证据怎么算的规则讲清楚。同时如实记账：T0 预检因为 CHANGELOG 还在排期出现 exit 1，属于「还没写完的分节假红」，没有触发降级复议票的未申报偏差。

### Added

- **复核定规矩（T1）**：D1 议程五段式结构和程序出口（0 资格核验→1 证据陈述→2 判断标准先审→3 结论表决→4 最终判定，T0-F 复议轮降级出口）；D2 B3 混合结论的归属和 exploratory 区机制（充分条件命中就自动生效，没命中进暂存区由用户拍板，用户拍板够不着时的出路是 pending-user-verdict 记着待办）；D3 三种结果的判断条件加固和复活条件的可控性分类（可控检查项≥1→优先 reaffirm，可控检查项=0→retire，检查项计数取证时刻预标注冻结）；D4 快照/现场查询分级纪律和具名步骤（判断标准快照不重跑 delta，现在的约定要逐个现场查）；D5 复核即预通知和 carried_log 双动作时序（carried_log 追加先 commit 自证时序，ADR 固化随后 commit）；D6 副议题分级落实；D7 dsh 漂移条款和 Known-Non-Goals；D8 claims 冻结纪律；D9 结论词汇和最终状态预注册冻结。
- **复核取证和文书归档（T2/T3）**：五面卷宗存在 `.scratch/grill-round-94/evidence/t2/`；两边证词全文和检查项计数预标注冻结（可控检查项=2，点名 owner 可控检查项 2 个：条件 ③ 和 ④；广义含外部可机检条件 ① 是 3 个，都满足 $\ge 1$ 充分下界）存在 `evidence/t3a/`；终审结论文书和 `verdict.json` 自动归档在 `evidence/t3b/`。

### Deferred

- **defer-r93-deprecate-credential-scope**：T5 的 deprecate 探针确认 `npm whoami` 是 E401，分型 `credential-scope`，6 个版本的命令清单纯备准续挂（见 `.scratch/grill-round-94/evidence/t5-deprecate.md` §3），外发动作等有权限的用户亲手做（EOTP 不代跑）。
- **常驻待办续期**：`defer-r72-dsh-web-interactive-matrix`、`defer-f17` 等仍明确列在范围外候审。

## Unreleased — r93: L3 修复续轮【换模型跑三次】（冻结 Kimi-K2-Instruct-0905 + 中英文 README 行对齐 + readme-token 机器检查第一次跑）

### Changed

- **dsh L3 换模型跑三次（T2）**：冻结模型从 `Qwen/Qwen3-32B`（reasoning 形态会吃掉 `max_tokens` 预算，是 R92 的 F-bug 签名）换成 `moonshotai/Kimi-K2-Instruct-0905`（上游裸探针实测 `200 + finish_reason=tool_calls + ans_search_web` 载荷）。新建隔离 profile `r93-kimi`（不复用 `r92-smoke`——它的 patch 硬写 `Qwen/Qwen3-32B`，而且属于 R92 的证据工件，冻结的东西一点都不能碰），patch 层注入 `providers.featherless`（`contextWindow: 32768` 取托管目录的值）+ `agent-default-model` 覆盖。三次严格串行、N=3 全部通过：L3a `established`（dump-config 8/8 断言）、L3b `established-via-fallback`（宿主 stream 通道不暴露 tools 枚举载荷，3 次各 1 个 `ans_*` tool_call 侧证）、L3c-min `established`（`ans_search_web` 往返完成，result 是 8177B 的真实检索载荷 `totalResults:10`；收窄判断标准下没有未声明工具的幻觉）。结论 `branch_label=A` / `verdict=established-via-fallback`，换实验组 0 次。凭证泄漏探针双查（原文 + SHA-256 前缀）零命中。
- **中英文 README 行对齐（T3）**：verified-hosts 表的 dsh 行按预注册措辞版本 B 誊抄——版本 token `0.1.5-rc.2 → 0.1.7-rc.2` 对齐实测宿主，机制列更新成 R90 之后的实际形态 `native registration (ctx.tools)`，状态列嵌入 `established-via-fallback: [L3b]` 结论和 `tool_call` 侧证注。中英双版锁步。

### Fixed

- **readme-token-pin 机器检查第一次跑（T4）**：`readme-token-pin` 断言检查器专属的机器检查项从 shadow 模式改成**真实非 shadow 断言**第一次跑（`closeout-claims.json` 两条 `command: dsh --version` 实测比对，README.md / README.zh-CN.md 两份）——R92 明确记着待办的项关掉。

### Added

- **定规矩（T1）**：D1 T2 执行设计全包（隔离 profile 注入面 / B1 预注册单链和链级硬顶 / 诱导句和 N 预算 / max-tokens 预算下限判断标准 / 签名族三形态闭集 / L3c-min 结论收窄成「`ans_*` tool_call」/ 换实验组三义务 / 凭证卫生）；D2 结论条件的转向票（触发判断条件 = 链尽结论显式成立，不是「T2 未绿」；429 和环境违规不触发；内容白名单 = F-bug 登记 + 复核议程；T-B/T3/T4 三条件票互斥求值判断条件显式声明）；D3 README 措辞承继和四列表格形态调和；D4 `r88-candidate` sunset 硬截止（R95 前必须复核 + R94 预通知义务 + owner 点名）；D5 deprecate 权限缺口三型枚举（`credential-scope` / `maintainer` / `org-owner`，每型含 fallback 行为字段）；D6 证据怎么算的规则（本机检查只给建议不阻断，登记 R94 复核）；D7 票序和 commit 结构；D8 Known-Non-Goals（多轮 tool_call ID 污染）。
- **max-tokens 预算下限判断标准**：诱导轮的 `max_tokens` 下限钉成 2048——T0 探针实测 `max_tokens: 8` 就会触发 `finish_reason=length` 且 content 被截断，证明极小预算下的 `length` 形态跟模型能力无关，所以低于下限的 `length` 判环境违规，不计入 N。

### Deferred

- **r88-candidate 垂域方向要不要砍的复核**：写入 sunset 条款——R95 前强制复核，R94 收尾批要在 registry 的 `carried_log` 追加预通知并点名 owner `anysearch-eval`；复核 ≠ 翻案（`reaffirm` / `revise` / `retire` 三种结果都合法），结束无期限 rolling 候审。复核主体在 R94/R95，本轮只定规矩。
- **常驻待办续期**：`defer-r72-dsh-web-interactive-matrix` 主体保持 defer（patchReload:live + browser-turn 上游的 `.d.ts` 键面还缺席）；评测面（`defer-f17` 等）和常驻待办清理仍明确列在本轮范围外。

## Unreleased — r92: featherless 自定义上游 T2 复跑 + 售后收尾轮（判断标准复用和 L3b 修订 + 凭证卫生 + readme-token 检查器接线）

### Changed

- **dsh 售后复跑轮**：通过 User-scope 安全注入 `DEEPSEEK_API_KEY`（len=67，SHA-256 前缀 `64a88ea6`），配置自定义上游 Featherless（`api.featherless.ai/v1`，模型 `Qwen/Qwen3-32B`）。L3 实机冒烟确认 L3a 成立（`cordis.patch.yml` 注入 `id: llm-pi-ai` 和 `id: agent-default-model`，`dump-config` 证实 bundle 层和 patch 覆盖都生效）；因为 Featherless 上游服务异常（响应碰到 4096 max-tokens 并报 `server_error: no_response`，没有产出 `tool_calls`），结论落在分支 C（F-bug），T3 条件票锁住、不启动、不留记录。泄漏探针经 SHA-256 前缀检测全部通过 passed。

### Fixed

- **readme-token-pin 检查器接线（T4）**：在 `scripts/ship-gate.mjs` 的 stepDocClaims 里正式接上 `readme-token-pin` 声明断言检查器（两拍节奏的第二拍），执行 shadow dry-run 并归档证据，第一次专属机器检查项记着待办到 R93。
- **弃用文案双空格核实（T5）**：尝试修复 `@anysearch-cli/cli@0.0.3~0.0.8` 的双空格文案（目标是单空格）；碰到 E401/E404 权限检查，如实记账，closeout-claims 的两种说法随本票预注册。

### Deferred

- **defer-r92-t2-featherless-upstream-f-bug**：T2 实机复跑因为 Featherless 上游模型服务异常挂起，登记 F-bug，转到下一轮修复和排查模型源。
- **defer-r92-readme-token-pin-machine-leg**：readme-token-pin 检查器专属机器检查项的第一次跑，明着记着待办到 R93。
- **常驻待办续期**：登记表明确续录 2 条在册条目（web-interactive matrix 主体、approval-channel headless 继续生效）到 carried_log；其余 3 项（domain-ownership、f16、f17）保持 open。

## Unreleased — r91: dsh L3 冒烟验收 + 售后收尾轮（L3 判定规则定下来 + 宿主升版 0.1.7-rc.2 + README 行对齐 + 小修批）

### Changed

- **dsh 售后验收轮**：宿主升到 `@deepseek-ai/dsh@0.1.7-rc.2`（测的、记的、钉的三个版本统一）；这个条件的判断标准三项检查（L3a 装册通过/L3b 枚举通过/L3c-min 执行通过）定规矩；L3 实机冒烟确认 L3a 成立（dump-config 单行注册在位）；因为环境缺 `DEEPSEEK_API_KEY`，L3b 取证通道证实能直达端点但 tools 载荷确认不了，结论如实落在分支 C（F-bug），T3 条件票锁住、不留记录。

### Fixed

- **ship-gate.mjs 正则修补（T4a）**：把 `/id:s*mcp-anysearch/` 修成 `/id:\s*mcp-anysearch/`，防止漏了反斜杠导致任何选言都误判。
- **弃用文案双空格核实（T4b）**：列出 `@anysearch-cli/cli@0.0.3~0.0.8` 的双空格文案，备好修复命令；尝试执行时碰到 E401/权限检查，按 R87 D4 对执行状态如实记账。
- **WORKFLOW.md §4.2 终审 ADR 判死（T4d）**：明确 supersede 语义——由 GitButler skill + 全局 `but` 协议等价覆盖，10+ 轮缺位的关掉审计正式封口。

### Deferred

- **defer-r72-dsh-approval-channel**：经 T4c 探测，`dsh-headless` 缺交互式 ApprovalAnswerer，调用会按「拿不准就拒绝」降级，保持 open/defer。

## Unreleased — r90: dsh 原生工具面实施轮（五个 ans_* 工具原生注册 + 桥退役 + approval-channel 拆成单独任务）

### Fixed

- **defer-r72-dsh-native-tools 解除**：五个 ans_* 工具（search_web/research_web/recall_memory/query_knowledge/ans_chat）经 `ctx.tools.register` 原生注册在 apps/dsh-plugin 的 `apply()` 里；用的是裸 ToolDefinition（不是 defineTool——零依赖的约定比 DSL 的方便更重要），parameters 逐字照 KernelJsonSchemas 投影，execute 只做传输（MCP tools/call→ans-mcp HTTP /mcp，带三个头 + 出故障就放行、返回空结果）。测试 21/21 绿（先写期望失败的那一步留了证据）。

### Added

- **kernel 的 `./tool-json-schemas` 子路径导出** + KernelToolDescriptions 单一来源（apps/mcp 五个 .tool.ts 的描述文案统一到一处）。
- **callServer 加槽位**：headers/timeoutMs/signal + 空体 2xx→{}（同一个约定的扩展，不是新通道）。

### Removed

- **mcp-anysearch 桥接线**从 cordis.patch.yml 退役（单独一张票做重构；回滚=revert）。注册表 native-tools→closed；approval-channel 拆成独立条目 defer-r72-dsh-approval-channel。

## Unreleased — r89: dsh 上游线轮（0.2.0-rc.1 调研 + repin 结论 soak-until-stable + r72 两张票定形）

### Changed

- **dsh 上游线调研轮**：0.2.0-rc.1（next，2026-09-28T12:14Z 全族同发）的 L1 tarball 探针——我们用到的那部分 `.d.ts` diff 全部相等（12/12 字段级 IDENTICAL）、Events 键面没有任何增删、依赖闭包同一个集合零变化；三个检查项的结论=**soak-until-stable**，锁定 0.1.7-rc.1 + cordis 4.0.4 不动；证据在 `.scratch/grill-round-89/`（upgrade-ledger v3 + t1 transcript/snapshot）。
- **r72 两张票定形（不实现）**：native-tools 的依赖触发器实际上已经响了（注册 API 三代同形）；web-interactive-matrix 分项——approval-channel 解除、patchReload:live/browser-turn 上游缺席继续保持 defer。

## Unreleased — r88: 搜索面清理轮（a06 两层合并 + a03 吞词修复 + a08 死参数清除 + F-6 探针卫生）

### Fixed

- **defer-r83-a03-flagvalueset-swallow**：修复 `ans search --vertical-domain finance finance` 吞掉查询词的问题——旗值改成按位置消费（已知值旗的 i+1 位就是值位），查询词跟旗值长得一样也不会被剔掉（回归测试先红后绿，在案）。

### Removed

- **defer-r83-a08-dead-maxresults**：search_web 删掉没用的 `maxResults` 解构——schema 的 `additionalProperties:false` 从来不放行这个键，行为零变化；kernel 约定测试明确断言拒收 `maxResults`（说明这是有意的特性决定，不是顺手清理）。

### Changed

- **defer-r83-a06-vertical-assembly-dup**：垂域组装和 require-domain 守卫合并成 `buildVerticalSpec`/`verticalSpecReject`（packages/retriever/src/contract.ts，判别联合 {ok,vertical}|{ok:false,reason:"missing-domain"}）——cli/search、search_web、research_web 三个地方共用同一套组装和守卫语义、各写各的错误文案（错误输出逐字节相同，golden 断言在案）；kernel 的 `verticalSpecProps` TypeBox 片段共用，`additionalProperties:false` 保持不变。
- **r88-candidate-f6-refactor-round**：scripts/probe-anysearch-mcp-raw.ts 清理——env 读到 POSIX 空串≈没设（统一用 `||`）、sanitize 对称地遮住 endpoint（`<endpoint>`/`<key>` 跟 provider 探针同形）、UA/clientInfo 的版本字面量从根 package.json 锁定；CHANGELOG 里 r81–r85 五个存量 `## Unreleased` 段归位成 `## 0.1.0 —`。

## 0.1.0 — 2026-09-27（r86 全部检查通过的发布轮）

这一轮：修好变红的检查的根因 + 做 provider 失败的判别实验 + 修正判分程序的语义 + 用真测量版复跑 + 给所有包锁定版本。

### Added

- `ProviderErrorClass` 约定层的错误分类（transient / permanent-auth / permanent-protocol / session-expired / unknown）+ `classifyProviderError`；engine 的 `metadata.providerErrorClasses`（id→类别）贯通到 `ans search --json` 和 delta 证据行（providerErrorClasses{On,Off,IsoOn,IsoOff}）——失败从此记类别，不记裸旗标。
- `providers/anysearch/probe-anysearch-provider.ts` + `providers/anysearch/probe-anysearch-mcp-raw.ts`——provider 直调取证探针和 raw MCP 原文探针（长期保留的夹具；2026-11-22 从 `scripts/` 搬进 `providers/anysearch/`，各夹子的 README 是它们的说明书；env 值只记「有没有」的那一类）。
- `apps/cli/scripts/stamp-dist.mjs` 构建戳（anysearch/build-stamp@1：commit+dirty）+ eval runner 的 dist 新鲜度断言（过期→FAIL，缺 dist→SKIP，保证 CI 在没有构建检查项时也能跑）。

### Fixed

- **ship-gate 变红的检查**：R85 closeout claim 的 kind:path 指向一个被 gitignore 的机器本地证据件（CI 双平台必然红）——改成指向入库的指纹清单 `.scratch/grill-round-85/evidence-manifest.json`（path+sha256+size+来源commit+判分程序hash+环境指纹）。
- **判分程序记分簿失真（matrix@2）**：provider-failed 的 隔离检查项不再被读成「测到零增益」——这一格判 unmeasured/unknown；subject 层 instrumentDown>30% 触发 instrument-flag（新的检查 G1b）；runner 捕获层的失败的检查项不再落成空列表。
- **defer-r84-anysearch-empty-endpoint-env**：ANYSEARCH_ENDPOINT/ANYSEARCH_API_KEY 的空串按 POSIX「空≈没设」回落（\s*||undefined\s*），不再落成空端点或裸 Bearer 头。
- **quota/auth nudge 归因**：上游匿名配额边界的自动签凭证回复能被具名识别，归到 permanent-auth（不再落进 malformed/permanent-protocol 桶）。

### Changed

- R85 的 NO-GO 结论语义勘误成 indeterminate—instrument down（程序性判定锁定，不追溯改）；matrix@2 先登记再读数，T5 用原指纹复跑实测 **NO-GO/direction-negative**（P=0.0378、净胜率 −0.125）——垂域实验组在 armHostHit 轴上实测是负效应。
- docs/deferred-registry.json：r85-arm / r84-env 关掉；新增 defer-r86-anysearch-corpus-param-contract 和 defer-r86-anysearch-anon-quota-nudge。

## 0.1.0 — r85: delta 测试全量重跑 + prefer-capable 预注册判分读数（NO-GO 终局）

### Added

- 预注册判分读数矩阵 `.scratch/grill-round-85/prereg-matrix.md` + 确定性判分程序 `.scratch/grill-round-85/readout-delta.mjs`：G0–G4 固定检查顺序（输入完整→对照层装置检查→覆盖检查→2-of-4 负向硬检查→方向轴）+ `Beta(1+b,1+w)` flat 后验（P/EL 精确数值积分、固定网格无 RNG）+ 效应量四个字段 + 单次终读条款；`assert-corpus | selftest | readout` 三种模式——判分程序自己就带离线夹具测试面，判分读数先于读数写进文件 commit。
- delta runner 的 instrument-health 排序（采样协议不变）：对照层前置探针 + G1 旗标早停 + 处理层 vdomain×stratum 轮询交错（配额截断近似 MAR）+ `ANS_VERTICAL_DELTA_PLAN=1` 零配额排演面 + `hadVerticalSpec` 记账检查项字段。

### Deferred

- `defer-r83-prefer-capable-weighting` **关掉（NO-GO 结论附细节）**：全量重跑完成（57/57 格全部有效、覆盖 41/41、指纹 7ac0a48e55cd7954），注册矩阵单次终读判定 NO-GO——但「没有信号」其实是 anysearch 实验组全程 provider-failure 空列（装置级零数据，不是测到零增益），来龙去脉如实写在 decision-record 里；复活前提是新增 `defer-r85-anysearch-arm-providersfailed`（清障候选，owner anysearch-retriever）。`defer-r84-delta-quota-rerun` 关掉（触发条件满足 + 全量重跑的实际结果 + 降格件归档 `delta-2026-09-26.degraded.json`，不删）。

## 0.1.0 — r84: 垂域评测证据检查项——约定断言 + 标准答案语料 + 两实验组配对 delta

### Added

- 垂域评测双层扩展：`eval-looks.json`（现为 `eval-golden.json`）的金标账册扩出 `expected.vertical{role,domain,sub_domain,paramsKeys,paramsSent,hit,degraded,hitHosts,hitPaths}` 断言；`vert-*`/`ctrl-*` id 族 + `stratum:`/`vdomain:` 独立维度词表（不碰 docs 八维计数检查）；57 条能现场跑的垂域语料（finance/academic/code/health × parameterized/semantic）+ 对照类一等断言条目；来源字段全带 + 建集时拉到的词表快照（get_sub_domains 只人工看，不进运行时）。
- 配对 delta 的现场检查项 `packages/store/test/online/eval-looks-vertical.online.ts`（D-002 证据层/D-004/D-005）：同一个 query 同一批期望集，vertical-on/off 跑四趟（隔离 `ANS_PROVIDERS=anysearch` 做实验组级主证 + 全同时查多个源融合级副列），产出 `anysearch/vertical-delta@1` 证据件（datasetFingerprint + 实验组标识 + 显式 n + better/worse/tied/unknown + providersFailed 四面 + 实验组采样 URL）；测不了的格记 null/unknown，不记 0。
- CLI eval 面的环境变量开关：`ANS_ARM_SNAPSHOT=1`（`--json` 透出 `metadata.fusion{labels,lists}`）+ `ANS_PROVIDERS=a,b`（provider 子集过滤走 `Query.providers`）。

### Changed

- 三个入口的错误形状统一成「直接报错停下」（A-02 定规矩）：CLI/TOML 对齐 MCP 的拒收报错——bare/subordinate flag 没有 domain、空串 domain/subDomain、非法 JSON `--vertical-params` 全部明确报错；`canonicalizeVertical`（contract.ts）是「params:{} 等同于没有」的唯一规范化点（A-04），engine 审计事件和 anysearch wire 边界共用。

### Fixed

- 测量容错：delta runner 的 host 解析能容忍上游不带 scheme 的 URL；hitHosts 池按后缀匹配域（site.financialmodelingprep.com ↔ financialmodelingprep.com）。

### Deferred

- `defer-r83-prefer-capable-weighting` 注记更新成「证据机制在役，等数据」（open，未关掉）；新增 `defer-r84-ip-fifth-domain`（上游补 ip 结构化参数后再建集）/ `defer-r84-delta-quota-rerun`（匿名配额耗尽后第一轮部分降格，拿到有效 key 再重跑）/ `defer-r84-anysearch-empty-endpoint-env`（ANYSEARCH_ENDPOINT 空串应该视同没设）。

## 0.1.0 — r83: 垂域贯通轮——AnySearch vertical-domain 参数直通 + TE1 dsh 事件迁移

### Added

- `SearchRequest.vertical{domain,subDomain?,params?}` + `SearchProvider.verticalDomainSupported` 能力位（D-003/D-004）：仓 TOML 的 `[sources] vertical={domain,sub_domain?}` 是静态的默认亲和 + 工具参数 `verticalDomain/verticalSubDomain/verticalParams` + CLI 的 `--vertical-domain/--vertical-sub-domain/--vertical-params` 三个注入面；查询级会整个覆盖仓级（没有深合并）；能力由信息源自己声明，只有声明支持的 provider 才收到 wire 字段 `domain/sub_domain/sub_domain_params`，没声明的走 general 同时查多个源并进 degraded 名单（只是提示，不是拒答）。
- `retrieval.vertical.pre` 审计事件（D-005）：attrs=anysearch.domain+vertical.domain+vertical.sub_domain+vertical.params_keys（只记键名不记值）+vertical.source(repo|query)+vertical.sent+vertical.degraded；跟 domain_filter.pre 同构镜像、独立触发；没有 vertical.post。垂域命中的结果带 `NormalizedResult.extra.vertical` 机器标记（融合时保活）。
- `packages/kernel/test/vertical-domain.test.ts`（28 条断言）+ store domain-schema 的垂域断言 + retriever anysearch wire 映射用例 13/13b/13c/13d；README §AnySearch vertical domains 词表+约束表（17 个值的枚举快照+params 约束示例+上游拒收的语义，标了 2026-09-25 这个日期源）。
- `.scratch/grill-round-83/evidence/` —— T0 观测（dsh 两个观测点齐判定+rc.1 龄期检查实测+#1764 OPEN 趋僵 22d+CI 观察窗）+ TE1 迁移实录（三条件+repin 枚举重推导+L2 彩排）+ T1 垂域贯通证据（上游非法组合实测矩阵+CLI e2e）。

### Changed

- `@anysearch-cli/dsh-plugin` 的事件面迁移（TE1，fix-r82-dsh-event-created-consumption 开关打开后兑现）：`ctx.on('agent/session-start')` → `ctx.on('agent/created')` + `source === 'startup'` 守卫（resume/clear/compact 不再重复注入）；@deepseek-ai/* 全族从 0.1.5-rc.2 repin 到 0.1.7-rc.1（catalog+overrides 枚举重推导 21 个名字；新增 workspace/storage/storage-domain/session-persistence/sandbox/sandbox-policy/ptc-runtime，退役 code-runtime/util-crypto）+ cordis 4.0.2 → 4.0.4；contextMessage 适配新约定（MessageId brand + 自有 anysearch-plugin MessageSourceMap 增扩）。旧宿主（<0.1.7）下 payload 没有 source → 守卫自然不注入，就是静默降级。

### Fixed

- `apps/cli/test/e2e.test.ts` 的隔离修复：chat 没 LLM 的用例把环境的 `ANS_LLM_*` 剥掉（`run()` 加了 env 参数）——配置了 LLM 的开发机上不会再假失败。

### Deferred

- `defer-r83-anysearch-vertical-domain-passthrough` 收尾（本轮做完）；`defer-r73-dsh-event-rename` 两个观测点都消费完，关掉；新增 prefer-capable 加权调参跟进项（D-004 §4，交给 eval 数据驱动，不是约定职责）；R82 审计剩下的 nit 分两档处理（e2e 隔离当场修好；度量行自指/JSON id 不对称/clientInfo.version 硬编码/engines 地板缺席逐项登记）。

## 0.1.0 — r82: 迁移上线轮——AnySearchProvider 从 REST 迁到 MCP-over-HTTP

### Changed

- `@anysearch-cli/retriever` 的 AnySearchProvider 传输面迁移（分支 b 执行，fix-r82-anysearch-mcp-migration）：GET /v1/search（REST，404 死路由）→ POST /mcp（MCP Streamable HTTP，initialize→notifications/initialized→tools/call search 这种薄 JSON-RPC，不引入 @modelcontextprotocol/sdk——eventsource-parser 是唯一新增依赖，约 2KB）。Accept 双类型+MCP-Protocol-Version 每个 POST+协商版本回写+Mcp-Session-Id 捕获回显+session 404 重新初始化；fail-first 映射（优先 structuredContent→markdown 返回包容错解析→isError/错形/意外的 Content-Type 一律降级这一路，错形不吞成零）。ANYSEARCH_ENDPOINT 以 /v1/search 结尾→剥到 base+/mcp+warn 一次。`max_results` 名义上限从 REST 时代宣称的 20 修正为 MCP schema 实证的 **10**（静默 clamp）。`domainFilterSupported` 保持 false——MCP 的 domain 是垂域路由枚举，不是 host allowlist（垂域贯通立了 defer-r83-anysearch-vertical-domain-passthrough）。

### Added

- `packages/retriever/test/online/anysearch-mcp.online.ts` + `test:online` 脚本 + ci.yml 的 `test-online-anysearch` 非阻断 job（continue-on-error）——补上 provider 现场搜索的 CI 探针面（R81 分水岭诊断的修法）。
- `.scratch/grill-round-82/evidence/` —— T0 观测（dsh rc.2 龄期检查 ETARGET 实测+特征观测点 tarball 复验+#1764 OPEN 趋僵+两个观测点未齐判定）+ T1 wire/R2 对照/R3 判断条件/垂域检查项实录。

### Removed

- AnySearchProvider 的 REST /v1/search 调用路径和 data.results 映射（随 MCP 迁移整体移除）。

### Deferred

- `defer-r81-provider-shape-validation` 收尾（fail-first 映射+错形测试面）；`defer-r81-anysearch-rest-route-removed` 继续按季度监控；`defer-r73-dsh-event-rename` 两个观测点没齐，继续记着待办（rc.2 特征观测点复验齐了/稳定观测点没齐，合格的候选还没出现）；新增 `defer-r83-anysearch-vertical-domain-passthrough`；残余 R1–R5 的四分诊全部落位（registry residual-triage 五张卡）。

## 0.1.0 — r81: 产品摸底轮——provider-serverside spike 诊断 + release.yml R1 同一个版本重复发就跳过 + 发布出插曲后怎么办的规矩

### Added

- `.github/workflows/release.yml` 的 publish 检查项幂等跳过（D-004 R1）：每个包 `npm publish` 之前先 `npm view <name>@<version>`，已经存在就 `::notice::` 记录并跳过（npm 没有内建开关，rfcs#387，precondition-check 是通行解法）+ E403 "cannot publish over"/EPUBLISHCONFLICT 容错兜底（check/publish 的 TOCTOU 竞态）——同一个 tag 上 `gh run rerun` 对已经发出去的包零副作用，C1 复跑的前提成立。
- `.scratch/grill-round-81/evidence/` —— T0 观测实录（dsh 0.1.7-rc.1 特征观测点进了 rc 线但还在龄期检查内/原生工具注册面 rc.2≡rc.1 零漂移触发器没响/llm-init flake 没复现/#1764 趋僵 21d）+ 插曲事件 1 取证（v0.0.8 三个扳机全扣：五个包发布+SLSA provenance attestations+装跑冒烟 npm i-g/ans doctor/dsh plugin add 全部通过+CI 矩阵绿）。
- `.scratch/grill-round-81/` 的 spike 产物——端点测绘+fake-ip 审计+宣称审计判定表+判别实验矩阵+诊断书（T1a/T1b/T2/T3 实录，判定权归别处）。

### Changed

- `docs/publishing.md` —— 失败分级节定规矩（C1 零发布→修原因+同 tag rerun；C2a 基础设施原因→修原因+复跑补全；C2b 已经发出去的内容坏了→0.0.9 patch-forward；C3 全发冒烟失败→deprecate+0.0.9；unpublish 只留给灾难性事故边界）。

### Deferred

- `defer-r71-provider-serverside` 本轮主轴处理（spike 诊断→三分支推荐→别处判定）；`defer-r72-dsh-plugin-npm-publish` 状态改成已发布上线（三个扳机实证，evidence/release-interlude-1.md）；其余 open 待办 carried_log r81 明确续记。

### Known Issues

- `@anysearch-cli/cli@<0.1.0`（0.0.3–0.0.8）内置的默认端点指向已经退休的 `/v1/search` REST 路由——装上就报 route 404。0.1.0 起默认走 `/mcp`（旧值会被守卫自动改写）；旧版本的停用处理=deprecate 处方（执行状态见轮次收尾档）。升级：`npm i -g @anysearch-cli/cli@latest`。

## 0.0.8 — 2026-09-23 — r80: 发布就绪轮——dsh-plugin 备货上架 + E6 lockfile 复核检查项实证收尾 + 派生件新鲜度检查项 + 上游观测

### Added

- `@anysearch-cli/dsh-plugin` 发布就绪（D-003 预首发路径）：`private:false` + `publishConfig {access:public, provenance:true}`；release.yml 的 pack/publish 清单接上第五个包——从 v0.0.8 tag 起五个包统一走 OIDC+sigstore provenance（tag 的前置条件=用户手发 0.0.7 + npmjs Trusted Publisher 四个字段配置完成，没就绪就顺延、不拆清单）。
- ship-gate 派生件新鲜度检查项（D-004）：CHANGELOG 当前轮条目必须在场（拿不准就拒绝）+ `no-changelog-entry: <理由>` 结构化豁免字段 + 可机器验证的声明注册面（计数类/符号和路径存在性/日期和轮次号——声明和推导命令同一个 diff 变更）+ 叙述一致性先按 warn 起步分档。
- `.scratch/grill-round-80/evidence/` —— T0 观测实录（npm/gh 快照 + rc.3/alpha.1/alpha.2 三版检查状态 + 两个观测点判定）+ T1 E6 实测矩阵（frozen/install/fetch/vdbr-install 四路全拦 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` + verdict 缓存污染机制）+ T2 pack/dsh plugin add/dump-config 复验 transcript。

### Changed

- `scripts/ship-gate.mjs` —— step 1s 的断言同构更新（private:true→publish-ready 形状：private:false + publishConfig.access:public + provenance:true）；step 1a 版本钉 0.0.7→0.0.8，同一个 commit 同步。
- `apps/dsh-plugin/AGENTS.md` —— invariant 行同步成发布就绪状态。
- `docs/publishing.md` —— 新增「新包首发」节（预首发四步 + provenance 边界声明：证明 origin 不等于证明 integrity + no-go 分支顺延、不拆清单）；publish set 从 4 改成 5。
- E6 检查内执行判定：pnpm 11.1.3+ 的 `verifyLockfileResolutions` 复核检查项在锁定版本 11.24.0 实测闭合（`trustLockfile` 默认 false=复核开着）；R78「lockfile 回放绕过龄期检查」被证伪，按实测 revised——当年五个变体放行=`lockfile-verified.jsonl` 判定缓存污染（宽松写入 warn-pass 继续沿用），不是缺检查项；放行依据=上游机器检查项闭合 + CI 断言依赖声明（ws yaml 禁 `trustLockfile:true`/`minimumReleaseAgeStrict:false`/非空 `minimumReleaseAgeExclude`）。

### Deferred

- `defer-r72-dsh-plugin-npm-publish` 状态=就绪等用户扳机（手发 0.0.7→npmjs TP 配置→推 v0.0.8 tag）；`defer-r79-lockfile-agegate-replay` 记判定=上游机器检查项闭合关掉（剩下的边界=同机宽松写入沿用+`trustLockfile:true` opt-out+no-op 短路，CI 断言依赖声明兜底）。
- 落选的 10 条待办按原名继续 deferred（`carried_log` r80 明确记录）：`defer-anysearch-domain-ownership` / `defer-f16-macos-native-crash` / `defer-f17-quarantine-ids` / `defer-r71-provider-serverside` / `defer-r71-transformers-undeclared-dep` / `defer-r72-dsh-native-tools` / `defer-r72-dsh-web-interactive-matrix` / `defer-r73-dsh-event-rename`（alpha.2 特征观测点齐了、稳定观测点还缺=alpha 线+changelog 没审，L2 候选观测继续挂）/ `defer-r74-logo-bitmap-matrix` / `defer-r75-registerhooks-esm-arm`。

## Unreleased — r79: pathlint 豁免范围定规矩——三个豁免面明着定规矩（covered-fence/locator 行/`/x` 只在散文里）+ WORD_CHAR 边界修复（仓库工具链/治理文书的增量，发出去的代码没变，不 bump）

### Changed

- `scripts/ship-gate-pathlint-detect.mjs` —— 豁免范围定规矩：`/x` 的 surfaced-skip 产出顺序挪到 fence/locator 判定之后——所有 fence（不管 marker 有没有覆盖）和 `Stack:` locator 行不再产 info，散文面照旧；`WORD_CHAR` 补 `_`——`foo_C:\x` 这种标识符粘着盘符不再误报，裸 `C:\x` 仍然拦。 <!-- machine-local: 判定器边界用例字面量（裸盘符散文引用） @ 2026-09-23 -->
- `packages/store/fixtures/pathlint/{red,green}.md` + `ship-gate-pathlint.test.mjs`（9→14 cases）——豁免范围的近邻成对断言：covered-fence in-repo 放行↔unmarked-fence 仍然拦、locator in-repo 放行↔不是 locator 的同款仍然拦、fence/locator 里的 `/x` 零 info↔散文仍然产、`foo_C:\x` 零违例↔裸 `C:\x` 仍然拦；跟 AGENTS.md 镜像一致性的机器断言新增。 <!-- machine-local: 判定器边界用例字面量（裸盘符散文引用） @ 2026-09-23 -->
- 某份 ADR 的 D1 修正 + `AGENTS.md` 镜像段 + 第 80 号 ADR——豁免范围三条定规矩+drift 归因（文本侧没审/实现侧有意图）+rejected alternatives（Revert=毁掉 transcript 的保真、逐面混裁=定规矩负担差不多但内聚更差）+豁免扩大风险的三重缓解（一致性测试/stale-marker 只减不增检查/季度审计）+结构性同构先例标注+不 bump 判定。
- 文书的连带效应（自己踩自己实录）：WORD_CHAR 修复让 r78/r79 文书里只靠 `foo_C:\x` 误报撑着的 5 个 marker 变 stale，按只减不增的规则移除；任务书 2 行裸 `C:\x` 字面量补 marker；全仓 markdown 扫描 0 违例（333 个文档）。 <!-- machine-local: 判定器边界用例字面量（裸盘符散文引用） @ 2026-09-23 -->

## Unreleased — r78: 检查可信度校准——pathlint 的 token+分隔符组合判定器 + minimumReleaseAge 拦截边界实测（仓库工具链/治理文书的增量，发出去的代码没变，不 bump）

### Added

- `scripts/ship-gate-pathlint-detect.mjs` —— pathlint 判定器抽成共用的纯函数模块（D-003），ship-gate step 1i 和 warn-sweep driver（`.scratch/grill-round-78/evidence/t1-warn-sweep.driver.mjs`）用同一份实现，两处消费：「token+后面跟着分隔符=locator」的组合判定，新增四类 token 形态——win-envvar `%VAR%` / posix-envvar `$VAR`、`${VAR}` / tilde `~` / UNC `\\host` 形——跟已有的字面形（drive / posix-home / appdata）统一到一处；裸 env-var 的散文永远不命中；单段 POSIX 根 `/x` 降成 info surfaced-skip（看得见但不阻断）；失效标记只减不增检查项（marker 行不再命中就报 stale-marker，标记只减不增）；inline code 不豁免。
- `packages/store/fixtures/pathlint/{red,green}.md` + `packages/store/test/ship-gate-pathlint.test.mjs`（9 cases）——红绿成对夹具把判定器约定固化：红向全部 token 类+两例真实逃逸+inline code+失效/畸形标记必须拦；绿向散文提及、URL 边界、已标记行、locator 行、已标记 fence 全放，跟 `turbo test` 一起跑。
- 第 79 号 ADR——组合判定器+豁免三层心智模型（marker=受审 artifact/只减不增/baseline≠规则漏洞）+只减不增检查的审计+E1–E7 判决矩阵实录+断言收窄文本+`minimumReleaseAgeIgnoreMissingTime` 加固理由+不 bump 判定。

### Changed

- `scripts/ship-gate.mjs` —— step 1i 的 PATH_RE inline 块整个替换成 detect 模块的 import（`enumerateScopedMarkdown`/`buildEnv`/`scanLines`），拿不准就拒绝语义不变。
- `pnpm-workspace.yaml` —— 新增 `minimumReleaseAgeIgnoreMissingTime: false`：缺 time 元数据的源从「默认跳过」（豁免面）收紧成拿不准就拒绝；npmjs 永远带 time，对现状没有破坏（E7 记档态向量）。
- 存量违例批量清理——先 warn 全量扫 313 篇登记文档，实录 96 个命中 → 97 个处置动作/52 个文件行尾补上受治理的 machine-local 标记（`…:111` 等）→ 复扫 0 之后翻成拿不准就拒绝（证据 `.scratch/grill-round-78/evidence/`：`t1-warn-sweep.md` + `t1-remediate.md`，driver 幂等可复跑）。
- `docs/deferred-registry.json` —— `defer-r77-pathlint-envvar-blindspot` 关掉 closed（closed_by 另记）；11 条 open 待办在 `carried_log` r78 明确续记。
- `.scratch/grill-round-77/upgrade-ledger.md` v2 的待校准项消解——断言收窄登记检查项：minimumReleaseAge 检查只拦新鲜解析路径（catalog/range 重新解析），lockfile 回放不执行龄期检查；E6 格证伪如实记档（检查范围内的版本手写进 lockfile + frozen/fetch 五个变体全放行，`ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` 在 11.24.0 不触发——跟 #11583 调研结论矛盾，按实测为准）。

### Deferred

- 落选的 11 条待办按原名继续 deferred（`carried_log` r78 明确记录）：`defer-anysearch-domain-ownership` / `defer-f16-macos-native-crash` / `defer-f17-quarantine-ids` / `defer-r71-provider-serverside` / `defer-r71-transformers-undeclared-dep` / `defer-r72-dsh-plugin-npm-publish` / `defer-r72-dsh-native-tools` / `defer-r72-dsh-web-interactive-matrix` / `defer-r73-dsh-event-rename`（L2 排程中）/ `defer-r74-logo-bitmap-matrix` / `defer-r75-registerhooks-esm-arm`。
- E6 证伪的后果记着待办——带着检查范围内的版本的 lockfile 不在龄期检查的执行范围内（frozen 回放静默放行），这个口子由 lockfile review 纪律兜底，不指望检查覆盖。
- pathlint 残余盲区记着待办——多段未知根 POSIX 路径（gitbash `/d/` 盘形等）判定器不命中也不报，继续沉默，等后面轮次评估。

## Unreleased — r77: dsh 上游观测哨分层漏斗 + R76 治理 backlog 七项清理（仓库工具链/治理文书的增量，发出去的代码没变，不 bump）

### Added

- `scripts/governed-json.mjs` 新增 `governedListViolation` + `stripBomCommand`——`CANONICAL_JSON_FILES` 是空清单时拿不准就拒绝（真实检查探针实测 `[fail] canonical-json:... is empty`）；UTF-8 BOM 单独报错（EF BB BF 签名 + `subarray(3)` strip 命令，不给 normalize 指针）。
- `.scratch/grill-round-77/evidence/` —— T0 轨一探针取证：`t0-l0-watch.json`（23 个名字全族 npm view 快照）、`t0-api-snapshot-rc2.json`（pin 版消费面 API 快照）、三份 L1 transcript（rc.3 无 alarm / alpha.2 检查项复核 ALARM / 0.1.7-alpha.1 ALARM+家族扩到 21 个 dsh-*）。
- `.scratch/grill-round-77/upgrade-ledger.md` v2 —— L0/L1/L2 漏斗重排 + 改名映射纠偏（rc.2 的 session-start 本来就带 source）+ 退役标记表 + no-qualifying-candidate 显式结论。

### Changed

- `scripts/closeout-coverage.mjs`——`titleRound` 检查项定在 title 行首（句子里提到「Grill Round N —」不会误登记）；`ROUND_DIR_RE` 改成全名匹配 `/^grill-round-(\d+)$/i`（`grill-round-7x` 不再被当成 round 7 的别名）。
- `scripts/gen-adr-index.mjs` —— renderBlock 互相标注，点名谁在读取（F-5⑥ 双向约定）。
- `docs/deferred-registry.json` —— `defer-r73-dsh-event-rename` 的触发器两个观测点改写（特征+稳定性，版本号退出触发逻辑）+ `tombstones` 字段（0.1.6-alpha.* superseded-by 0.1.7-alpha.1）+ `gov-r76-registry-canonical-lock` 补 `deadline`/`review_cadence` + 10 条 open 待办 carried_log r77 明确续记（canonical normalize+字节锁自证）。

### Deferred

- L2 合格候选本轮不存在（no-qualifying-candidate 显式结论）：rc.3 无 ALARM、alpha 线的稳定观测点不响；下一个合格候选出现就按 latest-only 直接彩排，跳线版本只补退役标记。落选待办按原名继续 deferred（carried_log 记）：transformers(#1764 未 merge) / provider-serverside / dsh 三件套 / bitmap / registerhooks / f16 / f17 / domain-ownership。
- `defer-r77-pathlint-envvar-blindspot`（审计返工新立项）——ship-gate step 1i 的 PATH_RE 不认识 env-var 形态的机器路径（`%TEMP%`/`$HOME`/`~/`），是意图层面的盲区；修复方向=PATH_RE 扩形态+红向 fixture。 <!-- machine-local: 用户级 ~ 路径引用（存量合规化） @ 2026-09-22 -->

## Unreleased — r76: 治理面悄悄跑偏后的清理（仓库工具链/治理文书的增量，发出去的代码没变，不 bump）

### Added

- `scripts/governed-json.mjs` + ship-gate step 1 的 `stepGovernedJsonCanonical` 检查项——受治理 JSON 必须逐字节一致的检查：`CANONICAL_JSON_FILES = ["docs/deferred-registry.json"]`，逐文件断言字节 ≡ `JSON.stringify(JSON.parse(src),null,1)+'\n'`；非法 JSON 单独报错；不是 canonical 就报 `first differs at line N` + 可粘贴的 normalize 指令 + 清单常量位置；gate 不自己修（committed≠reviewed）。
- `scripts/closeout-coverage.mjs` + ship-gate step 1g 的 leg-b 重写（–D3）——完成信号改成 ADR index 里登记了 `Grill Round N`（登记即完成），拿不准就拒绝三条断言（已登记但没有 closeout→失败 / index 和 .scratch 双向漂移→失败 / 推导集合为空或解析不了→失败），从第 76 轮开始算，还没收尾的轮次先放行，打一行结构化 `awaiting closeout: round N (ADR not yet registered)`，成功输出带覆盖计数；字段 lint 面不动（仍然只 lint 最新含 closeout 目录的那份）。
- `packages/store/test/governed-json-canonical.test.mjs`（19 条断言）+ `closeout-coverage.test.mjs`（40 条断言，含审计返工 F-2/F-4 和二批 residual 回归用例）——用已知有问题的夹具常驻跑，坏的情况和好的情况都证明一遍，跟 `turbo test` 一起跑。

### Changed

- `docs/deferred-registry.json` — `defer-r71-shipgate-1g-coverage` 关掉 closed（closed_by 另记）；新增 `gov-r76-registry-canonical-lock` 立项事实入档；11 条没排上的欠账按原名继续 deferred，并且每条都附 `carried_log` 续记条；顶层 `note` 追加 canonical 锁定声明。

### Deferred

- 没排上的欠账按原名继续 deferred（carried_log 明确记）：transformers(#1764 未 merge) / provider-serverside / dsh 三件套 / event-rename / bitmap / registerhooks / f16 / f17 / domain-ownership。#1764 观察哨继续挂；两份 drafts 文稿仍等用户亲手发。

## Unreleased — r75: transformers 没声明的依赖，查清楚了（发出去的代码没变，不 bump）

### Added

- `packages/embedding/test/transformers-ghost-dep.test.ts` — 两道静态保护措施：(a) `src/` 整棵树禁止直接引 `@huggingface/transformers`（import/from/export-from/import 全禁，唯一合法入口 = `createRequire.require`；注释和 `typeof import(…)` 类型查询豁免）；(b) 版本配对断言——自己声明的 `optionalDependencies.onnxruntime-common` 要等于实际 `onnxruntime-node` 里嵌的版本（当前 1.21.0 ≡ 1.21.0），两个反例都自证会红（`.scratch/grill-round-75/evidence/t2-guardrails-selfproof.log`）。
- `.scratch/grill-round-75/drafts/` — 给上游的申报文稿（等用户审阅，agent 不代发）：`pr-1764-comment.md`（4.3.0 pnpm 隔离 scope 运行时复现 + 发布后消费者裸奔 + 下游 ≥4 个项目自己造轮子的清单）+ `issue-1087-comment.md`（给检索者指路的短评）。
- `.scratch/grill-round-75/evidence/` — T0 运行时实证 transcript：4.3.0 在 `hoist:false` 下 `Cannot find module 'onnxruntime-common'`@`transformers.node.cjs:13520`；3.8.1 不打补丁同样红、带补丁绿；默认 virtual-store hoist 把这个面盖住的注记。

### Changed

- `docs/deferred-registry.json` — `defer-r71-transformers-undeclared-dep` 证据刷新（4.3.0 解剖 + 运行时复现 + 配对纪律 + watch 改成 >4.3.0 + #1764 链接），status 继续 open（#1764 没 merge，条件没达成）。
- `scripts/ship-gate-pathlint.config.json` — `scratchDocDirs` 登记 `drafts`（新建文档类型的唯一入口）。

### Deferred

- `defer-r75-registerhooks-esm-arm`（新条目）— 给 ESM 分支补 registerHooks 的点名回头票，三个重返触发器：(a) src 里出现 ESM import 加载路径（保护措施断言会红）；(b) #1764 merge 且发布版带声明（补丁整体退役）；(c) Node 地板 ≥22.15 且出现真实的 ESM 消费者（按 GitNexus#2069 的做法做到「出故障就放行 + 动态配对」）。落选待办按原名继续 deferred：shipgate-1g / provider-000 / dsh 三件套 / bitmap / f16 / f17 / domain-ownership。

## Unreleased — r74: README 的图 + Antigravity 集成专文（只改文档）

### Added

- `assets/readme/logo.svg` — 项目原生的「域名白名单」纯 SVG 标（256² 深色芯片底=深浅两个主题都安全；图形对应真实模块：三路 provider 结果汇进来 / pre+post 两道竖向检查 / TOML 域界框 / 融合落点点 /拒答截停×；16px 也认得出）。概念筛选：3 个文字提案（视觉解剖+图形和模块的对照表）由用户选定概念 1。
- `assets/readme/hero.svg` — `1200` unit 的 viewBox 的首页图：左边是字标+一句话价值+install 元数据+logo 标，右边是同时查多个源→`urlAllowlist` 检查→白名单内落点行+白名单外拒答卡。自包含（没有 foreignObject/脚本/远程资源/会被剥掉的 CSS）；Playwright 渲染核验 900px/360px/深浅底/16px 全过。
- README/README.zh-CN 的 `## How it works` 双语新节——Mermaid 流程图（`ans`/`ans-mcp` → fanout → tavily/exa/anysearch → domain gate pre+post `urlAllowlist` → RRF fusion + attribution → FTS5 memory + observation store；kept/dropped/zero-kept→拒答三个分支），放在 Verified agent hosts 前面。
- README/README.zh-CN 真实输出 proof 块（status 段后面）——`ANS_DOMAIN=docs ans search "model context protocol"` 亲手跑的摘录（返回的 URL 全在 allowlist 里）+ 标准的拒答行，证据先于承诺；中英逐字相同（parity 检查项 ii）。
- `docs/antigravity-integration.md` —— agy 双宿主专文（CLI 1.2.5 + IDE 2.12.2）：named-hook map 约定 / camelCase stdin / 严格 protojson（`{}`=DENY、空=allow）/ argv 传事件 / 五个事件没有 SessionStart / `call_mcp_tool` 伞 / pending 暂存→injectSteps 注入 / IDE 不执行 hooks 时的 `.mdc` 兜底 / 隔离 HOME 探针法。承接 verified-hosts 表的 agy 证据迁移（先于瘦身提交）。

### Changed

- README/README.zh-CN 的 `Verified agent hosts` 表瘦身——5 列段落级长文压成 4 列好扫读（Host / Version / Verified scope / Status=结论短语+专文指针）；Date 列和探针细节迁进各宿主专文，证据没有净丢失；表下指针段补 `docs/antigravity-integration.md`。

### Deferred

- `defer-r74-logo-bitmap-matrix` —— logo 的位图衍生矩阵（PNG/WebP 导出）延期：repo-logo 位图流程依赖的 imagegen 工具不存在；本轮只落纯 SVG 标，真要位图时以 `assets/readme/logo.svg` 为源件。

## 0.0.7 — 2026-09-19 — /0074 r72+r73: DeepSeek Harness 宿主适配（两阶段 C：Phase-1 MCP 桥 + Phase-2 薄 bundle）+ 上游依赖族锁定版本

### Added

- `apps/dsh-plugin`（`@anysearch-cli/dsh-plugin`，private、零运行时依赖的 Cordis bundle）——第一个 in-process 宿主适配器：只做五个面的 hooks（`agent/session-start` routing-card `agent.inject`、`ctx.systemPrompt` `anysearch:routing-card` section、`tools/pre-execute` URL 策略 deny/ask + recall 预热注入、`tools/post-execute` 蒸馏 `additionalContexts`、`tools/result` `/index` IPC），业务逻辑全留在 127.0.0.1:33333 HTTP IPC（出故障就放行；URL 检查按 /0055 拿不准就拒绝）。`@deepseek-ai/*` 只做 devDep `import type` = 编译期变化的报警器；`dsh.bundle.patch` → 自带 `cordis.patch.yml` 整行复述插入插件行 + `mcp-anysearch` 桥行（`dsh plugin add` 一步装两阶段）。共享 hook 逻辑复用 `@anysearch-cli/plugin`，用 esbuild 打包进 `lib/index.js`（`createRequire` banner——CJS 依赖在纯 ESM 下 `Dynamic require of "node:crypto"` 是真实 loader 实测修好的）。
- `apps/plugin` 新增窄口子导出 `./hooks/routing-card` + `./hooks/server-token`（esbuild entries + exports map）——dsh bundle 复用 routing card 和 server token resolver 的单一事实来源。
- `scripts/ship-gate.mjs` step 1s——dsh-plugin 的变化检查（拿不准就拒绝）：`@deepseek-ai/*` 漏进任何 runtime dep 字段就判为失败；private:true/type:module/dsh.bundle.patch/cordis.patch.yml 关键键位断言。PKG_DIRS 加 `apps/dsh-plugin`（0.0.6 锁定版本+打包检查项覆盖）。
- `docs/deepseek-harness-integration.md`——Phase-1 手写 MCP 桥行 + Phase-2 bundle 安装指引 + 层序三条规矩（config 整行替换不是合并 / `- insert:` 新增 vs `- id:` 打靶 / 同 id 双 insert=loader 硬错）+ 升级 diff 检查 + 限制记档。
- README/README.zh-CN 的 verified-hosts 第 6 行（DeepSeek Harness 0.1.5-rc.2）。

### Fixed

- 真实 loader 的三处语义修正落档：`- insert:` 同 id 重复= `duplicate loader entry id` 硬错（Phase-1 手写行和 bundle 行不能并存）；`- id:` 打缺失的行只告警（`patch: entry ... not found`）；CJS 依赖经 ESM bundle 需要 `createRequire` banner。
- R71 审计修复包（F1-F6）：`tryImport` 逐候选 guard（resolve-ok+import-fail 归 absent 不抛、不污染 modPromise）、doctor pnpm 行、config marker 接线、globOk 拿不准就拒绝、cosmetic 组——同一套验收全部通过后跟着本版上架。
- 升级 diff 预演的 alpha 兼容警报定档：上游 0.1.6 把 `agent/session-start` 移出 Events（改名 `agent/created`，载荷加了 `source`/`signal`）——本轮锁定版本不迁移，迁移记录见 `.scratch/grill-round-73/upgrade-ledger.md`。

### Changed

- `pnpm-workspace.yaml` —— dsh 上游依赖族锁定版本：新增 `catalog:` 单点块（15 个 `@deepseek-ai/dsh-*`=0.1.5-rc.2 + `@deepseek-ai/cordis`=4.0.2），`overrides:` 逐名枚举→`catalog:` 全树统一；`apps/dsh-plugin` 的 5 个 deepseek devDeps 改成 `catalog:` 引用（`dependencies:{}`/`private:true` 不动）。修 R72 审计 F7——caret range 放任传递依赖漂到 0.1.6-alpha 的混版树。

### Deferred

- `defer-r73-dsh-event-rename` —— dsh 0.1.6 的事件改名迁移（`agent/session-start`→`agent/created`，payload 加 `source`/`signal`；durable 路由卡只在 `source=fresh` 时注入）。采纳触发器和迁移蓝图见 `.scratch/grill-round-73/upgrade-ledger.md`。

## 0.0.6 — 2026-09-19 — r71: 第一次上架——机器路径治理检查 + embedding 两种安装方式都能找到 + 第一次真正的两层发布检查

### Added

- `scripts/ship-gate.mjs` step 1i/9 — 机器本地路径纪律检查（拿不准就拒绝，配置在 `scripts/ship-gate-pathlint.config.json`）：Stack/locator 行里的裸绝对路径合法；库内的绝对目标强制写成仓库相对路径（marker 不豁免）；库外的绝对路径必须带 `<!-- machine-local: <reason> @ <YYYY-MM-DD> -->` 治理声明；声明紧贴 fenced block 就覆盖整段；文档目录显式登记（.scratch 轮根/handoffs/reports/evidence/backups）。历史机械扫描 317 处库内引用转成相对路径 + 93 个声明标记，先红（330 violations）后绿（224 docs clean）。
- `packages/store/src/embedding-arm.ts` 的兄弟根回退 —— pnpm-global 把每个顶层包装进 `<prefix>/global/v11/<hash>/node_modules` 这种孤立树，optional peer 的裸 specifier 找不到；回退用 argv[1]（bin shim 保住布局路径）+模块自己的地址做检查项，往上找祖先并扫 `*/node_modules/@anysearch-cli/embedding` 兄弟根。单测合成布局 + install-smoke leg 3c（junction+--preserve-symlinks 模拟）两边证明。
- `scripts/install-smoke.mjs` leg 3c —— pnpm 孤立根布局的模拟检查项，断言回退能让 doctor 报 vector arm present。
- README/README.zh-CN 的 `## Post-install` 双语段 —— 激活验证 + backfill 命令、模型缓存位置、离线预置法、只用 FTS 的降级说明。
- `ans memory backfill-vectors` 失败提示 —— failed>0 时输出可达性/缓存/doctor 可照着做的指引（替代光秃秃的计数）。
- 跟着这一版一起发的 R68-R70 的东西：发布检查分两层（pre-tag 烧 look+ledger commit / post-tag 纯断言+publish）、收尾必填栏检查、README 双语化+parity 常驻检查每小时、docs/limitations.md+ADR index 生成器、assert-checks-green 严格两段式、spawnSync 测试抖动处理、LICENSE 换成标准 Apache-2.0、F2-F6 文档级修复。

### Changed

- `packages/embedding` —— lazy load 改成 `createRequire().require()`（CJS 入口）+ 作用域内的 `Module._resolveFilename` 补丁（只补 `onnxruntime-common`+只补 `@huggingface/transformers` 这个父域）；声明 `onnxruntime-common@1.21.0` optional dep —— 修 transformers@3.8.1 没声明外部依赖、在 pnpm 孤立 scope 下的 MODULE_NOT_FOUND（npm hoisting 会把它盖住）。
- doctor 的 vector-arm SKIP 文案 → 给出可执行的启用路径（install+backfill 两步 copy/paste）。
- release.yml 的 assert-checks-green timeout 10→15min（p90=740s>600s，尾巴会被削掉）。
- AGENTS.md 的路径规则 → 按用途分三种（locator/库内/库外）；pnpm 锁定版本说明改成单个 `packageManager` 声明。

### Fixed

- **release-gate pre-tag 的结构性断点（第一次真客户暴露）** —— 写记录文件的那次 commit 是 GITHUB_TOKEN push 的，GitHub 的递归守卫让它永远不触发 workflow run → 记录文件的 sha 没有 check-run → `FAIL_ON_NO_CHECKS` 必然失败（run 35385345425）。修复：release-gate 在记录文件的 sha 上自己 dispatch ci+ship-gate（临时 ref `release-gate-ledger` 确定性地锁定 sha，wait 之后清理）——断言一条没减，需要的权限是 `actions: write`。
- **EBADDEVENGINES 根治** —— 删掉根 `devEngines`：对锁定版本来说是多余的（packageManager+pmOnFail 实证 pnpm@11.7.0 仍然 ERR_PNPM_BAD_PM_VERSION），而且让仓库里所有 npm 命令都告警；发布的 tarball 从来没带过它。
- R70 审计的 Temp transcript 入库 `.scratch/grill-round-70/evidence/r70-audit-temp/`（默认提交判定）。

### Deferred

- 1g 覆盖缺口 / macOS spillover 探针 / provider 服务端排查 / deferred 大池（cursor / F-01a / npm provider / projectIndex / TUI / cross-OS / plugin / watch）。

## 2026-09-18 — r70: 把验证的时间顺序定死（assert-checks-green 严格两段 + spawnSync 抖动处理）

### Added

- `.scratch/grill-round-70/fixture/` — assert-checks-green 的 ESM-loader 夹具常驻化（acg-hooks/acg-cp-stub/acg-register/run-legs 四件，`node:child_process` 定向拦截注入脚本化的 gh check-runs 响应；7 条检查项断言：全部通过/完成段 stale/空信号/部分→全到齐/家族永远不注册/发现段红/完成段红）。

### Changed

- `scripts/assert-checks-green.mjs` — 严格两段式时序：Phase 1 discovery 要求全部 5 个 required family 在 --discovery-sec 内各自注册 >=1 个 check-run，过期拿不准就拒绝，exit 2 且错误行点名 missing-families/present-families；Phase 2 completion 沿用进程启动的绝对检查项（不 re-anchor）；terminal 不是允许的 conclusion（failure/cancelled/timed_out/startup_failure/action_required）在两段内立即 exit 1；没建模的 conclusion（比如 stale）在完成段按 not-allowed 拿不准就拒绝；--once 快照和 exit 10 的语义不变；release.yml 调用时的 flag 没有漂移。

### Fixed

- **store 里 spawnSync 型测试的负载抖动（R70 T1，签名=spawnSync 子进程 CPU 饿死）**：裸 .mjs 测试文件不受 --test-timeout 约束，而且同步阻塞、抢不走——4 个测试内层 spawnSync 全部加显式 timeout（eval-calibrate --boot 200 judgeRun 180s，其余 60s）+ ETIMEDOUT 带描述的抛出；同负载实测转绿（66s/94s），断言和 --boot 规模没动。

### Deferred

- ship-gate(windows) 的 check 耗时 p99=740s > assert 的绝对界 600s（尾巴侵蚀呈报，C 升格触发器已经武装）——最直接的缓解=release.yml 的 timeout-min 往上调，明着记档 deferred，不静默吸收。
- R68/R69 的方向指示继续 deferred：真 release 摘掉 partial 帽 / agy ans-MCP P7 真链 / PR-mode required-checks 治理。
- deferred 大项池继续：cursor / F-01a / npm provider / projectIndex / TUI / embedding / cross-OS / plugin / watch。

## 2026-09-18 — r69: GitHub 首页中英双语 + 紧急修红（README 首页结构 + 双语对齐常驻检查）

### Added

- `README.zh-CN.md` — 中文伴生件：顶部翻译件声明（规范以 README.md 为准）+ 互链切换器；heading 结构 1:1 + 代码块/链接逐字节相同。
- `docs/limitations.md` — Known limitations 全录（20 条，从 README 逐字迁入）。
- ADR 索引独立生成件（`scripts/gen-adr-index.mjs` 从 README 内嵌段重指向；行内相对链接；index.md 自己排除自己）。
- ship-gate step 1h — 双语 parity 常驻拿不准就拒绝：heading 骨架 1:1 + 代码块逐块逐字节相同 + 链接多重集（减掉互链切换器）一致 + docs/limitations.md 指针可达；漂移一直存在就一直判失败。
- README 的徽章 ×3（npm version / ci workflow / license——全是动态可验证的端点）+ 顶部切换器。

### Fixed

- **main tip 的 ship-gate 红（e265667）**：`isCloseout` 的裸 `^round-\d+` 前缀误伤了 `round-69-direction.md`——收窄成必须带 `closeout|closure` 关键词（双向验证：direction 脱靶 + round-67/68-closeout 仍然命中）；方向文档补 Stack 头 +「绿色 run URL」段引六条实证 run（主张-引证教义）。
- **`LICENSE` 实际上是变体的 Apache-2.0**：专利反制/再分发条款被改写过 → GitHub 判 Other 属实；换成标准 Apache-2.0 全文（根目录 + 4 个发布目录副本），对齐 package.json 声明里说的意思。
- **verify-observation step-8b 抖动**：响应后异步写 trace 可能被硬杀丢掉——stdin EOF 优雅退出（3s 兜底 kill）+ 落库重试窗（20×250ms）。
- L-1：report L43 的相对路径 → 绝对路径。

### Changed

- `README.md` 重构成首页结构（312 → 159 行）：把 limitations 全文和 ADR 索引段搬出去，机器路径清零，Known limitations 摘成 top-3 摘要表 + 指针，ADR 目录段改成 Design rationale 三句 + 指针。
- `scripts/gen-adr-index.mjs` 的目标从 README 改成 ADR 索引文件（generate-and-diff 纪律不变）；ship-gate step 1b 同步改目标；`readme-adr-index.test.mjs` → `adr-index.test.mjs`。
- `isCloseout` 的定界 = 语义关键词，不是文件名形状（见 Fixed）。
- `release.yml` 的 `gh issue create` 双写回退补注释（没有 label 时的兜底语义写明白）。
- 仓库元数据：`gh repo edit` 的 description 改成产品向的一句英文 + topics ×9（settings 面的变更，命令 + 前后 JSON 都进了证据）。

### Deferred

- F-S4：`assert-checks-green.mjs` 严格两段的 discovery/completion 截止另开票；现在先靠 timeout-min 兜底。
- R68 方向指示的三条线继续 deferred：真 release 摘掉 partial 帽 / agy ans-MCP P7 真链 / PR-mode required-checks 治理。
- deferred 大项池继续：cursor / F-01a / npm provider / projectIndex / TUI / embedding / cross-OS / plugin / watch。

### 过程违规自报

- R69 的 grill Q2 曾经被跳过没问（D-002 的空号保留，作为跳号的证据）——用 Q6 补问，流程违规如实记账，不追认。

## 2026-09-17 — r68: 发布检查分两层 + 收尾必填栏检查（写仓库的自动化守门）

### Added

- `scripts/assert-checks-green.mjs` — post-tag 前置断言器：在固定 SHA 上轮询 check-runs（ci+ship-gate 五个 job 族），全部通过就放行 / 有失败就立刻停 exit 1 / in-progress ≤10min 短轮询 / 没有信号拿不准就拒绝，exit 2；同名 check 取最新 started_at 的那个。
- release.yml 的 pre-tag 自等检查项：写记录文件的那次 commit+push 之后 `lewagon/wait-on-check-action@v1.9.1`（pin `36976907`）等固定 SHA 的 ci+ship-gate 全部通过——discovery 120s 空窗 + step `timeout-minutes:20` 硬超时拿不准就拒绝。
- release.yml 的告警检查项：gate 红了 → blocking job failure + step summary + 自动开 issue + `release-gate` commit-status（failure）打到写记录文件的那次 commit。
- ship-gate step 1g：`.scratch/*/handoffs/` 收尾文档的必填栏检查——「绿色 run URL」段 + Stack 行 + `actions/runs/<id>` URL + gh 可用时校验至少一条 run 的 headSha 是本轮历史的祖先。范围=diff 碰到的 ∪ 最新的收尾文档（历史收尾 grandfather）。

### Fixed

- **`eval-looks.json` 丢了 `schema_version: 1`（main 两个红的根因）**：release-bot 的回写流程 read→normalize→write 逐字段重建，把不认识的字段剥掉了。`looks-ledger.ts` 改成宽容读取（根/行索引签名+spread 保留）；`cli.ts` 的 calibrate-reset 同类修复——F-17 排查里同一种 N=2 并修。`eval-docs-golden.test.ts` 增加逐字节 round-trip 约定断言。
- **`eval-abstain.test.ts` 裸跑 `runAll(GOLDEN_CASES)`**：semantic/vector-arm 组必须归到 `test:online`——补上 `excludeGroups: OFFLINE_EXCLUDED_GROUPS`。
- **release.yml 的发布通道两头都没查（v0.0.5 用红树发布的原因）**：pre-tag 不等 push 触发的检查、publish 不查 tagged SHA——两层检查都关着。

### Changed

- `concurrency` 组从 `release-${{ github.ref }}` 改成 `release`：pre-tag dispatch 和 tag push 不再交错。
- 治理入档：`but land` 直推 main 判定为 grill 轮次的合规通道；未来方向=PR-mode + required checks + tag ruleset/environment reviewers。

### 验证边界

T1 检查只是**部分验证**：dry-run 只打了既有 concluded 的 SHA（绿 14514da / 红 d7bed91 / 无信号 4833833），wait-action 那一项没有实跑；第一次真正的 pre-tag dispatch 之前不能宣称 fully verified。

### Added (T3 — Antigravity spike 验收通过)

- `ans-hook-antigravity` bin（→ `dist/hooks/adapters/antigravity.cjs`）——agy 的 hooks 命令经 PATH 解析 + argv 传事件名。
- `test/antigravity-contract.test.ts`（11 条）：named-hook schema 校验、bin+argv 事件断言、PreToolUse 始终 `allow`/绝不发 `{}`、PostToolUse 发 `{}`、PreInvocation 的 inv0 注入 routing card、pending 暂存/flush、出故障就放行、mdc 兜底、Stop 的 protojson 安全。

### Fixed (T3 — agy 1.2.5 实测约定重写)

- **configs/antigravity/hooks.json 是个死文件**：Gemini-legacy 的 `{hooks:{...}}` 包装被 agy 拒绝（`command hook must specify 'command'`）——重写成官方 named-hook map，五个事件全挂上。
- **adapter 读错了字段**：stdin 实际发的是 camelCase（`conversationId`/`toolCall{name,args}`/`workspacePaths`），而且没有 `hook_event_name`——改成 argv[2] 为主源 + camelCase 映射 + `call_mcp_tool` 内层工具名解包。
- **输出形状在真宿主上全废**：`additionalContext` 这类非 proto 字段 protojson 拒收并让工具调用报 ERROR；`{}` 在 PreToolUse 就是 DENY。重写成：PreToolUse 始终 `{decision:"allow"}`、PostToolUse 始终 `{}`、Pre/PostInvocation 用 `injectSteps[].ephemeralMessage` 注入、Stop 发 `{}`。
- **PostToolUse 拿不到工具输出**：宿主不投递 output——preheat/distill 的产出先暂存到 `<artifactDirectoryPath>/anysearch-pending.jsonl`，下次 invocation 用 ephemeralMessage flush（真机 e2e 证明 routing card 进了 transcript）。

### 降级声明

- Antigravity **IDE**（2.12.2）：不执行 hooks——`.antigravity/rules/anysearch.mdc` 的 rules 兜底是唯一支持面（README 按 surface 拆分）。
- ans MCP 工具链检查项排除在外（probe 沙箱没有 ans server；约定测试覆盖 call_mcp_tool 解包+isAnsTool+pending）；`agy -p` 在用户的 MCP 配置下会被挂起的 server 阻塞 turn（probe 用隔离 HOME 绕开）。

## 0.0.5 — 2026-09-17 — r67: 对齐 Codex 0.142.5 真实宿主的约定

### Added

- `apps/plugin` 新 bin `ans-hook-codex`（→ `dist/hooks/adapters/codex.cjs`）——Codex 的 hooks 命令经 PATH 解析全局安装，跟 claude 那条路同构。
- `apps/plugin/AGENTS.md` 随包分发（`files[]` 收录）——ans_* 白名单+出故障就放行+namespace 说明块，供人贴进项目的 AGENTS.md（可选步骤见 `docs/codex-integration.md`，/D-003③）。
- `test/codex-contract.test.ts`（11 条）：官方 schema 校验、bin→entrypoint 解析、matcher 全匹配覆盖、SessionStart `--envelope` 断言、生成器漂移守卫（codex 配置纳入）、返回包输出形状、hook_event_name 优先+legacy 兜底、拿不准就拒绝 ask、非 ans 静默、畸形 stdin 出故障就放行。
- `docs/codex-integration.md`：Codex 接线文档（config.toml 两层配置 + MCP + hooks + 实测宿主事实清单 + 出故障就放行）。

### Fixed

- **configs/codex/hooks.json 是个死文件（现场抓出来的）**：0.0.4 用的是 `{name,command,args}` 条目——Codex 严格态报 unknown-field、宽松态静默注册零 hooks。重写成官方 `{matcher,hooks:[{type:"command",command}]}` schema，纳入 `scripts/gen-claude-configs.mjs` 单源生成+漂移守卫。
- **codex 适配器的裸输出被宿主丢掉（现场判定）**：`adapters/codex.ts` 的 PreToolUse/PostToolUse 原来把顶层 `additionalContext` 直接写出去——codex 0.142.5 实测大约 80% 被丢掉（合成桩 1/8、实物 1/3）。全部改放进 `hookSpecificOutput{hookEventName,...}` 返回包。
- **URL 策略的 deny 在 Codex 上完全失效**：适配器原来只发 additionalContext、把 `decision.permission` 丢了——deny 决策零输出、工具照跑。现在把 `permissionDecision`/`permissionDecisionReason` 传出去，真宿主端到端拦阻实测通过（router: `Tool call blocked by PreToolUse hook`）。
- **SessionStart 的裸输出在 Codex 上不可靠**：shipped codex 配置改传 `--envelope`，路由卡经返回包投递实测成功。
- **matcher 不是全匹配**：`mcp__anysearch__` 匹配不到 `mcp__anysearch__search_web`（全匹配 regex）——shipped matcher 改成后缀检查项定 `.*(search_web|research_web|recall_memory|query_knowledge|ans_chat)$`，跟 namespace 无关。

### Changed

- 宿主实测事实（钉进 /docs）：codex 的 `-c` 没法表达 hooks（值按字符串解析）；hooks 必须走 config 文件层（config.toml 的 `[[hooks.*]]` 或项目 `.codex/hooks.json`）；required=true 的 MCP 会硬退出；hook trust=[hooks.state] 用 sha256 持久化；PostToolUse 的 ctx 注入是同 turn 边界可变的，索引的副作用才是持久价值。
- README 的 Verified agent hosts：新增 Codex CLI 0.142.5 行；Known Limitations 补上 0.0.4 的 Codex 三个缺口。

## 2026-09-17 — r66: 对齐 Claude Code 真实宿主的约定（返回包/schema/骨架）+ OIDC 发布通道

### Added

- `apps/plugin` 新 bin `ans-hook-claude` / `ans-hook-session-start`——hooks 命令经 PATH 解析全局安装，模板里不再有绝对路径或 `${CLAUDE_PLUGIN_*}` 变量。
- Claude Code plugin 骨架：`.claude-plugin/plugin.json` + `hooks/hooks.json` + `.mcp.json`，由 `scripts/gen-claude-configs.mjs` 单源生成（settings 模板也出自它）；在已安装的包上 `claude plugin validate` 通过。标成 **experimental**（`CLAUDE_PLUGIN_ROOT` 在 Windows 上的展开有上游 bug #16116）。
- `test/claude-contract.test.ts`（10 条）：返回包形状断言、官方 schema 校验、bin→entrypoint 解析、骨架存在性、生成器漂移守卫、拿不准就拒绝 ask、全量和瘦身两种 tool_response 形态。
- `docs/claude-integration.md`：Claude Code 接线文档（走 settings 这条路 + plugin 这条实验路 + 实测宿主事实清单）。

### Fixed

- **Claude 的决策键被宿主静默丢掉（现场抓出，ER-2）**：`adapters/claude.ts`/`session-start.ts` 原来把 `additionalContext`/`updatedToolOutput`/`permissionDecision` 写在顶层——Claude Code 2.1.251 哨兵实测：顶层 `permissionDecision` 拦不住工具执行，返回包里的 `hookSpecificOutput.permissionDecision:"deny"` 和 legacy `decision:"block"` 都能拦。全部决策键改放进 `hookSpecificOutput{hookEventName,...}`；PostToolUse 的蒸馏摘要走 `additionalContext`（Claude 没有改写输出的字段）。
- **configs/claude/hooks.json 不是官方 schema（现场抓出，ER-1）**：`{name,command,args}` 这个形状被静默接受，但会毒掉整个事件列（混进来的合法 sentinel 一起丢）。重写成 `{matcher,hooks:[{type:"command",command}]}`。
- **plugin 骨架缺失（ER-3）**：`claude plugin validate` 原来报 "No manifest found"；骨架补齐后通过。

### Changed

- README 的 Verified agent hosts：新增 Claude Code 2.1.251 行（settings 通路现场验证过；plugin 通路标 experimental）。Known Limitations 补上 0.0.3 的 Claude 两个缺口说明。
- 宿主实测事实（钉进文档/测试）：Pre/PostToolUse 钩子在 headless 下真的跑，但 stream-json 零事件（只有副作用能观察）；输入校验失败发生在钩子分发之前；`type:"http"` 的 settings 钩子被静默丢弃；MCP 工具调用触发钩子正常。

## 2026-09-16 — r65: 真实宿主部署首次接入轮（CodeBuddy 三件套 + hooks 约定对齐修复）

### Added

- `apps/plugin` 新适配器 `hooks/adapters/codebuddy.ts`：CodeBuddy Code 2.149.0 的约定——stdin 的 `hook_event_name`（兼容 `event` 兜底）、stdout 决策放进 `hookSpecificOutput{permissionDecision|additionalContext|updatedToolOutput}` 返回包、SessionStart 路由卡原文直接输出（CodeBuddy 会把 stdout 原文注入上下文）；单入口内部按事件分发三个事件。
- `apps/plugin` 新 bin `ans-plugin-server`（→ `dist/server/index.cjs`，server/index.ts 补 `#!/usr/bin/env node`）——0.0.3 里陌生人得手动拉 server 的部署缺口补上。
- `configs/codebuddy/hooks.json` 模板：`{matcher, hooks:[{type:"command",command}]}` schema，命令用 `$(npm root -g)` 解析全局安装路径（兼容 Git Bash）。
- `test/codebuddy-contract.test.ts`：16 条合成 stdin 约定测试（CodeBuddy 真实形状逐事件 + 数组 tool_response 的实物形状 + legacy 兜底 + claude 回归）。
- `docs/codebuddy-integration.md`：给陌生人看的 CodeBuddy 接线文档（install/keys/server/mcp.json/settings.json/出故障就放行）。
- README 新增 Verified agent hosts 表（CodeBuddy=第一个真实宿主条目，含验证范围和状态列）。
- `apps/mcp` 新增 `scripts/sync-domains.mjs` + `files+domains`：domains/*.toml 跟着 mcp 的 tarball 发布（镜像 cli 的 B1 机制）。
- `packages/kernel` 导出 `mapAssistantMessageEvent` 纯函数（pi-ai 的 AssistantMessageEvent→AgentEvent 文本映射，可测）。

### Fixed

- **hooks 假通过（潜伏的缺陷）**：四个适配器 + session-start.ts 读的是 `stdin.event`，真实宿主注入的是 `hook_event_name` → 部署之后就是静默 no-op。统一改成 `hook_event_name ?? event`；合成 stdin 的红绿证据对见 `.scratch/grill-round-65/evidence/`。
- **hooks 模板指向库文件**：configs/*/hooks.json 的 Pre/PostToolUse 原来指向 `dist/hooks/{preheat,distill}.cjs`（纯库、没有 main）——照着模板接线永远是静默 no-op；T3 修了 claude/codex/antigravity + 新增 codebuddy，cursor 漏掉的由审计返工（F-A1）补齐，并加上「模板目标可执行」的断言堵住盲区。
- **`configs/` 不随包发布**：`files:["dist"]` 导致模板根本不在 npm tarball 里；`files` 补上 `configs`，模板从 0.0.4 起随包。
- **plugin server 没有启动入口**：package.json 原来没有 bin；补上 `ans-plugin-server`。
- **CodeBuddy 的 tool_response 形状（现场抓出）**：真实宿主送的是数组 content blocks `[{type:"text",text:"<json>"}]`，适配器只认 string/{content:[]}/object → distill 的 `resultCount:0` 假通过。新增 `core.unwrapToolResponse` 共享解包（codebuddy+claude 接入）。
- **ans-mcp 域向全灭（现场抓出）**：`domains/` 不在 mcp 的 tarball 里，`createEngine` 也没传 `domainsDirs` → 默认链只有 `<cwd>/domains`（宿主的 cwd 永远没有）→ `ANS_DOMAIN` 在 MCP 路径上静默无效。补上包内域链回退。
- **ans_chat 上游不可达（现场抓出）**：MCP 工具只读 `ANS_LLM_PROVIDER/MODEL`，没有把 `ANS_LLM_BASE_URL/API/API_KEY` 传下去（cli chat.ts 有这套逻辑）→ v1/chat 自定义上游永远打不到。补齐 env 三件套。
- **ans_chat 永远空正文（现场抓出）**：pi-runtime 等的是 `assistantMessageEvent.type==="text"`——pi-ai 的 union 没有这个类型（真实是 `text_delta.delta`/`text_end.content`）→ 所有助手文本被静默丢掉，工具永远返回裸 "Agent completed"。修 `mapAssistantMessageEvent` + 6 条断言。

### Changed

- README 的 Known Limitations：删掉过时的「Not on npm yet」，补上 0.0.3 的三个部署缺口说明（server 手拉/模板指库/字段名假通过），各标修复落点。
- README 的 Verified agent hosts：CodeBuddy 2.151.0 的状态从 contract-verified 翻正成 **live-verified**（headless P1–P9 探针矩阵全部通过，含 with/without-tool 的 P9 对照）。实测要点：MCP 注册 `anysearch:connected` + 5 个工具全列出来；域内检索 typescriptlang.org 实答 + PostToolUse 索引 +10；OOD 查询全落在 modelcontextprotocol.io（跟 `ans search` 直调一致）；ans_chat 走 v1/chat 上游给出真实回答；recall_memory 10 条跨 3 个 sessionId；hooks 三个事件全命中（SessionStart 卡进 context、Pre/Post exit0、返回包合法）；杀掉 server 后出故障就放行正常；research_web 执行 + query_knowledge 诚实 `adapter=none`；P9 对照——没有工具时错引 `pnpm.io/npmrc#node-linker` → 有工具时实检 `pnpm.io/settings/node-modules`。

## 2026-09-16 — r64: 隔离金案例 TTL 判定收尾（mustHitPaths 页族断言 + evidence 模式 + 10 条全量 promote）

### Added

- `eval-looks.json` schema v1 增加字段：`mustHitPaths`（pathname 子串页族断言，在 mustHitHosts 范围内）/`mustNotHitPaths`（负例写死）/`stability_class`/`failure_class`/`migration`（promote 留记录的载体——promoteEntry 会物理删掉记录条目）/`watch`（promote 之后的观测标记）；根 `schema_version: 1` 哨兵。
- 现场 runner 的 `ANS_EVAL_EVIDENCE=1` 证据模式：隔离条目实跑不跳过（quarantined-but-runnable）、EVIDENCE 四元组落进 `ANS_EVAL_EVIDENCE_LOG`、只有隔离失败时 exit 0 被覆盖（EVIDENCE-ONLY-FAILURES）、连续全红 RETIRE_CANDIDATE 喂给 reviewDue()。
- `eval-looks-live-parity.test.ts`：runner 的隔离分类==isActive()（longterm/expired/retired 组合台账）+ 断言 runner 源码里没有内联判定的副本。
- ship-gate §1n R64 检查点：live mustHitUrls 的持有者≥2 且限 controlled|frozen-spec、mustHitPaths 的持有者≥1、迁移案例的 migration 块存在性机器校验。

### Changed

- runner 的隔离分类合并到 eval 记录 `activeIds()` 单一实现（原来内联判定忽略了 longterm flag——第二次判定漂移被拆掉）。
- eval-looks 的 8 条路径漂移案例（g0001/2/3/4/5/6/9/11）迁到 mustHitPaths 页族层；g0008 降格成单宿主 pnpm.io（locale-clustering-suppressed-cross-host，hops:multi 保留为 dimensions 观察）；g0010 实测恢复 answer 并入路径簇（没有走拒答改判）；3 条 frozen-spec 逐字节检查项（g0001→2026-07-28、g0005→2025-11-25、g0010→2024-11-05 的带日期 MCP spec 快照，复现率 3/3·6/6·3/3 校准）。
- 10 条隔离案例全量 promoteEntry 判定记账（9 轮 evidence 复跑记录在 .scratch/grill-round-64/evidence/；flaky 三条 flip=0；watch:true 标 g0001/4/5/6/9），eval-quarantine.json 的棘轮视野清空，TTL 2026-10-14 提前将近一个月收尾。
- README 的 Known Limitations 页级断言条目改写成页族粒度的现状。

## 2026-09-15 — npm scope 改名 + 0.0.3 重发（修 workspace:* peer 逃逸）

### Fixed

- npm scope 从 @anysearch 改成 @anysearch-cli（org anysearch 被空壳蹲着注册不了；用户建了 anysearch-cli org）。全仓 100 个文件机械替换：包名/import/tsconfig/tsup/ship-gate+install-smoke 断言/workflows/docs。
- 真事故：`npm publish <dir>` 不会对 pnpm 的 workspace:* 做 canonical 改写——0.0.1/0.0.2 的 cli/mcp/plugin manifest 带着 peerDependencies 里的 workspace:* 原文，npm install 报 EUNSUPPORTEDPROTOCOL、装不上（embedding 没有 peer，自己活着）。bin 的 "invalid and removed" 警告其实是 ./ 前缀归一化（bin 实际存在）。修复：发布通道改成 pnpm pack tarball + npm publish <tgz>（tarball 里的 manifest 已经是 canonical 的），ship-gate step5 增加断言——packed manifest 任何 dep 字段残留 workspace: 就 fail。0.0.3 统一重发。

## 2026-09-15 — r63: npm 0.0.1 的打包发布方式和验证面（T2/T3/T5，D-005/D-003）

### Added

- **Apache-2.0 license**：根 LICENSE + 4 个发布包目录各一份副本；4 个包的 manifest 补上 license/repository/publishConfig.access:public。
- 发布流程断言：ship-gate step5 校验打包的 manifest（dependencies 里没有 @anysearch-cli/* 的死声明、peer-optional 在场、license/repo/access）+ dist 里没有裸 require 内部包（embedding 按设计豁免）；隔离集的只减不增检查三条断言（scripts/quarantine-ratchet.mjs + eval-quarantine.baseline.json 基线）。
- peer-optional 双装验证：install-smoke + ship-gate 4c 断言 npm i 双装之后 @anysearch-cli/embedding 落在共享 node_modules 根、从已安装的 cli 里能解析到、doctor 的 vector arm 翻成 present。
- docs/publishing.md 发布步骤文档（含 min-release-age=2 自验的覆盖方式与 72h unpublish 窗）；docs/release-notes/0.0.1.md。

### Changed

- bundled-CLI 的打包发布方式：apps/{cli,mcp,plugin} 里的 @anysearch-cli/{kernel,store,retriever,plugin} 从 dependencies 挪到 devDependencies（已经 bundle 进 dist，如实声明成构建期）；@anysearch-cli/embedding 从全部 optionalDependencies 改成 peerDependencies+peerDependenciesMeta.optional:true（含真正 import 它的 store；npm 自动安装重型 optional runtime 这颗炸弹的回归被拆掉）；embedding 去掉 private 标记（可以发布）+ tsup ESM 构建 + publishConfig.exports 改写（开发时仍然解析 src/index.ts，tarball 指 dist/index.js）。
- install-smoke 改成消费者的真实形态：只装 3 个 app tarball，断言 bundled 的内部包和 optional peer 都不在安装闭包里。
- quarantine-ledger 增加 longterm 判定出口（把永久已知问题转换过去，QUARANTINE_MAX_LONGTERM=1 防止拿续期当漏洞）。

## 2026-09-15 — r63: T1 con_add_then_noop 修复（D-002 Blocker）

### Fixed

- consolidate 去重在 embedding 缺席时曾经整体失效：`decideOp` 只认 cosine>0.90，arm 缺席时（只用 FTS 安装/离线）bestCos 恒为 0，重复记忆一律判 add——`con_add_then_noop` 在没网的环境里必红。现在加了降级分支：没有 cosine 可算时，bestJac>θ_jac（0.80，golden 校准：相异 stub=0.000/同一 rerun=1.000/矛盾对上限=0.714）判 noop。行为变化：没有 embedding 的环境里，几乎一字不差的重复记忆开始判 noop（有损降级，抓不到改写级别的重复），降级决策计入 `ConsolidateReport.embeddingAbsent`（不再沉默）。

## 2026-09-14 — r60: 审计修复（audit F1–F3 + F5，reports/2026-09-14-audit.md）

### Fixed

- 域解析链收尾（F1/F2）：`domainTomlPath` 现在读 `ANS_DOMAINS_DIR`（env → cwd → extras，跟 `defaultDomainsDirs` 链头同序）；`ans chat`/`ans hitl` 走 `domainSearchDirs()` 四链；`ans pref` 改用 `createPersistentEngine`——顺带修掉 `createEngine` 默认 `:memory:` 导致偏好从来不写进文件的存量 bug。
- 覆盖清单的算术（F3）：`source-tier.reference` 3→4、`freshness.stable` 6→5；`crossCheckDocsGolden` 新增 classes 和 entries 的直方校验，`badcase-backfill` 重算时同步 classes。
- `badcase-backfill --new` 不再编造分类：badcase 记录必须自带 intent/questionLang/dimensions（缺了就拒），provenance.type 可以被记录覆盖；三处台账写入改成原子写（tmp+rename）。
- `engine` 的早停阈值按 `normalizeUrl` 算唯一 URL（跟融合去重的标准一致）；`ans domain`/doctor 的域列表改用共享的 `listDomainTomls`；doctor 删掉 `fileURLToPath` 这个没用到的 import。

## 2026-09-14 — r60: graceWindow/deepMode 交付（T6/G1，remove-or-implement → implement）

### Changed

- `RetroaererdEngine.search` 真的接上了早停：融合后的结果池覆盖 `q.maxResults` 个唯一 URL 之后，落后的 provider 再等 `graceWindowMs`（默认 1500）就触发 per-provider AbortController；`deepMode` 等于全部等齐。被取消的进 `metadata.providersCancelled`（之前一直是空的）。
- 哨兵翻正：ship-gate step1c + t6-hostile-cuts 从「待办标记还活着」的断言改成「接线还活着」的断言；CONTEXT.md 里「还没接线」的措辞删掉；ponytail-debt-ledger 移进 Resolved。
- engine.test.ts +5 条断言：grace 取消上报/abort 真的发出、deepMode 不取消且慢 provider 的结果能到、没到阈值时所有 provider 都等。

## 2026-09-14 — r60: doctor 自服务增强（T4/B3）

### Added

- doctor [4] 补充：ANS_DOMAINS_DIR 可见化、持久 DB 路径 mkdir+可写探测。
- doctor [5] 补充：当前领域 sources.enabled 逐 provider key 覆盖检查——没设 key 记 SKIP 并给两个方向的修复路径（设 key 或从 enabled 里移出去）；域不在解析链/链上没有 TOML 时点名具体的修复命令。
- `ans domain` 解析失败时列出可用的域 + ANS_DOMAINS_DIR 修复指引，并明说「静默全同时查多个源」的语义。
- clig.dev 收尾：doctor 的失败摘要走 stderr（exit 0/1 不变）。

## 2026-09-14 — r60: badcase→golden 回灌跑通（T3/B4）

### Added

- `eval-badcases.json`（schema `anysearch/eval-badcases@1`）：真实 badcase 的记录面，种子条目 docs-bc0001 来自安装物的实跑（tokio 域外提问应该拒答，实际回了 10 条不在 allowlist 里的结果）。
- `scripts/badcase-backfill.mjs`：回灌两种模式——`--into` 把同一个问句附加到已有的 golden（回归证据），`--new` 生成下一条 docs-gNNNN 并自动重算覆盖清单；没有 observed/evidence.command 就拒绝回灌（禁止合成的保护措施）。
- eval-docs-golden.test.ts 扩出 badcase 回归段：badcase schema、promotedTo→golden 可解、attach 问句逐字一致、open 态的内容不得已经进集。

## 2026-09-14 — r60: 从装到用的链路 CI（T2/B2）

### Added

- `scripts/install-smoke.mjs`：真实的从安装到使用链路——pack 全部 7 个 workspace 包 → npm 干净前缀安装 → 安装出来的 `ans` bin 走 --version/doctor/domain docs/doctor/search。online 有 key 时硬断言 ≥1 个结果并且命中 docs allowlist 的主机；没有 key 就断言文档化的离线行为（exit 1 / Results: 0），不造假覆盖。
- `.github/workflows/ci.yml` 的 `install-smoke` job（ubuntu+windows 矩阵）：build 之后跑 install-smoke；EXA/TAVILY key 走 secrets，缺了就断言离线路径。

## 2026-09-14 — r60: docs 域走路骨架（T1/B1）

### Added

- `domains/docs.toml`：第一个垂直域（技术文档检索）。语料一手的 allowlist：modelcontextprotocol.io / typescriptlang.org / pnpm.io（D-004 第一批实例化）。
- `eval-looks.json` 顶层 `golden` 集合（schema `anysearch/docs-golden@1`）：第一批 11 条全真源提问（8 条 internal-dogfood + 3 条 external-community），每条都能按来源字段回访；OF 那份记录 looks[] 的语义不变，读写路径保持透传（looks-ledger.ts / eval cli calibrate）。
- `eval-looks.coverage.json`（schema `anysearch/eval-looks-coverage@1`）：八个维度的切片清单，covered×7 + deferred×1（injection，entryTrigger 挂 B4）。
- `packages/store/src/eval/docs-golden.ts`：条目 schema + 八个维度的词表 + 清单/交叉校验器。
- `loadDomainByNameIn` + `defaultDomainsDirs`（domain-loader.ts）：多目录解析链；`createEngine` 新增 `opts.domainsDirs`；`domainTomlPath` 增加可选的附加目录。
- `apps/cli/src/config-env.ts`：config.env 共享读写 + 入口 rehydrate（`ans domain` 的持久化从此对所有命令生效，显式 env/空串不会被覆盖）。
- `apps/cli/src/db.ts` 的 `domainSearchDirs()`：ANS_DOMAINS_DIR → cwd/domains → 包内建 domains → 仓根 domains 的解析链。
- `ans doctor` 新增 `[5] Domains` 段：解析链逐目录发现 + 逐 TOML 校验 + 当前领域五个下游层（sources/skills/hooks/prompts/rag）可见。
- @anysearch-cli/cli 打包 domains/（files + build 期 sync-domains.mjs 从仓根同步）；测试：eval-docs-golden.test.ts（27 条断言）、domain-loader.test.ts 链路用例、e2e doctor [5] 断言。

### Fixed

- 安装后 `ans` 因为 shebang `#!/usr/bin/env tsx` 启动不了（tsx 不是运行依赖）——走路骨架第一次实装时暴露；改成 `#!/usr/bin/env node`。

## 2026-09-02 — r42: implemented the consumed/synthetic switch

### Added

- 状态机 S0-S4 (-D6): a pre-registered readiness trigger (C1-C4 wall clock, k_max=10), SESOI-band reconcile plus a McNemar diagnostic (packages/store/src/eval/switch-machine.ts, pure core), graded rollback with an Inconclusive hold (promote streak 3 > rollback streak 2 hysteresis), integrity lineage fail-closed, and a reversible freeze driven by evidence.
- Pre-registered thresholds stored as data (version + hash): packages/store/fixtures/switch-registration.json; every verdict records registrationHash.
- skip-ledger schema @3: a state block (phase, since, transitionId, evidenceHash) plus an actions log (actions never touch the 3-streak); @1/@2 upcast losslessly; unknown versions fail loudly.
- access_events chain switch events (stage-transition/rollback/freeze) with a sentinel-row foreign key, writing the chain before the ledger; the ledger can be rebuilt from the chain as a fallback.
- `ans switch-state [--verify] [--db PATH] [--out DIR]` read-only query.
- ship-gate step 7 reports the current switch phase (exit semantics unchanged).

### Fixed

- bgnbd/obs-fixtures/switch-run no longer evaluate `fileURLToPath(import.meta.url)` at module init — once @anysearch-cli/store re-exported the switch modules, the CJS CLI bundle crashed every ans command at startup.

## [Unreleased]

- 会话撞车时，终端可选 fork 或等待；无终端立即失败。底层不再默认等两分钟，等待须由调用方明确要求。这是 #315/#317 对 #266 的决定调整。

### Added

- (T-1 / F-15, round 58): evaluation has two grades. The merge gate (ship-gate step 7) only observes and never spends a pre-registered OF look (ANS_EVAL_NO_LOOK=1); decision grade moved to a new `release` workflow (pre-tag dispatch = the only formal look; post-tag only asserts the recorded verdict is still valid and spends nothing). The OF look ledger moved from the local `.ship-gate/eval-looks.json` to the git-tracked repo-root `eval-looks.json` (`anysearch/eval-looks@2`, append-only, 50-row compaction cap, pre-compaction SHA-256 preserved); a look is written only when ANS_EVAL_LOOKS_WRITE=1, so CI and local runs leave the tracked file untouched. ship-gate.yml Node 24 -> 22 to match ci.yml.
- (T-2 / F-17, round 58): flaky cases are quarantined. When a case is flaky because of the environment, a policy mark quarantines it (`packages/store/eval-quarantine.json`, `anysearch/eval-quarantine@1`) — the golden set and dataset fingerprint stay untouched, so recalibration costs nothing. The gate excludes active quarantined cases from the passRate==1 hard assertion and says so; 30-day TTL, weekly review, at most 2 renewals, promote/retire paths. The eval CLI now names failing cases on gate failure, so a CI log identifies an environment flake without the report artifact.
- (T-5, round 58): the README ADR index is generated. `scripts/gen-adr-index.mjs` (Node stdlib only) owns the `BEGIN/END ADR-INDEX` block derived from `*.md`, and ship-gate step 1b runs it in `--check` mode (regenerate and diff), so the index cannot lag silently. The one-time catch-up replaced the stale range with the real 0001-0059 range and the full 59-row index.
- (T-6, round 58): four adversarial-review fixes. (1) The engine's dead config was fixed **by documentation**: CONTEXT.md no longer claims a grace window is implemented, gains an append-only r58 errata, and ship-gate step 1c asserts the honest engine-debt note survives. (2) `ans doctor` prints the real version via the tsup `__PACKAGE_VERSION__` define instead of reading package.json at runtime (after bundling that resolved to the repo root). (3) Plugin server trust boundary (highest priority): loopback Host whitelist, Origin check (no Origin = native client), auto-generated 256-bit token when ANS_SERVER_TOKEN is unset (persisted 0600 for the hooks), crypto.timingSafeEqual, 1MB body cap, 403 before 401; wildcard CORS removed. (4) api.anysearch.com ownership deferred **with a deadline**: named owner + quarterly review + CT/expiry monitoring in docs/deferred-registry.json and an annotation block in anysearch.ts.

### Removed

- round 59 housekeeping: removed the `t6-hostile-cuts.test.mjs` text-position assertion that `403` comes before `401` — it pinned source order, not behaviour; the behaviour is asserted end-to-end in `apps/plugin/test/plugin-security.test.mjs` (non-loopback Origin without a token -> 403 before 401).
- round 59 housekeeping: the `apps/plugin/src/hooks/preheat.ts` comment no longer says the policy cache guards against a *tampered* drop-in (downgraded to a *damaged* drop-in — the sha256 self-check detects damage, not an attacker), and `canonicalVersion` now names the store implementation as authoritative.
- D-001/R1 (round 57): `.scratch/` is no longer tracked. The local markdown issue tracker and round artifacts were tracked as 16 files while README.md:64 documents them as not committed; all 16 are now untracked (disk copies kept; `.gitignore` gained `.scratch/`). Commits `ykm` (first 8) + `rpz` (remaining 8, audit F-1).

### Fixed

- r110 audit repair round (two-axis review of the r109 implementation; all findings fixed in one round — SP-F-01..03 + SA-F-01..09):
  - SP-F-01/SA-F-05 (severe): the consumed track's AND-gate input was hardcoded to zero and fully disconnected from access_events, and the data-absent classifier only fired when there were no events at all — so a healthy eval always logged gate-not-met and the 3-streak fired spuriously (ship-gate exit 1). Now the runner aggregates real unit-level stats (events/units/fittableUnits/access-time span), and D4 "structural data absence" covers "events exist but nothing is fit-eligible" — both the empty library and the populated-but-immature form record reasonCode=data-absent and never build the streak.
  - SA-F-01: non-finite PSI is fail-closed at the AND-gate (NaN can no longer slip past the >= comparison).
  - SA-F-02: skip-key identity excludes volatile numbers (normalized to '#') — the 3-streak now matches on which gate clauses failed, so identical conditions across runs actually reach escalation.
  - SA-F-03: unknown/corrupt skip-ledgers are never silently cleared; reading fails loudly (SkipLedgerError), and the eval CLI moves the file aside, restarts empty, and says so on stderr.
  - SA-F-04: fixture definitionHash pins generatorVersion + per-file SHA-256s (generator bumped to v2) — a generator contract change flips the fingerprint (the declared flip 5be13f8abcfab1f9 -> re-baselined via --calibrate).
  - SA-F-05: the observational zone carries an explicit dataAbsent boolean; the report zone no longer presents structural absence as an unexplained gate-not-met.
  - SA-F-06: fixtureDefinitionHash is recorded in the observational zone (and in eval-baseline.json after calibration) — fingerprint flips are auditable from the artifact.
  - SA-F-07: the tau-python.yml regeneration guard triggers on day-buckets.ts, and the fixture loader hard-rejects a baselineHistogram whose keys drift from AGE_BUCKETS.
  - SA-F-08: skip-ledger writes are atomic (tmp + rename), so a concurrent or crashed eval cannot leave a half-written ledger.
  - SA-F-09: @2 entry-level validation (tier/track enums; green rows must omit reasonCode, warn/data-absent rows must carry one); @1 upcasts keep green rows reason-free.
  - SP-F-02/03 (nits): the runtime SHA-256-vs-MANIFEST check is now documented as an anti-miswire guard only (CI regenerate-and-diff is the tamper anchor); a missing MANIFEST yields an explicit "no-fixtures" marker plus a stderr warning instead of a silent fingerprint drift.
- r39 deferred items F-07 (staircase automation tests) and F-09 (report subject digest) remain deferred (tracked; r110 does not own them).

### Added

- Observational data feeding (r109 implementation): dual-track loader (consumed = real access_events preferred; synthetic = hash-pinned fixture fallback via `ANS_OBS_FIXTURE`, with the track marker enforced at load so synthetic rows can never pose as consumed data) + a pure-stdlib offline generator `scripts/tau/generate_fixtures.py` (mulberry32, byte-deterministic, `--check` exits 2 on drift) that produces four falsification fixtures (`packages/store/fixtures/obs-feed/`: pass-stable / t1-fail 299 rows / t2-fail PSI>=0.25 / t3-fail 89d window) with a SHA-256 MANIFEST and a definition hash pinned into the eval baseline fingerprint — the initial flip 113be271869dbc54 -> re-baselined is the declared one-time fingerprint flip (definitionHash `f5c6c438f3696995` joined). skip-ledger schema @1 -> @2 (track + reason-code split; data-absent never builds the 3-streak and resets an in-flight gate-not-met run; @1 ledgers upcast losslessly on read, closing r106 F-08; scripts/gain-ledger.mjs resolve accepts @2). Synthetic runs are labelled simulated-observation-window in the report. CI: a regenerate-and-diff guard step in tau-python.yml. New tests: obs-fixtures.test.ts (24 asserts, gate-ok -> ready-to-spawn via node stub) plus the eval-skip.test.ts ledger-semantics block.
- access_events tamper-evidence layer (r102/r103 implementation): `prev_hash` SHA-256 hash chain (six-field canonical contract: fixed key order = RFC 8785 lexicographic for the closed ASCII scalar schema, NULL = JSON null, INTEGER/TEXT/NULL whitelist) + a single-row `access_chain_anchor` sealing legacy history as a one-off digest snapshot (lazy IMMEDIATE constructor bootstrap, one defensive BUSY retry, busy/IO degrade = stderr WARN + telemetry bit) + an independent zero-shared-code verifier `scripts/verify-access-events.mjs` (fork detection, legacy digest recompute, unknown schema_version = explicit error, exit 0/1/2) wired fail-closed into ship-gate step 1 (no DB -> explicit skip + `access-chain-skip-ledger.json`, 3-streak escalation) + an alert-on-silence `eventWriteFailures` counter joined into the eval observational zone + `ans access-chain bootstrap [--dry-run default | --apply]`. Six zero-dependency test files (3+2 golden vectors pinned, 4 tamper classes + seeded legacy, no-DB exit 2, real-spawn dual-process concurrent bootstrap, telemetry/idempotency/legacy byte stability, 100k-row perf smoke report-only + schema forward/back + whitelist negatives). No dataset fingerprint flip — the chain never touches golden cases; baseline fingerprint 113be271869dbc54 verified unchanged (flip rule evaluated, not triggered).
- tau observation layer (r100 implementation round): access_events append-only log joined into eval per-case observation; pre-registered day buckets (0-1/2-7/8-30/31-90/91+, [min,next-min) semantics + dayBucketFingerprint) folded into datasetFingerprint so any bucket change forces recalibration; synthetic tau-scan (seeded mulberry32, kendall@2, shipped as `node scripts/tau/tau-scan.mjs`); BG/NBD out-of-process fit via `scripts/tau/bgnbd_fit.py` on the frozen lifetimes stack (numpy==1.26.4, autograd==1.7.0 pinned below numpy 2 — see r100 amendment) behind a hardened spawn wrapper (timeout SIGKILL; non-JSON/non-converged map to explicit skip); three-tier explicit skip (gate-not-met / offline-deferred / infra-failure) with TAU_FIT_GATE T1+T2+T3 and a skip ledger (anysearch/gain-ledger@1 shape, resolve via gain-warn-resolve.mjs); the eval report observational zone is a ship-gate contract. r99 text errata physically applied (D2 full-sample rule failure is WARN not red; D6 single WARN ships with a ledger entry, three consecutive escalate).
- The relation arm's gain gate is now a three-tier GREEN/WARN/RED verdict — RED only on proven-negative evidence (BCa upper < 0 or harm-side sign-flip p below the look budget); unproven-positive is WARN, never RED. Dual-track holdout: 40-case frozen baseline slice (19 RoR pairs) with a second fingerprint plus a backflow slice family (inputHash dedup vs baseline, cross-slice, payload provenance). Preregistered Lan-DeMets OF alpha spending (0.025 per track, k_max=5, convergence clause past k_max) with a per-fingerprint look ledger (.ship-gate/eval-looks.json). ship-gate enforces the tier: RED hard-fails, GREEN passes, WARN is released but three consecutive WARNs force `node scripts/gain-warn-resolve.mjs`. Graded relevance labels (0-3) on 39 cases feed report-only nDCG@5/10/20 plus a dual-review record (relevance-review.json, kappa/AC1 = 1.0 on 610 label pairs) as the judge-calibration baseline row.
- `ans consolidate` and `ans memory forget --undo` CLI; durable maintenance DB via ANS_DB_PATH (default ~/.anysearch/anysearch.db); semantic_memories sixth RRF arm <!-- machine-local: 用户级 ~ 路径引用（存量合规化） @ 2026-09-22 --> (serve, weight 0.5, conditional activation, fail-closed regression gate); three-protocol LLM endpoint config (ANS_LLM_BASE_URL + ANS_LLM_API=chat|messages|responses + ANS_LLM_API_KEY).

### Removed

- kernel llm-init residual env fallback (OPENAI_/ANTHROPIC_/GOOGLE_API_KEY): the kernel no longer reads provider env (step 7); provider auth stays entirely inside pi-ai. This is r94-deferred cleanup, shipped as its own refactor commit.

### Fixed

- r94 audit (atomcode Spec-1): single-query searchMemory resolved the semantic arm through a byId map that was never populated with semantic hits — the sixth arm was silently dropped on that path (the MCP recall_memory consumer). Fixed + regression test.
- r94 audit (atomcode S1): kernel llm-init read ANS_LLM_API_KEY from the environment, violating its own "no env reads in kernel" contract; callers now pass the key explicitly.
- r94 audit: the applyArchive explicit-ids path now enforces pinned / closed / quarantined exclusions at the force point; LLM summarize moved out of the BEGIN IMMEDIATE write lock (plan/apply split; dry-run exact prediction unchanged); `ans consolidate` rejects unknown flags (exit 2).

## [0.1.0-rc.0] — 2026-08-22

### Fixed

- r90 audit: D5 RoR delta sign convention corrected in the docs and CONTEXT.md (positive = the relation arm pushed the memory earlier; the docs had it inverted while code/tests/baseline used positive=helps — the regression trap is removed).
- r90 audit: the backfill retry counter snapshot now also covers `relatedToWriteOnce`, so a failed batch retry no longer double-counts that telemetry bit; the busy-injection test now holds the foreign lock past busy_timeout (5200ms) so the exponential-backoff branch actually runs (a 150ms hold was absorbed by busy_timeout).

### Added

- ship-gate pipeline: `scripts/ship-gate.mjs` (Node stdlib, single file) as the blocking product smoke check, plus a non-blocking `modelcontextprotocol/conformance` workflow as the protocol heartbeat.

### Added

- 新鲜度权重 [0.3, 1.5] 进 store 排序 — creation-age decay, `last_accessed` recency, and `access_count` frequency fused into one multiplicative band (`freshness_factor()` UDF replaces `time_decay()`). `access_count` added by idempotent migration; every returned recall hit increments it exactly once, on both `searchMemory` and `searchMemoryMulti`.
- kernel `memory-pipeline.ts` now imports `isTimeSensitive`/`isEvergreen` from `@anysearch-cli/store` (inline regex copy deleted; the QDF regex itself no longer carries year literals).

### Removed

- dropped `--write-baseline` from `packages/store eval` (the one-round alias for `--calibrate`).
- retired the `w` interpolation weight (0.25/0.4) and the `1 - w·(1-decay)` fusion form. Ranking is a direct multiplicative scaling band now.

### Infrastructure

- 16 prior ADRs landed across rounds 1–17 (MCP Phase2, Kernel Engine composition, the two-generation SDK bridge (v1+v2), TypeBox source of truth, plugin hooks layer, SessionStart routing, L0/L1 memory pipeline).

### Added

- entity-relation arm (fifth RRF arm, weight 0.5): closed 8-predicate table (`works_on/depends_on/uses/part_of/member_of/located_at/authored_by/related_to`) with EN+CN alias map, rule-first extraction (verb frames + url<->handle bridge + 2-preKnown co-occurrence), single-call LLM seam behind a strict post-filter (JSON degrade parse, never blocks the write path), edges table with partial-unique active index and episode provenance, merge redirects edges inside the combine transaction with snapshot-driven bounded unmerge restore, `pendingEdges` gauge + relationTel counters, golden `relations` group (12 cases: 8 predicate positives including CJK quoted, fail-closed supersede, observational no_edge + 1-hop hit rate), ship-gate 1j static + relation-zone metric assertions.
- `ans relation list` + `ans relation backfill-relations` (dry-run default, keyset pagination, `--reprocess` supersedes stale rules_version rows, exit codes 0/1/2).

[0.1.0-rc.0]: https://github.com/anysearch/anysearch-cli/releases/tag/v0.1.0-rc.0

### Added

- relation-arm gain observance (Phase-1): single-run counterfactual ablation for the relation arm — SqliteSessionStore captures arm provenance per searchMemory call; the eval runner drops the relation list and recomputes RRF, producing paired rank deltas for every expectRankOf golden op. Gate statistics: paired BCa 95% CI (seeded mulberry32 bootstrap + jackknife), one-sided sign-flip permutation p, Sakai sample-size lock (cap 80), chi-square upper sigma_d. Decision rule (BCa lo > 0 AND mean >= minGain AND signFlip p < 0.05) fails closed; under-powered / degenerate / missing-baseline downgrade to WARN. Golden relations group expanded 12 -> 78 (30 EN + 8 CN RoR pairs with a 14-memory distractor corpus, 14 EN + 8 CN alias edges, 6 no_edge negatives); baseline recalibrated over 50 seeded runs (sigmaDU=0.102, lockedN=17). New test eval-relation-gain.test.ts.

### Changed

- (Phase-2): `ans relation backfill-relations --apply` now commits one IMMEDIATE transaction per batch (was one whole-run transaction), retries SQLITE_BUSY with exponential backoff (50ms base, 5s cap, <=8 tries, aligned with busy_timeout=5000), fails fast on SQLITE_BUSY_SNAPSHOT, and runs a passive WAL checkpoint after each committed batch. The dry-run path keeps the single rolled-back transaction, so counters remain exact predictions (r87). The "no concurrent MCP traffic during backfill" constraint is relaxed to recommended, not required; CLI help and wording updated. Regression coverage: per-batch exact parity and live-writer contention in relation-edges.test.ts.

> AI生成
