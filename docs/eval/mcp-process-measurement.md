# MCP 进程与内存测量：脚本用法和证据模板（#1133）

一句话：要量 Capy 里多个 jam 同时跑时 anysearch 的进程数和内存，就在 Windows 上跑 `scripts/collect-mcp-processes.ps1`，把原始 JSON 存进 `docs/eval/`，再照下面的模板写一张证据卡。这个脚本只读、不进 CI；#1133 只交付脚本和这份用法，测量结果由 #1135 / #1136 / #1137 各自跑出来。

## 脚本是什么、在哪

`scripts/collect-mcp-processes.ps1` 是一个只读 PowerShell 脚本，只在 Windows 上做人工验收时用，不进 CI。

它用 `Get-CimInstance Win32_Process` 抓当前进程表（命令行、父进程、创建时间、私有内存、工作集），按 #1057 的口径把 anysearch 的进程分成 `cmdWrappers`、`mcpEntry`、`mcpBridge`、`mcpDaemon`、`ansMcpPaired` 等几类；顺带只读查 `ANS_DB_PATH`（没设就是 `~/.ans/ans.db`）里的 `process_records`、读 `~/.ans/mcp/<domain>.json` 发现文件和 `~/.ans/server.json`、看端口有没有在听。`~/.ans` 下的 `ans.db`、`server.json` 在哪，见 [docs/ans-layout.md](../ans-layout.md)；`~/.ans/mcp/<domain>.json` 是 Phase 2a 的发现文件路径（见 spec #1120 §2.2）。

只读保证：除了 `-OutJson` 指定的文件和 `process_records` 查询用的临时副本（查完删掉），脚本不写任何文件，不改数据库，不杀进程，不发网络请求。它量的是本机 Capy 上多个 jam 同时跑时的真实进程和内存，依赖本机状态，所以只做人工验收。

## 怎么跑

在仓库根目录开 PowerShell：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\collect-mcp-processes.ps1 -OutJson docs\eval\<topic>-<YYYY-MM-DD>.json
```

按 #1057 的采样规矩，正式记录用连续 3 次取中位数：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\collect-mcp-processes.ps1 -Samples 3 -IntervalMs 1000 -OutJson docs\eval\<topic>-<YYYY-MM-DD>.json
```

共享 child（Phase 2c）或进程数对不上 jam 数时，在命令里加 `-N <jams>` 手动指定 N。

| 参数 | 作用 |
|---|---|
| `-OutJson <path>` | 把完整 JSON 写到这个文件；先写同目录 `.tmp` 再替换，避免写坏旧文件。路径会先解析 junction/符号链接，解析后落在 `~/.ans` 里就拒绝。这是脚本唯一持久写出的文件（`process_records` 的临时副本查完就删） |
| `-Samples <n>` | 连续采 n 次，默认 1；大于 1 时输出里多 `samples`、`median`、`min`、`max` |
| `-IntervalMs <ms>` | 两次采样之间隔多久，默认 1000 毫秒 |
| `-N <jams>` | 手动指定 jam 数 N；共享 child（Phase 2c）或进程数对不上 jam 数时用 |
| `-Json` | 只往 stdout 打 JSON，不打给人看的摘要 |
| `-Help` | 打印用法和参数说明，然后退出；和 `-Json` 一起用时用法走 stderr，避免弄脏 JSON |

退出码：

- `0`：跑完（带 `-OutJson` 时 JSON 已经写好）。
- `2`：参数不对（比如 `-Samples` 或 `-N` 不是正整数、`-IntervalMs` 是负数、有不认识的参数、该给路径的地方没给），或者不是 Windows，或者 `-OutJson` 指到 `~/.ans` 里（包括通过 junction/符号链接解析进去，或断链的 reparse point）/ 父目录不存在。
- `1`：跑的过程中出错，比如输出文件写不了、查进程表失败、`process_records` 的临时副本删不掉；多采样时如果后面的某次采样失败，已成功的样本仍会写出，`sampleErrors` 记原因，退出码也是 1。

不带 `-OutJson` 也不带 `-Json` 时，只往 stdout 打一段给人看的摘要。

`-OutJson` 的文件名要和证据卡同名，只是后缀换成 `.json`，放在 `docs/eval/` 里。比如卡叫 `mcp-process-phase1-2026-12-27.md`，原始 JSON 就叫 `mcp-process-phase1-2026-12-27.json`。

## JSON 里有什么

