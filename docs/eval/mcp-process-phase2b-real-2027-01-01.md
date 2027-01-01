Evidence for **#1136** (parent spec **#1120** §6): Phase 2b MCP 进程与内存快照，88 个 jam（真实 Capy，0.5.0，薄 stdio 桥 + 共享 daemon）；entry family: `mcpBridge` / `mcpDaemon` / `cmdWrappers` / `ansMcpPaired`。Raw JSON: [docs/eval/mcp-process-phase2b-real-2027-01-01.json](mcp-process-phase2b-real-2027-01-01.json)（88 jam 干净快照）、[mcp-process-phase2b-real-after-tools-2027-01-01.json](mcp-process-phase2b-real-after-tools-2027-01-01.json)（5 个真实工具调用后）、[mcp-process-phase2b-real-idle30-2027-01-01.json](mcp-process-phase2b-real-idle30-2027-01-01.json)（31 分钟空闲退出 + 重拉探针）、[mcp-process-phase2b-real-idle-memory-2027-01-01.json](mcp-process-phase2b-real-idle-memory-2027-01-01.json)（空闲时 daemon 内存采样）。

## Trigger

#1136 要在真实 Capy 多 jam 环境验收 Phase 2b：薄 stdio 桥 + 共享 daemon（`mcpDaemon`=1/当前领域、`mcpBridge`=活跃 jam 数、88 jam = 177 进程、每桥 ≤ 35 MB、daemon 空闲 ≤ 80 MB、88 jam 总 private ≤ 3.5 GB、31 分钟空闲退出、重拉 ≤ 2.5 s、真实联网 5 工具、Windows Job Object / Capy 退出、真实升级、真实模型超时、延迟）。

量之前的状态：0.5.0 已发布并装到本机；Capy 里 `anysearch` 的 MCP 配置从 `ans` + `mcp` 改成 `ans-mcp` + `--bridge`（stdio，cwd 和环境变量不变；MCP setup 提案 01MB7YA3FR47DZPNSDTNTZMHF9 的 `after`），14:27:35 重启 Capy 让旧配置的 88 个 `ans.cmd mcp` 进程全部退出。重启后把 85 个验收线程全部唤醒，加上 3 个原有活跃 jam（ACLI-137、PECA-8、PECA-9）凑回 88 个 jam；88 个桥共用 1 个 daemon（`http://127.0.0.1:3001`，发现文件 `~/.ans/mcp/default.json`）。量的时候 0.5.0 还是最新版本，0.5.1 还没发。

## Method

