Evidence for **#1135** (parent spec **#1120** §6): Phase 1 MCP 进程与内存快照，22 个 jam（本机真实 Capy 环境，安装的还是 Phase 1 之前的 0.4.0+a2b9403c）；entry family: `mcpEntry` / `cmdWrappers` / `ansMcpPaired`。Raw JSON: [docs/eval/mcp-process-phase1-2027-01-01.json](mcp-process-phase1-2027-01-01.json)（真实环境只读快照，和卡同名）、[docs/eval/mcp-process-phase1-sandbox-2027-01-01.json](mcp-process-phase1-sandbox-2027-01-01.json)（补充的隔离沙箱探针原始数据）。

## Trigger

#1135 要在真实 Capy 多 jam 环境验收 Phase 1：`ans mcp` 同进程进 MCP 入口，每 jam 1 个 anysearch node、`ansMcpPaired` 归 0、`entry=mcp` 每 jam 1 条、不再有 `entry=cli`、每 jam private ≤ 70 MB、冷启动 ≤ 2 s、握手 ≤ 200 ms、Capy 现有 `ans.cmd mcp` 不改配置自动受益。

量之前的状态：本机全局安装还是 0.4.0+a2b9403c（2026-12-25 构建，Phase 1 之前）；Capy 0.14.2 里开着 22 个 jam，每个 jam 还是旧的 cmd → `ans.cjs mcp` → `ans-mcp.cjs` 三进程。当前 main HEAD 427f978b 的 Phase 1 代码没有已发布的新 npm 版本，装不进真实环境；所以真实 Capy 这一侧只能先记现状，另用仓库里已有的预构建新构建产物（0.4.0+5c8d29ad-dirty，另一个 worktree 的 `apps/cli` 产物，没重新编译）在临时用户根和临时库的沙箱里验 Phase 1 行为。

## Method