| 字段 | 一句话说明 |
|---|---|
| `capturedAt` | 这次采样的时间（ISO 8601，带时区）。 |
| `n` / `nSource` / `nBreakdown` / `nWarning` | `n` 是当前 jam 数 N；`nSource` 是 `derived`（按进程算）或 `override`（`-N` 指定）；`nBreakdown` 记各项计数；`nWarning` 在 `n` 为 0 时提示用 `-N <jams>` 指定。 |
| `commit` / `buildInfo` / `buildInfoError` / `repoCommit` | 这次跑的是哪个版本：commit、build-info、读不到 build-info 时的原因、仓库 commit。多个安装目录的 build-info 版本不一致时，`warnings` 里会列出冲突。 |
| `node` / `os` | 本机 Node 版本和操作系统版本。 |
| `counts` | 各类进程的数量（`cmdWrappers`、`daemonCmdWrappers`、`mcpEntry`、`mcpBridge`、`mcpDaemon`、`ansMcpPaired` 等）。`daemonCmdWrappers` 是 `--daemon` 外面的 cmd 壳，算进 anysearch 总量但不计入 `n`。 |
| `sums` / `averages` | 各类进程的内存合计和平均（MB），私有内存和工作集分开。 |
| `anysearch` | 只算 anysearch 自己的汇总：`processCount`（进程数）、`privateMB`（私有内存合计）、`workingSetMB`（工作集合计）、`perJam`（每 jam 平均；`n` 为 0 时各值为 `null`）。 |
| `excluded` | 不计入 anysearch 的进程：`contextMode`、`oneMcp`、`pluginServer`、`hooks`、`ansMcpStandalone`、`mcpHttpStandalone`。 |
| `pairs` | Phase 0 的配对明细：每个 jam 的 cmd、`ans.cjs mcp`、`ans-mcp.cjs` 三个进程的 pid、创建时间、年龄和各自的内存。 |
| `entries` | Phase 1 / 2b 的每 jam 一行：MCP 入口或桥进程的 pid、父进程、命令行和内存。 |
| `daemons` | 共享 daemon 进程（`ans-mcp --transport http --daemon`，或桥拉起的 mcp 入口脚本 `--transport http --daemon`，如 `@anysearch-cli/cli/mcp/dist/index.js`、`@anysearch-cli/mcp/dist/index.js`）的列表，每个的 pid、命令行和内存。 |
| `bridges` | 薄桥进程（`ans-mcp --bridge`、`ans mcp --bridge`，或入口脚本 `--bridge`）的列表，每个的 pid、父进程和内存。 |
| `standalone` | 单独起的 `ans-mcp`（探针或手工起的），不计入 anysearch。 |
| `httpStandalone` | 单独起的 HTTP `ans-mcp`（`--transport http` 不带 `--daemon`）明细，不计入 anysearch。 |
| `processRecords` | 只读查 `ANS_DB_PATH`（没设就查 `~/.ans/ans.db`）的 `process_records`；先把库和 `-wal`/`-shm` 复制到临时目录，用只读连接跑 `PRAGMA quick_check` 再查，查完删掉临时副本，不在 `~/.ans` 里写东西。`-Samples` 大于 1 时第一次查成功后复用，失败会在下一次采样重试；复制时如果源库正在写会重试一次，仍不一致会在 `note` 里提示；`quick_check` 不通过时 `available=false` 并在 `error` 里写原因。`cleanupWarning` 是临时副本删不掉时的残留路径，出现时脚本退出码为 1。`cliOpenMatchesAnysearch` 是 open 的 `entry=cli` 行里 pid 属于当前 anysearch 进程（含 cmd 壳、`ans.cjs`、paired、direct/unpaired bridge/daemon，不含 standalone / httpStandalone）的行数（Phase 1 起应为 0）。只用来交叉核对，不能当进程数。人类摘要里的 `processRecordsIssues` 只是汇总各 sample 的 `error`/`cleanupWarning`，不是 JSON 字段。 |
| `discovery` | `~/.ans/mcp/*.json` 发现文件的内容，每个 domain 一个（Phase 2a 之后才有）。 |
| `serverJson` / `serverJsonPidAlive` / `serverJsonError` | `~/.ans/server.json` 的内容、里面那个 pid 现在是否还活着（粗判，Windows PID 可能复用），以及读文件或解析失败时的原因。 |
| `ports` | 端口监听情况（3001、33333 等）；只算本地地址列里 `LISTENING` 的 TCP 和绑定的 UDP，不把连出去的对端端口算进来。发现文件或 `server.json` 里的 URL 会补进候选端口：没写 scheme 的按 `http://` 解析，显式写了 scheme 的默认端口（80/443）不加。 |
| `capyMain` | Capy 主进程的 pid、启动时间和内存。 |
| `nodeAll` | 全机 `node.exe` 的数量、工作集合计和私有内存合计（用来核对构成）。 |
| `warnings` | 不影响快照的查询失败记录（比如查父进程 CIM、1mcp、netstat、端口查询失败，或多个 build-info 版本冲突），正常是空数组。 |
| `samples` / `median` / `min` / `max` / `sampleCount` / `samplesRequested` / `sampleErrors` / `intervalMs` | 只有 `-Samples` 大于 1 才有：顶层是元数据 + `samples`（每次采样一个完整快照，字段同上）+ `median` / `min` / `max`（`anysearch` 和 `counts` 关键数字的中位数、最小值和最大值，不含 `n`；里面的 `perJam` 统一除以第一次采样的 `n`，`perJamN` 记这个 `n`，`n` 为 0 时单样本和聚合里的 `perJam` 值都是 `null`，聚合里的 `perJamN` 也是 `null`；`perJam.processCount` 保留 2 位小数，其它 `perJam` 保留 1 位）+ `sampleCount`（成功采样数）/ `samplesRequested`（请求采样数）/ `sampleErrors`（失败采样原因列表）/ `intervalMs`。成功样本数少于请求数时，`median`/`min`/`max` 只基于成功样本算。 |
| `notes` | 口径备注：`n` 怎么算、`perJam` 怎么算、`process_records` 为什么不能当进程数等。 |

