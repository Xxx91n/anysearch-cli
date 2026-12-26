# 宿主接线决策调研（#1056）

> 用户确认（2026-12-26）：按本文件建议执行。

- 票：https://github.com/Xxx91n/anysearch-cli/issues/1056（`wayfinder:grilling`）
- 地图：#1044 多 Agent / 多窗口下 anysearch MCP 进程与内存优化
- 基线：`main` @ `f32eeedd`（2026-12-26）
- 调研日期：2026-12-26（Asia/Singapore）
- 方式：4 个只读子代理（宿主接线代码与 git 历史 / MCP HTTP 与 Capy 约束 / 既有调研与文档 / 本机配置实况）+ `atomcode-research` 串行联网调研（10 次搜索、7 篇原文核验、14 条来源）+ 主线程核对
- 只读说明：调研阶段未改仓库文件、未 commit/push、未建 PR、未改宿主配置、未杀进程；本机 token/密钥全部打码；用户确认后把本文件提交到 `research/mcp-host-wiring-decisions` 分支并推送到 origin，未建 PR

---

## 0. 一句话结论

**v1 不给 `ans host connect` 加 HTTP 候选，Claude Code / Codex CLI / CodeBuddy / Antigravity 全部保留 stdio；Capy 走「1 个共享 daemon（按 domain 分）+ 每 jam 一个薄 stdio 桥」，先落 #1054 Phase 1 去包装壳；dsh 传输不变但要补发现文件、token 只读和失败重连；Antigravity 的 1mcp 上游路径本轮不管，只写文档提示。**

| # | 子问题 | 建议拍板 |
|---|---|---|
| 1 | Capy 怎么落地 | v1：1 共享 daemon + 每 jam 薄 stdio 桥；先落 Phase 1（`ans mcp` 直路由到 `ans-mcp`，Capy 现有 `ans.cmd mcp` 不改配置就从 2 node 变 1 node）；Phase 2 文档引导把 Capy Command 改成桥入口；不要求公网 HTTPS；不依赖「Also listens on」共享 child（只做受控实测） |
| 2 | `ans host connect` 加不加 HTTP 模式/候选 | v1 不加；四个 wired 宿主全部保留 stdio 兼容，默认继续 `ans-mcp`；HTTP 直连作为后续显式 opt-in 另开票 |
| 3 | dsh 是否只需共享 `ans-mcp --transport http` | 传输上是的，但还要补：按 active domain 读发现文件、`ANS_MCP_KEY > readServerToken()`、传输失败重读/重握手（不重放）、可选 ensure；否则空闲退出/端口回落/多 domain 会让 dsh 静默空结果 |
| 4 | Antigravity 走 1mcp 指向上游 AnySearch 要不要管 | 本轮不管、不自动改 1mcp/Antigravity 配置；文档说明它绕过本地域过滤/项目索引/recall 回退；`ans host connect antigravity` 继续只写 hooks |
| 5 | 哪些宿主不在本次范围 | 见第 1.5 节清单 |

---

## 1. 对 #1056 五个子问题的明确建议

### 1.1 Capy 怎么落地

**建议：v1 走「1 个共享 daemon + 每 jam 一个薄 stdio 桥」；先落 #1054 Phase 1；不要求公网 HTTPS；不依赖「Also listens on」共享 child。**

- **Phase 1（零配置收益）**：在 `apps/cli/bin/run.cjs` 把 `ans mcp` 直接路由到 `ans-mcp` target（同进程、参数去掉 `mcp`、保留 `--version/--installation/--help` 语义）。Capy 现有 `ans.cmd mcp` 不用改服务端配置，每 jam 从 2 个 node 变 1 个 node，每连接省约 52 MB private / 87 MB WS / 94 MB RSS + 1 个 SQLite 连接；本机 88 jam 约省 4.6 GB private。当前 main 上 `ans mcp` 仍是 `spawn` 包装壳，Phase 1 尚未落地。
- **Phase 2（共享）**：Capy 保持 STDIO placement，Command 从 `ans.cmd mcp` 改成薄桥入口（等 #1054 Phase 2 / #1058 定名：`ans-mcp --bridge` 或独立 bin；文档引导，不在本仓自动改）。桥不加载 engine/SQLite/PI，读发现文件 + token，按需 ensure daemon，从 cwd 解析项目根并带 `x-ans-project`。Capy 设置页只需改一次 Command（Working directory 可保持默认线程 cwd）。
- **不要求公网 HTTPS / Tailscale**：Capy UI 只接受非 loopback HTTPS Streamable HTTP；走公网需要隧道/反代/TLS、Capy 不展开 `$VAR`（Bearer 要字面值）、按项目静态 `x-ans-project`、暴露面/运维成本高。只作为未来远程/多设备访问的可选项。
- **不依赖「Also listens on」共享 child**：
  - 「Also listens on」是 STDIO 表单里的可选 loopback URL，意思是「我启动的这个命令同时在该 URL 上提供 MCP，请用 HTTP 跟它说话」；Capy 仍会启动命令，不是「连接已有 daemon」的开关。
  - 共享 child 条件严格：`command` + 固定端口 URL（不能 `{port}`）+ 显式固定 `cwd` + 相同 `launchDigest/bundleDigest/resolvedDigest/url`；command placement 固定 `auth: "none"`、不提交 headers，带 Bearer 的 daemon 不能直接当 Capy child。
  - Windows 上 `listenerOwnedBy` 返回 undefined、`reclaimListener` 仅 Linux，端口所有权弱；`pipedSpawn` 无 `detached`，Windows 用 `taskkill /T /F`；`mcp_call` 不自动重拉。
  - 只按 #1055 的最小步骤做受控实测（两个 jam、固定端口 `http://127.0.0.1:3011/mcp`、显式固定 cwd、探针记录请求/进程数/headers）；通过后再评估 1 共享 bridge/daemon child；不通过就保持每 jam 桥。
- **daemon 跨 Capy 退出存活不列 v1 硬需求**：按「可能随 Capy 退出被杀」设计，桥下次调用重拉。
- **文档**：新增 `docs/capy-integration.md`（或 `docs/mcp-server.md` 的 Capy 段），写清 Capy 配置在服务端设置页、Command/Arguments/Working directory、Also listens on、token/headers 限制、共享 child 实测结论；不新增 `ans host connect capy`。

**Capy 落地选项对比（本机 88 jam 估算）**

