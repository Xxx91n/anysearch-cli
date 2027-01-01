Evidence for **#1135** (parent spec **#1120** §6): Phase 1 MCP 进程与内存快照，88 个 jam（真实 Capy，0.5.0 零配置）；entry family: `mcpEntry` / `mcpBridge` / `mcpDaemon` / `cmdWrappers`。Raw JSON: [docs/eval/mcp-process-phase1-real-2027-01-01.json](mcp-process-phase1-real-2027-01-01.json).

## Trigger

#1135 要在真实 Capy 多 jam 环境验收 Phase 1（`ans mcp` 同进程跑 MCP 入口，每 jam 只留 cmd 壳 + 一个 node，不配配对 `ans-mcp.cjs`，每 jam 私有内存 ≤ 70 MB，88 jam 约 5.9 GB，`process_records` 每 jam 1 条 `entry=mcp`、没有 mcp 的 `entry=cli`）。

量之前的状态：0.5.0 已发布（发版 PR #1173 squash 合并为 `971b4835b006dab26d9aadfb8832dda7aa27ade8`，tag `v0.5.0`，npm 上 `@anysearch-cli/cli@0.5.0` 已上线），本机全局安装 `@anysearch-cli/cli@0.5.0`（`ans --version` 输出 `0.5.0`，`ans doctor` 显示 `0.5.0+971b4835`）。Capy 桌面端（0.14.2）13:58 重启后，MCP 配置仍是原来的 `ans` + `mcp`（没有改配置、没有加环境变量），0.5.0 零配置生效。为凑 88 jam，用 Capy `thread.create` 新建了 85 个同目录验收线程（`particle/particle-1`，prompt 只让回 OK），加上原有 3 个活跃 jam（本线程 ACLI-137、PECA-8、PECA-9），一共 88 个 jam。

## Method

