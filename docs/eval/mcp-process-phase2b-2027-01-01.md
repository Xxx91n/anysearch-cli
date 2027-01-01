Evidence for **#1136** (parent spec **#1120** §6): Phase 2b MCP 进程与内存快照，22 个 jam（真实 Capy 环境，安装的还是 Phase 0 的 0.4.0+a2b9403c）；entry family: `mcpBridge` / `mcpDaemon` / `cmdWrappers` / `ansMcpPaired`。Raw JSON: [docs/eval/mcp-process-phase2b-2027-01-01.json](mcp-process-phase2b-2027-01-01.json)（真实环境只读快照，和卡同名）、[docs/eval/mcp-process-phase2b-sandbox-2027-01-01.json](mcp-process-phase2b-sandbox-2027-01-01.json)（补充的隔离沙箱探针原始数据）。

## Trigger

#1136 要在真实 Capy 多 jam 环境验收 Phase 2b：薄 stdio 桥 + 共享 daemon（`mcpDaemon`=1/当前领域、`mcpBridge`=活跃 jam 数、88 jam=177 进程、每桥 ≤ 35 MB、daemon 空闲 ≤ 80 MB、88 jam 总 private ≤ 3.5 GB、31 分钟空闲退出、重拉 ≤ 2.5 s、真实联网 5 工具、Windows Job Object/Capy 退出、真实升级、真实模型超时、延迟）。

量之前的状态：真实 Capy 还是旧构建 0.4.0+a2b9403c，Capy 配置还是 `ans.cmd mcp`（没有桥、没有共享 daemon、没有 `~/.ans/mcp` 发现目录）。当前 main HEAD 427f978b 没有已发布的新 npm 版本可装，真实环境没法切到 2b。所以这张卡分开记：真实环境只读快照（现状）+ 预构建新构建（0.4.0+5c8d29ad-dirty，没重新编译）在隔离沙箱里的桥 / daemon 实测。真实 Capy 多 jam 的 2b 没跑，表里写明。

## Method