| 方案 | 进程与内存 | 安全 | 配置摩擦 | 可行性 | 建议 |
|---|---|---|---|---|---|
| A 现状 `ans.cmd mcp`（每 jam 2 node） | 88 cmd + 88 ans.cjs + 88 ans-mcp.cjs = 264 进程（176 node）；private ~10.3 GB、WS ~2.7 GB | stdio 进程边界，无网络监听 | 零 | 现在可用 | 基线；Phase 1 后自动 1 node |
| B 手动改 Command 为 `ans-mcp` | 88 cmd + 88 ans-mcp.cjs = 176 进程（88 node）；每连接省 ~52 MB private | 同 A | 需改 Capy 服务端设置页 | 高 | 过渡方案；Phase 1 落地后收益变小 |
| C 薄 stdio 桥 + 1 共享 daemon | 1 daemon ~65 MB + 88 桥 × ~25–35 MB ≈ 2.3–3.2 GB private；省 ~70–78% | daemon 只绑 127.0.0.1 + 安装 token + Host/Origin + 1 MiB body；桥本地 stdio | 需改 Capy Command 为桥入口 | 高 | **v1 推荐** |
| D 「Also listens on」共享 child | 若共享成立：1 child + 1 daemon；不成立：每 jam 1 child | command placement 无 headers/auth；Windows 端口所有权弱 | 需填 Command + URL + 显式 cwd | 中低（依赖未验证共享） | v1 不用；只做受控实测 |
| E 公网 HTTPS Streamable HTTP | 1 daemon + 隧道/反代 | TLS + Bearer + Host/Origin；暴露面大 | 高（隧道/证书/字面 token/静态项目头） | 中 | 不作为 v1 主路线 |
| F 合并进 `ans-plugin-server` | 1 进程，但常驻内存增加 engine/工具/SQLite | 可复用插件服务安全设施 | 需改插件服务边界 | 低（#177/#348/#1055 已否决） | 不做 |
| G dsh 原生 HTTP | 无每 jam 进程 | 同 daemon | dsh 需读发现 + token | 高 | 顺带补发现/重连 |

### 1.2 `ans host connect` 要不要加 HTTP 模式 / 候选？哪些宿主保留 stdio 兼容？

**建议：v1 不加默认 HTTP 候选；Claude Code、Codex CLI、CodeBuddy、Antigravity 全部保留 stdio 兼容，默认继续 `ans-mcp`；HTTP 直连作为后续显式 opt-in 另开票。**

为什么现在不能直接加：

1. **归属会坏**：`apps/cli/src/host-wiring/ownership.ts` 只认 `command` / `hooks[]`，不扫 `headers`/`meta`/`args`/`env`；`{ url: ... }` 会判成 `none`，第二次 connect 当 foreign 冲突、remove 不删，幂等和移除都失效。测试 `ownership.test.ts` 钉死 URL-only → `none`。
2. **验证会假**：`apps/cli/src/host-wiring/verify/mcp.ts` 的 `probeMcp` 只起 stdio `ans-mcp`（无参数）做 `initialize → notifications/initialized → tools/list`，不验证 HTTP；`--verify=deep` 测的还是 stdio。
3. **注册表没有 transport 字段**：`HostDef`/`HostFileDef`/`UnitDef` 没有 transport；`ans host` 没有 `--transport`/`--http`；同一宿主同时保留 stdio 和 HTTP 两个 MCP unit 时 `unit.id` 会撞（`hostRegistryProblem` 要求行内唯一，journal 的 `units` 键只有 `unit.id`）。
4. **项目级配置不齐**：Claude 有项目 `.mcp.json`；CodeBuddy 写的是旧名 `mcp.json`（官方推荐 `.mcp.json`）；Codex 只写用户 `$CODEX_HOME/config.toml`，HTTP 直连要新增项目 `.codex/config.toml` 并提示 trust；Antigravity 目前没有 MCP 单元，要新增工作区 `.agents/mcp_config.json` 或全局配置。
5. **静态 URL/header 与共享 daemon 设计冲突**：共享 daemon 按 domain 分文件发现、默认端口被占可能回落临时端口；静态 HTTP 宿主配置无法跟随发现文件。静态 `x-ans-project` 只服务 `recall_memory`，项目移动会过期，也不解决项目 `[llm]`/项目 `.ans/domains`。
6. **测试面大**：`ownership.test.ts`、`host-wiring.test.ts`、`host-registry.test.ts`、`host-manifest.test.ts`、`verify.test.ts`、`host-wiring-verify.test.ts`、`host-templates.test.ts`、`config-drift.test.ts`、`claude-contract.test.ts` 都钉死了当前形状。

如果以后做 opt-in HTTP（另开票）：

- 加 `--transport http` 或 `--http` 显式开关，不改默认候选。
- `host-catalog.ts` 加 HTTP 候选：Claude/CodeBuddy JSON `type:"http"` + `url` + `headers`；Codex TOML `url` + `bearer_token_env_var` / `http_headers`；Antigravity `serverUrl` + `headers`。
- 扩展 `classifyOwnership` 识别 HTTP 条目（URL + headers 或明确标记），避免误删别人的 HTTP 条目。
- 加 HTTP 探针（或至少配置层验证），不要拿 stdio `ans-mcp` 冒充 HTTP 验证。
- 补项目级单元与 trust/批准提示；同步测试与文档。
- 优先顺序：Claude Code（项目 `.mcp.json` 最顺）→ CodeBuddy（顺手迁 `.mcp.json`）→ Codex（项目 `.codex/config.toml` + trust）→ Antigravity（目前无 MCP 单元 + 本机 1mcp）。

**保留 stdio 兼容的宿主**：Claude Code、Codex CLI、CodeBuddy、Antigravity 全部保留 stdio 默认；Capy 继续 stdio（Phase 2 走桥）；dsh 保持原生 HTTP；WindSurf/Kiro 是 instruction-only，不涉及 MCP。Phase 2 桥落地后，可把 stdio 候选从 `ans-mcp` 切到桥入口（这是 stdio 内部的升级，不是 HTTP 直连），需与 #1054 Phase 2 / #1058 `--bridge` 一起定。

### 1.3 dsh 是否只需要共享 `ans-mcp --transport http`？

**建议：传输上是的，但还需要发现、鉴权、重连/ensure；不是「只启动一个 daemon 就完事」。**

- dsh 已经原生 HTTP：`ctx.tools.register` 注册五个 `ans_*` 工具，`execute` 发 `POST {ANS_MCP_URL || http://127.0.0.1:3001}/mcp`，自动带 `x-ans-project`（百分比编码），不需要新传输或 `ans host connect dsh`。
- 需要补的：
  1. **发现**：`ANS_MCP_URL > ~/.ans/mcp/<active-domain>.json（pid 活）> 默认 http://127.0.0.1:3001`；否则多 domain / 端口回落会连错或连旧。
  2. **鉴权**：`ANS_MCP_KEY > readServerToken()`（只读，不要用会创建 token 的 `resolveServerToken()`）；daemon 的 token 优先级 `ANS_MCP_KEY > ANS_SERVER_TOKEN > ~/.ans/server-token`；`ANS_MCP_KEY` 设置时严格只认 key。
  3. **失败重连**：`callAnsTool` 传输失败目前重试一次后返回 `{ content: [] }`（fail-open 空结果），不重拉；daemon 空闲退出后下一次调用会静默空结果。改为重读发现 + 重握手；不自动重放请求（`ans_chat` 不重放，避免重复计费/写会话）；可选 ensure（spawn detached daemon）或明确报错而不是静默空结果。
  4. **文档/注释**：`apps/dsh-plugin/src/index.ts` 和 `docs/deepseek-harness-integration.md` 还写 `ans mcp --transport http`，统一为 `ans-mcp --transport http`；`apps/dsh-plugin/AGENTS.md` 的 `tools/result` 描述已过时（#307 后不用），顺手修。