## 量的时候按什么口径（#1057 定的规矩）

- **主指标看私有内存**：Windows 的 Private Bytes（`PrivateMemorySize64` / `Win32_Process.PrivatePageCount`）。它不受系统裁剪影响，跨时间对比只比它。
- **工作集只在同一时刻做辅助**：Working Set（`WorkingSet64` / `WorkingSetSize`）会被 Windows 裁掉，空闲进程能掉到接近 0，不能拿不同时刻的工作集做门槛或对比。
- **按每 jam 折算，同时报当前 N 的总量**：本机 jam 数会变（27 → 65 → 88），绝对总量跟着涨，每 jam 私有内存才稳定。所以每次都要写清 N 和每 jam 数，再给总量。共享 child（Phase 2c）或进程数对不上 jam 数时，用 `-N <jams>` 手动指定 N。
- **参考时点固定写这两个**：27 对（2026-12-26 03:46，3.17 GB private）和 88 对（2026-12-26 21:21，10.33 GB private）。别拿不同 jam 数的绝对总量直接比。
- **连续 3 次取中位数**：用 `-Samples 3`，记录中位数和 min/max；别在刚最小化窗口或刚被系统裁剪（trim）的时刻采样。
- **排除项不算 anysearch**：`ansMcpStandalone`（探针或手工起的）、`context-mode`、`1mcp` 网关、`ans-plugin-server`、`ans-hook-*`。`ans-plugin-server` 单独报（当前 0 个）。
- **`process_records` 不能当进程数**：里面有历史遗留的 open 行，PID 还会被复用（`server.json` 里的 pid 可能已经被别的进程占了）。进程数看实时进程表，`process_records` 只用来核对 `entry=mcp` 的 `started_at` / `ended_at`。
- **各阶段的进程口径**：
  - Phase 0（现状）：`ansMcpPaired` = 父进程是 `ans.cjs mcp` 的 `ans-mcp.cjs`；每 jam 一对 = cmd + `ans.cjs mcp` + `ans-mcp.cjs`。
  - Phase 1（去掉 `ans mcp` 包装壳）：`ansMcpPaired` 应该变成 0；新口径 `mcpEntry` = 每 jam 1 个 anysearch node（`ans.cjs mcp` 同进程跑 MCP 入口，或宿主直接起 `ans-mcp`）；`cmdWrappers` 仍是 N。
  - Phase 2a（daemon 外壳）：多一个 `mcpDaemon`（`ans-mcp --transport http --daemon`），当时默认不空闲退出（Phase 2c 起 HTTP 默认 30 分钟）。
  - Phase 2b / 2c（薄桥 + 共享 daemon）：`mcpDaemon` = 1/domain（空闲退出后 0）、`mcpBridge` = 活跃 jam 数、`cmdWrappers` = jam 数。
