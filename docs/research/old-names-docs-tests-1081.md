# Issue #1081 调研：旧名字在文档、测试、脚本、评测与历史记录里怎么处理

> 只读调研 + 本地调研分支；未推送、未开 PR、未合并。基线 `main` `f32eeedd`（2026-12-26）。
>
> **决议（2026-12-26）：选 A** —— 运行面全改、历史面不动、范围外不碰。下文「推荐」即最终决议。
>
> 调研方式：主线程直接核查仓库（`git grep`、`git log`、`git show`、读文件）+ 2 轮串行 atomcode 联网调研（`atomcode-research-1.md`、`atomcode-research-2.md`）+ 5 个只读子代理（文档/历史、测试、脚本/评测、git 先例、残留审计，报告已并入本文；另有 1 个 fresh 机器子代理因组织无 Capy credits 暂停，未使用其结论）。
>
> 引用按仓库规则 #420 写「文件路径 + 章节标题 / 符号名 / 测试名」，不写行号。

## 先给结论

**决议 A，边界写死：运行面全改，历史面不动，范围外面不碰。**

- **运行面全改**：现行文档、13 个直接受影响的测试、41 个只把 `anysearch.db` 当临时库名的测试、现行脚本、live fixture 全部跟着改。
- **历史面不动**：`CHANGELOG.md` 旧条目、`docs/acceptance-267.md`、`docs/eval/*`、`docs/research/*`、`scripts/test/fixtures/docs-hygiene/*-ce90ad60.md` 不改；`GLOSSARY.md` 的 `_Avoid_` 保留 `.anysearch` / `.anysearch-cli` 作为反词。
- **范围外不碰**：宿主槽位和工具名前缀（`mcpServers.anysearch`、`mcp_servers.anysearch`、Antigravity 顶层 `anysearch` hook 组、`mcp__anysearch__*`）按 #1078 选 C 留给 E 票；`api.anysearch.com` / `www.anysearch.com` / `providers/anysearch` 是外部服务名；`@anysearch-cli/*` 包 scope 留给 F 地图；`docs/upgrade.md` 的 #311 旧三包安装布局迁移按 #1079 单独定。
- **评测数据实际不用改**：`docs/eval/`、`docs/research/`、`packages/store/eval*`、根 `eval-*.json` 里没有旧数据文件名（只有外部域名 `api.anysearch.com`）。唯一带旧名的是历史夹具 `scripts/test/fixtures/docs-hygiene/readme-en-dirty-ce90ad60.md`，保留。
- **两个额外建议**：删旧兼容测试时补「旧名字被忽略」的负向测试，避免测试空转；加一个旧名 grep 门禁（白名单只放历史记录），防回流。

---

## 1. 问题与选项

#1081 问的是：改名（`anysearch.db` → `ans.db`、`anysearch-pending.jsonl` → `ans-pending.jsonl`、`anysearch.mdc` → `ans.mdc`、`ANYSEARCH_MODEL_CACHE` → `ANS_MODEL_CACHE`）和删兼容（#323 旧目录/旧路径兼容）会连带影响文档、测试、脚本、评测数据、历史记录，这些地方怎么处理：

- **A**：文档和测试全部跟着改；历史记录（CHANGELOG、验收记录）不动；41 个只把 `anysearch.db` 当临时库名的测试也顺手改成 `ans.db`。
- **B**：只改必须改的（断言旧名字/旧兼容的测试、描述现行行为的文档），临时库名和历史记录都不动。
- **C**：其他。

前提（来自地图 #1068 与已关闭票）：

- #1068：dev 阶段、没有用户、不做向下兼容；`~/.ans/anysearch.db` → `~/.ans/ans.db`。
- #1078：选 C，改 3 个数据文件名 + `ANYSEARCH_MODEL_CACHE` → `ANS_MODEL_CACHE`；D（日志前缀）、E（宿主槽位/工具名前缀）、F（包名/scope）不在本图。
- #1079：选 A，整块删 #323 旧目录/旧路径兼容，保留 #310 旧库 schema 迁移前备份 + doctor 迁移诊断 + `ans upgrade prune` 删前快照。
- #1080：新名字票仍 open；本报告按 #1080 推荐口径 `ans-pending.jsonl`、`ans.mdc`、`ANS_MODEL_CACHE` 写，最终以 #1080 决议为准。

---

## 2. 仓库事实盘点

### 2.1 旧名字与数量

| 旧名字 | 文件数 / 出现次数 | 说明 |
| --- | --- | --- |
| `anysearch.db` | 64 文件 / 176 处 | 测试 47 文件 146 处；非测试 17 文件 30 处 |
| `anysearch-pending.jsonl` | 5 文件 / 10 处 | CHANGELOG、`apps/cli/src/host-wiring/verify/payloads.ts`、`apps/plugin/src/hooks/adapters/antigravity.ts`、`apps/plugin/test/antigravity-contract.test.ts`、`docs/antigravity-integration.md` |
| `anysearch.mdc` | 10 文件 / 22 处 | `.gitignore`、CHANGELOG、README、README.zh-CN、`apps/cli/src/host-wiring/hosts.ts`、`apps/plugin/src/hooks/routing-card.ts`、`apps/plugin/test/antigravity-contract.test.ts`、`apps/plugin/test/plugin.test.ts`、`docs/antigravity-integration.md`、`docs/per-platform-verification.md` |
| `ANYSEARCH_MODEL_CACHE` | 8 文件 / 19 处 | `apps/cli/src/commands/memory.ts`、`apps/mcp/test/summary-rebuild-mcp.test.ts`、`docs/ans-layout.md`、`packages/embedding/src/index.ts`、`packages/embedding/test/embedding.test.ts`、`packages/retriever/test/redact.test.ts`、`packages/store/src/embedding-arm.ts`、`scripts/test/fixtures/docs-hygiene/readme-en-dirty-ce90ad60.md` |
| `.anysearch` / `.anysearch-cli` 旧目录 | 见下 | 旧兼容代码、旧兼容测试、现行文档里的旧布局说明、历史记录、夹具 |

注意：`git grep '\.anysearch'` 会大量命中属性访问（`creds.anysearch`、`PROVIDER_FACTS.anysearch`、`mcpServers?.anysearch`）和外部域名（`api.anysearch.com`），不能直接当旧目录数量。真正属于旧目录/旧路径兼容的，集中在 `packages/store/src/ans-paths.ts`、`packages/store/src/ans-layout.ts`、`packages/store/src/migration-backup.ts`、`scripts/ans-home.mjs`、`scripts/installed-acceptance.mjs` 的 H/H2/H3 段，以及下面列出的文档/测试。

### 2.2 文档

**现行行为文档（必须改）**：

| 文件 | 章节 / 位置 | 要改什么 |
| --- | --- | --- |
| `docs/ans-layout.md` | § The Two Roots | 删「环境变量名没变，还是 `ANS_*`（外加 `ANYSEARCH_MODEL_CACHE`）」；改成 `ANS_*`（含 `ANS_MODEL_CACHE`） |
| `docs/ans-layout.md` | § Where Each File Lives → User Root | `anysearch.db` → `ans.db`；删 `.layout.json` 行（#1079 删 `ans-layout.ts`） |
| `docs/ans-layout.md` | § Where Each File Lives → Project Root | 删 `<project>/domains/` 旧回退说明（#1079 删回退） |
| `docs/ans-layout.md` | § Optional Vector Search Model Cache | `ANYSEARCH_MODEL_CACHE` → `ANS_MODEL_CACHE`（两处） |
| `docs/ans-layout.md` | § Credentials Boundary and Permissions | `anysearch.db` → `ans.db` |
| `docs/ans-layout.md` | § Legacy Directory Migration、§ Failure Handling and `.layout.json`、§ After Upgrading to `.ans` | 整节删（#1079 删 #323 旧目录兼容） |
| `docs/ans-layout.md` | § Scope Notes and Breaking Change | 重写：旧 `.anysearch`/`.anysearch-cli` 不再读/不再迁；旧 `anysearch.db` 不再认；`ANS_MODEL_CACHE` 取代 `ANYSEARCH_MODEL_CACHE`；保留「两个例外」说明 |
| `docs/mcp-server.md` | § Tools 的 cross-project list 段 | 删「old layout `~/.anysearch-cli/config.toml`」句 |
| `docs/mcp-server.md` | § Environment and auth 的 `ANS_DB_PATH` 行 | 默认 `~/.ans/anysearch.db` → `~/.ans/ans.db` |
| `docs/rag-adapters.md` | § Scope: Shared Across the Store 的 isolation boundary 条 | 默认 `~/.ans/anysearch.db` → `~/.ans/ans.db` |
| `docs/rag-adapters.md` | § Current Wiring Status 的 CLI `ans chat` persistence 条 | 默认 `~/.ans/anysearch.db` → `~/.ans/ans.db` |
| `docs/chat-sessions.md` | § Related Docs 的 `ans-layout.md` 链接说明 | `anysearch.db` → `ans.db` |
| `docs/upgrade.md` | § Common Options and Exit Codes 的 `--db` 条 | 默认 `~/.ans/anysearch.db` → `~/.ans/ans.db` |
| `README.md` / `README.zh-CN.md` | § Verified Agent Hosts 的 Antigravity IDE 行 | `.antigravity/rules/anysearch.mdc` → `.antigravity/rules/ans.mdc` |
| `docs/antigravity-integration.md` | 开头段、§ 5 Hooks 的 PreToolUse 行与 pending staging 段、§ 6 Antigravity IDE | `anysearch-pending.jsonl` → `ans-pending.jsonl`；`anysearch.mdc` → `ans.mdc` |
| `docs/per-platform-verification.md` | § Antigravity (no SessionStart) 清单 | `.antigravity/rules/anysearch.mdc` → `.antigravity/rules/ans.mdc` |
| `docs/domains.md` | § Where Domain Files Live、§ Related Docs | 删 `<project>/domains/` 旧回退句；链接说明去掉「project `domains/` migration」 |
| `docs/limitations.md` | § Known limitations（`rag.adapter = "fts"` 条） | 删「and the pre-#323 roots while they exist」；保留 `scripts/ship-gate.mjs` 的 `stepDocClaims` 断言的固定短语「request-level deadline (4s counted from the moment the request fans out)」 |
| `apps/plugin/AGENTS.md` | Project-scoped routes 段 | 删「a project that still has the pre-#323 `.anysearch/config.toml` counts too」句 |