- 不需要改的：`x-ans-project` 发送逻辑、五个原生工具注册、`tools/post-execute` 索引写、hooks 面。
- hooks 仍走 `ans-plugin-server` 33333（`/policy` `/recall` `/index`）；共享 daemon 不替代插件服务；插件服务保持操作者手动启动（#348/#1055）。
- **与空闲退出的关系**：dsh 改造完成前，独立 HTTP daemon 的空闲退出保持默认 0（#1055 Phase 2a），避免 dsh 静默空结果；dsh 读发现 + 重连验证后再进入 Phase 2c 全局 30 分钟。

### 1.4 本机 Antigravity 走 1mcp 代理指向 `https://api.anysearch.com/mcp`，要不要管？

**建议：本轮不管；不自动改 1mcp/Antigravity 配置，只写文档提示。**

- 1mcp 是第三方工具，地图 #1044 明确不管第三方 MCP；#1054 也明确不管 1mcp 网关。1mcp 的 `anysearch` 条目指向上游 `https://api.anysearch.com/mcp`，不是本地 `ans-mcp`；它绕过本地域过滤、项目索引、`recall_memory` 回退。
- `ans host connect antigravity` 目前只写用户级 `~/.gemini/antigravity-cli/hooks.json`，不写 MCP；保持现状。
- 文档在 `docs/antigravity-integration.md` §4 补一段：本机/常见 1mcp 代理路径会绕过本地过滤；要本地 `ans-mcp` 的用户可手动在工作区 `.agents/mcp_config.json` 配 `ans-mcp` stdio 或 `agy mcp add`，或自行改 1mcp 的 anysearch 条目（影响其他宿主/工具，需自担）。
- 本机两份 Antigravity 配置不一致：`~/.gemini/config/mcp_config.json` 定义 `mcpServers.1mcp = { command: C:\tools\1mcp\1mcp-win32-x64.exe, args: ["proxy"] }`；`~/.gemini/antigravity/mcp_config.json` 只有 context-mode。需用户在宿主里确认 IDE 与 CLI 各自读哪份，不是仓库 bug。
- 注意 `agy -p` 遇到配置了但挂起的 MCP server 会卡住；改 Antigravity MCP 配置有风险，保持手动、文档说明。

### 1.5 哪些宿主不在本次范围

明确不在 #1056 本轮范围：

- **Capy 服务端配置写入**：配置在 Capy 设置页，不在本仓；不新增 `ans host connect capy`。
- **dsh 原生插件配置写入**：dsh 不在 `HOSTS`；不新增 `ans host connect dsh`。
- **Antigravity 1mcp 代理 / 上游 `https://api.anysearch.com/mcp`**：不自动改，只文档提示。
- **WindSurf / Kiro**：instruction-only，只写 `SKILL.md`，没有 MCP/钩子。
- **Cursor / Qoder**：不在 `HOSTS`。
- **Claude/Codex/CodeBuddy/Antigravity 的默认 HTTP 直连**：v1 不做默认；以后作为显式 opt-in 另开票。
- **Capy 公网 HTTPS / Tailscale 强制要求**：不作为 v1 默认；可选。
- **把 MCP 合并进 `ans-plugin-server`**：#1055 已否决；插件服务保持手动启动。
- **多 principal 隔离、开机自启/系统服务/计划任务、`ans upgrade` 自动重启/强杀/热换、进程表自动清理/强杀、watchdog、`ans mcp stop`**：#1054/#1055 已明确不做。
- **信息源 SDK（tavily/exa）/ pi-ai / 延迟建 engine/开 SQLite 的懒加载**：#1058 已定不做。
- **钩子进程开销、宿主原生进程池/懒启动**：地图 #1044 Not yet specified，v1 不跟。
- **Antigravity IDE hooks**：IDE 2.12.2 不跑 hooks，只有 rules fallback。
- **Codex 项目级 `.codex/config.toml` MCP 单元**：当前 host-wiring 不写；以后做 HTTP opt-in 再加。

---

## 2. 证据：宿主接线代码与 git 历史

### 2.1 宿主接线矩阵

| 宿主 | 配置文件（级别） | 当前传输 | 命令 | 项目身份 | 是否支持 HTTP+headers | 建议 |
|---|---|---|---|---|---|---|
| Capy | Capy 服务端 Settings → MCP & plugins（不在本仓；桌面端 `mcp_sync` 下发） | STDIO | 本机 `ans.cmd mcp` → `ans.cjs mcp` → `ans-mcp.cjs` | STDIO 用线程 cwd；HTTP 可配静态 header，但 UI 限制 | UI 只接受非 loopback HTTPS Streamable HTTP；loopback HTTP 只能作 STDIO 的「Also listens on」；command placement 无 headers | Phase 1 不改配置；Phase 2 每 jam 薄 stdio 桥；不要求公网 HTTPS |
| Claude Code | 项目 `.mcp.json` + 项目 `.claude/settings.json` | STDIO | `ans-mcp` | STDIO cwd；HTTP 直连用项目 `.mcp.json` 静态 `x-ans-project` | 支持（`type:"http"`、`url`、`headers`、`${VAR}` 展开） | 保留 stdio 默认；HTTP 后续 opt-in |
| Codex CLI | 用户 `$CODEX_HOME/config.toml`（fallback `~/.codex/config.toml`）；不写项目 `.codex/config.toml` | STDIO | `ans-mcp` | STDIO cwd；HTTP 直连需项目 `.codex/config.toml` 静态 `x-ans-project`（需 trust） | 支持 `url` / `http_headers` / `env_http_headers` / `bearer_token_env_var` | 保留 stdio；HTTP 后续 opt-in |
| CodeBuddy | 项目 `mcp.json` + 项目 `.codebuddy/settings.json` | STDIO | `ans-mcp` | STDIO cwd；HTTP 直连项目配置静态 `x-ans-project` | 支持 `type:"http"` / `url` / `headers` | 保留 stdio；注意仓库写旧名 `mcp.json` |
| Antigravity | 用户 `~/.gemini/antigravity-cli/hooks.json`（仅 hooks）；MCP 不在 `HOSTS`；本机 1mcp 全局配置 | hooks 无 MCP；本机 1mcp → 上游 HTTPS | hooks `ans-hook-antigravity`；MCP 文档 `ans-mcp` | STDIO cwd；HTTP 工作区 `.agents/mcp_config.json` 静态 `x-ans-project` | 支持 `serverUrl` / `url` / `headers` | 保留 hooks 现状；MCP/1mcp 不在本轮 |
| dsh | dsh profile bundle（`cordis.patch.yml` 只插 `anysearch-dsh-plugin`） | 原生工具 + HTTP MCP | `ctx.tools.register` 五个 `ans_*`；`POST {ANS_MCP_URL||http://127.0.0.1:3001}/mcp` | 自动 `x-ans-project` | 已原生 HTTP；Bearer `ANS_MCP_KEY || resolveServerToken().token` | 不需要新传输；补发现/鉴权/重连 |
| WindSurf / Kiro | 用户 `~/.windsurf/skills/ans/SKILL.md` / `~/.kiro/skills/ans/SKILL.md` | instruction-only | 只教 `ans` CLI | 不适用 | 不适用 | 不在 #1056 范围 |

