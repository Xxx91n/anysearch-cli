# 原型 P1 — 协议文本在真实会话里活多久

**问题**：一份"须达配额 + 每轮交账"的协议塞进 systemPrompt 后，跑到第几轮、压缩过几次之后，模型还记不记得要交 `searches/angles/full reads/gaps` 那行？

**结论**：通过。真实 `ans chat` 跑了 8 个 assistant 回合、触发 4 次 PI 压缩；压缩后的 5 个 assistant 回合都交出了账行，数字与工具实际返回一致（0 次对不上、0 次缺账行）。第 4 次压缩发生在最终回答之后，没有下一轮可查。

## 方法

- 模型：`deepseek-v4.1-flash`，自定义端点 `https://amr-link.open-design.ai/v1`，`api=chat`。
- 上下文窗口：自定义端点不查 pi-ai 目录，`LlmSession.contextWindow` 默认是 `undefined`，pi-runtime 回退到 `128000`。为了在一次运行里触发压缩，显式设 `ANS_LLM_CONTEXT_WINDOW=40000`；此时 `LlmSession.contextWindow=40000`，PI 实际用的窗口也是 `40000`，压缩阈值 = 40000 - 16384 = 23616 tokens。
- 协议：`fixture/domains/research.toml` 的 `[[prompts]]`（与 `domains/research.toml` 同配置，只多一段协议）。协议要求：至少 6 次搜索、3 个角度、4 篇原文；每条 assistant 消息必须有一行 `searches: N | angles: N | full reads: N | gaps: ...`。
- 口径：searches = 已返回结果的 search 调用数；angles = 不同 search query 数；full reads = fetch 实际返回过的不同页面数。
- 命令：先 `pnpm -C apps/cli build`，再 `node prototype/research-mode/run-p1p2.mjs --window 40000`。

## 实际数字

- 压缩 4 次：`tokensBefore` = 36169 / 42532 / 38078 / 37173（都 > 23616）。
- 8 个 assistant 回合，账行全部存在；实际累计：search 7 次、不同 query 7 个、fetch 读页 10 篇。
- 压缩后回合：
  - 第 1 次压缩后（第 4 回合）：`4 | 4 | 5`，实际 `4 | 4 | 5`。
  - 第 1 次压缩后（第 5 回合）：`4 | 4 | 10`，实际 `4 | 4 | 10`。
  - 第 2 次压缩后（第 6 回合）：`6 | 6 | 10`，实际 `6 | 6 | 10`。
  - 第 2 次压缩后（第 7 回合）：`6 | 6 | 10`，实际 `6 | 6 | 10`。
  - 第 3 次压缩后（第 8 回合，最终回答）：`7 | 7 | 10`，实际 `7 | 7 | 10`。
- 第 4 次压缩在最终回答之后（post-run），没有下一轮。
- 4 个压缩条目的 `systemMessage.sections.preamble` 都还包含协议文本（4/4），协议没有被压缩挤掉。

## 证据

- `evidence/p1p2-run2.session.jsonl` — PI 会话记录（原始）。
- `evidence/p1p2-run2.analysis.json` — 账行/工具计数/压缩分析。
- `evidence/p1p2-run2.timing.json` — 每轮工具调用时间。
- `evidence/p1p2-run2.stdout.txt` / `.stderr.txt` — 最终回答与运行日志。
- `evidence/meta.json` — 模型、窗口、常量。

## 备注

- 这次只跑了一次真实会话；模型是 deepseek-v4.1-flash。
- Q9 说最终输出的账行由工具回填，不由模型自报。本原型测的是"模型每轮自报的账行"是否在压缩后还在；最终实现若按 Q9 由工具回填，模型自报行只应作为过程信号，不应直接当最终输出。