- **通过线**（来自 #1120 §6 和 #1057）：
  - Phase 1：每 jam 私有内存 ≤ 70 MB（预期约 67.1 MB = 64.6 + 2.5）；88 jam 约 5.9 GB（比 10.33 GB 省约 4.4 GB / 43%）；`process_records` 每 jam 1 条 `entry=mcp`，不再有 mcp 的 `entry=cli`；冷启动 `ans-mcp` ≤ 2 s；握手 ≤ 200 ms；Phase 1 不承诺空闲回收。
  - Phase 2b：每桥私有内存 ≤ 35 MB（暂定，先实测再定死）；daemon 空闲 ≤ 80 MB；88 jam 总私有内存 ≤ 3.5 GB（预期 2.5–3.4 GB，省 67–76%）；`mcpDaemon` = 1/domain（空闲退出后 0）；`mcpBridge` = 活跃 jam 数；88 jam = 88 cmd + 88 bridge + 1 daemon = 177 个进程。
  - 空闲回收（Phase 2b / 2c）：所有 jam 停止调用 31 分钟后 `mcpDaemon` = 0、`process_records` 里 `entry=mcp` 行 `ended_at` 非 NULL、发现文件清除或 pid 不存活、下次调用重拉 ≤ 2.5 s；桥可以还在。
- **skipped 不是通过；没跑就写“没跑”**：验收脚本缺 key 打 SKIPPED、push gate 的 `docs` / `unowned` skipped 都不算绿；没做的项在证据卡里写“没跑”，别留空，也别写成通过。

## 证据卡模板

每次人工验收写一张卡，放 `docs/eval/<topic>-<YYYY-MM-DD>.md`；原始 JSON 放同目录、同主文件名。卡的第一行写清票号、父 spec 和原始 JSON 链接，然后严格按五段：`## Trigger`、`## Method`、`## Raw …`、`## Evidence table`、`## Scope`。照抄下面这块，把尖括号里的内容换成实测值：

````markdown
Evidence for **#<票号>** (parent spec **#1120** §6): <Phase 1 / 2b / 2c> MCP 进程与内存快照，<N> 个 jam；entry family: `mcpEntry` / `mcpBridge` / `mcpDaemon` / `cmdWrappers`。Raw JSON: [docs/eval/<topic>-<YYYY-MM-DD>.json](<topic>-<YYYY-MM-DD>.json).

## Trigger

<为什么量这一次：哪张票、哪个阶段、量之前的状态是什么。>

## Method