### 2.2 关键代码事实

- `apps/plugin/src/host-catalog.ts`：`MCP_SERVER_CANDIDATE = { command: "ans-mcp", args: [], env: {} }`（空 env 故意，密钥不落文件）；`CODEX_MCP_CANDIDATE = { command: "ans-mcp", startup_timeout_sec: 60 }`；`WIRED_HOSTS = ["claude","codex","codebuddy","antigravity"]`；无 HTTP/url/headers 候选。
- `apps/cli/src/host-wiring/hosts.ts`：`HOSTS` 只有 `claude`、`codebuddy`、`codex`、`antigravity`、`windsurf`、`kiro`；Claude 项目 `.mcp.json`、CodeBuddy 项目 `mcp.json`、Codex 用户 `config.toml`、Antigravity 只写 hooks；Capy/dsh 不在。
- `apps/cli/src/commands/host.ts`：只有 `list/status/preview/connect/repair/remove`；选项只有 `--project`、`--dry-run`、`--json`、`--live`、`--verify`，没有 `--transport`/`--http`。
- `apps/cli/src/host-wiring/ownership.ts`：只认 `command`/`hooks[]`，不扫 `headers`/`meta`/`args`/`env`；`{ url: ... }` → `none`。
- `apps/cli/src/host-wiring/verify/mcp.ts`：`probeMcp` 只起 stdio `bin/ans-mcp.cjs`（无参数），走 `initialize → notifications/initialized → tools/list`，不验证 HTTP。
- `apps/cli/src/commands/mcp.ts`：`runMcp` spawn `bin/ans-mcp.cjs`，`stdio: "inherit"`，转发 SIGINT/SIGTERM；`apps/cli/bin/run.cjs` 没有 `ans mcp` 特殊路由。
- `apps/mcp/src/index.ts`：`--transport stdio|http`（默认 stdio）、`--port`（默认 3001）；HTTP 分支 `app.listen(port, "127.0.0.1")`，没有保存 `http.Server`、没有 `server.on("error")`。
- `apps/mcp/src/http.ts`：`POST /mcp` 每请求新建 `McpServer` + 无状态 `NodeStreamableHTTPServerTransport`；共享启动 engine + 进程级 tool state；`x-ans-project` 只影响 `recall_memory`；可选 `ANS_MCP_KEY`（普通字符串比较）；`GET /health` 返回 `{status, server, version}`；没有 Host/Origin、CORS、1 MiB body cap、常量时间鉴权、优雅排空、空闲退出、发现文件、端口回落、单例锁。
- `apps/dsh-plugin/src/index.ts`：`mcpBaseUrl()` = `ANS_MCP_URL || 'http://127.0.0.1:3001'`；`mcpBearer()` = `ANS_MCP_KEY || resolveServerToken().token`；`callAnsTool` 传输失败重试一次后返回 `{ content: [] }`；不读发现文件、不重拉。
- `apps/plugin/src/server/index.ts`：插件服务 127.0.0.1:33333，安装 token、`server.json`、`/health` `/policy` `/recall` `/index` `/purge`、Host/Origin 403-before-401、CORS loopback、`timingSafeEqual`、1 MiB body cap、项目解析、post-work、优雅排空、端口回落；没有 `/mcp`、没有 engine/工具注册；#177 明确它不是 engine 组合入口。

### 2.3 git 历史与既有决策

| 日期 | commit | issue/PR | 决策/改动 |
|---|---|---|---|
| 2026-08-19 | `890e1199` / `5261663e` | ADR-0008 | D4：MCP 双传输（stdio + stateless Streamable HTTP）；D6：`ans mcp` 子命令转发到 `apps/mcp` 入口 |
| 2026-09-29 | `c2758e7d` / `d6adf8c5` | R90 T3/T4 | dsh 原生注册五个 `ans_*` 工具；stdio `mcp-anysearch` 桥退役 |
| 2026-11-04 | `e22bb5bd` | #112 / #150 | HTTP engine 按进程复用：启动时建一份 engine，每请求新 `McpServer`/transport；接受「一进程一 domain、晚到 domain 需重启」 |
| 2026-11-07 | `0ff43706` | #210 / #224 | `ans_chat` LLM session cache 跨 stateless HTTP 共享；进程级 tool state |
| 2026-11-17 | `b47d7692` | #298 / #313 | 一次安装带齐 CLI/MCP/钩子；新增 `ans-mcp` bin shim；`ans mcp` 改为 spawn `bin/ans-mcp.cjs` |
| 2026-11-18 | `e5396e2b` | #308 / #331 | `ans host` 初版：4 个 wired 宿主、stdio `ans-mcp` 候选、JSONC/TOML 保留式编辑、journal/备份/repair/remove |
| 2026-11-18 | `d2508e3a` | #305 | 项目索引/URL 策略跟明确项目走；安装级 token/地址发现；HTTP 无每请求 workspace 时不发项目 |
| 2026-11-19 | `17af82e9` | #307 / #337 | 后置索引/审计进任务收尾；dsh 索引写从 `tools/result` 挪到 awaited `tools/post-execute` |
| 2026-11-20 | `deba698b` | #311 / #342 | 换版本核对、旧安装迁移；MCP 进程记录 `entry: "mcp"` + build id |
| 2026-11-20/21 | issue #348 | #348 | 插件服务生命周期四问全不做；常驻插件服务由操作者手动启动；CLOSED/wontfix |
| 2026-12-01 | `96662c75` | #728 / #741 | dsh 工作区走 `x-ans-project` 请求头；头缺失/相对/非项目根/歧义/解码失败都当没有 workspace，不回退 server cwd |
| 2026-12-03 | `f55ef9b3` | #806 / #837 | 归属三态：只认 command；URL-only → `none`；foreign/mixed；测试钉死 |
| 2026-12-03 | `5e612049` | #807 / #840 | 装完验证加进程层和会话层；进程层只起 stdio `ans-mcp` |
| 2026-12-04 | `9fe657fd` | #811 / #854 | Codex 用户级根认 `CODEX_HOME`；绝对路径校验 |
| 2026-12-05 | `a7407016` | #796 / #916 | Claude 项目级 MCP `mcp.json` → `.mcp.json` |
| 2026-12-10 | `4a96137b` | #969 / #989 | 宿主协议数据收进 `host-catalog.ts`；四份模板由生成器产出；drift 测试 |
| 2026-12-10 | `8542eefc` | #976 / #985 | 退出时先写结束记录再排空 SQLite；补 stdio 子进程验收 |
| 2026-12-26 | #1054 / #1055 / #1058 | 决策票 | Phase 1 去 `ans mcp` 包装壳；Phase 2 共享 `ans-mcp --transport http` daemon + 薄 stdio 桥；按 domain 分 daemon；Capy 走桥；dsh 读发现；插件服务保持手动；懒加载只做入口拆分 + HTTP-only 依赖 |

