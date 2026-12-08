<!-- Source: cbe923e4:GLOSSARY.md lines 1-38 -->
# GLOSSARY

本仓唯一权威词表，每条一句话说清这东西是什么、实际干什么，代码里的真名写在括号里；实现细节看代码，决策历史看 git log 和 issue。

## 产品与领域

- **垂直领域 agent**:只在一个领域里干活的 agent，站在通用搜索之上做深度研究，自己不做索引（代码里叫 verticalDomain）。
  _Avoid_: Vertical Agent、垂直 Agent

- **当前领域**:当前选中的领域，由一份 TOML 配置决定用哪些信息源、哪些 skill、哪些工具（代码里叫 Active Domain）。
  _Avoid_: 活跃域、激活域

- **信息源**:一个对外的搜索入口，比如 Exa、Tavily 或 anysearch 通道，由领域配置决定开哪几个、各占多少权重（代码里叫 SearchProvider）。
  _Avoid_: Info Source Provider、信息源头供应方、搜索后端、检索后端、搜索源、搜索服务

- **领域检索适配器**:把企业内部数据接进对话的配置项，接不接、接哪种由领域配置决定（代码里叫 RagAdapterPort）。
  _Avoid_: RAG Adapter、领域专属检索适配器

- **宿主插件**:装进各种 agent 宿主的插件，带钩子、长驻 MCP server 和项目索引（代码里叫 `@anysearch-cli/plugin`）。
  _Avoid_: Anysearch Plugin、插件形态

- **技能安装器**:把本地仓库里带 `SKILL.md` 的目录装进 skills 目录，并记下来源方便以后更新（代码里叫 skill-store）。
  _Avoid_: Skill Installer、最小安装器

## 检索与运行时

- **统一装配入口**:启动时把信息源、存储、运行时拼到一起的入口，CLI、MCP、插件三处共用（代码里叫 createEngine）。
  _Avoid_: Composition Root、组合根

- **检索引擎**:把问题发给多个信息源、合并结果、检查证据够不够、按预算停下来的那套流程（代码里叫 RetroaererdEngine）。
  _Avoid_: Retrieval Engine、检索专精引擎

- **一次检索的结果包**:一次检索返回的全部东西，包括结果、来源、状态和够不够用的判断（代码里叫 FusedEnvelope）。
  _Avoid_: Envelope、检索信封

- **多源并发查找**:同时问多个信息源，先回来的先用，不用等最慢的（代码里叫 fanout）。
  _Avoid_: 扇出、并行检索

