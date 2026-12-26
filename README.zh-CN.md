# anysearch-cli

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/hero.zh-CN-dark.svg">
    <img src="./docs/assets/readme/hero.zh-CN.svg" width="100%" alt="anysearch-cli：给 agent 用的搜索、调研和记忆工具，外面有一道真能拦住内容的域名白名单">
  </picture>
</p>

[English](README.md) | **简体中文**

[![npm](https://img.shields.io/npm/v/@anysearch-cli/cli)](https://www.npmjs.com/package/@anysearch-cli/cli)
[![ci](https://github.com/Xxx91n/anysearch-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/Xxx91n/anysearch-cli/actions/workflows/ci.yml)
[![license](https://img.shields.io/github/license/Xxx91n/anysearch-cli)](LICENSE)

面向单一领域的垂直信息 CLI，把搜索、调研、记忆和知识放进同一个 agent：
- 本地 FTS5 召回，按需加一路向量检索
- 用 RRF 把多个信息源的结果合并排序
- 自带能自动索引结果的 MCP server
- 代码里硬执行的域名白名单（配了才拦；信息源自己写的答案不筛，并标成未核验）

## 快速上手

```bash
npm i -g @anysearch-cli/cli
ans doctor                                          # 分层自检：安装 / 能力 / 宿主 / 数据
ans doctor --live                                   # 额外探测每个配了 key 的信息源（不花搜索额度）
ans search "Model Context Protocol"
ANS_DOMAIN=docs ans search "TypeScript tsconfig"    # 只在 docs 领域的白名单内搜索

# 可选：加一路向量检索（不会自动安装）
npm i -g @anysearch-cli/embedding
ans memory backfill-vectors                         # 首次运行把约 130 MB 模型缓存到 ~/.ans/models
```

安装包自带 `ans`、`ans-mcp`、`ans-plugin-server` 和 `ans-hook-*` 命令。给其中任意一个加 `--installation`，就能看到版本、构建提交、安装目录和入口类型。向量缓存位置和离线准备见 [docs/ans-layout.md](docs/ans-layout.md)。

## 环境要求与凭据

- Node.js >= 22.19.0（从源码构建通过 `packageManager` 锁定 pnpm 11.24.0）
- 至少有一个能连上的信息源（`ans recommend` 只读本地领域文件，不需要 key）：
  - `EXA_API_KEY`：Exa（配 key 时支持搜前按域名筛；没配 key 可用免费额度，仅搜后筛）
  - `TAVILY_API_KEY`：Tavily（支持搜前按域名筛；默认可用免费额度）
  - `ANYSEARCH_API_KEY`：anysearch MCP（可选；可用免费额度，只能在搜完后筛）

录一次 key，CLI、MCP 和 GUI 宿主就能共用：

```bash
ans auth set openai            # 隐藏输入，只存一次
ans auth list                  # 看存了哪些信息源以及绑定的端点
ans auth remove openai         # 删掉这一条
ans auth repair                # 留住能读的 key，只丢掉坏掉的记录
```

用户凭据文件以**明文**存在 `~/.ans/credentials.json`，落盘前按系统权限设为仅当前用户可读；显式环境变量（`ANS_LLM_API_KEY` 或各家 `*_API_KEY`）永远优先。目录结构、ACL 检查和文件损坏处理见 [docs/ans-layout.md](docs/ans-layout.md)。

## 领域、拒答与技能

领域是 `<project>/.ans/domains/`（或 `ANS_DOMAINS_DIR`）下的一份 TOML 文件，里面写明启用哪些信息源以及说了算的白名单 `urlAllowlist`。域过滤分两步：支持搜前筛的信息源先筛一遍，检索引擎在合并结果前再做最终把关。如果显式指定的 `ANS_DOMAIN` 找不见、名称非法或配置损坏，`ans` 会直接报错停下，绝不退回全网不过滤。

当过滤后一条结果都不剩，且能说明是域过滤拦空或所有信息源正常返回空结果时，`ans` 会干净地**拒答**，这属于正常结果：

```text
abstain: no results came back for cold domain (pre-filtered 0, post-filtered 0, gate pre)
```

- 退出码：`0` 正常或拒答 · `1` 一般失败，或零结果但不算拒答 · `2` 用法错误 · `3` `chat` 没配可用模型，或 `search` 开了 `--fail-on-abstain` 后拒答 · `4` 升级暂停了新任务（`ans upgrade cancel` 恢复准入） · `5` `doctor --strict` 没失败但有未检查项。
- 自动化脚本应读 `--json`（`outcome` 与 `abstain`）或 MCP 的 `structuredContent.abstain`（`isError` 保持 `false`）。

延伸文档：
- 域过滤细则、严格报错规则与 `ans recommend` 描述写法：[docs/domains.md](docs/domains.md)
- 通过 `[rag] adapter`（`none` / `note` / `fts`）注入内部数据：[docs/rag-adapters.md](docs/rag-adapters.md)
- 垂直领域专线路由（`--vertical-domain`，与 `urlAllowlist` 独立）：[docs/vertical-domains.md](docs/vertical-domains.md)
- 用 `ans skill` 管理 Agent Skills（装了不等于启用，也和宿主接线分开）：[docs/skills.md](docs/skills.md)
- 安全换版本预检（`ans upgrade status` / `wait` / `cancel` / `prune`）：[docs/upgrade.md](docs/upgrade.md)

## MCP 服务器

```bash
ans-mcp                                         # stdio 传输（默认）
ans-mcp --transport http --port 3001            # Streamable HTTP（仅绑 127.0.0.1）
```

提供五个工具：`search_web`、`research_web`、`recall_memory`、`query_knowledge`、`ans_chat`。直接启动 `ans-mcp` 和运行 `ans mcp` 一样，都会先看进程 `ANS_DOMAIN`，再读 `ans domain` 存在 `~/.ans/config.env` 里的持久配置。工具绝不往 stdout 输出。

工具参数、传输方式、协议版本兼容、`ans_chat` 会话句柄以及[上游信息源对照表](docs/mcp-server.md#upstream-provider-transport-matrix)，见 [docs/mcp-server.md](docs/mcp-server.md) 和 [docs/chat-sessions.md](docs/chat-sessions.md)。

## 工作原理

```mermaid
flowchart LR
    U["ans CLI · ans-mcp"] --> Q["多源并发查找"]
    Q --> T["tavily"]
    Q --> E["exa"]
    Q --> A["anysearch"]
    T & E & A --> G{"域过滤<br/>搜前 + 搜后 urlAllowlist"}
    G -->|"留着"| F["RRF 合并 + 来源标记"]
    G -->|"扔掉"| X["名单外的网址"]
    G -->|"一个不剩"| Z["拒答 —— 有理由时才是正常结果"]
    F --> S[("store<br/>FTS5 记忆 + 运行记录")]
```

## 已验证 Agent 宿主

| 宿主 | 版本 | 验过什么 | 状态 |
|------|------|----------|------|
| CodeBuddy Code | 2.151.0 | `mcp.json` 注册 + `.codebuddy/settings.json` hooks | 真跑过 · [专文](docs/codebuddy-integration.md) |
| Claude Code | 2.1.251 | `.mcp.json` 注册 + `.claude/settings.json` hooks + plugin 骨架 | 真跑过 · [专文](docs/claude-integration.md) |
| Codex CLI | 0.142.5 | `config.toml` MCP 注册 + `.codex/hooks.json` hooks | 真跑过 · [专文](docs/codex-integration.md) |
| Antigravity CLI（`agy`） | 1.2.5 | named-hook map `hooks.json`（5 个事件经 argv 传入） | 真跑过（部分范围） · [专文](docs/antigravity-integration.md) |
| Antigravity IDE | 2.12.2 | `.antigravity/rules/anysearch.mdc` 兜底 | IDE 不执行 hooks（已复现） · [专文](docs/antigravity-integration.md) |
| DeepSeek Harness（`dsh`） | 0.2.2-rc.1 | 原生注册（`ctx.tools`）+ `dsh-plugin` Cordis bundle | 真跑过（网页对话 + 热重载） · [专文](docs/deepseek-harness-integration.md) |

“已验证”是指在真实宿主里端到端跑过并抓到完整 `stream-json` 对话记录。WindSurf 和 Kiro 是指令型宿主（`ans host connect` 只写一份只读 `SKILL.md`，不接 MCP 也不装钩子），目前还没真机验过。

## 已知限制

- **`anysearch` 不能在搜前按域名筛**：它的 MCP `domain` 参数是垂直路由枚举，域名白名单只能在搜完后筛。适配器已接 `search` 和 `extract`（供内部 `fetch` 读页使用），`get_sub_domains`、`batch_search` 和 `score` 未接入。
- **`query_knowledge` 默认返回空结果**：所有内置领域默认都是 `rag.adapter = "none"`。开启 `fts` 后读的是整个 store 共用的调研资料库，而不是单次会话。
- **MCP 协议协商**：`2026-07-28` 客户端会协商降级到 `2025-11-25`；无状态 HTTP 下单次请求没有独立客户端身份时记为 `mcp_unknown`。
- **macOS 强行退出时可能触发 `libc++abi` 中止**：若进程里还有原生对象活着时强行 `process.exit()`，仍可能中止；自动化脚本应读 `--json` 或 `structuredContent.abstain`，不要只看退出码。

完整限制与背景记录见 [docs/limitations.md](docs/limitations.md)。

## 为什么这么设计

- **代码里硬卡垂直领域**：`urlAllowlist` 由检索引擎强制执行，不靠提示词盼着模型听话。
- **没结果就直说**：域过滤筛空时直接拒答，不编答案。
- **出故障就跳过**：钩子、信息源或可选组件出问题时直接跳过，不把宿主 agent 拖死。

## 文档索引与贡献

- 版本与更新：[Releases](https://github.com/Xxx91n/anysearch-cli/releases) · [CHANGELOG.md](CHANGELOG.md)
- 用户文档：[领域与过滤](docs/domains.md) · [技能管理](docs/skills.md) · [升级预检](docs/upgrade.md) · [目录与凭据](docs/ans-layout.md) · [对话会话](docs/chat-sessions.md) · [MCP 参考](docs/mcp-server.md) · [领域检索适配器](docs/rag-adapters.md) · [垂直领域专线](docs/vertical-domains.md) · [已知限制](docs/limitations.md)
- 仓库约定：[GLOSSARY.md](GLOSSARY.md) · [AGENTS.md](AGENTS.md) · `docs/agents/`
- 包目录：`packages/kernel` · `packages/store` · `packages/retriever` · `packages/embedding` · `apps/cli` · `apps/mcp` · `apps/plugin` · `apps/dsh-plugin`

从源码构建与运行：

```bash
git clone https://github.com/Xxx91n/anysearch-cli && cd anysearch-cli
pnpm install --ignore-scripts --node-linker=hoisted   # better-sqlite3 用预编译，免 node-gyp
pnpm build
node apps/cli/dist/index.js doctor
ANS_DOMAIN=docs node apps/cli/dist/index.js search "pnpm workspace"

# 源码模式开发 MCP（改完 MCP 或钩子源码后要先重新构建）
pnpm -C apps/cli build && pnpm -C apps/cli dev mcp --help
```

单包测试跑 `node --import tsx --test`，发布前全量冒烟检查跑 `node scripts/ship-gate.mjs`。
