Evidence for **#1137** (parent spec **#1120** §6): Phase 2c 真实 Capy 共享 child（2 jam、固定端口 3011、显式 cwd）+ 0.5.0 → 0.5.1 真实升级换版；entry family: `mcpSharedChild`（`ans-mcp --transport http --port 3011`，collector 暂无这一分类）/ `mcpBridge` / `mcpDaemon` / `cmdWrappers`。Raw JSON: [docs/eval/mcp-process-phase2c-real-shared-child-2027-01-02.json](mcp-process-phase2c-real-shared-child-2027-01-02.json)（共享 child 进程/端口/`ans.db` 快照）、[mcp-process-phase2c-real-upgrade-2027-01-02.json](mcp-process-phase2c-real-upgrade-2027-01-02.json)（真实升级换版探针结果）、[mcp-process-phase2c-real-collector-2027-01-02.json](mcp-process-phase2c-real-collector-2027-01-02.json)（collector 脚本对 2c 共享 child 形态的输出）。

## Trigger

#1137 要在真实环境验收 Phase 2c：Capy 共享 child 受控实测（2 jam、固定端口 3011、显式 cwd），记录是否升级为 1 个共享 bridge/daemon child；真实升级换版后的旧 daemon 自退/重连；真实宿主接线（Capy/dsh/Claude/Codex/CodeBuddy/Antigravity）。

量之前的状态：0.5.1 已发布（tag `v0.5.1`，main `e9f8cf2e`）并装到本机（`ans --version` 输出 `0.5.1`，`ans doctor` 显示 `0.5.1+e9f8cf2e`）。升级换版探针从 2027-01-01T22:51:37Z 开始等：当时在跑的共享 daemon 是 0.5.0（pid 28208，22:41:18Z 起），装完 0.5.1 后旧 daemon 继续服务，到 2027-01-02T04:27:49Z 自退，探针随即重拉 0.5.1 daemon。共享 child 实验在 2027-01-02 19:26–19:27（+08）把 Capy 的 `anysearch` MCP 配置临时改成：transport `http`（Capy 表单的 STDIO + Also listens on）、command `ans-mcp`、args `["--transport","http","--port","3011"]`、cwd `D:\Aworker\anysearch-cli`、url `http://127.0.0.1:3011/mcp`（Capy API `PATCH /app/orgs/org_01M7S2KBX7RTNHCVT9RVJHNZ2N/mcp-servers/01M9884RQVPWMV136AFQ4EKAVF`；第一次 PATCH 把 cwd 的反斜杠吃掉了，第二次修正为 `D:\Aworker\anysearch-cli`），然后唤醒 ACLI-138、ACLI-139 两个 jam 各调一次 `query_knowledge`；量完已 PATCH 回 2b 配置（stdio、`ans-mcp --bridge`、cwd null，health `ready`）。

## Method

- Date: 2027-01-02（UTC+8）。
- Script:
  - 共享 child：临时只读脚本 `C:\Users\Administrator\.capy\work\accept\measure-2c.mjs`（不在仓库里）。每次采样用 `Get-CimInstance Win32_Process` 抓命令行匹配 `ans-mcp|@anysearch-cli|--port 3011|--daemon|--bridge|ans.cjs|ans.cmd` 的进程（pid、ppid、父进程、命令行、创建时间、私有内存、工作集），用 `Get-NetTCPConnection -LocalPort 3011 -State Listen` 看监听归属，并把 `~/.ans/ans.db` 连同 `-wal`/`-shm` 复制到临时目录只读查 `process_records`（查完删掉）。没有改代码、配置或数据库。
  - 也跑了 `scripts/collect-mcp-processes.ps1`（PR #1174 的提交 `005fab3b` 版）：它没有 `ans-mcp --transport http --port 3011` 共享 child 这一分类，输出 `n=0`、anysearch 进程 0（原始 JSON 见 [mcp-process-phase2c-real-collector-2027-01-02.json](mcp-process-phase2c-real-collector-2027-01-02.json)），所以共享 child 的数字用上面的临时脚本采。
  - 升级换版：临时脚本 `C:\Users\Administrator\.capy\work\accept\real-upgrade-probe.mjs`（不在仓库里）。每 5 秒读一次真实 `~/.ans/mcp/default.json` 并用 `process.kill(pid, 0)` 探活；发现消失或 pid 死后，用 `ans-mcp.cjs --bridge` 在真实环境里起桥（`mcp-stdio-drive.mjs` 驱动），量 spawn→`initialize` 和 `tools/list`，再调一次 `query_knowledge`，并读 `ans.db` 进程行。没有改 `USERPROFILE`/`HOME`，直接读真实 `~/.ans`。