**为什么没有 HTTP 候选**：没有一条 Design 注释或 commit 明确写「只写 stdio」。这是 #308 初始实现时的默认（当时宿主专文和模板都只给 stdio `ans-mcp`），#969 把协议数据搬进 `host-catalog.ts` 时原样保留。真正把 HTTP 挡在门外的是结构：`ownership.ts` 只认 `command`/`hooks`、`verify/mcp.ts` 只探 stdio、`host-catalog.ts` 只有两个 stdio 候选、`HostDef`/`HostFileDef`/`UnitDef` 没有 transport 字段、`ans host` 没有 `--transport`/`--http`。

---

## 3. 证据：MCP HTTP / 共享 daemon / 插件服务 / Capy 约束

### 3.1 `ans-mcp --transport http` 现状与缺口

已实现：
- `POST /mcp` 无状态 Streamable HTTP；每请求新建 `McpServer` + transport；启动时共享一个 engine；进程级 `McpToolState`；每请求取消（响应流关闭）；`x-ans-project`；`ANS_MCP_KEY` 可选 Bearer；`127.0.0.1` 绑定；`/health`；每调用 task 行；进程记录 `entry: "mcp"`；退出排空 SQLite（#976/#985）；协议 legacy `initialize` 回退（Capy 能连上）。

缺口（做共享本地 daemon 还缺）：
- 安装 token 发现（不读 `~/.ans/server-token`，无 `ANS_MCP_KEY > ANS_SERVER_TOKEN > ~/.ans/server-token` 优先级）；`timingSafeEqual`；`/health` 鉴权/最小响应/buildId/pid/domain。
- 地址发布/发现文件（`~/.ans/mcp/<domain>.json`）、单例锁、端口回落、`server.on("error")`。
- Host/Origin loopback 403-before-401、CORS 只反射 loopback、`OPTIONS`、1 MiB body cap + JSON 413/400、500 脱敏。
- 优雅排空在途 `/mcp` handler（`server.close()` + `closeIdleConnections`）、空闲退出（`ANS_MCP_IDLE_MS` 三阶段）、活动计数（在途 handler + 未结束 task + tracked 后台写入）。
- 按 domain 分 daemon、中性 cwd `~/.ans/mcp-neutral`、`~/.ans/domains` 进全局链、修 `resolveLlmConfig` 在 `cwd == home` 重复读。
- 文档矛盾：`docs/mcp-server.md` 说 `ans mcp` 和直接 `ans-mcp` 都能看到「including one made after the server started」的 domain 选择，但 engine 启动时固定 domain。

### 3.2 插件服务可复用与不合并原因

可复用模式：安装 token（`resolveServerToken`/`readServerToken`）、地址发布/发现（`writeServerRegistry`/`readServerRegistry`/`clearServerRegistry`）、Host/Origin 403-before-401、CORS loopback、`timingSafeEqual`、1 MiB body cap + 413/400、项目解析、优雅排空、post-work 记账、进程记录 + build id、端口回落。

不合并原因：
1. #177 架构边界：插件服务明确「intentionally NOT an engine composition entry point」。
2. #348 生命周期契约：CLOSED/wontfix，四问全不做（无 start/stop、无心跳、无 `last_seen`、无 `POST /shutdown`）；常驻插件服务由操作者启动，产品只负责发布/发现/记账。
3. #1055 决策：单独 `ans-mcp --transport http` daemon + 薄 stdio 桥；插件服务保持手动；`recall_memory` 回退继续走 `/recall`；daemon 不直读 `project-index.db`，不顺手拉起插件服务。

### 3.3 Capy 约束（0.14.0 代码级 + 本机实况）

- 配置入口：Capy 服务端 Settings → MCP & plugins；桌面端 `mcp_sync` 按 `orgId + jamId + serverKey` 下发；每个 jam/线程各起一份 stdio 进程。
- 本机实际：`serverKey=anysearch`、`command=ans`、`args=["mcp"]`、`transport=stdio`、`url=null`、`env={}`、`requestHeaders={}`、`credentialHeaders={}`、`auth=none`、`placement=machine`、`owner.kind=user`、`projectId=null`；进程链 `Capy.exe → cmd.exe → ans.cjs mcp → ans-mcp.cjs`。
- 本机当前 88 对（264 进程、176 node、private ~10.3 GB、WS ~2.7 GB）；基线随 jam 数增长（27 → 65 → 88）。
- UI 校验：Streamable HTTP 要求 `https://`；loopback `http://` 提示「A loopback server is launched by a command: pick STDIO and put this url under Also listens on」；「Also listens on」字段描述「Optional: a loopback url the launched process serves MCP on, instead of stdio」；提交 command placement 且填了 launchUrl → `transport: "http"`、`url`、`command`、`args`、`cwd`、`env`、`auth: "none"`、不提交 headers。
- 共享 child 条件：`command` + 固定端口 URL（不能 `{port}`）+ 显式固定 `cwd` + 相同 `launchDigest/bundleDigest/resolvedDigest/最终 url`；`command+url` 时 Capy 走 HTTP POST，不走 stdio；纯 stdio `ans mcp` 会因 “did not listen” 失败。
- Windows：`pipedSpawn` 无 `detached`；`taskkill /T /F`；`listenerOwnedBy` win32 返回 undefined；`reclaimListener` 仅 Linux；`mcp_call` 不自动重拉；30 分钟清理只在 `mcp_call`/`mcp_sync` 触发，不是定时器。
- Windows Job 实测：`KILL_ON_JOB_CLOSE` 下 detached 子进程在 Job 关闭后死亡；Capy 与 `ans-mcp` 都在 Job 内；设计按「可能随 Capy 退出被杀」处理。
- Capy 不展开 `$VAR`；`mcp_call` 支持调用方传 headers，`mcp_sync` server 配置支持 headers，但本地 bundle 没有 `x-ans-project`，桌面端不会自动带项目头。
- Capy 协议：先 `server/discover`（现代 `2026-07-28`），失败后 legacy `initialize`（`2025-06-18`）；`ans-mcp` 对 `server/discover` 返回 `-32601`，legacy 回退能连上。

### 3.4 本机实况（打码）