可选（A 可改、B 可留）：`docs/ans-layout.md` 开头「Earlier versions split state across `~/.anysearch` and `~/.anysearch-cli`…」是历史语境句，不是教用户旧路径；`docs/ans-layout.md` § Where Each File Lives 的 `.install-migrations/` 行属于 #311，保留。

**历史记录（不改）**：

| 文件 | 旧名字 | 为什么保留 |
| --- | --- | --- |
| `CHANGELOG.md` | 旧条目里的 `anysearch.db`、`anysearch-pending.jsonl`、`anysearch.mdc`、`.anysearch`、`.anysearch-cli` | 历史记录；最近 #1024 条目明确写「只加本段 `Unreleased`；旧条目和版本段未改」；#323 提交说明也写「历史的『旧版本写在 `<项目>/.anysearch`』这类故意指旧路径的句子保持不动」 |
| `docs/acceptance-267.md` | D14 的 `~/.anysearch` | 时点验收记录；`docs/acceptance-312.md` 的事后注记先例是「当时跑出来的结论没改，这里只补范围」 |
| `docs/acceptance-312.md` | 无旧数据名（只有 `anysearch-cli` 包名） | 历史验收记录，保留 |
| `docs/eval/*` | 无旧数据名（只有外部域名 `api.anysearch.com`） | 评测证据；`docs/agents/eval-evidence.md` 写「Once an evidence card lands, do not rewrite its evidence」；`docs/agents/gate-rules.md` 写 `docs/eval/` 是 evaluation evidence，不算 documentation |
| `docs/research/*` | 9 个基线文件 0 处旧数据文件名（只有外部域名 `api.anysearch.com` 和仓库路径）；`docs/research/windows-acl-owner-only.md` § What this means for #711 有一句 pre-#323 roots 描述（无旧数据名字面） | 归档调研记录，保留 |
| `docs/release-notes/0.0.3.md` | 0 处旧数据名 | 历史发布记录，保留 |
| `scripts/test/fixtures/docs-hygiene/*-ce90ad60.md` | `readme-en-dirty-ce90ad60.md` 的 `ANYSEARCH_MODEL_CACHE` | 历史脏夹具；测试名就是「historical dirty fixture (ce90ad60) catches Design:, CJK, and issue numbers」，改了就失去历史回归意义 |
| `GLOSSARY.md` | `_Avoid_` 的 `.anysearch`、`.anysearch-cli` | 反词表，用来提醒不要用旧名字；不是过时文档，保留（可选：是否把 `anysearch.db` 也加进 `_Avoid_`，见 § 8） |

**范围外文档（不碰）**：

- `docs/codex-integration.md` 的 `[mcp_servers.anysearch]`、`docs/claude-integration.md` / `docs/codebuddy-integration.md` 的 `mcpServers.anysearch`、`docs/antigravity-integration.md` 的顶层 `anysearch` hook 组、`mcp__anysearch__*`：宿主槽位/工具名前缀，按 #1078 选 C 留给 E 票。
- `docs/limitations.md`、`docs/vertical-domains.md`、`providers/anysearch/README.md` 的 `api.anysearch.com` / `www.anysearch.com`：外部 anysearch 服务名，地图 #1068 已列 Out of scope。
- `docs/upgrade.md` 的 § Migrating from the Legacy Multi-Package Layout：这是 #311 旧三包安装布局迁移；#1079 明确说 #311 不在 A/B/C 里，需要单独定。
- `docs/deepseek-harness-integration.md` 的 `anysearch-cli-dsh-plugin` 包名、`docs/mcp-server.md` 的 `D:/Aworker/anysearch-cli` 示例路径：包名/仓库名，不是数据文件名。

### 2.3 测试

**13 个直接受影响的测试文件**（断言旧名字或旧兼容行为）：

| 文件 | 受影响测试 / 动作 |
| --- | --- |
| `packages/store/test/ans-paths.test.ts` | `a fresh install resolves every file under .ans, user and project` 断言 `~/.ans/anysearch.db` → `ans.db`；`a file that only exists under the pre-#323 name is still read`、`the new name wins once both exist, so a finished move is not undone`、`the legacy roots are the two pre-#323 families, data first` 删旧回退断言；建议补「旧 `~/.ans/anysearch.db` 存在时仍返回 `ans.db`」负向测试 |
| `packages/store/test/ans-home-parity.test.ts` | `the scripts' directory names are the product's` 不再比较 `LEGACY_*`；`both sides answer the database path the same way, in every layout` 改成现行布局 + 负向旧路径；`a data-root directory falls back to the data root only`、`the attribution root agrees, including its legacy fallback` 删旧回退 |
| `packages/store/test/ans-layout.test.ts` | 26 个测试全部测 `ans-layout.ts` 搬迁；#1079 删模块后整文件删 |
| `packages/store/test/config-llm-status.test.ts` | `displayPath 来自 resolver 的 home/cwd，旧布局也指对文件` 删旧布局断言 |
| `packages/store/test/config-llm-write.test.ts` | `a write through the legacy config home sweeps there too` 删 |
| `apps/cli/test/chat-config-fault.test.ts` | `a broken legacy-layout project file names the file actually read` 删 |
| `apps/mcp/test/recall-http-scope.test.ts` | `HTTP transport: implicit scope is unavailable, explicit projectPaths still works` 里「Only the legacy layout exists」段删 |
| `apps/mcp/test/server.test.ts` | `cold-HOME default boot` 断言 `~/.ans/anysearch.db` → `ans.db`；Test 4 的临时路径 `anysearch.db` 可顺手改 `ans.db` |
| `apps/plugin/test/antigravity-contract.test.ts` | `anysearch-pending.jsonl` / `anysearch.mdc` 断言 → `ans-pending.jsonl` / `ans.mdc` |
| `apps/plugin/test/plugin.test.ts` | `anysearch.mdc` 断言 → `ans.mdc`；`anysearch.db` 注释 → `ans.db` |
| `packages/embedding/test/embedding.test.ts` | test 6 的 `ANYSEARCH_MODEL_CACHE` → `ANS_MODEL_CACHE` |
| `apps/mcp/test/summary-rebuild-mcp.test.ts` | M5 的 `ANYSEARCH_MODEL_CACHE` → `ANS_MODEL_CACHE`（含 skip 文案）；4 处临时库名 `anysearch.db` → `ans.db` |
| `packages/retriever/test/redact.test.ts` | `keepEnvNames` 可选里的 `ANYSEARCH_MODEL_CACHE` → `ANS_MODEL_CACHE` |

**因 #1079 删 `<project>/domains` 读回退而会红的 4 个测试**（不写旧数据文件名，所以不在 13 个里）：

- `apps/cli/test/domain-search-dirs.test.ts` 的 `a user project inside the checkout keeps its own domains dir`
- `packages/store/test/url-policy.test.ts` 的 `domainTomlPath: no dirs falls back to the cwd convention`
- `apps/plugin/test/project-scope.test.ts` 的 `plugin server: recall, index and policy require the explicit project` 的 policy 段
- `apps/plugin/test/post-work.test.ts` 的 `real service: /index settles before the answer, /policy's audit behind it` 的 policy 审计段