- Date: 2027-01-01（UTC+8）。
- Script: `scripts/collect-mcp-processes.ps1`（只读；只写本卡旁边的原始 JSON，没有改代码、数据库或配置）。
- Endpoint / request body: 不适用（本地只读 PowerShell 脚本，没有网络请求；精确命令见下）。
- Command:

  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\collect-mcp-processes.ps1 -Samples 3 -IntervalMs 1000 -OutJson docs\eval\mcp-process-phase1-2027-01-01.json
  ```

- 真实环境快照：`capturedAt=2027-01-01T11:41:18.3585818+08:00`，N=22（来源 `derived`），安装构建 `0.4.0+a2b9403c`，Node `v24.22.1`，OS `Microsoft Windows 11 IoT 企业版订阅 LTSC 10.0.26100`（AMD64）。三次采样间隔 1000 ms，中位数 / 最小值 / 最大值见 JSON。
- 沙箱探针命令（脚本源码嵌在 `mcp-process-phase1-sandbox-2027-01-01.json` 的 `probeScripts` 里；探针在临时用户根（`USERPROFILE` / `HOME`）和临时库里跑，不读写真实 `~/.ans`）：

  ```text
  node C:\Users\Administrator\.capy\work\accept\phase1-check.mjs
  node C:\Users\Administrator\.capy\work\accept\mem-compare.mjs
  ```

  探针测了：`apps/cli/bin/ans.cjs mcp` 连跑 3 次的 spawn→`initialize`、热进程 `tools/list` 往返、进程树、`process_records`；`ans mcp --help` / `--version` / `--installation`；新构建 `ans mcp`、新构建 `ans-mcp` 和旧安装 `ans-mcp` 在 0 / 2 / 5 / 10 秒时的私有内存。
- 文件名：`mcp-process-phase1-2027-01-01.json` 是脚本 `-OutJson` 快照，和卡同名；`mcp-process-phase1-sandbox-2027-01-01.json` 是补充的沙箱探针原始数据，不是 `-OutJson` 快照。
- Read-only：沙箱探针只写临时沙箱目录；没改真实 `~/.ans`、没改全局安装、没改 Capy 配置、没杀真实 jam 进程。

## Raw JSON fields

真实快照关键字段：`capturedAt=2027-01-01T11:41:18.3585818+08:00`、`n=22`、`nSource=derived`、`nBreakdown={cmdWrappers:22, ansCjsNotUnderCmd:0, directMcpEntry:0, directBridge:0}`、`commit=a2b9403cb4ca9b12b66c1813a58d81752a7428e1`、`repoCommit=427f978b343825ad5258a427ee0937a6fcb799b1`、`buildInfo.version=0.4.0`、`buildInfo.builtAt=2026-12-25T12:11:55.200Z`、`node.version=v24.22.1`、`os.caption=Microsoft Windows 11 IoT 企业版订阅 LTSC`、`os.version=10.0.26100`；`median.counts={mcpEntry:0, mcpBridge:0, mcpDaemon:0, cmdWrappers:22, ansMcpPaired:22}`；`median.anysearch={processCount:66, privateMB:2583.8, workingSetMB:1234.6, perJam:{privateMB:117.4, workingSetMB:56.1, processCount:3, cmdPrivateMB:2.5, ansMcpPairedPrivateMB:64.6, ansCjsPrivateMB:50.3}}`；`median` / `min` / `max` 三组数值相同；下面 `sums` / `averages` / `excluded` / `processRecords` / `discovery` / `serverJson` / `ports` / `capyMain` 是 `samples[0]`（第 1 次采样）的字段（`capyMain.privMB` 三次采样 269.1 / 271.9 / 273.3，卡片引用第 1 次）；`sums={cmdWrappersPrivMB:55.3, ansCjsMcpPrivMB:1106.7, ansMcpPairedPrivMB:1421.8, ...}`；`averages={cmdWrappersPrivMB:2.5, ansCjsMcpPrivMB:50.3, ansMcpPairedPrivMB:64.6, ...}`；`excluded={contextMode:{count:22, privateMB:1340.2, workingSetMB:620.7}}`，其余 5 项（oneMcp / pluginServer / hooks / ansMcpStandalone / mcpHttpStandalone）的 count / privateMB / workingSetMB 都是 0；`processRecords={available:true, dbPath:"C:\\Users\\Administrator\\.ans\\ans.db", openByEntry:{}, mcpOpen:0, totalRows:63, cliOpenMatchesAnysearch:0}`；`discovery={dir:"C:\\Users\\Administrator\\.ans\\mcp", exists:false, files:[]}`；`serverJson={url:"http://127.0.0.1:33333", pid:8436}`、`serverJsonPidAlive=false`；`ports=[]`；`capyMain={pid:9604, created:"2027-01-01T07:59:02.4521840+08:00", privMB:269.1}`；`warnings=[]`。完整内容在同目录 JSON。

沙箱探针关键字段（新构建 `0.4.0+5c8d29ad-dirty`，commit `5c8d29addf5189f0d2544a4fe16848fc49a6aa81`，builtAt `2027-01-01T01:38:43.682Z`）：三次 `coldStartMs` = 2831 / 1219 / 2299（中位数 2299）；`handshakeMs` = 2817 / 1213 / 2290（`initialize` 在 spawn 后立刻发出，含冷启动时间，不能当热握手）；`warmToolsListMs` = 2 / 2 / 3（热进程 `tools/list` 往返）；每次进程树只有 1 个 `node.exe`（另有 1 个 `conhost.exe`）；`processRecords` 1 条 `entry=mcp`（`pid=22096`，`started_at=2027-01-01 03:42:27`，`ended_at=2027-01-01 03:42:32`），无 `entry=cli`；`dbExists=true`（第 3 次运行后临时库已建）；`help` 524 ms、exit 0、不建库；`version=0.4.0`；`installation.entryRole=ans-mcp`。内存对比：新 `ans mcp` 初始化瞬间 95 MB，2 秒后 63.1 MB，10 秒后 63.0 MB；新 `ans-mcp` 直接起 97 → 97 → 63.4 MB（5 秒后）；旧 `ans-mcp` 稳定 64.8 MB。热桥 `initialize` 198 ms 在 Phase 2b 沙箱 JSON 里（`bridgeDaemon.warmBridgeInitMs`）。

## Evidence table

| 项 | 实测 | 通过线 | 结论 |
|---|---|---|---|
| N（jam 数） | 22（来源：derived；票面要求 88 jam，没跑到 88） | — | 记录 |
| anysearch 进程数 | 66（22 cmd + 22 `ans.cjs mcp` + 22 `ans-mcp.cjs`，旧构建 3 进程/jam） | Phase 1：88 jam = 176（每 jam 2） | 不通过（真实环境没装新构建） |
| 每 jam 私有内存（总） | 117.4 MB | Phase 1：≤ 70 MB | 不通过（旧构建）；沙箱新构建稳态 63.0–63.4 MB + cmd 约 2.5 MB ≈ 65.5–65.9 MB → 通过（沙箱） |
| 总私有内存 | 2583.8 MB（22 jam） | Phase 1：88 jam 约 5.9 GB（参考时点 88 对：2026-12-26 21:21，10.33 GB private） | 记录（旧构建；88 jam 没跑） |
| 每 jam 工作集（辅助） | 56.1 MB（中位数；同一时刻总计 1234.6 MB） | 不设跨时间门槛 | 记录 |
| `ansMcpPaired` | 22 | Phase 1 起应为 0 | 不通过（真实环境）；沙箱新构建 0（没有配对子进程）→ 通过（沙箱） |
| `mcpEntry` | 0 | Phase 1：= N（22） | 不通过（真实环境）；沙箱新构建每次 1 个 node → 通过（沙箱） |
| `process_records` open `entry=mcp` | 0（脚本读 `~/.ans/ans.db`；真实旧构建的 jam 写在 `~/.ans/anysearch.db`，`ans.db` 里没有当前 jam 的行） | Phase 1：每 jam 1 条 | 不可比 / 没跑（真实环境）；沙箱新构建第 3 次运行查库 1 条（三次运行各用独立库，只查了第 3 次的库）→ 通过（沙箱单次查库） |
| `process_records` open `entry=cli` 且 pid 是 anysearch MCP 进程 | 0（同上，旧构建写在 `anysearch.db`） | Phase 1 起应为 0 | 不可比 / 没跑（真实环境）；沙箱新构建第 3 次运行 0 条 → 通过（沙箱单次查库） |
| 排除项 | context-mode 22（1340.2 MB）、1mcp 0、ans-plugin-server 0、ans-hook-* 0、ansMcpStandalone 0、mcpHttpStandalone 0 | 不计入 anysearch | 记录 |
| 冷启动 `ans mcp`（同进程进 MCP 入口；沙箱新构建，3 次中位数） | 2299 ms（2831 / 1219 / 2299） | Phase 1：≤ 2 s | 不通过（采样时机器 CPU 满载；需在空闲机器复测） |
| 握手（热进程） | Phase 1 的 `ans.cjs mcp` 没有单独的热 `initialize` 数据；只记录了 spawn 后立刻 `initialize` 的 `handshakeMs` 2817 / 1213 / 2290 ms（含冷启动，三次都超过 200 ms）；热 `tools/list` 往返 2–3 ms 只是 `tools/list`，不是 `initialize`；热桥 `initialize` 198 ms 是 Phase 2b 的 `ans-mcp --bridge`（Phase 2b 沙箱 JSON `bridgeDaemon.warmBridgeInitMs`），不是 Phase 1 | Phase 1：≤ 200 ms | 不通过 / 没测热握手（唯一记录的 `initialize` 握手 2817 / 1213 / 2290 ms 超过 200 ms；Phase 1 stdio 热握手没测） |
| Capy 零配置 | 没跑（真实环境全局安装还是旧构建，没法验证现有 `ans.cmd mcp` 在新构建下零配置生效） | 现有配置不改就生效 | 没跑 |
| 88 jam 快照 | 没跑（采样时本机 22 个 jam） | 通过 | 没跑 |

结论：不通过，没跑全。真实 Capy 环境还是 Phase 1 之前的 0.4.0+a2b9403c：每 jam 仍是 3 个进程、`ansMcpPaired=22`、`mcpEntry=0`、每 jam 私有 117.4 MB，三条硬线都没过；预构建新构建在隔离沙箱里验到单 node、第 3 次运行查库 1 条 `entry=mcp`、无 `entry=cli`、稳态私有约 63 MB、热 `tools/list` 2–3 ms；握手只记录了含冷启动的 `initialize` 2817 / 1213 / 2290 ms（超过 200 ms），Phase 1 stdio 的热握手没单独测；冷启动 `ans mcp` 中位数 2299 ms 超过 2 s（机器满载），真实 Capy 零配置和 88 jam 没跑。

## Scope

- 没量 88 jam；采样前本机 jam 数在变（18 → 20 → 22），这张快照的三次采样都是 N=22。
- 真实环境没装新构建（全局安装 0.4.0+a2b9403c）；真实 Capy 的 `ans.cmd mcp` 零配置生效、`process_records` 切到 `~/.ans/ans.db` 后每 jam 1 条 `entry=mcp` 都没验。
- 真实环境的 `process_records` 读的是 `~/.ans/ans.db`，旧构建的 jam 还写在 `~/.ans/anysearch.db`，所以表里看不到当前 jam 的行；旧库里有历史遗留的 open 行，不能当进程数。
- 参考时点固定写这两个：27 对（2026-12-26 03:46，3.17 GB private）和 88 对（2026-12-26 21:21，10.33 GB private）；别拿不同 jam 数的绝对总量直接比。
- 沙箱构建是 `0.4.0+5c8d29ad-dirty`（另一个 worktree 的预构建产物，没重新编译），比 main HEAD `427f978b` 少一个 kernel `run-budget` 定时器修复；`--installation` 里的 `executable` 指向那个 worktree 路径。
- 冷启动受机器负载影响大：采样时 CPU 100%（Capy 22 个 jam、context-mode、浏览器等同时跑），冷启动三次 2831 / 1219 / 2299 ms；需要在空闲机器上复测。
- 沙箱进程内存是初始化瞬间和稳定后的点测；Windows 工作集会被裁剪，跨时间只看私有内存。
- 模板里和 Phase 1 无关的行（`mcpBridge` / `mcpDaemon` / 空闲回收）省略；没跑的项在表里写明“没跑”。
- 这张卡没改代码；按 #1135 的验收要求，真实 Capy 环境通过前不能把本票当成通过。