- Date: 2027-01-01（UTC+8）。
- Script: `scripts/collect-mcp-processes.ps1`（只读；只写了本卡旁边的原始 JSON，没有改代码、数据库或配置）。
- Endpoint / request body: 不适用（本地只读 PowerShell 脚本，没有网络请求；精确命令见下）。
- Command:

  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\collect-mcp-processes.ps1 -Samples 3 -IntervalMs 1000 -OutJson docs\eval\mcp-process-phase1-real-2027-01-01.json
  ```

- Commit / build-info: `9df5ebd6a504dee60395685463b8be44cc4706ec`（跑脚本的 worktree `release/v0.5.0` 分支提交，内容与 main 的 `971b4835` 一致）/ `0.5.0+971b4835`（`buildInfo.commit=971b4835b006dab26d9aadfb8832dda7aa27ade8`）；Node `v24.22.1`（`D:\nodejs\node.exe`）；OS `Microsoft Windows 11 IoT 企业版订阅 LTSC` `10.0.26100`（AMD64），PowerShell `5.1.26100.2161`。
- N: `88`（来源：`derived`；`nBreakdown={cmdWrappers:88, ansCjsNotUnderCmd:0, directMcpEntry:0, directBridge:0}`）。
- Samples: 连续 3 次，间隔 1000 ms；取中位数，同时记 min/max。
- Capy 配置（量的时候没改）：`anysearch` 的 stdio 配置 `command=ans`、`args=["mcp"]`、`cwd=null`、`environmentNames=[]`（来自 MCP setup 提案的 `before` 字段）。
- Read-only: 脚本只读进程表、`ANS_DB_PATH` 或 `~/.ans/ans.db`（复制到临时目录后只读查）、`~/.ans/mcp/*.json`、`~/.ans/server.json` 和端口；只写了 `docs/eval/mcp-process-phase1-real-2027-01-01.json`。

## Raw JSON fields

`capturedAt=2027-01-01T14:15:37.6733861+08:00`、`n=88`、`nSource=derived`、`commit=971b4835b006dab26d9aadfb8832dda7aa27ade8`、`repoCommit=9df5ebd6a504dee60395685463b8be44cc4706ec`、`buildInfo.version=0.5.0`、`node.version=v24.22.1`、`os.version=10.0.26100`；`median.counts={mcpEntry:88, mcpBridge:0, mcpDaemon:0, cmdWrappers:88, ansMcpPaired:0}`；`median.anysearch={processCount:176, privateMB:5684.8, workingSetMB:6424.7, perJam:{privateMB:64.6, workingSetMB:73, processCount:2, cmdPrivateMB:2.5, mcpEntryPrivateMB:62.1, mcpBridgePrivateMB:0, mcpDaemonPrivateMB:0, ansMcpPairedPrivateMB:0, ansCjsPrivateMB:0}}`；`min.anysearch.privateMB=5684.8`、`max.anysearch.privateMB=5684.9`（`max` 的 `workingSetMB=6424.8`）；`sums={cmdWrappersPrivMB:222.9, mcpEntryPrivMB:5462, ansCjsMcpInProcessPrivMB:5462, contextModePrivMB:5353.4, nodeAllPrivMB:10836.8, capyPrivMB:241.3}`；`averages={cmdWrappersPrivMB:2.5, mcpEntryPrivMB:62.1, contextModePrivMB:60.8}`；`excluded={contextMode:{count:88, privateMB:5353.4, workingSetMB:5715.4}, oneMcp/pluginServer/hooks/ansMcpStandalone/mcpHttpStandalone 都是 0}`；`capyMain={pid:23580, created:2027-01-01T13:58:30.9931490+08:00, privMB:241.3}`；`processRecords={available:true, dbPath:"C:\\Users\\Administrator\\.ans\\ans.db", openByEntry:{mcp:88}, mcpOpen:88, mcpEnded:0, totalRows:92, cliOpenMatchesAnysearch:0, openCliPids:[]}`；`discovery={dir:"C:\\Users\\Administrator\\.ans\\mcp", exists:false, files:[]}`；`serverJson=null`；`ports=[]`；`warnings=[]`。下面 `sums` / `averages` / `excluded` / `capyMain` / `processRecords` / `discovery` / `serverJson` / `ports` 是 `samples[0]` 的字段；完整内容在同目录 JSON。

## Evidence table

| 项 | 实测 | 通过线 | 结论 |
|---|---|---|---|
| N（jam 数） | 88（来源：derived；85 个新建验收线程 + 3 个原有活跃 jam） | — | 记录 |
| anysearch 进程数 | 176（88 cmd + 88 `ans.cjs mcp`） | Phase 1：88 jam = 176 | 通过 |
| 每 jam 私有内存 | 64.6 MB（cmd 2.5 + mcp 入口 62.1） | Phase 1：≤ 70 MB | 通过 |
| 总私有内存 | 5684.8 MB（min 5684.8 / max 5684.9；88 jam） | Phase 1：88 jam 约 5.9 GB | 通过（比 5.9 GB 预期略低） |
| 每 jam 工作集（辅助） | 73.0 MB（总 6424.7 MB） | 不设跨时间门槛 | 记录 |
| `mcpEntry` | 88 | Phase 1：= N | 通过 |
| `ansMcpPaired` | 0 | Phase 1 起应为 0 | 通过 |
| `mcpBridge` / `mcpDaemon` | 0 / 0 | Phase 1 不涉及（Phase 2b 才用） | 记录 |
| `process_records` open `entry=mcp` | 88 行（totalRows 92，mcpEnded 0） | Phase 1：每 jam 1 条 | 通过 |
| `process_records` open `entry=cli` 且 pid 是 anysearch MCP 进程 | 0 行 | Phase 1 起应为 0 | 通过 |
| 排除项 | context-mode 88（5353.4 MB）、1mcp 0、ans-plugin-server 0、ans-hook-* 0、ansMcpStandalone 0、mcpHttpStandalone 0 | 不计入 anysearch | 记录 |
| 零配置生效 | Capy 配置仍是 `ans` + `mcp`，没改配置；`ans --version` 0.5.0，build `0.5.0+971b4835` | 已有 Capy 配置不改就能到 Phase 1 | 通过 |
| 发现文件 / server.json / 端口 | 都没有（`discovery.exists=false`、`serverJson=null`、`ports=[]`） | Phase 1 不应有 daemon / 发现文件 | 通过 |
| 冷启动 ≤ 2 s / 握手 ≤ 200 ms | 没跑（真实 Capy 没单独测；沙箱数据见 [mcp-process-phase1-sandbox-2027-01-01.json](mcp-process-phase1-sandbox-2027-01-01.json)） | 冷启动 ≤ 2 s、握手 ≤ 200 ms | 没跑（真实环境） |
| 空闲回收 | 不适用（Phase 1 不承诺空闲回收） | — | 记录 |

结论：通过。Phase 1 主指标在真实 Capy 88 jam 上全部达标（176 进程、每 jam 64.6 MB、总 5684.8 MB、`mcpEntry=88`、`ansMcpPaired=0`、`entry=mcp` 88 条、`entry=cli` 0 条），且 0.5.0 零配置生效。冷启动和握手没在真实 Capy 单独测。

## Scope

- 这次量的是真实 Capy（桌面端 0.14.2）里 88 个 jam 的 anysearch 进程和私有内存；88 个 jam = 85 个新建验收线程（`particle/particle-1`，同目录）+ 3 个原有活跃线程（ACLI-137、PECA-8、PECA-9）。
- 只测了 Capy 宿主（用户要求只测 Capy）；没测 Claude Code / Codex / CodeBuddy / Antigravity / dsh。
- 没量冷启动、握手、首次工具调用延迟（这些在 Phase 1 沙箱卡里）；也不包含 Phase 2b 的桥 / daemon 形态（那时 Capy 配置还是 `ans` + `mcp`）。
- 这是 0.5.0 发布后的真实环境结果；发布前 0.4.0 基线在旧卡 [mcp-process-phase1-2027-01-01.md](mcp-process-phase1-2027-01-01.md)，旧卡不改写。