另有 3 个文件夹具仍写旧 `<project>/domains/default.toml`，测试不会红但属于旧路径残留：`apps/plugin/test/policy.test.ts`、`apps/plugin/test/url-gate-policy.test.ts`、`apps/plugin/test/golden.test.ts`。

**测试细节 / 风险**：

- `apps/plugin/test/antigravity-contract.test.ts` 有 2 处、`apps/plugin/test/plugin.test.ts` 有 2 处旧名断言会「空转通过」，必须改到新名。
- `packages/embedding/test/embedding.test.ts` test 6 目前只清 `ANYSEARCH_MODEL_CACHE`；改名后要同时清 `ANS_MODEL_CACHE`，否则运行环境里已有 `ANS_MODEL_CACHE` 时第一条断言会红。
- `packages/retriever/test/redact.test.ts` 改 `ANS_MODEL_CACHE` 时保留 `ANYSEARCH_*` 覆盖（如 `ANYSEARCH_API_KEY` 仍是真实外部 provider 变量）。
- `apps/plugin/test/capability-drift.test.ts` 对比 HEAD，不是工作树；改 `apps/plugin/AGENTS.md` 后要先 commit 才能过。
- `apps/cli/src/host-wiring/verify/index.ts` 的 `isolatedEnv()` 和 `apps/plugin/test/server-sandbox.ts` 的 `serverSandbox()` 保持全摘 `ANS_*`（`verify.test.ts` / `server-sandbox.test.ts` 钉住），不要为 M5 改它们；M5 的例外只加在 `scripts/preflight-test.mjs` 的 `makeTestHome()`。
- `apps/cli/test/e2e.test.ts` 跑构建后的 `dist/`，`apps/plugin/test/antigravity-contract.test.ts` 跑构建后的 `dist/hooks/adapters/antigravity.cjs`；改源码后先 build 再跑。
- `apps/cli/test/e2e.test.ts` 的 `the old project-level domains dir stays unused` 负向断言保留；`apps/cli/test/doctor-host.test.ts` 的 `/缺列（旧库）/` 属于 #310，保留。

**41 个只把 `anysearch.db` 当临时库名的测试文件**（共 111 处；改不改都能跑，A 顺手统一）：

`apps/cli/test/abstain.test.ts`、`apps/cli/test/chat-credentials.test.ts`、`apps/cli/test/doctor-host.test.ts`、`apps/cli/test/doctor-live.test.ts`、`apps/cli/test/doctor.test.ts`、`apps/cli/test/e2e.test.ts`、`apps/cli/test/host-wiring/doc-guard-coexistence.test.ts`、`apps/cli/test/host-wiring/host-registry.test.ts`、`apps/cli/test/task-budget-wiring.test.ts`、`apps/cli/test/upgrade-command.test.ts`、`apps/cli/test/upgrade-entry.test.ts`、`apps/cli/test/upgrade-finish.test.ts`、`apps/mcp/test/ans-chat-cancellation.test.ts`、`apps/mcp/test/ans-chat-config-gap.test.ts`、`apps/mcp/test/ans-chat-credential-fault.test.ts`、`apps/mcp/test/ans-chat-redaction.test.ts`、`apps/mcp/test/ans-chat-research-ledger.test.ts`、`apps/mcp/test/ans-chat-task-budget.test.ts`、`apps/mcp/test/coldstart-race.test.ts`、`apps/mcp/test/config-llm.test.ts`、`apps/mcp/test/credential-refresh.test.ts`、`apps/mcp/test/engine-reuse.test.ts`、`apps/mcp/test/mcp-process.test.ts`、`apps/mcp/test/session-lock-recovery.test.ts`、`apps/mcp/test/shutdown.test.ts`、`apps/mcp/test/upgrade-refusal.test.ts`、`apps/plugin/test/post-work.test.ts`、`apps/plugin/test/server-sandbox.ts`、`packages/kernel/test/chat-session-register.test.ts`、`packages/kernel/test/host-engine.test.ts`、`packages/kernel/test/memory-archive-recall.test.ts`、`packages/kernel/test/pi-runtime.test.ts`、`packages/kernel/test/pi-session-recovery.test.ts`、`packages/store/test/coldstart-locks.test.ts`、`packages/store/test/coldstart-race.test.ts`、`packages/store/test/db-perms.test.ts`、`packages/store/test/eval-gate.test.ts`、`packages/store/test/eval-switch-state-fixes.test.ts`、`packages/store/test/eval-switch-state.test.ts`、`packages/store/test/upgrade-gate.test.ts`、`scripts/test/preflight-cli.test.mjs`。

说明：

- 这 41 个里，`packages/store/test/eval-gate.test.ts` 只有注释提到 `~/.ans/anysearch.db`；`apps/plugin/test/server-sandbox.ts` 是测试 helper 的临时库路径/注释；其余都是 `join(dir, "anysearch.db")` 之类的临时路径。没有发现这 41 个里有「故意用旧名字验证旧行为」的测试。
- 47 个含 `anysearch.db` 的测试文件 = 6 个直接文件（`ans-paths`、`ans-home-parity`、`ans-layout`、`server`、`plugin`、`summary-rebuild-mcp`，共 35 处）+ 41 个临时库名文件（111 处）= 146 处，与 #1071 的数字一致。
- `apps/cli/test/doctor-data.test.ts`、`packages/store/test/pre-migration-backup.test.ts`、`packages/store/test/content-column-migration.test.ts` 不在这 13 个里：它们测的是 #310 旧库 schema 迁移前备份 / doctor 迁移诊断，而 #1079 决定保留 #310，所以不受 #1081 影响。`apps/cli/test/upgrade-command.test.ts` 的 prune 快照断言也保留，只有 1 处临时库名 `anysearch.db` 在 41 个里。
- `apps/cli/test/e2e.test.ts` 的 doctor 输出断言 `库布局` 保留（#1079 保留 doctor 的「库布局 / 迁移前备份」两行）；11 处 `anysearch.db` 都是临时路径。

### 2.4 脚本

| 文件 | 旧名字 / 动作 |
| --- | --- |
| `scripts/ans-home.mjs` | `ansDbPath` 两处 `anysearch.db` → `ans.db`；删 `pathInUse`、`LEGACY_DATA_DIR`、`LEGACY_CONFIG_DIR`、`ansDataDirPath` 旧回退、`ansAttributionRoot` 旧回退；保留 `NEW_DIR`、`ATTRIBUTION_DIR`、`ansDataDirPath`（简化为只拼 `.ans`） |
| `scripts/installed-acceptance.mjs` | H / H2 / H3 段（旧目录升级、旧库快照、旧会话续聊）按 #1079 整段删；A 段 `strayLegacy`（断言全新环境不产生 `.anysearch` / `.anysearch-cli`）保留；A 段 `ANS_DB_PATH: join(work, "anysearch.db")` 和 Windows ACL 段的 `join(ansRoot, "anysearch.db")` → `ans.db` |
| `scripts/dsh-approval-acceptance.mjs` | 3 处临时库名 `anysearch.db` → `ans.db` |
| `scripts/recall-acceptance.mjs` | 1 处临时库名 `anysearch.db` → `ans.db` |
| `scripts/test/preflight-cli.test.mjs` | 1 处临时库名 `anysearch.db` → `ans.db` |
| `scripts/preflight-test.mjs` | `makeTestHome()` 目前删掉所有 `/^ans_/i` 环境变量；`ANS_MODEL_CACHE` 改名后会被删，导致 `apps/mcp/test/summary-rebuild-mcp.test.ts` 的 M5 在 pre-push / `--full` 下永远 skip。要在 `makeTestHome()` 里保留 `ANS_MODEL_CACHE`（或把它排除出剥离名单），更新上方 Design 注释，并补一条测试钉住 |
| `.gitignore` | `.anysearch/`、`.anysearch-cli/` 上方「升级期间还会读」注释过期；`.antigravity/rules/anysearch.mdc` 注释随 #1078 更新 |
| `packages/store/src/eval/cli.ts` | `advanceSwitch` 附近注释 `~/.ans/anysearch.db` → `ans.db` |
| `scripts/ship-gate.mjs` | 通过 `ans-home.mjs` 的 `ansDbPath` 自动跟着变；没有直接旧数据名。`ANYSEARCH_FAIL_OPEN` 是地图 #1068「Not yet specified」里的死名字，不在 #1081 |
| `scripts/install-smoke.mjs` | 没有旧数据文件名；`@anysearch-cli/*` 包名是 F 地图范围，不碰 |
| `scripts/check-docs-hygiene.mjs` | 文档守卫；改完文档后跑 `node scripts/check-docs-hygiene.mjs` 验证 |
| `scripts/check-docs-install.mjs` / `check-skills.mjs` / `check-workflows.mjs` / `check-url-policy.mjs` / `check-version-lockstep.mjs` | 没有旧数据文件名；改完文档/脚本后照常跑 |