- Endpoint / request body: 共享 child 实验里 2 个 jam 都调 `query_knowledge {query:"Capy shared child acceptance"}`；升级换版探针重拉后调 `query_knowledge {query:"upgrade smoke"}`。
- Command:

  ```powershell
  node C:\Users\Administrator\.capy\work\accept\measure-2c.mjs C:\Users\Administrator\.capy\work\accept\phase2c-real-2jam-processes.json 3 1000
  node C:\Users\Administrator\.capy\work\accept\real-upgrade-probe.mjs
  ```

- Commit / build-info: build-info `0.5.1` / `0.5.1+e9f8cf2e`（commit `e9f8cf2ee7b9ef46dad407b1be040bdc4045de9b`）；升级前在跑的旧 daemon 是 `0.5.0+971b4835`；Node `v24.22.1`；OS `10.0.26100`（AMD64），PowerShell `5.1.26100.2161`；Capy 主进程 pid 29304（起于 `2027-01-02T18:55:15.8771700+08:00`，priv 227.3 MB）。
- N: `2`（来源：受控实验指定的 2 个 jam：ACLI-138、ACLI-139）。升级换版是单 daemon 探针，不涉及 N。
- Samples: 共享 child 连续 3 次（`2027-01-02T19:38:27.4899246+08:00`、`19:38:33.5476979+08:00`、`19:38:40.5242907+08:00`，间隔约 6 秒：PowerShell 启动开销 + 1000 ms），3 次数字一致。
- Read-only: 两个临时脚本只读进程表、端口、`~/.ans/mcp/*.json`、`~/.ans/ans.db`（临时副本只读），只写各自的原始 JSON；探针另外起了一个真实 `ans-mcp.cjs --bridge` 把新 daemon 拉起来（新 daemon 自己写发现文件和进程行）。没有改源码、Capy 配置或数据库。

## Raw JSON fields

共享 child（`mcp-process-phase2c-real-shared-child-2027-01-02.json`）：`capturedAt=2027-01-02T19:38:40.5242907+08:00`；`classification={sharedChildNode:[2340], sharedChildCmd:[26076], sharedChildCount:1, bridgeCount:0, bridgeNodePids:[], daemonCount:0}`；`port3011={listener:{port:3011, address:"127.0.0.1", pid:2340}, ownerIsSharedChild:true}`；3 次采样的共享 child 进程：cmd 26076（ppid 29304 Capy.exe，priv 4.5 MB，ws 6.5 MB）+ node 2340（ppid 26076，priv 66.6 MB，ws 104.8 MB，created `2027-01-02T19:32:25.9343360+08:00`，cmd `"node" "C:\Users\Administrator\AppData\Roaming\npm\\node_modules\@anysearch-cli\cli\bin\ans-mcp.cjs" --transport http --port 3011`）；`capyMain={pid:29304, created:2027-01-02T18:55:15.8771700+08:00, privMB:227.3}`；`processRecords={openByEntry:[{entry:"mcp", c:4}], mcpOpen:[{id:100, pid:19508, build:"0.5.0+971b4835", started_at:"2027-01-01 17:59:14", ended_at:null}, {id:103, pid:3908, build:"0.5.0+971b4835", started_at:"2027-01-01 21:50:41", ended_at:null}, {id:112, pid:4192, build:"0.5.1+e9f8cf2e", started_at:"2027-01-02 10:57:24", ended_at:null}, {id:113, pid:2340, build:"0.5.1+e9f8cf2e", started_at:"2027-01-02 11:32:26", ended_at:null}]（100/103/112 是历史遗留 open 行，pid 都不在本机；只有 113 活着）, totalRows:113, mcpEnded:103}`；`mcpOpenAlive` 里只有 id 113 `alive:true`。两个 jam 的回复：ACLI-138 `query_knowledge` `isError=false`、0 条、479 ms；ACLI-139 `query_knowledge` `isError=false`、0 条、647 ms（都是 `adapter=none`，返回原文「无可查询知识适配器（adapter=none）」），两个 jam 的 last_activity_at 都是 `2027-01-02T11:32:26Z`。

