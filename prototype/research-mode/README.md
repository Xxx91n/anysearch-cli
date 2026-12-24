# 原型 P2 — 10 页读页上限够不够

**问题**：研究档位下，"每个搜索结果都读原文"能不能在 `FETCH_LIMITS.maxPages = 10` 里跑完一轮；还是先被页数卡死、或被 300 秒总时限卡死？

**结论**：不通过（撞上页数上限，没撞 300 秒）。模型自己列的核验清单共 15 页（3 个角度 × 5 页）；读完前 10 页后，第 3 个角度的 5 页全部被 `page_budget` 跳过，fetch 返回 `PAGE_BUDGET_MESSAGE`。撞在第 10 页，当时还需要读 5 页。agent 运行 263.9 秒（< 300 秒），最终回答正常返回。

## 方法

- 同 P1 的真实 `ans chat` 运行（`ANS_DOMAIN=research`，协议加载，`ANS_LLM_CONTEXT_WINDOW=40000`）。
- 模型在每轮先列"待核验页面清单"（m: 句柄），再调 fetch；分析脚本统计每次 fetch 的 `pagesRead` / `pagesRemaining` / `skipped` / `notice`。
- 没有放宽任何常量：`FETCH_LIMITS.maxPages=10`、`maxUrlsPerCall=5`、`maxCharacters=4000`、300 秒时限都保持原样。

## 实际数字

- 3 次 fetch：
  1. 角度① 5 页：`pagesRead=5`，`pagesRemaining=5`，`skipped=0`。
  2. 角度② 5 页：`pagesRead=10`，`pagesRemaining=0`，`skipped=0`。
  3. 角度③ 5 页：`pagesRead=10`，`pagesRemaining=0`，`skipped=5`，`pages=0`，`notice="这轮读页到上限了（一次提问最多 10 页），先用已有结果作答。"`。
- 被跳过的 5 页：`code.claude.com/docs/en/memory`、`platform.claude.com/.../memory-tool`、`platform.claude.com/cookbook/...`、`cursor.com/cn/docs/rules`、`maximem.ai/blog/claude-code-memory`。
- 总请求 15 页，实际读 10 页，缺 5 页。
- 搜索返回量：每次 search 返回 10–20 条结果（7 次搜索共约 130 条），"每个搜索结果都读原文"在 10 页上限下不可能；模型实际按每个角度挑 5 页，仍然超了 5 页。
- 时长：user 03:47:40.367 → 最终 assistant 03:52:04.225 = 263.858 秒，< 300 秒；总记录到 03:52:32.087（含 post-run 压缩/收尾）= 291.797 秒。

## 证据

- 同 P1 的 `evidence/p1p2-run2.*`。
- `evidence/p1p2-run2.analysis.json` 的 `p2` 段。

## 备注

- 300 秒不是这次的瓶颈；页数上限是。
- 模型在最终回答的 gaps 里明确写了页数上限，没有假装读到了角度③的原文。