补充：

- `scripts/installed-acceptance.mjs` F 段（#310 旧库迁移前备份）保留；I/J 段（#311）范围外。
- CI：11 个 workflow 与 `.github/actions/setup/action.yml` 没有旧数据名；`ci.yml` 只出现外部域名注释和 `@anysearch-cli/*` 包名。`scripts/test/*.test.mjs` 里只有 `scripts/test/preflight-cli.test.mjs` 的 1 处临时 `anysearch.db`，没有测试断言旧名字或旧兼容。
- 门禁落地要改：`scripts/preflight-test.mjs` 的 `gateGroups()` 加 shared 组、`.github/workflows/ci.yml` 加一步、新增 `scripts/test/check-old-names.test.mjs`；可照 `scripts/check-url-policy.mjs`（`git ls-files` 全仓 + `ANS_CHECK_URL_POLICY_ROOT`）或 `scripts/check-docs-hygiene.mjs`（`--base` diff + `ANS_CHECK_DOCS_HYGIENE_ROOT`）写。

### 2.5 评测数据

- `docs/eval/*`：0 处旧数据文件名；只出现外部域名 `api.anysearch.com`（如 `docs/eval/ip-corpus-probe-2026-11-07.md`、`docs/eval/ip-patent-probe-2026-12-26.md`、`docs/eval/vertical-domain-contract-2026-09-25.md`）。
- `docs/research/*`：9 个基线文件 0 处旧数据文件名；只出现外部域名 `api.anysearch.com` 和仓库路径 `D:\Aworker\anysearch-cli`。`docs/research/windows-acl-owner-only.md` § What this means for #711 有一句 pre-#323 roots 描述（无旧数据名字面），是历史调研记录，保留。
- `docs/release-notes/0.0.3.md`、`docs/acceptance-312.md`：0 处旧数据名。
- `eval-golden.json`、`eval-badcases.json`、`eval-looks.json`、`packages/store/eval-baseline.json`、`packages/store/eval-quarantine*.json`：0 处旧数据文件名。
- 唯一带旧名的是历史夹具 `scripts/test/fixtures/docs-hygiene/readme-en-dirty-ce90ad60.md` 的 `ANYSEARCH_MODEL_CACHE`；它是历史脏夹具，保留。
- 结论：**评测数据不需要改**；`docs/eval/` 证据卡按 `docs/agents/eval-evidence.md` 不可改写。

### 2.6 夹具

| 夹具 | 旧名字 | 处理 |
| --- | --- | --- |
| `scripts/test/fixtures/docs-hygiene/readme-en-dirty-ce90ad60.md` | `ANYSEARCH_MODEL_CACHE` | 历史脏夹具，保留 |
| `packages/store/fixtures/pathlint/red.md` | `~/.anysearch-cli/session` | **孤儿夹具**：`3f85fee8` 删了 `packages/store/test/ship-gate-pathlint.test.mjs`、`scripts/ship-gate-pathlint-detect.mjs`、`scripts/ship-gate-pathlint.config.json`，但留下 `packages/store/fixtures/pathlint/{red,green}.md`，全仓无读者。A 可顺手删整个 `pathlint/` 或改 `~/.ans/session`；B 可留 |
| `packages/store/fixtures/pathlint/green.md` | 无 | 保留 |

### 2.7 范围外（不要误伤）

- 宿主槽位/工具名前缀：`mcpServers.anysearch`、`mcp_servers.anysearch`、Antigravity 顶层 `anysearch` hook 组、Claude 插件名 `anysearch`、dsh 行 `anysearch-dsh-plugin`、`mcp__anysearch__*`。按 #1078 选 C，E 另开票。
- 外部 anysearch 信息源：`ANYSEARCH_API_KEY`、`ANYSEARCH_ENDPOINT`、`packages/retriever/src/providers/anysearch*.ts`、`providers/anysearch/*`、`api.anysearch.com`、`www.anysearch.com`。地图 #1068 Out of scope。
- 包名/scope：`@anysearch-cli/*`、根包名 `anysearch-cli`。地图 #1068 Out of scope，F 另开地图。
- 数据里的名字：schema 标签 `anysearch/...@N`、schema URI `anysearch://schemas/...`、OTel 属性 `anysearch.*`、HTTP 头 `x-anysearch-session-id`、PI 内部标识。地图 #1068 Out of scope。
- 日志前缀 `[anysearch]` 及变体。按 #1078 选 C，D 另开票。
- #311 旧三包安装布局迁移（`apps/cli/src/install-layout.ts`、`migrate-install.ts`、`commands/upgrade-install.ts`、`docs/upgrade.md` § Migrating from the Legacy Multi-Package Layout、`scripts/installed-acceptance.mjs` I 段）和 #301 旧 `~/.anysearch-cli/config.toml` 的 `env_key` 兼容：#1079 明确说不在 A/B/C 里，需要单独定。
- `ANYSEARCH_FAIL_OPEN`：只在 `scripts/ship-gate.mjs` 传、没人读的死名字；地图 #1068「Not yet specified」里，不在 #1081。

---

## 3. Git 历史先例与仓库规矩

### 3.1 以前的改名怎么处理文档、测试、脚本、历史记录

| 票 / PR | commit | 做了什么 | 对 #1081 的意义 |
| --- | --- | --- | --- |
| #323 / PR #341 | `cbefccab` | 配置根统一 `.ans`：改 `ans-paths.ts`、`ans-layout.ts`、CLI/MCP/plugin 入口、`scripts/ans-home.mjs`、`scripts/installed-acceptance.mjs`、README、`docs/*`、测试；`GLOSSARY.md` 新增「配置根」并把 `.anysearch` / `.anysearch-cli` 写进 `_Avoid_`；`CHANGELOG.md` 加 Unreleased 段 | 先例：**现行文档、测试、脚本跟着改；历史 CHANGELOG 里故意指旧路径的句子保持不动；Unreleased 段里描述本次发布的旧路径同步更新；`_Avoid_` 保留旧名当反词** |
| #378 / PR #383 | `af86708a` | skill 标识符 `anysearch` → `ans`：改 README、两份 SKILL.md、路由卡、测试；明确保留产品名、`anysearch-*` hook 前缀、`mcp__anysearch__` 命名空间、域名和工作流名 | 先例：**只改本票范围内的名字；范围外的名字明确保留** |
| #796 / PR #916 | `a7407016` | Claude 项目级 MCP `mcp.json` → `.mcp.json`：改 `hosts.ts`、host-wiring 测试、README、`docs/claude-integration.md`、`docs/mcp-server.md`；CHANGELOG 加新 Unreleased 段；新增 `docs/eval/claude-mcp-discovery-2026-12-05.md` 证据卡 | 先例：**现行文档/测试跟着改；CHANGELOG 只加新段；证据卡作为历史记录新增，不改旧证据** |
| #1042 / PR #1074 | `bff32873` | `eval-golden.json` 迁移 ip 5 条语料到 ip.patent，修墓碑指针 | 先例：**活评测语料可以迁移；迁移只动活数据，不重写历史证据** |
| #1039 / PR #1050 | `d6001201` | URL 策略样例从 `ip.global` 换成 `finance.news`：改 `url-candidates.ts`、`url-decision.ts`、测试、`docs/claude-integration.md` | 先例：**现行样例/文档/测试一起改** |
| #1064 / PR #1095 | `f32eeedd` | 归档 Tavily 调研记录到 `docs/research/`，更新 `upstream-unblock-registry.md` 与 CHANGELOG Unreleased | 先例：**调研记录归档到 `docs/research/`；CHANGELOG 只加 Unreleased 段，旧条目不改** |

### 3.2 仓库成文规矩

- `docs/agents/eval-evidence.md` § Location and naming：「Once an evidence card lands, do not rewrite its evidence (fixing typos or broken pointers is fine).」→ `docs/eval/` 证据卡不改。
- `docs/agents/gate-rules.md` § Merge → Docs-only exception：`docs/eval/` 是 evaluation evidence，tests read it，不算 documentation。→ 评测证据是活测试输入，但按上一条不改写。
- `docs/agents/domain.md` § Decision history：ADR 不再保留为文档；重要决定写在代码旁的 `Design:` 注释里。→ #1079 已要求 `ans-paths.ts` / `migration-backup.ts` 附近写 `Design:` 注释说明为什么删 #323、为什么保留 #310；#1081 可沿用。
- `CHANGELOG.md` 顶部 #1024 条目：「**`CHANGELOG.md`**：只加本段 `Unreleased`；旧条目和版本段未改。」→ 历史 CHANGELOG 不改。
- `docs/acceptance-312.md` § 二 事后注记：「当时跑出来的结论没改，这里只补范围。」→ 历史验收记录只追加注记，不改原文。
- `docs/agents/issue-tracker.md` / 地图 #1068 Notes：调研结论放本地 `research/<name>` 分支，票里只留指针；不推送、不开 PR、不合并。