- `~/.ans/server.json`：`{"url":"http://127.0.0.1:33333","pid":8436,"startedAt":"2026-12-07T13:13:58.661Z"}`；pid 8436 现在是 `context-mode/server.mjs`（PID 复用），`ans-plugin-server` 0 个进程，33333 未监听。
- `ans-mcp --transport http` 0 个进程，3001 未监听；dsh 原生插件默认打 3001，当前会 fail-open。
- 1mcp：PID 6868，监听 `127.0.0.1:3050/mcp`；`%APPDATA%/1mcp/mcp.json` 的 `anysearch` 是 `type: "http"`、`url: "https://api.anysearch.com/mcp"`、`Authorization: Bearer <redacted>`、`X-Anysearch-Client: mcp/1.0.0`、`timeout: 30000`。
- Antigravity：`~/.gemini/config/mcp_config.json` 的 `mcpServers.1mcp = { command: "C:\\tools\\1mcp\\1mcp-win32-x64.exe", args: ["proxy"] }`；`~/.gemini/antigravity/mcp_config.json` 只有 context-mode（两份不一致）。
- Claude Code：`~/.claude.json` 项目 `mcpServers={}`；仓库根 `.mcp.json` 只有 graphify；`apps/plugin/.mcp.json` 有 `anysearch: { command: "ans-mcp" }`（插件包级）。
- Codex：`~/.codex` 不存在、`codex` 不在 PATH；CodeBuddy：`~/.codebuddy` 不存在、`codebuddy` 不在 PATH。
- dsh：`~/.dsh/profiles/headless` 安装的 `@anysearch-cli/dsh-plugin` 是 0.1.0（仓库 0.4.0），tarball 不存在；eval profiles 有 `mcp-anysearch` stdio 条目。
- `~/.ans/`：`anysearch.db`、`project-index.db`（0 行）、`server-token`（存在）、`pi-sessions/`、`models/Xenova`；无 `config.env`/`config.toml`/`domains/`/`credentials.json`。

---

## 4. 证据：联网调研（atomcode）成熟项目心智模型

> 方式：`atomcode -p` 串行一次（10 次搜索：Exa 5 / Tavily 4 / AnySearch 1；7 篇原文核验；14 条来源）。以下为 atomcode 最终报告要点，来源 URL 为 atomcode 给出的原始来源。

### 4.1 核心心智模型

- **stdio 与 Streamable HTTP 的选择本质是「进程归属」问题，不是功能问题**：stdio 是客户端拉起子进程、一进程一连接、天生单租户；Streamable HTTP 是独立进程、可服务多客户端，是共享的前提。
- 一台机器上 ≥2 个客户端/会话时，成熟生态收敛为 **「常驻 HTTP daemon（绑定 loopback）+ 薄 stdio 桥 / 一行 URL 配置」**：1mcp `serve` + `proxy`、supergateway/mcp-proxy 桥接、mcp-relayd/mcp-broker daemon、systemd/launchd 常驻部署。
- 只接受 HTTPS 远程或 stdio 的宿主：前者必须公网 HTTPS:443（或走 mcp-remote/supergateway 反向桥），后者用 stdio 桥包一层。

### 4.2 四种成熟形态

| 形态 | 代表项目 | 做法 | 代价/陷阱 |
|---|---|---|---|
| A 原生 HTTP daemon | mongodb-mcp-server、mcp-grafana、postgres-mcp 等自带 `--transport http` 的服务器 | 每服务器一个 systemd/launchd 用户服务，绑 127.0.0.1 固定端口，所有客户端配 URL | 需自建自启/守护；仅限原生支持 HTTP 的服务器 |
| B 透明桥（stdio→HTTP） | supergateway、sparfenyuk/mcp-proxy | 把 stdio 服务器包成 HTTP 端点 | supergateway `--stdio` 默认单客户端（并发崩）；mcp-proxy 每连接新建 Server 实例、经 JSON-RPC ID 多路复用，多客户端安全 |
| C daemon + 薄 shim 反向（HTTP→stdio） | 1mcp（`serve` + `proxy`）、mcp-broker、mcp-relayd | 常驻 runtime 拥有所有后端进程；客户端只拉起极薄 stdio shim 转发到 daemon | shim 需处理握手缓存/ID 重映射；server→client 请求（sampling/elicitation/roots）经桥常不可靠 |
| D 每会话 shim + 全局 daemon 多路复用 | thebtf/mcp-mux | 每会话 ~1–6 MB shim + IPC 到 daemon，daemon 拥有真实子进程；`shared`/`isolated`/`session-aware` 三种共享模式 | 分级处理有状态服务器是核心难题；大多 macOS/Linux 优先，Windows 支持普遍缺位 |

1mcp 的架构文档把心智模型讲得最透：`serve` 不是「传输开关」而是统一运行时，同一份聚合服务器清单暴露三个客户端面——CLI 渐进发现、stdio proxy（最大兼容 + 保留项目上下文）、直接 Streamable HTTP（原生 HTTP 客户端）。安全默认：无认证的 HTTP 启动只允许绑定 loopback，绑非 loopback 必须显式 `--allow-unauthenticated-network`。

### 4.3 宿主配置方言与陷阱

- Claude Code：`url` 必须带 `"type": "http"`，缺 type 会静默跳过该条目；CLI 优先（`claude mcp add -t http`），分 local/user/project 三 scope。
- Cursor：`url` 单独即可，`type` 只对 stdio 必填；用 `${env:NAME}` 插值。
- VS Code：根键是 `servers` 不是 `mcpServers`，每条都要 `type`（`stdio`/`http`），secrets 走 `inputs`；从 Claude 复制配置会静默失败。
- Windsurf：偏 `serverUrl`（也接受 `url`）。
- Codex：`~/.codex/config.toml` 里含 `url` 的 table 即视为 Streamable HTTP。
- 通用陷阱：很多客户端只在启动时读配置，改完要完整重启；握手失败的报错常是「not authenticated」/「Failed to connect」这类误导性 auth 错误，实际可能是 transport type 错、URL path 错、服务器根本在 stdio 模式——先用 curl 冒烟测试再怀疑认证。

### 4.4 本地 loopback 安全

- MCP 规范三条要求：**MUST 校验 Origin**（无效则 403）、**SHOULD 只绑 127.0.0.1**、**SHOULD 上认证**。威胁是 DNS rebinding：恶意网页经浏览器把请求打到你本机 loopback。
- 实证：CVE-2025-66414（TS SDK <1.24.0）、CVE-2026-34742（Go SDK <1.4.0）都是「localhost + 无认证 + 不校验 Host/Origin」默认配置下的 DNS rebinding 鉴权绕过；CVE-2026-95858（CircleCI MCP）绑非 loopback + 关认证 → 未认证调用工具 → CI 内代码执行与密钥泄露。
- 纵深防御清单：优先 stdio；必须 HTTP 时显式绑 `127.0.0.1`/`::1`；单进程可改用 Unix domain socket（0600，浏览器打不开）；Host allowlist 是对 rebinding 的确定性防御；加 token；追踪所用服务器的 CVE。supergateway 未设 `--apiKey` 且监听非 loopback 时打显式 WARNING；推荐 `--host 127.0.0.1` + `--apiKey`。

