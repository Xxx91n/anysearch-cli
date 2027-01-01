Evidence for **#1137** (parent spec **#1120** §4、§6): Phase 2c 真实环境验收（Capy 共享 child、真实宿主接线、真实升级换版）；真实环境当前 22 个 jam，安装的还是 0.4.0+a2b9403c；entry family: `mcpBridge` / `mcpDaemon` / `cmdWrappers` / `ansMcpPaired`。Raw JSON: [docs/eval/mcp-process-phase2c-2027-01-01.json](mcp-process-phase2c-2027-01-01.json)（真实环境只读快照，和卡同名）、[docs/eval/mcp-process-phase2c-sandbox-2027-01-01.json](mcp-process-phase2c-sandbox-2027-01-01.json)（补充的沙箱换版模拟 + 本机宿主清单）。

## Trigger

#1137 要在真实环境验收 Phase 2c：Capy 共享 child 受控实测（2 jam、固定端口 3011、显式 cwd）、真实宿主接线（Capy / dsh / Claude / Codex / CodeBuddy / Antigravity）、真实升级换版后旧 daemon 空闲自退 / 忙时跑完旧 build / 重连。

当前状态：真实 Capy 0.14.2 跑着 22 个 jam，每个 jam 都是旧的 `ans.cmd mcp` 三进程（0.4.0+a2b9403c），没有桥、没有共享 daemon、没有 `~/.ans/mcp` 发现目录；Capy 的 MCP 配置在服务端，本机改不了；当前 main HEAD 427f978b 没有已发布的新 npm 版本可装。所以这张卡记：真实环境现状 + 本机宿主清单 + 用预构建新构建（0.4.0+5c8d29ad-dirty，没重新编译）在隔离沙箱里做的“换版”模拟（只改 `build-info.json`，不是真实 npm 升级）。真实 Capy 共享 child、真实宿主接线、真实升级都没跑。

## Method