### 3.3 补充先例（子代理 git 调研）

- #424 / PR #434（`bd5e4cc1`）删 Cursor：CHANGELOG 新段写「旧条目照旧提 Cursor：那是当时发布记录，不回改」。
- #428 / PR #443（`25f440d4`）：带日期的历史记录 `docs/eval/ip-corpus-probe-2026-11-07.md` 不回改。
- #238 / PR #247（`1982c346`）：历史记录改措辞但版本号、日期、命令、配置键、文件路径、issue 号原样保留。
- #665 / PR #708（`9eff4310`）：证据卡只修坏指针/过时句，不改证据。
- #507 / PR #524（`68486618`）：`docs/acceptance-312.md` 只加事后注记「当时跑出来的结论没改，这里只补范围」。
- #878 / PR #884（`7e2c9824`）：`docs/acceptance-267.md` 可修失效命令，结论不改。
- #88 / PR #98（`f42809e4`）：过期 CHANGELOG 节加横幅说明，事实不改。
- #1014 / #1015 / #1016 决定：不重写历史 CHANGELOG/旧证据卡、不加 superseded 指针；registry 追加状态更新；旧快照补范围用带日期事后注记/新卡。
- #862 / PR #866（`cc2102b0`）+ `cffcfcc0`：`shouldAllowUrl` 代码引用清零，CHANGELOG 历史记录保留。
- #311 / PR #342（`deba698b`）、#301 / PR #333（`029fcf69`）：迁移对象本身的旧名字保留；#1079 已把 #311/#301 划出本票。
- ADR 拆除 `5593fe05`：`docs/adr/` 104 → 0，不留档；后续 `3e03e19b` 在证据卡加注「ADR 编号是历史名，不再解析」；机械删 CHANGELOG 的 ADR 字样留下空括号，后由 `9ed94aa1` 清理——教训是历史引用保留名字 + 加注，不机械擦除。
- #1015 的文档边界：「只在确实过期时改」针对的是文档；先例里没有把现行测试临时名当历史记录保留的做法。

---

## 4. 联网调研：成熟项目的心智模型

两轮 atomcode 联网调研（串行，Exa + Tavily + AnySearch 可用时三引擎交叉；第二轮部分引擎未挂载，已注明降级为多信源交叉）结论如下。

### 4.1 第一轮：重命名本地数据文件、删除旧名兼容时怎么做

**核心心智模型：兼容策略跟着「用户基数」走，不是跟着「技术整洁度」走。**

| 策略 | 适用前提 | 典型对象 | 旧名处理 | 代表 |
| --- | --- | --- | --- | --- |
| 硬切（no shim） | 零用户 / 无已部署产物 | 包名、CLI、env var、state 目录 | 完全不读，诚实失败 | onpar ADR-0018；DeepSeek-TUI v0.9.0 删 shim |
| 静默迁移（startup rename） | 用户磁盘上已有旧名数据 | SQLite 库、设置文件、目录布局 | 启动时幂等原子 rename，旧名消失 | fletch、pando、Roo-Code、Groadmap、Renovate |
| 弃用窗口（warn → remove） | 有外部开发者/配置面消费者 | config key、CLI flag、API 字段 | 旧名继续工作 + WARN，N 个版本后移除 | Pants（1 minor）、Vector（2 minor）、Skaffold（6mo）、GitLab（审批制） |

**分项做法**：

- **数据文件迁移纪律**（fletch / pando / Roo-Code / Groadmap 一手代码高度同构）：幂等 + 可重试（旧存在且新不存在才动作）；原子 rename；SQLite `-wal`/`-shm` sidecar 一起走；跨卷 copy-then-remove；新旧同时存在时「当前数据永远赢」，绝不覆盖；迁移发生时打一条 info/warn 日志。
- **文档**：重命名组件时「删旧名页面、建新名页面、旧名加 alias 重定向，新名标题追加 `(formerly OldName)`」（Vector DEPRECATION_POLICY）；弃用信息进结构化数据（Vector `deprecation.d/`、GitLab `data/deprecations`）；重大改名写 ADR，记录「什么会证伪这个决策」和「被拒绝的备选方案」（onpar ADR-0018）；升级指南给 before/after 示例。
- **测试与评测数据**：改名 ≠ 改期望。onpar 发现改名后「测试仍然全绿但保证已失效」——两个负面测试在名字改掉后 vacuously pass，必须人为注入一次违规、确认测试真的会红来复验。golden/eval 数据不可变版本化（`golden_v1.jsonl` / `golden_v2.jsonl`，发布后不改，typo 修复也是新版本；每个版本旁放 `MIGRATION.md`；旧评测结果永远指向旧版本 hash）。改期望而不改代码的 diff 应被拦截。
- **脚本与 CI**：两遍法——Pass 1 立即改基础设施（CI、systemd、包源），Pass 2 批量改文档；随后加一条 pre-commit lint 规则，检出任何新提交里出现的旧名，防止从旧文档复制粘贴的人把死名带回来。配置文件里的路径字符串（`package.json` bin、Dockerfile COPY、workflow run、CODEOWNERS）是改名后 CI 变红的最大来源。被 5+ 个测试引用的数据文件是 load-bearing，不能随手移动。替换顺序：一个名字是另一个的子串时先替换长名；跑第二遍应报零改动，否则模式不幂等。
- **历史记录**：批量 sweep 明确排除 changelog 等历史性文件——那是历史记录不是活引用。git 本身不存储 rename，靠启发式检测；用 `git mv` 而非 delete+recreate 提交，配合 `git log --follow` / `git diff -M` 保住可追溯性。收尾标准：**代码面归零、历史面保留**。

**来源**：fletch `database/connection.rs`、Renovate Config Migration、Pants Deprecation Policy、GitLab 弃用指南、onpar ADR-0018、dazlarus fork 重命名复盘、HN #49629879、Vector DEPRECATION_POLICY、Deptrac Upgrade Guide、AI Evals Dataset Versioning、MLflow Evaluation Datasets、Surviving a Repo Rename at Scale、pando `legacy_database.go`、Roo-Code `migrateSettings.ts`、Skaffold 弃用政策、JIPipe SettingsMigration、Groadmap MigrateLegacyLayout、chelseatroy.com git rename 检测、jaytank/hashnode CI 路径坑。

### 4.2 第二轮：改名后旧名字残留怎么处理

**核心心智模型：运行面（代码、测试、脚本、CI、文档）里的旧名字必须清干净并用门禁防止回流；历史面（git 历史、CHANGELOG、迁移脚本、过期快照/证据）刻意保留旧名字。**

- **该改的运行面**：
  - 代码与测试：包括测试 fixture、`vi.mock` 路径、测试注释。langfuse `structure:move` PR 是反例：tsc 全绿但 3 个 `vi.mock` 旧路径残留，6 个测试直接失败——类型检查证明不了字符串残留；硬切断派专门写「改名回归测试」（如 gstack `no-stale-*.test.ts`，grep 扫 bin/scripts/docs/test，命中即 CI 失败）。
  - 脚本与 CI 配置：`package.json` 的 `bin`/`exports`、Dockerfile `COPY`、workflow `working-directory` 等纯字符串，编译器和 import 检查都不覆盖。
  - 面向用户的文档：删旧名页面、建新页、加 redirect 别名、标题加 `(formerly OldName)`；RAG 类项目用 `Glossary.md` 做唯一术语权威，改名时同步更新。
  - 评测数据与快照：fixture/golden file 的清理原则是「删除 fixture 所代表的行为，和删除 fixture 放在同一个 PR」；快照更新是源码变更而非家务事，CI 只能跑一次性 drift check（`--updateSnapshot` + `git diff --exit-code`），绝不允许 bot 自动提交快照重写。fixture 是否可删看三点：owner 还在不在、有无 live 引用、替代覆盖是否已就位。