### 4.5 多客户端/多项目共享与项目身份

- **stdio 的管道即身份**：共享一个进程到 20 个会话，服务器就无法归属一次调用——每会话认证、每会话 roots、文件系统服务器的 cwd 全部塌缩为一个（claude-code issue #107433）；MCP issue #823 早已报告有状态服务器复用一条 stdio 通道会互相污染。
- **Streamable HTTP 的答案是 `MCP-Session-Id` + 身份层**：官方 issue #1087 维护者回复——Session ID 足以按「MCP 客户端连接」隔离；更细的用户隔离靠 OAuth 或 `_meta` 传额外数据；会话隔离机制留给服务器实现者。
- **实践者分级经验法则**：原生 HTTP + 只读负载 = 可共享；stdio-only 或有状态 = 留在每会话 fork。mcp-mux 的三模式（shared/isolated/session-aware，后者注入 `_meta.muxSessionId`）是工程化的同一思想。
- **项目身份传递的现有手段**：① 宿主把 cwd 设到项目再拉起 stdio 子进程（workspace-aware 客户端免费获得）；② 规范正道是 `roots` 能力——客户端经 `roots/list` 告知 workspace roots，长驻服务器监听 `roots/list_changed` 刷新；③ 显式传参（`--cwd "$PWD"`、`CLAUDE_PROJECT_DIR`）；④ HTTP 共享进程天然读不到项目目录，必须走 ②③，或像 1mcp 用 `.1mcprc`/模板服务器按客户端/会话上下文物化。**这是从 stdio 迁移到共享 HTTP daemon 时最常被遗漏的一条。**

### 4.6 只接受 HTTPS 远程或 stdio 的宿主怎么落地

- Claude Desktop/claude.ai 自定义连接器（HTTPS-only）：连接从 Anthropic 云发起而非本机，必须公网可达 + HTTPS 443（连 `:8443` 都不行；`http://localhost` 被拒是 intentional）；私有网络两条路：企业版 MCP tunnel，或防火墙 allowlist Anthropic IP 段（160.79.104.0/21、153.61.208.0/20）。本地服务器进不了连接器——`claude_desktop_config.json` 只认 command。
- stdio-only 宿主用远程服务器 → 反向桥：`mcp-remote`（社区事实标准，OAuth 回调端口 3335–49150，凭证存 `~/.mcp-auth`，`--allow-http`/`--header`/`--transport`）或 `supergateway --streamableHttp <url>`。mcp-remote README 自己定位为「客户端原生支持远程后可移除」的过渡件。
- 共享 daemon 服务 stdio-only 宿主：正是形态 C——1mcp proxy、supergateway 反向模式、mcp-broker 的 stdio shim。

### 4.7 客户端/网关格局与陷阱

- 客户端矩阵：Claude Code、Codex、Cursor、VS Code、Windsurf 都同时支持 stdio 和远程 URL——这些客户端不需要 supergateway 就能连本地 HTTP daemon。真正 force-fit 的是两端：claude.ai/ChatGPT（云端发起，HTTPS-only）与只有配置文件机制的客户端。
- 网关分层：轻量桥（supergateway、mcp-proxy）→ 聚合 runtime（1mcp、MetaMCP、mcp-mux）→ 企业网关（IBM ContextForge、agentgateway、Docker MCP Gateway 2026-12-17 已归档、Microsoft MCP Gateway）。共性缺口是逐工具调用授权与 per-user 上游凭证多数项目未文档化。
- 陷阱：
  1. supergateway `--stdio` 单客户端陷阱（tskulbru 实测崩溃循环 900 次/24h）：一个 Server 实例广播给所有 SSE 连接，第二客户端并发即 `Already connected to a transport` 崩溃；v3.3 并发 flag 在 v3.4 回滚；4.x 已改为「每连接一个服务器进程」+ 显式 processSharing 配置。
  2. 共享 daemon 重启盲杀所有会话：重启后活会话不重连，后续调用全部 `-32602`；朴素 watchdog（端口死→重启）比不修更糟。
  3. 有状态服务器跨会话泄漏：浏览器 tab/REPL/交互式 OAuth 登录类服务器绝不能共享。
  4. 进程税是结构性的：57 会话 → 646 进程/20GB；Codex Windows 每线程一套 MCP 进程集（353 进程/9.6GiB）；Claude Code eager-spawn 问题被官方关闭为 duplicate——修复在生态侧，宿主侧短期无解。2026-07-28 协议版把连接默认改为 stateless（「连接或进程不是会话」），是从协议层面松动这个约束的信号。

### 4.8 信息缺口

- 协议级会话/项目身份仍未定案：`_meta` 会话标识、conversation id 都是 SHOULD/提案状态（#823 开着），跨宿主互操作没有统一方案。
- Windows 常驻部署生态薄：mcp-mux/mcp-relayd 等多为 macOS/Linux 优先；Windows 服务化多靠 supergateway recipes 或 HKCU Run key，缺系统性验证资料。
- supergateway 4.x 并发模型的新版独立实测缺失（tskulbru 的崩溃结论针对 v3.x）。
- server→client 能力过桥的保真度（sampling/elicitation/roots 经桥）各家 README 多写「不保证」，缺系统性兼容性测试矩阵。

### 4.9 来源清单（14 条）

1. MCP Specification — Transports (2025-11-25) — modelcontextprotocol.io/specification/2025-11-25/basic/transports
2. Claude Code Forks Every MCP Server Per Session — tskulbru.dev/posts/claude-code-shared-mcp-servers/
3. Supergateway README — github.com/supercorp-ai/supergateway
4. 1MCP Agent Docs — docs.1mcp.app
5. Running MCP Servers in Production as systemd Services — ilirivezaj.com/blog/mcp-servers-systemd-production
6. Claude Desktop connector vs mcp-remote — whatworks.dev/t/claude-desktop-remote-mcp-server-custom-connector-vs-mcp-remote
7. Open-Source MCP Gateways Compared 2026 — permit.io/blog/open-source-mcp-gateways-compared-2026
8. MCP Transport Mechanisms: STDIO vs Streamable HTTP — builder.aws.com/...mcp-transport-mechanisms-stdio-vs-streamable-http
9. My Coding Agents Were Running 646 MCP Server Processes — karanbansal.in/blog/mcp-sprawl/
10. Stop spawning an MCP server per agent session — dev.to/tonydzi/...
11. Spawning multiple stdio MCP server instances — connector.zone/guides/spawning-multiple-stdio-mcp-instances-for-concurrency
12. MCP Go SDK CVE-2026-34742 / TS SDK CVE-2025-66414 — sentinelone.com/vulnerability-database/...
13. claude-ai-mcp issue #9（localhost http 被拒）— github.com/anthropics/claude-ai-mcp/issues/9
14. mcp-relayd / mcp-broker / mcp-mux README — github.com/atlasfoo/mcp-relayd 等

