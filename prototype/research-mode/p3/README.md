# 原型 P3 — 一轮里并行发多个 search 的真实表现

**问题**：Q12 的结论是"不改 `SearchRequest`，让模型一轮发多条 `search` 调用，PI 默认并行执行"。实测：

1. 三条 `search` 在同一轮真的并发了吗？
2. `SearchSaturation`（12 次 / 连续 2 次无新）在并发下计数准不准？
3. 三条并发搜索的入档写（`indexSearchResults`）会不会互相踩？
4. 同一轮里既搜又读，是否全部串行？

**结论**：

1. 是。真实 `ans chat` 里模型一轮发 3 条 search，`anysearch:tool-started` 时间戳相差 2ms，3 条结果同时返回（约 3 秒）；受控 harness 里 3 条 search 同时开始，`maxConcurrent=3`，wall 311ms vs sum 925ms。
2. 计数本身准确（每条完成的 search 都记了一次），但并发下上限会被突破：cap=12 时，第 5 批 3 条在 calls=11 时同时通过 admission，实际执行 14 次（超出 2 次）；连续无新上限=2 时，streak=1 后一批 3 条同时通过，实际连续 4 次无新才停（超出 2 次）。
3. 不会丢行。3 条并发搜索 × 3 条结果 = 9 行，DB 9 行、ticket 9 条、envelope `archiveRowId` 9 个且互不重复；压力场景 4 轮 × 3 条 × 20 条结果 = 240 行，DB 240 行、ticket 240 条、`archiveRowId` 240 个，missing 0。
4. 是。真实 `ans chat` 里同一轮 search+fetch：search 03:44:33.191 开始、03:44:35.335 返回；fetch 03:44:35.336 才开始、03:44:35.338 返回（串行）。受控 harness 里 3 search + 1 fetch 的 retriever `maxConcurrent=1`，wall 1680ms ≈ sum 1677ms，fetch 在 3 条 search 全部结束后才开始。

## 方法

- 受控 harness：`p3/harness.mts`，用真实 `PiAgentRuntime` + 真实 `SqliteSessionStore` + 脚本化模型 + 假 retriever/fetch provider（固定延迟 300ms/50ms/20ms），跑 5 个场景。
- 真实运行：`p3/run-real.mjs`，`ans chat -p` 让模型一轮发 3 条 search；`analyze-tool-timing.mjs` 从 PI 会话记录的 `anysearch:tool-started` 时间戳判断并发。
- 真实 search+fetch 串行证据：`p3/evidence/real-search-fetch.timing.json` 和 `real-search-fetch.excerpt.json`（来自一次真实 `ans chat` 运行，模型在同一轮发了 search + fetch）。

## 实际数字

### 受控 harness（`p3/results.json`）

- `search-only-3`：`retrieverCalls=3`，`maxConcurrent=3`，`wallMs=311`，`sumMs=925`；`archiveRows=9`，`searchTickets=9`，`envelopeArchiveIds=9`，`distinctArchiveIds=9`。
- `search+fetch-3+1`：retriever `maxConcurrent=1`，`wallMs=1680`，`sumMs=1677`；fetch 在 3 条 search 结束后开始；toolCalls 时间 78/601/1442/1760ms。
- `saturation-cap-11-then-3`：`retrieverCalls=14`，`expectedStrictCap=12`，`overshoot=2`；14 条全部 executed。
- `saturation-no-new-1-then-3`：`retrieverCalls=4`，`expectedStrictStreakStop=2`，`overshoot=2`；第 5 条（n5）被 blocked。
- `archive-stress-4x3x20`：`retrieverCalls=12`，`expectedRows=240`，`archiveRows=240`，`searchTickets=240`，`envelopeArchiveIds=240`，`distinctArchiveIds=240`，`missingIds=0`。

### 真实运行

- `p3-real-run`：assistant 一轮 3 条 search；tool-started 03:54:11.577 / .578 / .579（`startSpreadMs=2`）；toolResult 03:54:14.565 / .565 / .566（`wallMs=2989`）。
- `run1`（真实 `ans chat`，未加载协议）：2 条 search 的批次 `startSpreadMs` 0–2ms（并行）；batch 41 是 search+fetch：search 03:44:33.191 → 03:44:35.335，fetch 03:44:35.336 → 03:44:35.338（串行）。

## 证据

- `p3/harness.mts`、`p3/results.json`。
- `p3/evidence/real-run.session.jsonl`、`p3/evidence/real-run.timing.json`、`p3/evidence/real-run.stdout.txt`、`p3/evidence/real-run.stderr.txt`。
- `p3/evidence/real-search-fetch.timing.json`、`p3/evidence/real-search-fetch.excerpt.json`。

## 备注 / 与决定的冲突

- Q12 的"并行执行"成立；但 `SearchSaturation` 的 admission 是在每条调用开始时检查 `exhausted()`，并发批次里多条调用会在任何一条完成前同时通过，导致 12 次上限/连续 2 次无新上限被突破（最多超出 batchSize-1）。计数本身没有少算/多算，问题在"检查-执行"不是原子的。这是 Q12 落地时需要补的并发护栏。
- `fetch` 的 `executionMode: "sequential"` 会让同一批里的 search 也串行（PI 的 `executeToolCalls` 规则），所以"一轮里既搜又读"不会并行；只有纯 search 批次才并行。