- **该保留的历史面**：
  - Git 历史：绝不 rewrite 共享历史去「擦掉」旧名；`git log --follow`、`git log -S/-G`、`git blame -C` 本来就为跨改名追溯设计。
  - CHANGELOG / 迁移脚本 / 老 migration 脚本：gsd-core 门禁白名单写得最清楚——`CHANGELOG.md`、`.changeset/`、以及「migration 脚本本身就是改名的执行者，自我引用是预期行为」。gstack 测试注释：「如果你发现自己在往白名单里加非历史文件，说明你该去修改名本身」。
  - 兼容层中的旧名（兼容期派）：ESP-IDF `sdkconfig.rename` 映射文件、Vector `deprecation.d/` fragment、Pinot `@Deprecated AUTH_MODE_LEGACY` 常量——旧名在这里是数据，不是残留。
  - eval 证据 / 点位快照：stave 的 Makefile 排除 `testdata/`（「e2e justify.md 是时点证据」）和 memory 类文件（「可携带历史上下文」）。
- **防回流三层防线**：
  1. 权威清单：机器可读的「旧名 → 新名 → 豁免文件 → 豁免理由」表（OSU BUX `deprecated-classes.json`、naming gate 从 `docs/naming.md` 读 retired terms、FreeCLI 随发布物带 key catalog）。清单消失 = 门禁失效，所以测试断言「表为空是失败不是通过」。
  2. CI grep/tokenizer 门禁：只扫旧名会「复活」的表面（字符串字面量、路由、文件名、命令名），不扫散文和注释；豁免必须就地写理由（如行内标记 `dead-words-ok: <reason>`），且豁免清单只准缩短不准增长（ratchet/baseline 模式）。
  3. 自检与过期即失败：扫描器自检（故意埋一个旧名，扫不出来就 exit 2 拒绝「洗绿」）；到期版本一到，检查直接失败直到旧名消失。
- **落到本仓库的建议**：在 `scripts/` 加一个 `check-old-names.mjs`（或 `check-glossary-renames.mjs`）：grep 旧名，白名单 = CHANGELOG / `docs/eval` 证据 / `docs/research` 归档 / 历史夹具 / 迁移脚本；旧名→新名映射写进 `GLOSSARY.md` 一个专节或脚本常量；纳入 `pnpm gate` / CI；扫描器自检；白名单只减不增。

**来源**：Vector Deprecation Policy、Renovate Config Migration、ESP-IDF Deprecated Options、SQLite How To Corrupt An SQLite Database、WhatWorks pnpm monorepo rename、gsd-core `lint-legacy-dir-name.cjs`、gstack `no-stale-gstack-brain-refs.test.ts`、OSU BUX deprecated-classes MR、langfuse structure:move PR、PathMend、Pinot code-review-principles、QASkills Jest 快照清理 CI。

### 4.3 对本仓的映射

- 本仓是「零用户硬切」窗口（#1068 前提）：不需要给旧名做别名/迁移；但**历史面保留**和**运行面清干净**这两条都适用。
- 本仓已有 `GLOSSARY.md` + `scripts/check-*.mjs` 守卫惯例，适合加旧名 grep 门禁；白名单正好对应 `CHANGELOG.md`、`docs/eval/`、`docs/research/`、`scripts/test/fixtures/docs-hygiene/*-ce90ad60.md`、`docs/acceptance-267.md`、`GLOSSARY.md` 的 `_Avoid_`、`packages/store/fixtures/pathlint/red.md`（如果保留旧名示例）。
- 本仓的 `docs/eval/` 证据卡规则与「历史面保留」一致；`docs/acceptance-267.md` / `docs/acceptance-312.md` 是时点验收记录，按历史面保留。

---

## 5. A vs B 对比与推荐

| 维度 | A（推荐，加边界） | B |
| --- | --- | --- |
| 现行文档 | 全改（现行行为文档 + 删旧布局章节） | 只改描述现行行为的文档；旧布局章节可能仍留着（与 #1079 删兼容冲突） |
| 13 个直接测试 | 改/删旧断言，补负向测试 | 同 A |
| 41 个临时库名测试 | 顺手改 `ans.db`（111 处） | 不动 |
| 现行脚本 | `ans-home.mjs`、`installed-acceptance.mjs`、`dsh/recall/preflight-cli` 临时名、`preflight-test.mjs` 一起改 | 只改必须改的（`ans-home.mjs`、H/H2/H3 删除、`preflight-test.mjs` 保留 `ANS_MODEL_CACHE`）；临时名不动 |
| 历史记录 | 不动（CHANGELOG 旧条目、验收记录、eval 证据、research 归档、历史夹具） | 同 A |
| `git grep anysearch.db` 结果 | 只剩历史记录/夹具/旧兼容说明（可加白名单门禁） | 仍命中 41 个测试文件 111 处，无法加干净门禁 |
| 改动量 / 风险 | 41 个测试文件机械替换；风险低，但 diff 大、可能与其他分支冲突 | diff 小；但旧名残留多，后续审计/agent 容易误读 |
| 先例 | #323、#796、#1042、#1039 都是现行面跟着改、历史面保留 | 没有找到「只改断言、临时名不动」的明确先例 |
| 联网调研 | 符合「运行面清干净 + 历史面保留 + 门禁防回流」 | 运行面仍留旧名，不符合「代码面归零」 |

**残留数字（子代理审计）**：7 个旧名字基线共 93 文件 / 376 处（lockfile 0）。`.anysearch` 原始 68 文件 / 402 处，其中真旧目录/旧路径 23 文件 / 149 处（含 `.anysearch-cli` 16 文件 / 50 处），其余 123 处是外部域名、130 处是属性访问/宿主槽位/展开语法。`anysearch.db.pre-migration` 字面 0 处；实际备份命名是 `<dbPath>.pre-migration.db` / `.json`。A 最佳情况（源码注释/帮助/错误文案、`.gitignore`、pathlint 夹具也改）剩 5 文件 / 28 处：`CHANGELOG.md` 20、`docs/acceptance-267.md` 1、`scripts/test/fixtures/docs-hygiene/readme-en-dirty-ce90ad60.md` 1、`GLOSSARY.md` `_Avoid_` 2、`scripts/installed-acceptance.mjs` `strayLegacy` 4；B 最佳情况 52 文件 / 152 处。若 A 不纳入源码注释/帮助/错误文案、`.gitignore`、pathlint 夹具，A 残留 23 文件 / 50 处。`docs/research/windows-acl-owner-only.md` 的 pre-#323 描述不含旧数据名字面，不计入这 376 处。

**推荐 A 的理由**：

1. **先例一致**：#323 改 `.anysearch` → `.ans` 时，现行文档、测试、脚本、GLOSSARY `_Avoid_` 都跟着改；历史 CHANGELOG 里故意指旧路径的句子保持不动；Unreleased 段同步更新。A 就是这套做法的延续。
2. **41 个临时名是纯机械替换**：没有发现这 41 个里有故意用旧名验证旧行为的测试；改完 `git grep anysearch.db` 只剩历史记录/夹具，后续审计和 agent 不会被 111 处噪音误导。
3. **符合成熟项目心智模型**：两轮 atomcode 调研都指向「运行面清干净、历史面保留、门禁防回流」；B 会让运行面继续留旧名，无法加干净门禁。
4. **成本可控**：41 个文件 111 处都是 `join(dir, "anysearch.db")` 之类的临时路径；风险主要是 diff 大和合并冲突，不是行为风险。实现时可以按包分批（cli / mcp / kernel / store / plugin / scripts）提交，便于 review。

**A 需要写死的边界**（避免把 A 理解成「全仓无脑替换」）：

- 历史记录不改：`CHANGELOG.md` 旧条目、`docs/acceptance-267.md`、`docs/eval/*`、`docs/research/*`、`scripts/test/fixtures/docs-hygiene/*-ce90ad60.md`。
- `GLOSSARY.md` `_Avoid_` 保留 `.anysearch` / `.anysearch-cli` 作为反词。
- 范围外不碰：宿主槽位/工具名前缀、外部 `api.anysearch.com` / `providers/anysearch`、`@anysearch-cli/*` 包 scope、`docs/upgrade.md` 的 #311 段、`ANYSEARCH_FAIL_OPEN`。
- `scripts/installed-acceptance.mjs` A 段 `strayLegacy` 保留（它是「旧目录不该出现」的负向断言，不是旧名残留）。
- `packages/store/fixtures/pathlint/red.md` 是孤儿夹具（pathlint 测试/检测器已在 `3f85fee8` 删除，全仓无读者），A 可顺手删整个 `pathlint/` 或把 `~/.anysearch-cli/session` 改 `~/.ans/session`；不改也不影响测试。
- 删旧兼容测试时补负向测试：旧 `~/.ans/anysearch.db` 存在时仍返回 `ans.db`；旧 `.anysearch` / `.anysearch-cli` 存在时不再读取/迁移；旧 `ANYSEARCH_MODEL_CACHE` 不再生效（没有 fallback）。这是 atomcode 第一轮提醒的「负向断言空转」防线。

**C 的其他可能**：

