# finance.fundamental 校验器 2026-12-26 实测

- **对应票**：#27（原票）、#1016（决定先实测）、#1034（父 spec）、#1037（归档票）
- **实测日期**：2026-12-26（UTC+8）
- **端点**：`https://api.anysearch.com/mcp`（Streamable HTTP MCP）
- **通道**：带有效 key 的通道（keyed）；本文不写 key/secret
- **协议**：`2025-11-25`
- **做了什么**：只发了两次 `tools/call search`，没动代码

2026-12-25 的三份来源差异表（`docs/research/anysearch-mcp-param-diff-2026-12-25.md`）
只拉了 `get_sub_domains` 词表，没有调 `search`，所以当时写的是“校验器未复测”。
这次实测补的就是这块：词表变了以后，校验器实际怎么判。

## 两次 `tools/call search`

### 第 1 次：只给 `type` 和 `symbol`

`tools/call` 的参数（`arguments`）：

```json
{"query":"MSFT analyst ratings","domain":"finance","sub_domain":"fundamental","sub_domain_params":{"type":"overview","symbol":"MSFT"}}
```

响应：

- HTTP 200
- `isError: true`
- 正文原文（62 字符）：

```text
Missing required params for tag 'finance.fundamental': market.
```

### 第 2 次：补上 `market:"US"`

`tools/call` 的参数（`arguments`）：

```json
{"query":"MSFT analyst ratings","domain":"finance","sub_domain":"fundamental","sub_domain_params":{"type":"overview","market":"US","symbol":"MSFT"}}
```

响应：

- HTTP 200
- `isError: null`
- 正文开头 `## Search Results (1 results, 463ms)`，第一条标题 `### 1. MSFT profile`
  （这一条正文 3742 字符）

> 当时记下来的响应字段只有 HTTP 状态、`isError`、结果行数、第一条标题和正文长度；
> 完整响应正文没有归档。两次请求里都没有 key/secret。

## 怎么解读

- 两次请求都没提 `cn_code`。第 1 次报错说的是缺 `market`，不是缺 `cn_code`。
- 旧票 #27（2026-11-10 UTC+8 实测）说的“校验器按 tag 级强制要 `cn_code`”已经不复现；
  `cn_code` 强制已解除。
- 补上 `market:"US"` 后，不带 `cn_code` 正常返回 1 条 `MSFT profile`。
- 校验器现在跟 2026-12-25 线上 `get_sub_domains(domain="finance")` 词表一致：
  `type` + `market` 必填（词表里只有这两个标 `(required)`），`symbol` 按类型条件必填。
  `{type:"overview", symbol:"MSFT"}` 还报错，但报的是缺 `market`，不是词表又打架。
- 对 `vert-f1105` 的影响（`eval-golden.json` 里的墓碑条目，背景见
  `docs/research/upstream-unblock-registry.md` 的 #27 段）：它的 `prior_spec` 是
  `{type:"overview", symbol:"MSFT"}`，缺 `market`，按原样复活会撞上
  `Missing required params for tag 'finance.fundamental': market.`，所以不能按原样复活。
  要测新契约（`{type:"overview", market:"US", symbol:"MSFT"}`）得新开一格、用新 id
  （同一个 id 不能换内容），留给下一个语料轮。

## 引用关系

- `docs/research/upstream-unblock-registry.md` 的 #27 按这次实测改成 `resolved`，
  解除信号换成“`{type:"overview", market:"US", symbol:"MSFT"}` 不带 `cn_code`
  能正常返回”。
- 2026-12-25 归档文档里“2026-12-25 没有复测校验器”是当天快照，由这份文档覆盖；
  以后引用时别再说“未复测”。