- Date: 2027-01-01（UTC+8）。
- Script: `scripts/collect-mcp-processes.ps1`（只读；只写本卡旁边的原始 JSON，没有改代码、数据库或配置）。
- Endpoint / request body: 真实环境快照不适用（本地只读 PowerShell 脚本，没有网络请求）；沙箱里的 5 工具调用走 `tools/call` JSON-RPC，经桥转发到共享 daemon，参数见下。
- Command:

  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\collect-mcp-processes.ps1 -Samples 3 -IntervalMs 1000 -OutJson docs\eval\mcp-process-phase2b-2027-01-01.json
  ```

- 真实环境快照：`capturedAt=2027-01-01T11:41:31.2265507+08:00`，N=22（来源 `derived`），安装构建 `0.4.0+a2b9403c`，Node `v24.22.1`，OS `Windows 11 IoT 企业版订阅 LTSC 10.0.26100`（AMD64）。
- 沙箱探针命令（脚本源码嵌在 `mcp-process-phase2b-sandbox-2027-01-01.json` 的 `probeScripts` 里；探针在临时用户根（`USERPROFILE` / `HOME`）和临时库里跑，不读写真实 `~/.ans`）：

  ```text
  node C:\Users\Administrator\.capy\work\accept\phase2b-sandbox.mjs
  node C:\Users\Administrator\.capy\work\accept\job-object-test.mjs
  node C:\Users\Administrator\.capy\work\accept\idle30-start.mjs
  node C:\Users\Administrator\.capy\work\accept\idle30-check.mjs
  node C:\Users\Administrator\.capy\work\accept\memory-attribution.mjs
  node C:\Users\Administrator\.capy\work\accept\idle-memory.mjs
  ```

  沙箱桥 / daemon：用新构建 `apps/cli/bin/ans-mcp.cjs --bridge`，设 `ANS_MCP_IDLE_MS=8000`，跑两个桥（冷 / 热）、5 工具真实调用（3 个真实联网 / 模型 + 2 个本地：`query_knowledge` / `recall_memory` / `search_web` / `research_web` / `ans_chat`）、短空闲退出、重拉；模型缓存从 `~/.ans/models` 拷到沙箱，避免重复下载。Windows Job Object 用仓库的 `scripts/probe-process.mjs`（`runProbeProcess`）把桥 + daemon 放进一个 Windows Job Object，12 秒后 job 超时终止。30 分钟默认空闲不设 `ANS_MCP_IDLE_MS`，桥拉起 daemon，做一次 `initialize` + `tools/list` + `query_knowledge` 后关桥，等 31 分钟（实际检查在最后一次活动后 1,891,009 ms = 31 分 31 秒）再查。内存：逐工具调用后测 daemon 私有内存；另起一个 daemon 调 `recall_memory` + `search_web` 后静置 10 / 30 / 60 秒测内存。
- 5 工具调用参数：`query_knowledge {query:"acceptance smoke"}`、`recall_memory {query:"acceptance smoke"}`、`search_web {query:"TypeScript 5.9 release notes"}`、`research_web {question:"What is the latest Node.js LTS release line?", depth:"brief"}`、`ans_chat {message:"Reply with exactly one word: pong"}`。
- 文件名：`mcp-process-phase2b-2027-01-01.json` 是脚本 `-OutJson` 快照，和卡同名；`mcp-process-phase2b-sandbox-2027-01-01.json` 是补充的沙箱探针原始数据，不是 `-OutJson` 快照。
- Read-only：沙箱探针只写临时沙箱目录；没改真实 `~/.ans`、没改全局安装、没改 Capy 配置。真实联网工具用的是本机环境变量里的 key，没写进任何文件。

## Raw JSON fields

真实快照关键字段：`capturedAt=2027-01-01T11:41:31.2265507+08:00`、`n=22`、`nSource=derived`、`commit=a2b9403cb4ca9b12b66c1813a58d81752a7428e1`、`repoCommit=427f978b343825ad5258a427ee0937a6fcb799b1`、`buildInfo.version=0.4.0`、`node.version=v24.22.1`、`os.version=10.0.26100`；`median.counts={mcpEntry:0, mcpBridge:0, mcpDaemon:0, cmdWrappers:22, ansMcpPaired:22}`；`median.anysearch={processCount:66, privateMB:2583.8, workingSetMB:1234.6, perJam:{privateMB:117.4, workingSetMB:56.1, processCount:3, cmdPrivateMB:2.5, ansMcpPairedPrivateMB:64.6, ansCjsPrivateMB:50.3}}`；`median` / `min` / `max` 三组数值相同；下面 `sums` / `averages` / `excluded` / `serverJson` / `capyMain` / `processRecords` / `discovery` / `ports` 是 `samples[0]`（第 1 次采样）的字段（`capyMain.privMB` 三次采样 272.2 / 271.6 / 271.9，卡片引用第 1 次）；`sums={cmdWrappersPrivMB:55.3, ansCjsMcpPrivMB:1106.7, ansMcpPairedPrivMB:1421.8, contextModePrivMB:1340.2, ...}`；`averages={cmdWrappersPrivMB:2.5, ansCjsMcpPrivMB:50.3, ansMcpPairedPrivMB:64.6, ...}`；`excluded={contextMode:{count:22, privateMB:1340.2, workingSetMB:620.7}}`，其余 5 项（oneMcp / pluginServer / hooks / ansMcpStandalone / mcpHttpStandalone）的 count / privateMB / workingSetMB 都是 0；`serverJson={url:"http://127.0.0.1:33333", pid:8436}`、`serverJsonPidAlive=false`；`capyMain={pid:9604, created:"2027-01-01T07:59:02.4521840+08:00", privMB:272.2}`；`processRecords={available:true, dbPath:"C:\\Users\\Administrator\\.ans\\ans.db", openByEntry:{}, mcpOpen:0, totalRows:63, cliOpenMatchesAnysearch:0}`；`discovery={dir:"C:\\Users\\Administrator\\.ans\\mcp", exists:false, files:[]}`；`ports=[]`；`warnings=[]`。完整内容在同目录 JSON。

沙箱关键字段（新构建 `0.4.0+5c8d29ad-dirty`）：`coldBridgeInitMs=2811`（冷桥 spawn→initialize）、`warmBridgeInitMs=198`（热桥 spawn→initialize）、`warmToolsListMs=215`（热桥 spawn→tools/list）；桥私有内存 27.7–30.9 MB；daemon 初始化后 97.3–101.3 MB、仅 `query_knowledge` 后 68.1 MB；`toolCalls` 耗时（ms）：`query_knowledge` 17 / 7、`recall_memory` 2300 / 23、`search_web` 3778、`research_web` brief 2542、`ans_chat` 9621（真实模型返回 `pong`，1036 in + 59 out tokens）；短空闲退出：`daemonAliveAfterIdle=false`、`discoveryAfterIdle=null`、`ended_at=2027-01-01 03:10:19`、`respawnInitMs=1199`；Job Object：`probe.timedOut=true`、`afterJobKill.bridgeAlive/daemonAlive/payloadAlive=false`、`discoveryStillThere=true`（陈旧记录，pid 不活）、`respawnMs=1855`、新 pid 不同；30 分钟空闲：`lastActivityAt=2027-01-01T03:08:55.639Z`、`idle30.afterIdle.rows[0].ended_at=2027-01-01 03:38:55`、`idle30.afterIdle.daemonAlive=false`、`idle30.afterIdle.discovery=null`、`respawnMs=3456`、`idle30.midIdleMemoryObservation={observedAt:"2027-01-01T03:16:56Z", privMB:68.2, wsMB:101.2}`；内存归因：初始化后 99.8 MB → `query_knowledge` 后 68.1 → `recall_memory` 后 609.2 → `search_web` 后 427.7 → `research_web` 后 429.9 → `ans_chat` 后 528.6；静置内存：`after-recall` 577.9 → `after-search` 514.4 → `idle-10s/30s/60s` 542.5 MB。换版后的重拉 1671 ms（`buildSwap.daemonC.respawnMs`）和 `research_web` standard 5391 ms（`buildSwap.busyCall.ms`）在 Phase 2c 沙箱 JSON 里。完整内容在沙箱 JSON。

## Evidence table

| 项 | 实测 | 通过线 | 结论 |
|---|---|---|---|
| N（jam 数） | 22（来源：derived；票面要求 88 jam，没跑到 88） | — | 记录 |
| 真实环境 anysearch 进程数 | 66（22 cmd + 22 `ans.cjs mcp` + 22 `ans-mcp.cjs`） | Phase 2b：88 jam = 177 | 不通过（真实环境没切到桥 / daemon） |
| 真实环境 `mcpDaemon` / `mcpBridge` / `mcpEntry` / `ansMcpPaired` | 0 / 0 / 0 / 22 | `mcpDaemon`=1/领域、`mcpBridge`=活跃 jam 数、`ansMcpPaired`=0 | 不通过（真实环境） |
| 真实环境每 jam 私有内存 | 117.4 MB | — | 记录（旧构建） |
| 真实环境总私有内存 | 2583.8 MB（22 jam） | Phase 2b：88 jam ≤ 3.5 GB（参考时点 88 对：2026-12-26 21:21，10.33 GB private） | 记录（旧构建；88 jam 没跑） |
| 真实环境每 jam 工作集（辅助） | 56.1 MB（中位数；同一时刻总计 1234.6 MB） | 不设跨时间门槛 | 记录 |
| 真实环境排除项 | context-mode 22（1340.2 MB）、1mcp 0、ans-plugin-server 0、ans-hook-* 0、ansMcpStandalone 0、mcpHttpStandalone 0 | 不计入 anysearch | 记录 |
| 真实环境 `process_records` open `entry=mcp` | 0（脚本读 `~/.ans/ans.db`；旧构建的 jam 写在 `~/.ans/anysearch.db`，`ans.db` 里没有当前 jam 的行） | Phase 2b：daemon 1 条 | 不可比 / 没跑（真实环境）；沙箱：桥拉起 daemon 跑完工具后 `process_records` 有 1 条 `entry=mcp`（daemon 行），空闲退出后写上 `ended_at=2027-01-01 03:10:19` → 通过（沙箱） |
| 真实环境 `process_records` open `entry=cli` 且 pid 是 anysearch MCP 进程 | 0（同上，旧构建写在 `anysearch.db`） | Phase 1 起应为 0 | 不可比 / 没跑（真实环境）；沙箱桥 / daemon 只有 `entry=mcp` 行，没有 `entry=cli` → 通过（沙箱） |
| 沙箱每桥私有内存 | 27.7–30.9 MB（多次采样） | Phase 2b：≤ 35 MB（暂定） | 通过（沙箱） |
| 沙箱 daemon 私有内存（轻调用 / 空闲） | 仅 `query_knowledge` 后 68.1 MB；30 分钟空闲测试里的 daemon 68.2 MB（`idle30.midIdleMemoryObservation`）；刚初始化没跑工具时 97.3–101.3 MB | Phase 2b：空闲 ≤ 80 MB | 不通过 / 边界（轻调用后 68 MB 通过；初始化后约 97–101 MB 超线） |
| 沙箱 daemon 私有内存（真实工具后空闲） | `recall_memory` + `search_web` 后静置 10 / 30 / 60 秒都是 542.5 MB；逐工具归因里 `ans_chat` 后 528.6 MB | Phase 2b：空闲 ≤ 80 MB | 不通过 |
| 88 jam 总私有内存推算 | 88 ×（桥 28–31 MB + cmd 约 2.5 MB）+ daemon（68–542 MB）≈ 2.7–3.5 GB | Phase 2b：88 jam ≤ 3.5 GB | 推算（不是实测；真实 88 jam 没跑） |
| 31 分钟空闲退出（沙箱，默认 30 分钟） | 最后一次活动 03:08:55.639，daemon 03:38:55 退出（正好 30 分钟）；`ended_at=2027-01-01 03:38:55`；发现文件清掉；`daemonAlive=false` | 停止调用 31 分钟后 `mcpDaemon`=0、`ended_at` 非 NULL、发现清除 / pid 不活 | 通过（沙箱；真实 Capy 31 分钟没跑） |
| 下次调用重拉 | 30 分钟空闲后 3456 ms；短空闲后 1199 ms；Job Object 后 1855 ms；换版后 1671 ms（Phase 2c 沙箱 JSON `buildSwap.daemonC.respawnMs`） | Phase 2b：≤ 2.5 s | 部分通过（3 次 ≤ 2.5 s；30 分钟空闲后那次 3456 ms 超线，机器当时满载） |
| 短空闲退出（沙箱 `ANS_MCP_IDLE_MS=8000`） | daemon 退出、发现清掉、`ended_at=2027-01-01 03:10:19` | — | 通过（沙箱） |
| Windows Job Object（沙箱，12 秒后终止 job） | 桥、daemon、payload 都死；发现文件留着但 pid 不活；新桥重拉 1855 ms，新 pid 不同；旧 `process_records` 行 `ended_at=null`（硬杀残留，按 spec 交给 `ans upgrade prune`） | 桥下次调用能重拉 | 通过（沙箱；真实 Capy 退出没跑） |
| 真实联网 5 工具（沙箱桥→daemon） | 5 个工具都调用了：`search_web` 真实网络 27 条结果（3778 ms）；`research_web` brief 真实网络 3 个 provider 都返回（tavily / exa / anysearch，2542 ms）；`ans_chat` 真实模型返回 `pong`（9621 ms，1036 in + 59 out tokens）；`query_knowledge` 返回“无可查询知识适配器（adapter=none）”（17 / 7 ms，本地路径）；`recall_memory` 内部 archive 0 命中 + `projectIndexNote`（2300 / 23 ms，本地路径） | 真实联网 5 工具通过 | 部分通过：3 个真实联网 / 模型工具通过；2 个本地工具调用成功，但没走到真实知识 / 召回内容（adapter=none、0 命中） |
| 真实模型超时（5 分钟）/ 90 秒后台摘要 | 没跑 | 实测通过 | 没跑 |
| 真实升级 | 没跑（没有新 npm 版本；换版机制见 #1137 沙箱模拟） | 真实升级通过 | 没跑 |
| 延迟 | 冷桥 spawn→`initialize` 2811 ms；热桥 spawn→`initialize` 198 ms、spawn→`tools/list` 215 ms（`warmToolsListMs`；与 198 ms 的差值约 17 ms，推导）；`query_knowledge` 7–80 ms；`recall_memory` 23 ms 热 / 2300–10079 ms 首调；`search_web` 3778–4398 ms；`research_web` brief 2542–3170 ms、standard 5391 ms（Phase 2c 沙箱 JSON `buildSwap.busyCall.ms`）；`ans_chat` 9621–10881 ms；HTTP vs stdio 额外开销没单独测 | 冷启动 ≤ 2 s、薄桥 ready ≤ 500 ms、重拉 ≤ 2.5 s、握手 ≤ 200 ms、`query_knowledge` ≤ 500 ms（none ≤ 100 ms）、`recall_memory` ≤ 1 s（最坏 ≤ 4 s）、`search_web` ≤ 9 s、`research_web` brief ≤ 10 s / standard ≤ 25 s、`ans_chat` 真实模型不设硬上限 | 部分通过：热握手 198 ms、热桥 spawn→`tools/list` 215 ms（差值约 17 ms，推导）、`query_knowledge` / `search_web` / `research_web` / `ans_chat` 通过；冷桥 2811 ms、`recall_memory` 首调 2300–10079 ms 超线；薄桥 ready 和 HTTP 额外开销没单独测 |
| 真实 Capy 31 分钟空闲 / 88 jam 快照 | 没跑（真实环境还是旧构建） | 通过 | 没跑 |

结论：不通过，没跑全。真实 Capy 环境还是 Phase 0 的 0.4.0+a2b9403c（没有桥、没有 daemon、没有发现目录），Phase 2b 的真实多 jam 验收没跑；预构建新构建在隔离沙箱里验到了桥 / daemon 转发、5 工具真实调用（3 个真实联网 / 模型工具返回结果，2 个本地工具没走到真实内容）、短空闲退出、30 分钟默认空闲退出、Job Object 后重拉，但 daemon 跑过 `recall_memory` + `search_web` 后空闲内存 542.5 MB 超过 ≤ 80 MB 通过线，冷桥首次 `initialize` 2811 ms、30 分钟空闲后重拉 3456 ms 超过 2.5 s（机器满载），真实 88 jam、真实升级、真实模型超时没跑。

## Scope

- 沙箱不是真实 Capy 多 jam：没有 88 个 jam、没有 Capy 的 `mcp_sync` / 宿主生命周期、没有真实升级换版。
- 沙箱构建是 0.4.0+5c8d29ad-dirty（另一个 worktree 的预构建产物，没重新编译），比 main HEAD 427f978b 少一个 kernel `run-budget` 定时器修复。
- 沙箱用临时用户根（`USERPROFILE` / `HOME`）和临时库，模型缓存从 `~/.ans/models` 拷贝；真实联网调用用了本机环境变量里的 key（没写进证据）；`recall_memory` 首调包含模型加载（2.3–10.1 秒：两次首调 2300 ms 和 10079 ms），热调 23 ms。
- daemon 内存是 PrivatePageCount 点测；`recall_memory` 加载 embedding 模型后 daemon 常驻约 430–610 MB，静置 60 秒不回落（与“daemon 空闲 ≤ 80 MB”通过线冲突，需要决定是改通过线还是做内存回收）。
- 延迟受机器负载影响大：采样时 CPU 100%（Capy 22 个 jam、context-mode、浏览器等同时跑），冷启动和重拉时间波动大；工作集只做同一时刻辅助。
- 参考时点固定写这两个：27 对（2026-12-26 03:46，3.17 GB private）和 88 对（2026-12-26 21:21，10.33 GB private）；别拿不同 jam 数的绝对总量直接比。
- 真实 Capy 的 `process_records` 读的是 `~/.ans/ans.db`，旧构建的 jam 写在 `~/.ans/anysearch.db`，所以表里看不到当前 jam 的行。
- 模板里和 Phase 2b 无关的行省略；没跑的项在表里写明“没跑”。这张卡没改代码；按 #1136 的验收要求，真实 Capy 环境通过前不能把本票当成通过。