- C1：A 但不改 41 个临时名（等于 B + 文档全改）——不推荐，理由同上。
- C2：A + 加旧名 grep 门禁（推荐作为 A 的落地配套，见 § 7）。
- C3：A + 把 `anysearch.db` 加进 `GLOSSARY.md` `_Avoid_`——可选；词表规则说只收领域词，但 `_Avoid_` 已有 `.anysearch` / `.anysearch-cli`，加不加看维护者偏好。

---

## 6. 逐项处理清单

### 6.1 文档

**改**：

- `docs/ans-layout.md`：按 § 2.2 表改；删 § Legacy Directory Migration、§ Failure Handling and `.layout.json`、§ After Upgrading to `.ans`；重写 § Scope Notes and Breaking Change。
- `docs/mcp-server.md`：删 cross-project list 段的 old layout 句；`ANS_DB_PATH` 默认改 `~/.ans/ans.db`。
- `docs/rag-adapters.md`：两处默认 `~/.ans/anysearch.db` → `~/.ans/ans.db`。
- `docs/chat-sessions.md`：Related Docs 的 `anysearch.db` → `ans.db`。
- `docs/upgrade.md`：`--db` 默认 `~/.ans/anysearch.db` → `~/.ans/ans.db`；§ Migrating from the Legacy Multi-Package Layout 保留（#311 另定）。
- `README.md` / `README.zh-CN.md`：Antigravity IDE 行 `.antigravity/rules/anysearch.mdc` → `.antigravity/rules/ans.mdc`。
- `docs/antigravity-integration.md`：`anysearch-pending.jsonl` → `ans-pending.jsonl`；`anysearch.mdc` → `ans.mdc`；顶层 `anysearch` hook 组名保留（E 范围）。
- `docs/per-platform-verification.md`：`.antigravity/rules/anysearch.mdc` → `.antigravity/rules/ans.mdc`。
- `docs/domains.md`：删 `<project>/domains/` 旧回退句；Related Docs 链接说明更新。
- `docs/limitations.md`：§ Known limitations 的 `rag.adapter = "fts"` 条删「and the pre-#323 roots while they exist」；保留 `scripts/ship-gate.mjs` 的 `stepDocClaims` 固定短语。
- `apps/plugin/AGENTS.md`：删 pre-#323 `.anysearch/config.toml` 句；保留 `## Capabilities` / `## Fail-open` / `## Namespace conventions` 等被 `capability-table.test.ts` / `capability-drift.test.ts` 检查的段落；改完先 commit 再跑 `capability-drift.test.ts`。
- 可选：`docs/ans-layout.md` 开头「Earlier versions split state across `~/.anysearch` and `~/.anysearch-cli`…」历史语境句可改写（A）或保留（B）；`.install-migrations/` 行属于 #311，保留。

**不改**：

- `CHANGELOG.md` 旧条目（只加新 Unreleased 段）。
- `docs/acceptance-267.md`、`docs/acceptance-312.md`。
- `docs/eval/*`、`docs/research/*`。
- `GLOSSARY.md` 的 `_Avoid_`（保留旧名反词）。
- `docs/codex-integration.md` 的 `[mcp_servers.anysearch]`、`docs/claude-integration.md` / `docs/codebuddy-integration.md` 的 `mcpServers.anysearch`、`docs/antigravity-integration.md` 的顶层 `anysearch` hook 组、`mcp__anysearch__*`（E 范围）。
- `docs/limitations.md`、`docs/vertical-domains.md`、`providers/anysearch/README.md` 的外部域名（Out of scope）。
- `docs/upgrade.md` § Migrating from the Legacy Multi-Package Layout（#311 另定）。

### 6.2 测试

**13 个直接文件**：按 § 2.3 表逐个改/删；删除旧兼容测试时补负向测试：

- `packages/store/test/ans-paths.test.ts`：补「`~/.ans/anysearch.db` 存在时 `ansDbPath` 仍返回 `~/.ans/ans.db`」；补「`.anysearch` / `.anysearch-cli` 存在时不再回退」。
- `packages/store/test/ans-home-parity.test.ts`：补 `ans-home.mjs` 与 `ans-paths.ts` 在旧文件存在时都返回 `ans.db` 的 parity 断言。
- `apps/mcp/test/server.test.ts`：`cold-HOME default boot` 断言 `~/.ans/ans.db`。
- `apps/plugin/test/antigravity-contract.test.ts` / `plugin.test.ts`：`ans-pending.jsonl` / `ans.mdc`。
- `packages/embedding/test/embedding.test.ts` / `apps/mcp/test/summary-rebuild-mcp.test.ts` / `packages/retriever/test/redact.test.ts`：`ANS_MODEL_CACHE`；`summary-rebuild-mcp.test.ts` 的 M5 skip 文案同步改。
- `packages/store/test/ans-layout.test.ts`：整文件删。
- `config-llm-status.test.ts` / `config-llm-write.test.ts` / `chat-config-fault.test.ts` / `recall-http-scope.test.ts`：删旧布局用例。

**4 个 domains 回退测试**：`apps/cli/test/domain-search-dirs.test.ts`、`packages/store/test/url-policy.test.ts`、`apps/plugin/test/project-scope.test.ts`、`apps/plugin/test/post-work.test.ts` 的旧 `<project>/domains` 夹具改到 `.ans/domains`；3 个旧夹具文件 `apps/plugin/test/policy.test.ts`、`url-gate-policy.test.ts`、`golden.test.ts` 建议顺手改。

**41 个临时库名文件**：按 § 2.3 列表把 `anysearch.db` 改成 `ans.db`（111 处）；`apps/plugin/test/server-sandbox.ts` 的注释和 `durableDb` 一起改；`packages/store/test/eval-gate.test.ts` 的注释一起改。建议按包分批提交，便于 review。

**不受影响、不要误删**：

- `apps/cli/test/doctor-data.test.ts`、`packages/store/test/pre-migration-backup.test.ts`、`packages/store/test/content-column-migration.test.ts`：测 #310，保留。
- `apps/cli/test/e2e.test.ts` 的 doctor `库布局` 断言：保留（#1079 保留 doctor 两行）。
- `apps/cli/test/upgrade-command.test.ts` 的 prune 快照断言：保留（#310 保留）；只改临时库名。
- `scripts/installed-acceptance.mjs` A 段 `strayLegacy`：保留（负向断言）。

### 6.3 脚本

- `scripts/ans-home.mjs`：`ansDbPath` → `ans.db`；删 `pathInUse` / `LEGACY_*` / 旧回退；`ansDataDirPath` 简化为只拼 `.ans`；`ansAttributionRoot` 跟着简化；更新文件头注释。
- `scripts/installed-acceptance.mjs`：删 H / H2 / H3；保留 A 段 `strayLegacy`；A 段和 Windows ACL 段的临时 `anysearch.db` → `ans.db`。
- `scripts/dsh-approval-acceptance.mjs`、`scripts/recall-acceptance.mjs`、`scripts/test/preflight-cli.test.mjs`：临时库名 → `ans.db`。
- `scripts/preflight-test.mjs`：`makeTestHome()` 保留 `ANS_MODEL_CACHE`；补测试（可在 `scripts/test/preflight-cli.test.mjs` 里断言 `ANS_MODEL_CACHE` 不被剥离、其他 `ANS_*` 仍被剥离）。
- `scripts/ship-gate.mjs`：通过 `ans-home.mjs` 自动跟随；`ANYSEARCH_FAIL_OPEN` 不在本票。
- `scripts/install-smoke.mjs`：无旧数据名；包名不碰。
- `.gitignore`：删/改 `.anysearch/`、`.anysearch-cli/` 的「升级期间还会读」注释；`.antigravity/rules/anysearch.mdc` 注释随 #1078 更新。
- `packages/store/src/eval/cli.ts`：注释 `~/.ans/anysearch.db` → `ans.db`。
- `scripts/installed-acceptance.mjs` F 段保留；I/J 段（#311）范围外。
- 文档守卫：改完跑 `node scripts/check-docs-hygiene.mjs`、`node scripts/check-docs-install.mjs`、`node scripts/check-skills.mjs`、`node scripts/check-workflows.mjs`、`node scripts/check-url-policy.mjs`、`node scripts/check-version-lockstep.mjs`。

### 6.4 评测数据与夹具

- `docs/eval/*`、`docs/research/*`、`eval-*.json`、`packages/store/eval*`：0 处旧数据名，不改。
- `scripts/test/fixtures/docs-hygiene/readme-en-dirty-ce90ad60.md`：历史夹具，保留。
- `packages/store/fixtures/pathlint/red.md`：孤儿夹具（pathlint 测试/检测器已删，全仓无读者），可顺手删整个 `pathlint/` 或把 `~/.anysearch-cli/session` 改成 `~/.ans/session`（仍是 tilde 路径违规）；不改也不影响测试。