- Date: 2027-01-01（UTC+8）。
- Script: `scripts/collect-mcp-processes.ps1`（只读；只写本卡旁边的原始 JSON，没有改代码、数据库或配置）。
- Endpoint / request body: 真实环境快照不适用（本地只读 PowerShell 脚本，没有网络请求）；沙箱换版模拟里有一个 `research_web` 调用（`{question:"What is the Node.js release schedule?", depth:"standard"}`），经桥转发到 daemon。
- Command:

  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\collect-mcp-processes.ps1 -Samples 3 -IntervalMs 1000 -OutJson docs\eval\mcp-process-phase2c-2027-01-01.json
  ```

- 真实环境快照：`capturedAt=2027-01-01T11:41:47.7721048+08:00`，N=22（来源 `derived`），安装构建 `0.4.0+a2b9403c`，Node `v24.22.1`，OS `Windows 11 IoT 企业版订阅 LTSC 10.0.26100`（AMD64）；Capy 0.14.2。
- 本机宿主清单：`claude --version`（2.1.251）、`agy --version`（1.6.1）、`dsh --version`（0.2.1-rc.2）；`codex`、`codebuddy` 不在 PATH；`ans doctor`（旧构建 0.4.0）里 claude / codebuddy / codex / antigravity / windsurf / kiro 的宿主行全是“未配置”，换版后待重连是“还没有换版记录”。
- 沙箱换版模拟命令（脚本源码嵌在 `mcp-process-phase2c-sandbox-2027-01-01.json` 的 `probeScripts` 里；探针在临时用户根（`USERPROFILE` / `HOME`）和临时库里跑，不读写真实 `~/.ans`）：

  ```text
  node C:\Users\Administrator\.capy\work\accept\upgrade-swap-test.mjs
  ```

  做法：把新构建 `apps/cli` 的 `bin` / `dist` / `mcp` / `domains` / `plugin` / `package.json` 复制到临时目录（`node_modules` 用 junction 指回 worktree），临时用户根 / 临时库隔离，`ANS_MCP_IDLE_MS=4000`；先起桥拉起 build A（`buildId=0.4.0+5c8d29ad`），改磁盘 `mcp/dist/build-info.json` 成 build B，等旧 daemon 空闲自退；再起桥拉起 build B，发一个 `research_web`（standard）请求，等 157 ms（请求在途）把磁盘改成 build C，看请求是否在旧 build 上跑完、之后 daemon 是否自退；最后同一个桥再发请求看是否重拉 build C。
- 文件名：`mcp-process-phase2c-2027-01-01.json` 是脚本 `-OutJson` 快照，和卡同名；`mcp-process-phase2c-sandbox-2027-01-01.json` 是补充的沙箱探针原始数据，不是 `-OutJson` 快照。
- Read-only：沙箱探针只写临时沙箱目录；没改真实 `~/.ans`、没改全局安装、没改 Capy 配置、没改任何真实宿主配置。

## Raw JSON fields

真实快照关键字段：`capturedAt=2027-01-01T11:41:47.7721048+08:00`、`n=22`、`nSource=derived`、`commit=a2b9403cb4ca9b12b66c1813a58d81752a7428e1`、`repoCommit=427f978b343825ad5258a427ee0937a6fcb799b1`、`buildInfo.version=0.4.0`、`node.version=v24.22.1`、`os.version=10.0.26100`；`median.counts={mcpEntry:0, mcpBridge:0, mcpDaemon:0, cmdWrappers:22, ansMcpPaired:22}`；`median.anysearch={processCount:66, privateMB:2583.8, workingSetMB:1234.6, perJam:{privateMB:117.4, workingSetMB:56.1, processCount:3, cmdPrivateMB:2.5, ansMcpPairedPrivateMB:64.6, ansCjsPrivateMB:50.3}}`；`median` / `min` / `max` 三组数值相同；下面 `sums` / `averages` / `excluded` / `serverJson` / `capyMain` / `processRecords` / `discovery` / `ports` 是 `samples[0]`（第 1 次采样）的字段（`capyMain.privMB` 三次采样 271.3 / 272.9 / 271.9，卡片引用第 1 次）；`sums={cmdWrappersPrivMB:55.3, ansCjsMcpPrivMB:1106.7, ansMcpPairedPrivMB:1421.8, contextModePrivMB:1340.2, ...}`；`averages={cmdWrappersPrivMB:2.5, ansCjsMcpPrivMB:50.3, ansMcpPairedPrivMB:64.6, ...}`；`excluded={contextMode:{count:22, privateMB:1340.2, workingSetMB:620.7}}`，其余 5 项（oneMcp / pluginServer / hooks / ansMcpStandalone / mcpHttpStandalone）的 count / privateMB / workingSetMB 都是 0；`serverJson={url:"http://127.0.0.1:33333", pid:8436}`、`serverJsonPidAlive=false`；`capyMain={pid:9604, created:"2027-01-01T07:59:02.4521840+08:00", privMB:271.3}`；`discovery={dir:"C:\\Users\\Administrator\\.ans\\mcp", exists:false, files:[]}`；`ports=[]`；`processRecords={available:true, dbPath:"C:\\Users\\Administrator\\.ans\\ans.db", openByEntry:{}, mcpOpen:0, totalRows:63, cliOpenMatchesAnysearch:0}`；`warnings=[]`。完整内容在同目录 JSON。

沙箱换版模拟关键字段：build A `daemonA={pid:19940, buildId:"0.4.0+5c8d29ad"}`；改 `build-info.json` 后 `idleSelfExit={exited:true, msAfterSwap:8249, daemonAlive:false, discovery:null, rows:[{entry:"mcp", pid:19940, started_at:"2027-01-01 04:01:14", ended_at:"2027-01-01 04:01:23"}]}`；build B `daemonB={initMs:3840, discovery.buildId:"0.4.0+11111111"}`；忙时调用 `busyCall={ms:5391, swappedDuringCallMs:157, isError:false, textLen:13047, daemonBAliveRightAfter:true}`；调用后 `daemonBIdleExit={exited:true, msAfterCall:8077, discovery:null, rows[1].ended_at:"2027-01-01 04:01:40"}`；重拉 build C `daemonC={respawnMs:1671, discovery.buildId:"0.4.0+22222222", toolCount:5}`；最后 `final.daemonCAlive=false`、发现清掉、三条 `process_records` 行都写了 `ended_at`。完整内容在沙箱 JSON。

宿主清单（沙箱 JSON `hostsOnMachine`）：Capy 0.14.2、Claude Code 2.1.251、Antigravity `agy` 1.6.1、dsh 0.2.1-rc.2；codex、codebuddy 没装；`ans doctor` 宿主行全部“未配置”。

## Evidence table

| 项 | 实测 | 通过线 | 结论 |
|---|---|---|---|
| 真实环境 N（jam 数） | 22（来源：derived；Capy 0.14.2） | — | 记录 |
| 真实环境 anysearch 进程数 | 66（22 cmd + 22 `ans.cjs mcp` + 22 `ans-mcp.cjs`） | — | 记录（旧构建） |
| 真实环境每 jam 私有内存 / 总私有内存 | 117.4 MB / 2583.8 MB | — | 记录（旧构建） |
| 真实环境 `mcpDaemon` / `mcpBridge` / `mcpEntry` / `ansMcpPaired` | 0 / 0 / 0 / 22 | — | 记录（真实环境没切到桥 / 共享 child） |
| 真实环境排除项 | context-mode 22（1340.2 MB）、1mcp 0、ans-plugin-server 0、ans-hook-* 0、ansMcpStandalone 0、mcpHttpStandalone 0 | 不计入 anysearch | 记录 |
| 真实环境 `process_records` open `entry=mcp` | 0（脚本读 `~/.ans/ans.db`；旧构建的 jam 写在 `~/.ans/anysearch.db`，`ans.db` 里没有当前 jam 的行） | — | 不可比 / 没跑（真实环境）；沙箱换版模拟 3 条 `entry=mcp`（build A / B / C 的 daemon 行）最后都写了 `ended_at` → 通过（沙箱模拟） |
| 真实环境 `process_records` open `entry=cli` 且 pid 是 anysearch MCP 进程 | 0（同上，旧构建写在 `anysearch.db`） | — | 不可比 / 没跑（真实环境）；沙箱换版模拟没有 `entry=cli` 行 → 通过（沙箱模拟） |
| Capy 共享 child 受控实测（2 jam、固定端口 3011、显式 cwd） | 没跑（Capy 配置在服务端，本机改不了；当前 Capy 还是每 jam `ans.cmd mcp`，不是共享 child） | 完成受控实测，记录是否升级 1 共享 bridge/daemon child | 没跑 |
| 真实宿主接线 | 没跑（本机装了 Capy 0.14.2 / Claude Code 2.1.251 / Antigravity 1.6.1 / dsh 0.2.1-rc.2；codex、codebuddy 没装；`ans doctor` 宿主行全部“未配置”；全局 ans 还是旧构建，没接新构建） | 真实宿主接线验收完成 | 没跑 |
| dsh 发现 / token / 重连（真实 daemon 重启 / 空闲退出后） | 没跑（dsh 没接 anysearch，没在真实 dsh 里跑） | 真实 daemon 重启 / 空闲退出后通过 | 没跑 |
| 真实升级换版后旧 daemon 空闲自退 | 沙箱模拟通过（改 `build-info.json` 换版，旧 daemon 8249 ms 后自退、发现清掉、`ended_at` 非 NULL）；真实 npm 升级没跑 | 旧 daemon 空闲自退 | 部分通过（沙箱模拟）；真实升级没跑 |
| 忙时跑完旧 build | 沙箱模拟通过（`research_web` standard 请求发出后 157 ms 在途时把磁盘改成 build C；请求 5391 ms 完成，`isError=false`，13 KB 结果；请求结束后旧 daemon 8077 ms 自退） | 忙时跑完旧 build | 通过（沙箱模拟） |
| 重连 | 沙箱模拟通过（同一个桥下一次请求重拉新 build，1671 ms，≤ 2.5 s；新 `buildId=0.4.0+22222222`；发现更新；空闲退出正常） | 重连正常 | 通过（沙箱模拟） |
| 真实升级换版 | 没跑（没有新 npm 版本可装；沙箱只改 `build-info.json`，不是真实 npm 升级） | 真实升级通过 | 没跑 |

结论：不通过，没跑全。真实 Capy 共享 child、真实宿主接线、真实升级都没跑（Capy 配置在服务端、没有新版本可装、宿主没接新构建）；只有“换版后旧 daemon 空闲自退、忙时跑完旧 build、重连”在沙箱里用真实新构建 + 改 `build-info.json` 模拟通过。

## Scope

- 沙箱换版不是真实 npm 升级：只改 `mcp/dist/build-info.json`（和 `dist/build-info.json`）的 commit / builtAt，让 buildId 变化；`ans upgrade` 的 `pendingReconnect` / `unknownReconnect` 流程没验。
- 沙箱构建是 0.4.0+5c8d29ad-dirty（另一个 worktree 的预构建产物，没重新编译），比 main HEAD 427f978b 少一个 kernel `run-budget` 定时器修复。
- 沙箱用 `ANS_MCP_IDLE_MS=4000` 让两次空闲检查在约 8 秒内跑完；默认 30 分钟下，旧 daemon 需要最多两个空闲周期（最长约 60 分钟）才会自退，没有实测。
- 换版脚本 `setBuild()` 写 `dirty: false`，所以 build A 的 buildId 是 `0.4.0+5c8d29ad`（代码还是预构建的 `0.4.0+5c8d29ad-dirty` 产物）；build C 与磁盘 buildId 相同，关桥后一次空闲检查（约 4 秒）自退，`final` 是关桥后等 11 秒读的最终状态，不是计时数据。
- 耗时口径：`bridge1InitMs` 和 `daemonB.initMs` 从桥 spawn 算到 `initialize`，`daemonC.respawnMs` 是已有桥上 `tools/list` 请求到响应（含 daemon C 拉起和初始化）；三个数不要横向直接比。
- 探针脚本是这次实际运行的临时脚本（路径写死本机），原样嵌在沙箱 JSON 的 `probeScripts` 里只作留档，不是仓库脚本。
- Capy 共享 child 受控实测需要改 Capy 服务端 MCP 配置（固定端口 3011、显式 cwd、2 jam），本机做不到；真实宿主接线需要把新构建装进全局环境并在真实宿主里连接，没做；真实升级需要新版本发布，没做。
- 本机宿主清单只证明装了哪些宿主，不代表接线通过。
- 参考时点固定写这两个：27 对（2026-12-26 03:46，3.17 GB private）和 88 对（2026-12-26 21:21，10.33 GB private）；别拿不同 jam 数的绝对总量直接比。
- 模板里和 Phase 2c 无关的行省略；没跑的项在表里写明“没跑”。这张卡没改代码；按 #1137 的验收要求，真实环境通过前不能把本票当成通过。