升级换版（`mcp-process-phase2c-real-upgrade-2027-01-02.json`）：`startedAt=2027-01-01T22:51:37.462Z`；`initialDiscovery={url:"http://127.0.0.1:3001", pid:28208, startedAt:"2027-01-01T22:41:18.142Z", buildId:"0.5.0+971b4835", instanceId:"b1ef56cf-6142-4020-a7d3-b3504af02f90"}`；`initialRows[0]={id:104, pid:28208, entry:"mcp", build:"0.5.0+971b4835", started_at:"2027-01-01 22:41:18", ended_at:null}`；`observedExit={at:"2027-01-02T04:27:53.714Z", kind:"discovery-missing", elapsedMsFromProbeStart:20176252}`；`rowsAtExit[0]={id:104, pid:28208, ended_at:"2027-01-02 04:27:49"}`；`discoveryAtExit=null`；`respawn={respawnInitMs:2576, toolsListMs:2591, tools:5, toolCall:{name:"query_knowledge", ms:16, isError:false, head:"无可查询知识适配器（adapter=none）"}, discoveryAfter:{url:"http://127.0.0.1:3001", pid:19412, startedAt:"2027-01-02T04:27:57.594Z", buildId:"0.5.1+e9f8cf2e", instanceId:"947ee135-0353-4700-bbc9-f6dc79020f25"}, newPidDiffers:true, newBuildDiffers:true, rowsAfter[0]:{id:106, pid:19412, entry:"mcp", build:"0.5.1+e9f8cf2e", started_at:"2027-01-02 04:27:57", ended_at:null}}`；`finishedAt=2027-01-02T04:27:57.889Z`。之后 `ans.db` 的 daemon 行 107–111 都是 `0.5.1+e9f8cf2e`。时间字段里 `ans.db` 的 `started_at`/`ended_at` 是 UTC。

collector 输出（`mcp-process-phase2c-real-collector-2027-01-02.json`）：`capturedAt=2027-01-02T19:37:33.1417182+08:00`、`n=0`（derived）、`median.counts={mcpEntry:0, mcpBridge:0, mcpDaemon:0, cmdWrappers:0, ansMcpPaired:0}`、`median.anysearch.processCount=0`、`buildInfo.version=0.5.1`、`processRecords.available=true`；即 collector 认不出 3011 共享 child 形态。

## Evidence table