### 6.5 历史记录与 GLOSSARY

- `CHANGELOG.md`：只加新 Unreleased 段，说明：
  - 3 个数据文件名改名 + `ANYSEARCH_MODEL_CACHE` → `ANS_MODEL_CACHE`；
  - 旧 `.anysearch` / `.anysearch-cli` 目录不再读取/迁移（#1079）；
  - 旧 `anysearch.db` / `anysearch-pending.jsonl` / `anysearch.mdc` / `ANYSEARCH_MODEL_CACHE` 不再兼容；
  - 保留 #310 旧库 schema 迁移前备份 + doctor 迁移诊断 + prune 删前快照；
  - 旧条目和版本段不改。
- `docs/acceptance-267.md`、`docs/acceptance-312.md`：不改。
- `docs/eval/*`、`docs/research/*`：不改。
- `GLOSSARY.md`：`_Avoid_` 保留 `.anysearch` / `.anysearch-cli`；是否加 `anysearch.db` 等文件名见 § 8。
- `Design:` 注释：按 #1079 在 `ans-paths.ts` / `migration-backup.ts` 附近写「为什么删 #323 旧目录兼容、为什么保留 #310 schema 迁移备份」；可顺带写「为什么改名 `ans.db`、为什么不做向下兼容」。

### 6.6 防回流门禁（建议作为 A 的配套）

- 新增 `scripts/check-old-names.mjs`（或 `check-glossary-renames.mjs`）：
  - 扫描旧名：`anysearch.db`、`anysearch-pending.jsonl`、`anysearch.mdc`、`ANYSEARCH_MODEL_CACHE`、`.anysearch/`、`.anysearch-cli/`、`~/.anysearch`、`~/.anysearch-cli`（注意排除 `api.anysearch.com`、`www.anysearch.com`、属性访问 `*.anysearch`、包名 `@anysearch-cli/*`、宿主槽位 `mcpServers.anysearch` 等范围外名字）。
  - 白名单：`CHANGELOG.md`、`docs/acceptance-267.md`、`docs/acceptance-312.md`、`docs/eval/**`、`docs/research/**`、`scripts/test/fixtures/docs-hygiene/*-ce90ad60.md`、`GLOSSARY.md` 的 `_Avoid_` 行、`packages/store/fixtures/pathlint/red.md`（若保留）、`scripts/installed-acceptance.mjs` 的 `strayLegacy` 行、旧兼容删除前的过渡期可临时加 `packages/store/src/ans-layout.ts` / `ans-paths.ts` 等（删除后从白名单移除）。
  - 自检：故意埋一个旧名，扫不出来就 exit 2；白名单只减不增（ratchet）。
  - 纳入 `pnpm gate` / CI `check-build`；先以 `scripts/test/check-old-names.test.mjs` 自测。落地要改 `scripts/preflight-test.mjs` 的 `gateGroups()`（加 shared 组）、`.github/workflows/ci.yml`（加一步）；可照 `scripts/check-url-policy.mjs`（`git ls-files` 全仓 + `ANS_CHECK_URL_POLICY_ROOT`）或 `scripts/check-docs-hygiene.mjs`（`--base` diff + `ANS_CHECK_DOCS_HYGIENE_ROOT`）写。
- 如果不想新增脚本，至少把 `git grep` 审计写进实现票的验收步骤；但门禁能防「从旧文档复制粘贴」回流，符合 atomcode 第二轮调研的成熟做法。

---

## 7. 落地顺序与验证

1. **先做代码改名 + 删兼容**（#1078 / #1079 的实现票）：`ans-paths.ts`、`ans-layout.ts` 删除、`migration-backup.ts` 拆分、入口调用删除、`scripts/ans-home.mjs`、`scripts/preflight-test.mjs` 保留 `ANS_MODEL_CACHE`。
2. **再做文档/测试/脚本/夹具**（本票 #1081 的落地）：按 § 6 清单；文档改动和代码改动可以同一 PR 或分 PR，但测试必须跟代码同一提交/PR，避免中间态红。
3. **补负向测试 + 门禁**：旧名被忽略的负向测试；`check-old-names.mjs`（可选但推荐）。
4. **验证命令**（实现后跑）：
   - `node scripts/check-docs-hygiene.mjs`
   - `node scripts/check-docs-install.mjs`
   - `node scripts/check-skills.mjs`
   - `node scripts/check-workflows.mjs`
   - `node scripts/check-url-policy.mjs`
   - `node scripts/check-version-lockstep.mjs`
   - `pnpm -C packages/store test`
   - `pnpm -C packages/kernel test`
   - `pnpm -C packages/embedding test`
   - `pnpm -C packages/retriever test`
   - `pnpm -C apps/cli build` 后再 `pnpm -C apps/cli test`（`e2e.test.ts` 跑 `dist/`）
   - `pnpm -C apps/mcp test`
   - `pnpm -C apps/plugin build` 后再 `pnpm -C apps/plugin test`（`antigravity-contract.test.ts` 跑 `dist/hooks/adapters/antigravity.cjs`）
   - `node scripts/installed-acceptance.mjs`（H/H2/H3 删除后）
   - `pnpm gate`（或按 `docs/agents/gate-rules.md` 的 push/merge 门禁；`@anysearch-cli/store` 单包约 4m15s，工具超时设 0 或 ≥ 600s/900s）
   - `git grep -n -E 'anysearch\.db|anysearch-pending\.jsonl|anysearch\.mdc|ANYSEARCH_MODEL_CACHE'` 审计：只剩历史记录/夹具/白名单。
   - `git grep -n -E '\.anysearch(-cli)?([^A-Za-z0-9_.-]|$)'` 审计：排除外部域名/属性访问/包名后，只剩历史记录/夹具/白名单。

---

## 8. 开放问题 / 后续票

- **#1080 新名字票**：本报告按 `ans-pending.jsonl`、`ans.mdc`、`ANS_MODEL_CACHE` 写；如果 #1080 改口径，本报告的替换目标跟着改，但「运行面全改、历史面不动」的结论不变。
- **#1079 兼容删除**：H/H2/H3 删除、`ans-layout.ts` 删除、`ans-paths.ts` 旧回退删除、`migration-backup.ts` 拆分是 #1079 的实现范围；#1081 只决定文档/测试/脚本/评测/历史记录怎么跟。
- **#311 / #301**：#1079 明确不在 A/B/C 里；`docs/upgrade.md` 的 #311 段和 `scripts/installed-acceptance.mjs` I 段保留；#301 旧 `env_key` 兼容如果也要删，另开票。
- **E 票（宿主槽位/工具名前缀）**：`mcpServers.anysearch`、`mcp_servers.anysearch`、顶层 `anysearch` hook 组、`mcp__anysearch__*` 不在本图；本报告只提醒不要误改。
- **F 地图（包名/scope）**：`@anysearch-cli/*` 不在本图。
- **`ANYSEARCH_FAIL_OPEN`**：地图 #1068「Not yet specified」里的死名字；要不要顺手删，另定。
- **`GLOSSARY.md` `_Avoid_` 是否加 `anysearch.db` 等文件名**：现有 `_Avoid_` 已有 `.anysearch` / `.anysearch-cli`；词表规则说只收领域词，但 `_Avoid_` 已含路径反词。建议保留现有两条；是否加文件名由维护者定。
- **门禁脚本**：`scripts/check-old-names.mjs` 是否纳入本票实现，还是另开票；建议纳入本票或紧随的实现票，否则 41 个临时名改完后仍可能回流。

---

## 9. 调研指针

- 本地调研分支：`research/old-names-docs-tests-1081`，文件 `docs/research/old-names-docs-tests-1081.md`（本文件）。
- 相关票：#1068（地图）、#1069（名字盘点）、#1070（命名历史）、#1071（影响面）、#1072（CLI 命名联网调研）、#1078（改名范围）、#1079（兼容删除程度）、#1080（新名字）、#1081（本票）。
- 前序调研分支：`research/anysearch-names-inventory`、`research/anysearch-naming-history`、`research/anysearch-rename-blast-radius`、`research/cli-data-naming-conventions`、`research/anysearch-rename-scope-1078`、`research/compat-removal-depth`。
- 联网调研原始记录：`C:\Users\Administrator\.capy\work\issue-1081\atomcode-research-1.md`、`atomcode-research-2.md`（本地工作目录，不在仓库内）。
- 子代理报告（已完成，已并入本文）：`C:\Users\Administrator\.capy\work\issue-1081\subagent-docs-history.md`、`subagent-tests.md`、`subagent-scripts-eval.md`、`subagent-git-precedents.md`、`subagent-residual-audit.md`。另有 1 个 fresh 机器子代理（评测证据规则）因组织无 Capy credits 暂停，未使用其结论。