- Date: <YYYY-MM-DD>（<时区>）。
- Script: `scripts/collect-mcp-processes.ps1`（只读；只写了本卡旁边的原始 JSON，没有改代码、数据库或配置）。
- Endpoint / request body: 不适用（本地只读 PowerShell 脚本，没有网络请求；精确命令见下）。
- Command:

  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\collect-mcp-processes.ps1 -Samples 3 -IntervalMs 1000 -OutJson docs\eval\<topic>-<YYYY-MM-DD>.json
  ```

- Commit / build-info: `<commit>` / `<build-info>`；Node `<版本>`；OS `<版本>`。
- N: `<N>`（来源：`<nSource>`；共享 child 或进程数对不上 jam 数时用 `-N <jams>` 指定）。
- Samples: 连续 3 次，间隔 1000 ms；取中位数，同时记 min/max。
- Read-only: 脚本只读进程表、`ANS_DB_PATH` 或 `~/.ans/ans.db`（复制到临时目录后只读查）、`~/.ans/mcp/*.json`、`~/.ans/server.json` 和端口；只写了 `docs/eval/<topic>-<YYYY-MM-DD>.json`。

## Raw JSON fields

<把关键原始字段贴在这里：`capturedAt`、`n` / `nSource`、`commit` / `buildInfo` / `repoCommit`、`node` / `os`、`counts`、`sums`、`averages`、`anysearch`、`excluded`、`processRecords`、`discovery`、`serverJson` / `serverJsonPidAlive`、`ports`、`capyMain`，以及 `-Samples 3` 时的 `median` / `min` / `max`。完整内容在同目录的原始 JSON 里。>

## Evidence table

| 项 | 实测 | 通过线 | 结论 |
|---|---|---|---|
| N（jam 数） | <N>（来源：<nSource>） | — | 记录 |
| anysearch 进程数 | <processCount>（cmd + node/桥/daemon） | Phase 1：88 jam = 176；Phase 2b：88 jam = 177 | <通过 / 不通过 / 记录> |
| 每 jam 私有内存（总） | <perJam.privateMB> MB | Phase 1：≤ 70 MB；Phase 2b：记录（总量看下一行） | <…> |
| 每桥私有内存 | <averages.mcpBridgePrivMB> MB（或 `sums.mcpBridgePrivMB / counts.mcpBridge`） | Phase 2b：≤ 35 MB（暂定） | <…> |
| daemon 私有内存 | <averages.mcpDaemonPrivMB> MB（或 `daemons[].privMB`） | Phase 2b：空闲 ≤ 80 MB | <…> |
| 总私有内存 | <privateMB> MB（<N> jam） | Phase 1：88 jam 约 5.9 GB；Phase 2b：88 jam ≤ 3.5 GB | <…> |
| 每 jam 工作集（辅助） | <perJam.workingSetMB> MB | 不设跨时间门槛，只看同一时刻 | 记录 |
| `ansMcpPaired` | <n> | Phase 1 起应为 0 | <…> |
| `mcpEntry` | <n> | Phase 1：= N | <…> |
| `mcpBridge` | <n> | Phase 2b：= 活跃 jam 数 | <…> |
| `mcpDaemon` | <n> | Phase 2b：1/domain（空闲退出后 0） | <…> |
| `process_records` open `entry=mcp` | <n> 行 | Phase 1：每 jam 1 条；Phase 2b：daemon 1 条 | <…> |
| `process_records` open `entry=cli` 且 pid 是 anysearch MCP 进程 | <cliOpenMatchesAnysearch> 行 | Phase 1 起应为 0 | <…> |
| 排除项 | context-mode <n>、1mcp <n>、ans-plugin-server <n>、ans-hook-* <n>、ansMcpStandalone <n>、mcpHttpStandalone <n> | 不计入 anysearch | 记录 |
| 空闲回收（Phase 2b / 2c） | <没跑 / 结果> | 停止调用 31 分钟后 `mcpDaemon` = 0、`ended_at` 非 NULL、发现文件清除或 pid 不存活、下次调用重拉 ≤ 2.5 s | <…> |

结论：<通过 / 不通过 / 没跑全>。<没跑的项写“没跑”。>

## Scope

- <这次量了什么、没量什么；哪些结论不能从这张卡推出来。>
- <已知现状，比如 Phase 1 不承诺空闲回收；桥进程是否还在由宿主决定。>
- <环境限制，比如单 domain / 多 domain、Capy 版本、是否共享 child。>
````

## 规矩

- 证据卡和原始 JSON 都放 `docs/eval/`，别放临时目录或没入库的草稿目录；语料校验器会拒掉指向 `.scratch/` 的引用。
- 人工验收记录（不是评测证据卡）按 `docs/acceptance-*.md` / `docs/per-platform-verification.md` 的格式写；没跑写“没跑”。
- 不要在 `docs/eval/` 里加 README（#665）。
- 证据卡一旦提交，就别改写里面的证据；改错别字或修坏掉的链接可以。
- 文档里不写源码行号，写文件路径 + 章节标题或符号名（#420）。
- 原始 JSON 和证据卡同名，放在同一个目录。
- 只改 `docs/eval/` 的提交在 push gate 里会显示 skipped（`docs/eval/` 不算文档），skipped 不是通过；合并前照常跑 `pnpm gate`、看 CI `check-build`。
- 这份说明是中文的，`docs/eval/` 不在英文检查范围内；`docs/agents/` 下的规则文档（比如 [docs/agents/eval-evidence.md](../agents/eval-evidence.md)）必须写英文。

## 谁用这个

- 人工验收票 #1135（Phase 1）、#1136（Phase 2b）、#1137（Phase 2c）都用这个脚本和这份模板，各自把原始 JSON 和证据卡放进 `docs/eval/`。
- #1133 只交付脚本和这份用法，不产出测量结果；没有跑过的项写“没跑”。

## 相关文件

- [docs/agents/eval-evidence.md](../agents/eval-evidence.md)：评测证据的总规矩（五段模板、存放位置、命名）。
- [docs/eval/ip-patent-probe-2026-12-26.md](ip-patent-probe-2026-12-26.md)：一张现成的五段证据卡，可以对照格式。
- [docs/eval/fact-coverage.md](fact-coverage.md)、[docs/eval/request-timeout-budget.md](request-timeout-budget.md)：`docs/eval/` 里已有的中文用法说明。
- [docs/ans-layout.md](../ans-layout.md)：`~/.ans` 下 `ans.db`、`server.json` 等文件的位置。