---

## 5. 与既有决策的冲突 / 需要对齐的点

1. **#1055 风险段「HTTP 直连宿主 v1 不做」 vs #1056 问题**：建议按「v1 不做 HTTP 直连，四个 wired 宿主保留 stdio」收口，与 #1055 一致；如果以后要开 HTTP 直连，另开票并先解决端口回落/按 domain 分 daemon 与静态 URL 的冲突。
2. **端口回落/按 domain 分 daemon vs 静态 HTTP 宿主**：静态 HTTP 宿主读不了发现文件，固定 URL 会连错/连不上；桥和 dsh 可以读发现文件。v1 不做 HTTP 直连就绕开了这个冲突。
3. **桥入口形态未定**：`ans-mcp --bridge` vs 独立 bin vs `ans mcp` 路由到桥（#1055 open-questions §1.6、#1058 条件）。#1056 的 Capy Command 字符串和宿主候选是否切桥都依赖它；建议实现时先定入口，再同步文档/候选/verify。
4. **#1054 Phase 1 尚未落地**：main 上 `ans mcp` 仍 spawn `ans-mcp.cjs`；Capy 的「不改配置自动 1 node」要等 Phase 1。
5. **基线数字漂移**：27 对（03:46，Capy 0.13.4）→ 65 对（18:40，0.14.0）→ 88 对（本次，0.14.0）；#1057 正文仍用 27 对，验收前要重采基线并固定口径（`ansMcpPaired`、private 为主、WS 同刻对比）。
6. **文档矛盾/过时**：
   - `docs/mcp-server.md` 的「including one made after the server started」与「ANS_DOMAIN snapshotted at startup」矛盾。
   - `docs/limitations.md` / `docs/rag-adapters.md` 的 fire-and-forget 说法与 #258/#769 代码矛盾。
   - `apps/dsh-plugin/AGENTS.md` 的 `tools/result` 描述过时（#307 后不用）。
   - `docs/deepseek-harness-integration.md` 还写 `ans mcp --transport http`。
   - `docs/antigravity-integration.md` 没写本机常见的 1mcp → 上游 AnySearch 路径。
   - `docs/ans-layout.md` 没有 `~/.ans/mcp/<domain>.json` / `~/.ans/mcp-neutral`（#1055 实现后补）。
   - `CHANGELOG.md` 没有 #1054/#1055/#1056/#1058 的 Unreleased 条目。

---

## 6. 建议落地顺序

1. **Phase 1（马上）**：`run.cjs` 把 `ans mcp` 直路由到 `ans-mcp` target，保留 `--version/--installation/--help` 语义；更新 `docs/mcp-server.md`、README、dsh 注释；Capy 配置不变；wired hosts 候选不变。
2. **共享 daemon 基础（#1055）**：按 domain 发现、token 复用、Host/Origin、CORS、1 MiB body cap、空闲退出、buildId、单例/端口回落、`server.on("error")`；`ans-mcp --transport http` 独立运行。
3. **薄 stdio 桥**：`ans-mcp --bridge`（或独立 bin）；桥读发现、ensure daemon、带 token、按 cwd 解析项目根并带 `x-ans-project`；Capy 保持 `ans.cmd mcp` 不变（或文档引导改桥入口）；dsh 改发现/鉴权/重连。
4. **宿主接线保持 stdio 默认**：`ans host connect` 不改候选；Claude/Codex/CodeBuddy/Antigravity 继续 `ans-mcp`；Phase 2 桥落地后再决定是否把 stdio 候选切到桥入口。
5. **HTTP 直连 opt-in（后续票）**：先 Claude Code，再 CodeBuddy/Codex/Antigravity；先补 ownership/verify/项目级配置/测试，再谈默认切换。
6. **文档**：更新 `docs/mcp-server.md`、`docs/claude-integration.md`、`docs/codex-integration.md`、`docs/codebuddy-integration.md`、`docs/antigravity-integration.md`、`docs/deepseek-harness-integration.md`、`docs/limitations.md`、`docs/ans-layout.md`、`docs/upgrade.md`、README；新增 `docs/capy-integration.md`。

---

## 7. 未验证 / 风险 / 信息缺口

- Capy 共享 child 未 live 实测；`launchDigest` 后端计算未知；Capy Job 是否 `KILL_ON_JOB_CLOSE` 未直接查询；Capy 版本漂移（0.13.4 vs 0.14.0 符号已变）。
- Capy 服务端设置页能否把 Command 改成桥入口、Arguments/Working directory 怎么写，是 Capy 侧 UI 行为，仓库无法自动改。
- 桥入口形态（`ans-mcp --bridge` vs 独立 bin vs `ans mcp` 路由）未定，影响 Capy Command 和宿主候选。
- 各宿主对 `http://127.0.0.1:<port>/mcp` 的本地 HTTP 支持细节未在本机逐一实测（本机 Claude 2.1.251 可用，Codex/CodeBuddy 不在 PATH，Antigravity 1.6.1 走 1mcp）。
- Antigravity headers 是否支持环境变量展开、工作区 `.agents/mcp_config.json` 与全局 `~/.gemini/config/mcp_config.json` 的优先级/合并、Restricted Mode 信任流程未验证。
- 本机 Antigravity 两份 `mcp_config.json` 不一致；1mcp anysearch 当前健康度未实时探测；dsh 本地插件 0.1.0 与仓库 0.4.0 不一致。
- 多 principal 不支持（#130/#1055 已定）；共享 bearer 不是隔离；loopback 不隔离同机其他 OS 账户。
- 联网调研的二手实测数字（个人博客）只作参考，落地前按本仓场景复测。

---

## 8. 主要文件/分支指针

- 代码：`apps/plugin/src/host-catalog.ts`、`apps/cli/src/host-wiring/hosts.ts`、`ownership.ts`、`verify/mcp.ts`、`apps/cli/src/commands/host.ts`、`apps/cli/src/commands/mcp.ts`、`apps/cli/bin/run.cjs`、`apps/mcp/src/index.ts`、`apps/mcp/src/http.ts`、`apps/mcp/src/server.ts`、`apps/mcp/src/request-workspace.ts`、`apps/dsh-plugin/src/index.ts`、`apps/plugin/src/server/index.ts`、`packages/store/src/local-service.ts`、`packages/kernel/src/wire-headers.ts`
- 调研分支（本地，未推送）：`research/mcp-host-wiring`、`research/mcp-shared-service-decisions`、`research/mcp-ecosystem-patterns`、`research/mcp-process-model`、`research/mcp-memory-footprint`、`research/mcp-live-audit`
- 子代理完整报告：`C:/Users/Administrator/.capy/work/subagent-1056-1.md`、`subagent-1056-2.md`、`subagent-1056-4.md`（子代理 3 报告在本次会话记录中）
- atomcode 原始报告：`C:/Users/Administrator/.capy/work/atomcode-shared-transport-report.md`