- Date: 2027-01-01（UTC+8）。
- Script: `scripts/collect-mcp-processes.ps1`（只读；只写了本卡旁边的原始 JSON，没有改代码、数据库或配置）。用的是分支 `fix/collect-mcp-entry-script` 的提交 `005fab3b`（PR #1174，未合并）：0.5.0 的桥拉 daemon 的命令行是 `cli\mcp\dist\index.js --transport http --daemon`，main 上原来的脚本认不出这个形态（会把 `mcpDaemon` 算成 0），修好后才量的 88 jam 快照。
- Endpoint / request body: 真实环境快照不适用（本地只读 PowerShell 脚本）；5 个工具调用走真实 Capy jam（ACLI-137）→ 该 jam 的 stdio 桥 → 共享 daemon 的 `tools/call` JSON-RPC，参数见下。
- Command:

  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\collect-mcp-processes.ps1 -Samples 3 -IntervalMs 1000 -OutJson docs\eval\mcp-process-phase2b-real-2027-01-01.json
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\collect-mcp-processes.ps1 -Samples 3 -IntervalMs 1000 -OutJson docs\eval\mcp-process-phase2b-real-after-tools-2027-01-01.json
  node C:\Users\Administrator\.capy\work\accept\real-idle30-probe.mjs
  ```

  空闲退出探针（临时脚本，不在仓库里；源码逻辑：每 5 秒读一次真实 `~/.ans/mcp/default.json` 并用 `process.kill(pid, 0)` 探活，发现消失或 pid 死后用真实环境起一个 `ans-mcp.cjs --bridge`，量 spawn→`initialize` 和 `tools/list`，再读 `ans.db` 进程行）。它和沙箱里的 `idle30-check.mjs` 用同一个 `mcp-stdio-drive.mjs` 驱动，但没有改 `USERPROFILE` / `HOME`，直接读真实 `~/.ans`。
- Commit / build-info: `005fab3b943468001c901bbe6106e74e4086044d`（跑脚本的 worktree 分支提交）/ `0.5.0+971b4835`（`buildInfo.commit=971b4835b006dab26d9aadfb8832dda7aa27ade8`）；Node `v24.22.1`；OS `Microsoft Windows 11 IoT 企业版订阅 LTSC` `10.0.26100`（AMD64），PowerShell `5.1.26100.2161`；Capy 主进程 pid 14384，起于 `2027-01-01T14:27:35.9878450+08:00`。
- N: `88`（来源：`derived`；`nBreakdown={cmdWrappers:88, ansCjsNotUnderCmd:0, directMcpEntry:0, directBridge:0}`）。
- Samples: 连续 3 次，间隔 1000 ms；取中位数，同时记 min/max。
- Capy 配置（量的时候）：`anysearch` 的 stdio 配置 `command=ans-mcp`、`args=["--bridge"]`、`cwd=null`、`environmentNames=[]`。
- 5 工具调用参数：`query_knowledge {query:"acceptance smoke"}`、`recall_memory {query:"acceptance smoke"}`、`search_web {query:"TypeScript 5.9 release notes"}`、`research_web {question:"What is the latest Node.js LTS release line?", depth:"brief"}`、`ans_chat {message:"Reply with exactly one word: pong"}`；耗时是 Capy 工具调用的墙钟（`Date.now()` 差），包含 Capy 自己的工具桥开销。
- 空闲退出探针：`startedAt=2027-01-01T07:38:39.135Z`（15:38:39 +08），初始发现 pid 22068（`startedAt=07:03:30.305Z`）；探针在 17:06:17 +08 看到发现文件消失（之前其它线程一直在用 Capy，daemon 每次都被 `mcp_sync` 的 `tools/list` 重置空闲计时，所以等到 16:36 左右最后活动后才满 30 分钟）。
- Read-only: 脚本只读进程表、`~/.ans/ans.db`（复制到临时目录后只读查）、`~/.ans/mcp/*.json`、`~/.ans/server.json` 和端口；探针只读发现文件和 `ans.db`，并起一个桥把 daemon 拉起来（新 daemon 自己写发现文件和进程行）。没有改源码、Capy 配置或数据库。

## Raw JSON fields

干净快照：`capturedAt=2027-01-01T14:31:28.7573501+08:00`、`n=88`、`nSource=derived`、`commit=971b4835b006dab26d9aadfb8832dda7aa27ade8`、`repoCommit=005fab3b943468001c901bbe6106e74e4086044d`、`buildInfo.version=0.5.0`、`node.version=v24.22.1`、`os.version=10.0.26100`；`median.counts={mcpBridge:88, mcpDaemon:1, mcpEntry:0, cmdWrappers:88, ansMcpPaired:0}`；`median.anysearch={processCount:177, privateMB:2774.6, workingSetMB:5113.8, perJam:{privateMB:31.5, workingSetMB:58.1, processCount:2.01, cmdPrivateMB:2.5, mcpEntryPrivateMB:0, mcpBridgePrivateMB:28.1, mcpDaemonPrivateMB:0.9, ansMcpPairedPrivateMB:0, ansCjsPrivateMB:0}}`；`min.anysearch.privateMB=2774.5`、`max.anysearch.privateMB=2774.7`；`sums={cmdWrappersPrivMB:221.2, mcpBridgePrivMB:2473.3, mcpDaemonPrivMB:80.2, contextModePrivMB:5362.6, nodeAllPrivMB:7938.7, capyPrivMB:195.5}`；`averages={cmdWrappersPrivMB:2.5, mcpBridgePrivMB:28.1, mcpBridgeWsMB:51.1, mcpDaemonPrivMB:80.2, contextModePrivMB:60.9}`；`bridges[].privMB` 26.1–31.2、`bridges[].wsMB` 49.5–55.4（`bridges[0]` pid 1356，cmd `"node" "...\@anysearch-cli\cli\bin\ans-mcp.cjs" --bridge`）；`daemons=[{pid:11668, ppid:17204, created:2027-01-01T14:17:28.6608280+08:00, privMB:80.2, wsMB:100.6, cmd:"D:\\nodejs\\node.exe C:\\Users\\Administrator\\AppData\\Roaming\\npm\\node_modules\\@anysearch-cli\\cli\\mcp\\dist\\index.js --transport http --daemon"}]`；`excluded={contextMode:{count:88, privateMB:5362.6, workingSetMB:7293.2}, oneMcp/pluginServer/hooks/ansMcpStandalone/mcpHttpStandalone 都是 0}`；`capyMain={pid:14384, created:2027-01-01T14:27:35.9878450+08:00, privMB:195.5}`；`processRecords={openByEntry:{mcp:1}, mcpOpen:1, mcpEnded:88, totalRows:93, cliOpenMatchesAnysearch:0}`；`discovery.files[0]={url:"http://127.0.0.1:3001", pid:11668, pidAlive:true, startedAt:"2027-01-01T06:17:31.416Z", buildId:"0.5.0+971b4835", instanceId:"ad20e9c4-efa8-4959-956e-c9d129920392"}`；`serverJson=null`；`ports=["TCP    127.0.0.1:3001         0.0.0.0:0              LISTENING       11668"]`；`warnings=[]`。

5 工具后：`capturedAt=2027-01-01T14:32:45.6343542+08:00`、`n=88`；`median.anysearch={processCount:177, privateMB:3402.8, workingSetMB:4900.9, perJam:{privateMB:38.7, cmdPrivateMB:2.5, mcpBridgePrivateMB:28.1, mcpDaemonPrivateMB:8}}`（min 3402.7 / max 3402.8）；`sums={cmdWrappersPrivMB:221.2, mcpBridgePrivMB:2473.2, mcpDaemonPrivMB:708.3, mcpDaemonWsMB:682.8}`；`daemons[0]={pid:11668, privMB:708.3, wsMB:682.8}`。

空闲退出 + 重拉探针：`startedAt=2027-01-01T07:38:39.135Z`、`initialDiscovery={pid:22068, startedAt:"2027-01-01T07:03:30.305Z", buildId:"0.5.0+971b4835", instanceId:"2ae8bb22-bed0-4851-be76-cf143bf0bf3e"}`、`initialRows[0]={id:94, pid:22068, started_at:"2027-01-01 07:03:30", ended_at:null}`；`observedExit={at:"2027-01-01T09:06:17.925Z", kind:"discovery-missing", elapsedMsFromProbeStart:5258790}`；`rowsAtExit[0]={id:94, pid:22068, ended_at:"2027-01-01 09:06:17"}`；`discoveryAtExit=null`；`respawn={respawnInitMs:3403, toolsListMs:3426, tools:5, discoveryAfter:{pid:26752, startedAt:"2027-01-01T09:06:22.595Z", buildId:"0.5.0+971b4835", instanceId:"3a179975-114e-4430-9da0-2fb3e0f837a3"}, newPidDiffers:true, rowsAfter:[{id:95, pid:26752, started_at:"2027-01-01 09:06:22", ended_at:null}]}`；`finishedAt=2027-01-01T09:06:23.003Z`。时间字段里 `ans.db` 的 `started_at` / `ended_at` 是 UTC，`observedExit.at` 等是 ISO UTC（+08 要加 8 小时）。

更早一次空闲退出（没跑探针，从 `ans.db` 和进程创建时间看）：daemon pid 11668 最后一次活动是 14:32:30 左右（5 个工具调用结束），`ended_at=2027-01-01 07:02:36`（=15:02:36 +08），pid 已死、发现文件被清；15:03:17 本线程被定时器叫醒，15:03:27.218 该 jam 的桥（pid 21724，14:28:13 起）拉起新 daemon pid 22068，发现文件 `startedAt=07:03:30.305Z`，spawn→发现发布约 3.09 s（时间戳推算，不是探针插桩）。空闲内存采样：`idle-t8min` 14:40:32 daemon 464.6 MB（ws 440.1，anysearch 总 3274.5 MB），`idle-t18min` 14:50:45 daemon 464.7 MB（ws 440.1，总 3159.4 MB）。

## Evidence table

| 项 | 实测 | 通过线 | 结论 |
|---|---|---|---|
| N（jam 数） | 88（来源：derived；85 个验收线程 + 3 个原有活跃 jam） | — | 记录 |
| anysearch 进程数 | 177（88 cmd + 88 桥 + 1 daemon） | Phase 2b：88 jam = 177 | 通过 |
| 每 jam 私有内存 | 31.5 MB（cmd 2.5 + 桥 28.1 + daemon 0.9） | 记录 | 记录 |
| 每桥私有内存 | 平均 28.1 MB（26.1–31.2 MB） | ≤ 35 MB（暂定） | 通过 |
| daemon 私有内存（空闲，88 桥握手后） | 80.2 MB（ws 100.6 MB） | 空闲 ≤ 80 MB | 不通过（边界，超 0.2 MB） |
| daemon 私有内存（5 个真实工具调用后） | 708.3 MB（ws 682.8）；静置 8 / 18 分钟 464.6 / 464.7 MB | 空闲 ≤ 80 MB | 不通过 |
| 总私有内存 | 2774.6 MB（干净）/ 3402.8 MB（真实工具后）/ 3159.4 MB（静置 18 分钟） | 88 jam ≤ 3.5 GB | 通过 |
| 每 jam 工作集（辅助） | 58.1 MB（总 5113.8 MB） | 不设跨时间门槛 | 记录 |
| `mcpDaemon` / `mcpBridge` / `mcpEntry` / `ansMcpPaired` | 1 / 88 / 0 / 0 | `mcpDaemon`=1/领域、`mcpBridge`=活跃 jam 数、`ansMcpPaired`=0 | 通过 |
| `process_records` open `entry=mcp` | 1（daemon 行） | Phase 2b：daemon 1 条 | 通过 |
| `process_records` open `entry=cli` 且 pid 是 anysearch MCP 进程 | 0 | Phase 1 起应为 0 | 通过 |
| 排除项 | context-mode 88（5362.6 MB）、1mcp 0、ans-plugin-server 0、ans-hook-* 0、ansMcpStandalone 0、mcpHttpStandalone 0 | 不计入 anysearch | 记录 |
| 31 分钟空闲退出（真实 Capy，默认 30 分钟） | pid 22068：`ended_at=2027-01-01 09:06:17`（17:06:17 +08），发现文件 17:06:17.925 已消失，pid 死，进程行写上 `ended_at`；更早 pid 11668：最后活动 14:32:30 左右，`ended_at=07:02:36`（15:02:36 +08，30 分 6 秒） | 停止调用 31 分钟后 `mcpDaemon`=0、`ended_at` 非 NULL、发现清除 / pid 不活 | 通过 |
| 下次调用重拉 | 探针：`respawnInitMs=3403`、`toolsListMs=3426`、新 daemon pid 26752、新进程行 id 95；另一次真实 jam 的桥重拉：15:03:27.218 spawn → 15:03:30.305 发现发布 ≈ 3.09 s | ≤ 2.5 s | 不通过（3.4 s / 3.1 s 超线） |
| 真实联网 5 工具（真实 Capy jam → 桥 → daemon） | `query_knowledge` 526 ms（adapter=none）、`recall_memory` 3060 ms（0 命中 + `projectIndexNote: project index unavailable: fetch failed`）、`search_web` 4424 ms（25 条结果）、`research_web` brief 2964 ms（tavily / exa / anysearch 都查了）、`ans_chat` 10246 ms（返回 `pong`，1024 in + 31 out tokens） | 真实联网 5 工具通过 | 通过（2 个本地工具仍是 adapter=none / 0 命中，同沙箱） |
| Windows Job Object / Capy 退出 | 真实 Capy 14:27:35 重启：旧桥（4 个 cmd + 桥）随 Capy 退出全部消失，daemon pid 11668 存活（detached；spec 说不要求 daemon 跨 Capy 退出存活），重启后新桥复用该 daemon 并重连；真实 Capy 没做 Job Object 硬杀（沙箱有 12 秒 job 终止探针） | 桥下次调用能重拉 | 部分通过（Capy 退出验证了桥随 Capy 死、重连正常；Job Object 硬杀没跑） |
| 真实升级换版 | 没跑（量的时候 0.5.0 是最新版本，0.5.1 之后才发） | 真实升级通过 | 没跑 |
| 真实模型 5 分钟超时 / 90 秒后台摘要 | 没跑 | 实测通过 | 没跑 |
| 延迟（真实 Capy） | 5 工具墙钟见上；探针冷拉 daemon 的桥 spawn→`initialize` 3403 ms；热桥 / 热握手真实 Capy 没单独测（沙箱：热握手 198 ms、热 `tools/list` 215 ms） | 冷启动 ≤ 2 s、握手 ≤ 200 ms、重拉 ≤ 2.5 s、`query_knowledge` ≤ 500 ms、`recall_memory` ≤ 1 s（最坏 ≤ 4 s）、`search_web` ≤ 9 s、`research_web` brief ≤ 10 s、`ans_chat` 真实模型不设硬上限 | 部分通过：`search_web` / `research_web` / `ans_chat` 在线内；`query_knowledge` 526 ms、`recall_memory` 3060 ms、重拉 3403 ms 超线；热握手真实 Capy 没测 |

结论：部分通过。88 jam 的进程数（177）、总私有内存（2774.6 MB，真实工具后 3402.8 MB ≤ 3.5 GB）、每桥内存（28.1 MB ≤ 35 MB）、`mcpDaemon`=1、`mcpBridge`=88、`process_records` daemon 1 条、31 分钟空闲退出（`ended_at`、发现清除、pid 不活）都在真实 Capy 上通过；daemon 空闲 80.2 MB 压线超 0.2 MB，真实工具调用后 daemon 464–708 MB 不通过，30 分钟空闲后的重拉 3.1–3.4 s 超 2.5 s 线；真实升级和真实模型超时没跑。

## Scope

- 这次量的是真实 Capy（桌面端 0.14.2）里 88 个 jam 的薄 stdio 桥 + 共享 daemon（单领域 `default`，固定端口 3001），Capy 配置是 `ans-mcp --bridge`（Phase 2b 推荐配置）。
- 只测了 Capy 宿主（用户要求只测 Capy）；没测 Claude Code / Codex / CodeBuddy / Antigravity / dsh，也没测 Phase 2c 的 Capy 共享 child。
- 空闲退出窗口里用户还在用别的项目线程（PECA-8 / PECA-9 等），它们的 `mcp_sync` 会经桥给 daemon 发 `tools/list`，所以 daemon 从启动到退出经过了多次空闲计时重置；探针只证明「发现文件消失 + `ended_at` 写入 + pid 死 + 下次调用重拉」这条链路，没有记录最后活动到退出的精确 30 分钟差值（更早的 pid 11668 那次是 30 分 6 秒）。
- 5 个工具是从本线程（ACLI-137）的真实 jam 经它的桥调的；两个本地工具（`query_knowledge` / `recall_memory`）没有真实知识 / 召回内容（adapter=none、0 命中），和沙箱结论一致。
- 真实升级换版（0.5.0 → 0.5.1）和真实模型 5 分钟超时 / 90 秒后台摘要没跑；发布前 0.4.0 基线卡 [mcp-process-phase2b-2027-01-01.md](mcp-process-phase2b-2027-01-01.md) 不改写。