| 项 | 实测 | 通过线 | 结论 |
|---|---|---|---|
| Capy 共享 child 受控实测（2 jam、固定端口 3011、显式 cwd） | 2 个 jam（ACLI-138、ACLI-139）各调 1 次 `query_knowledge` 都成功（`isError=false`，0 条，`adapter=none`，479 ms / 647 ms）；进程表只有 1 个共享 child（cmd 26076 → node 2340，`19:32:25.934+08:00` 起），`127.0.0.1:3011` 归 pid 2340；`bridgeCount=0`、`daemonCount=0`；`ans.db` 只新增 1 条 mcp 行（id 113，pid 2340，build `0.5.1+e9f8cf2e`，`started_at=2027-01-02 11:32:26`，`ended_at=null`） | 记录是否升级 1 个共享 bridge/daemon child | 通过：升级为 1 个共享 child（2 jam → 1 个 `ans-mcp --transport http --port 3011` 进程，没有 daemon、没有桥） |
| 共享 child 内存 | node 2340 私有 66.6 MB、工作集 104.8 MB；cmd 壳 26076 私有 4.5 MB（2 jam 折算每 jam 约 33.3 MB，不含 cmd 壳） | 无（受控实测，只记录） | 记录 |
| 共享 child 端口归属 | 3011 监听 pid 2340 = 共享 child 的 node 进程（`ownerIsSharedChild=true`） | — | 通过 |
| 共享 child 启动 | cmd 26076 / node 2340 created `2027-01-02T19:32:25.934+08:00`（=11:32:25.934Z），两个 jam 的活动时间都是 11:32:26Z | — | 记录 |
| 真实升级换版：忙时跑完旧 build | 装完 0.5.1 后（2027-01-01T22:52Z），经旧桥调 `ans_chat` 4.5 秒返回 `pong`，旧 daemon pid 28208（0.5.0）继续服务 | 忙时跑完旧 build | 通过 |
| 真实升级换版：旧 daemon 空闲自退 | 探针 22:51:37Z 起，04:27:53.714Z 看到发现文件消失（`discovery-missing`）；`ans.db` 行 104 `ended_at=2027-01-02 04:27:49`；`discoveryAtExit=null`；pid 28208 死 | 旧 daemon 空闲自退、`ended_at` 非 NULL、发现清除 | 通过（期间用户一直在用 Capy，空闲计时被多次重置，探针从开始到退出 5.6 小时） |
| 真实升级换版：重连/重拉 | 发现消失后探针起新桥：`respawnInitMs=2576`、`toolsListMs=2591`、`tools=5`、`query_knowledge` 16 ms（`isError=false`）；新 daemon pid 19412、`startedAt=2027-01-02T04:27:57.594Z`、`buildId=0.5.1+e9f8cf2e`、`newPidDiffers=true`、`newBuildDiffers=true`；新行 id 106 build `0.5.1+e9f8cf2e` | 重连正常；重拉 ≤ 2.5 s | 部分通过：重连正常、新 daemon 是 0.5.1；重拉 2576 ms 比 2.5 s 超 76 ms |
| 真实宿主接线（Capy/dsh/Claude/Codex/CodeBuddy/Antigravity） | 没跑（用户要求只测 Capy；Capy 已在 Phase 1/2b 卡里测过，dsh 等其它宿主不接线） | 真实宿主接线验收通过 | 没跑 |
| dsh 发现/token/重连（真实 daemon 重启/空闲退出后） | 没跑（同上，不碰 dsh） | 通过 | 没跑 |
| 真实模型 5 分钟超时 / 90 秒后台摘要 | 没跑 | 实测通过 | 没跑 |

结论：部分通过。Capy 共享 child 受控实测通过：2 个 jam 共用 1 个 `ans-mcp --transport http --port 3011` child（固定端口 3011、显式 cwd `D:\Aworker\anysearch-cli`），没有 daemon、没有桥，私有内存 66.6 MB；真实升级换版通过：旧 0.5.0 daemon 忙时继续服务（`ans_chat` 4.5 s 返回 `pong`），空闲后自退（`ended_at` 写入、发现清除），重拉的是 0.5.1（`0.5.1+e9f8cf2e`），但重拉 2576 ms 比 2.5 s 线超 76 ms；dsh 等其它宿主接线和真实模型超时没跑。

## Scope

- 这次只测真实 Capy（桌面端 0.14.2），没测 dsh / Claude Code / Codex / CodeBuddy / Antigravity（用户要求只测 Capy）。
- 共享 child 实验是受控 2 jam（ACLI-138、ACLI-139），不是 88 jam；88 jam 的 2b 配置数字看 [mcp-process-phase2b-real-2027-01-01.md](mcp-process-phase2b-real-2027-01-01.md)。实验期间把 Capy 的 anysearch 配置临时改成 http + command + 显式 cwd（Also listens on `http://127.0.0.1:3011/mcp`），测完已改回 `ans-mcp --bridge`（health `ready`，toolCount 5）；旧 2b 卡不改写。
- `scripts/collect-mcp-processes.ps1`（PR #1174 版）没有 `ans-mcp --transport http --port 3011` 共享 child 的分类，跑出来 anysearch=0、n=0；这次共享 child 的数字用临时只读脚本 `measure-2c.mjs` 采（collector 的原始输出也留在原始 JSON 里）。
- 升级换版探针的 `elapsedMsFromProbeStart`（20176252 ms）不是空闲时长：探针跑的 5.6 小时里用户一直在用 Capy，daemon 的 30 分钟空闲计时被 `mcp_sync` 的 `tools/list` 反复重置；卡里只证明「空闲自退 → `ended_at` → 发现清除 → 重拉 0.5.1」这条链路，没记录最后活动到退出的精确差值。
- 升级换版重拉是探针用 `ans-mcp.cjs --bridge` 触发的（真实环境、真实 `~/.ans`），不是真实 Capy jam 触发的；真实模型 5 分钟超时 / 90 秒后台摘要和真实 Capy Job Object 硬杀都没跑。
