## Summary

把 PI 的三样东西收进 anysearch 自己的词汇：直接 import 的边界、`LlmSession` 的公开形状、六个手写的流循环。

```text
packages/kernel/src/
├── llm-port.ts          # ModelDescriptor / ModelsPort / StreamPort / LlmSession
├── stream-collect.ts    # text_delta / text_end / done / error → { text, usage, failed, truncated }
├── llm-init.ts          # 唯一的 PI 适配：streamSimple.bind + 一次 as
├── pi-sdk.ts            # PI 摘要器参数类型别名（allowlisted）
└── consolidation / memory-pipeline / research-next-query /
    summary-rebuild / sufficiency-gate  # 手写循环 → collectStream

scripts/
├── check-pi-boundary.mjs            # 0 干净 / 1 越界 import 或清单过期 / 2 跑不起来
└── test/check-pi-boundary.test.mjs
```

```diff
 LlmSession
-  model: PI Model
-  models: PI Models
-  streamFn: PI streamSimple
+  model: ModelDescriptor
+  models: ModelsPort            // 只承诺 getModel
+  streamFn: StreamPort          // 我们的请求/事件/结果

 consume(stream)
-  for await (event of stream) { …六个地方各写一遍… }
+  const { text, usage, failed, truncated } = await collectStream(stream)
```

允许清单仍是 #902 定的 8 个文件；清单外新增直接 import 红，清单里的文件不再 import 也红（ratchet）。

## Evidence

- **Before:** `git grep "as unknown as LlmSession" -- apps/mcp/test` → 5 处；8 个 src 文件直接 import `@earendil-works/*`，没有门禁；六个消费者各写一份事件循环。
  **After:** 同一 `git grep` 为空；`node scripts/check-pi-boundary.mjs` → `297 source files checked, 0 violations, 8 allowlisted`（exit 0）。
- **Guard self-test:** `node --test scripts/test/check-pi-boundary.test.mjs` → 18 pass。覆盖 0/1/2、静态/副作用/动态 import、多行 import、过期条目、误把字符串/注释当 import、空仓库、动态 import 只报一次且行号正确、GIT_DIR 隔离。`ALLOWED` 由 guard 导出，测试不再抄一份。
- **Push gate:** 新检查加进 `scripts/preflight-test.mjs` 的 shared 组；`node --test scripts/test/preflight-cli.test.mjs` → 57 pass（含 `13 tests in 12 groups`）。
- **Unit tests:** `stream-collect`（文本拼接、text_end 去重、done/error/abort、usage 缺失、thinking/toolcall delta 不入正文）与 `llm-port`（不 import PI 也能实现 session）。
- **Typecheck / 全量测试:** 按本窗口约定本机不编译，走远端 CI `check-build`（ubuntu + windows）。结果以 PR 上的 run 为准。

## Merge Danger

**Door:** two-way。回退就是 revert 本分支；没有数据/格式变化。

**Blast Radius:** kernel 的 LLM 接线（`LlmSession` / `ModelWiring` / 六个摘要与检索补搜调用）与 MCP/CLI 调用方的类型面；没有数据库、会话格式、钩子或调用协议的变化。

端口与消费器本身是等价的搬移；同批修了三处此前会把截断答复当完整结果的路径（`done.reason !== "stop"`）：

- 滚动摘要不再把被 token 上限截断的半截答案写进 store；
- reuse/compress 判定遇到截断或 `error` 事件一律 COMPRESS（失败的调用不决定复用）；
- “下一轮搜什么”遇到截断直接放弃，不再多花一次搜索。

正常 `stop`、旧式只发 text、没有终态的流，行为与以前一致。

两点有意为之，PR 里留档：

1. `CollectedStream` 多一个 `truncated` 和 `reason`。`summary-rebuild` 原本区分“错误”和“被截断/没终态”两种失败措辞（K14），只留 `failed` 会把截断说成供应商故障；`reason` 让摘要/判定/下一问能只拒绝真正的非 `stop` 终态。
2. `ModelWiring.stream` 仍是 `unknown`。这个槽在运行时既接 PI 的 agent loop，也接测试里故意挂起的 Promise；端口在真正的消费者（`MemoryPipelineDeps` / `SufficiencyEvaluatorDeps`）强制，在那两处 seam 各 cast 一次。`model` 与 `models` 已经是端口类型。
