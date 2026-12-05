<!-- ocr-summary -->
<!-- ocr-summary-run:1796471219229685-1 -->
## 🐳 Review Fish

Found **8** issue(s) in this PR.
- ✅ Successfully posted inline: 1 comment(s)
- 📋 Routed to summary by policy: 7 comment(s)

⚠️ 11 warning(s) occurred during review.

---

![security · low](https://img.shields.io/badge/security-low-green)
### 📄 `packages/kernel/src/research-next-query.ts` (L158-L160)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category security)

错误原文没脱敏就往外抛，跟同批的另一处口径不一致。158 行把「请求失败 / 答复被截断」拆开了，159 行还是把 `collected.errorMessage` 原样拼进抛出的 Error；而 sufficiency-gate.ts:165 这次已经改成先 `redactSecrets` 再打日志。仓内两个调用点是自己又抹了一遍（apps/mcp/src/tools/research-next-query.ts:106 走 writeRedactedDiagnostic，kernel research-rounds.ts:296 走 redactSecrets），所以现在不漏。但 `askNextQuery` 是从 kernel 出口导出的，外部 host 一句 `catch (e) { console.error(e.message) }` 就把 provider 原文（可能带 key、带内网地址）打到日志里。两个出口选一个口径：这里也 `redactSecrets(...)`，或者在注释里写明「抛出的原文未脱敏，抹掉是调用方的事」。

---

![maintainability · low](https://img.shields.io/badge/maintainability-low-green)
### 📄 `packages/kernel/src/sufficiency-gate.ts` (L166-L166)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category maintainability)

同一个函数里两种写 stderr 的写法。166 行换成了 `writeStderrDiagnostic`（写失败不抛，就是为这个存在的），111 行那句还是裸 `process.stderr.write`，而且不在任何 try 里。stderr 被父进程关掉或管道断掉时，111 行能把 evaluate 抛穿，跟这里自称的 fail-open 矛盾。顺手换掉，一行的事。

---

![test · low](https://img.shields.io/badge/test-low-green)
### 📄 `packages/kernel/src/sufficiency-gate.ts` (L164-L165)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category test)

新加的两条分支没有用例钉住。sufficiency-rerounds.test.ts 只断言了「截断时不搜索、不报检索证据」，没断言诊断里说了什么，也没断言 provider 原文里的 key 被抹掉。以后有人删了 `redactSecrets`、或把两句措辞并回一句，测试不会红。补一条：让 streamFn 抛一个错误信息里带 `sk-...` 的错，抓 stderr 断言里面没有那个串、并且说的是「请求失败」而不是「被截断」。

---

![documentation · low](https://img.shields.io/badge/documentation-low-green)
### 📄 `packages/kernel/src/summary-rebuild.ts` (L214-L215)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category documentation)

这句注释承诺了一个代码做不到的区分。注释说调用方的措辞能把「截断」和「provider 报错」分开，但返回类型只有 `text / usage / truncated`，没有 `failed`。流读到一半抛错时 collectStream 给的是 `failed: true, truncated: true`，于是 summary-rebuild.ts:344 走的是「the model stopped before finishing」那一句，把一次 provider 失败说成截断。要么返回值带上 `failed`，让调用方真能分；要么把话改成实话：这里只分得出 `error` 事件，抛错和截断走同一句。

---

![maintainability · low](https://img.shields.io/badge/maintainability-low-green)
### 📄 `packages/kernel/src/consolidation.ts` (L452-L455)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category maintainability)

这五行注释在替隔壁文件解释自己，能删。前两句讲 `accepted` 的语义，已经写在 stream-collect.ts:24 的字段注释里；后三句讲 summary-rebuild 为什么更严，那是 summary-rebuild 自己的事，这段代码里读不到也改不了。真需要留下的只有一条事实：无终态的旧式流在这里照收（accepted 为 true、truncated 为 true），summary-rebuild 那边会拒。压成一句，不然每加一个消费方就要回来改这段散文。

---

![documentation · low](https://img.shields.io/badge/documentation-low-green)
### 📄 `packages/kernel/src/llm-init.ts` (L83-L83)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category documentation)

这句注释把家底说错了：`as unknown as StreamPort` 是先抹成 unknown 再断言，编译器什么都不检查，形状对不对全靠运行时和 CI 兜。写“this cast covers the shape PI returns”会让人以为这里做过校验。要么把注释改成实话——「PI 的 streamSimple 直接绑成端口，类型不兼容所以用 unknown 两次断言，PI 改签名这里不会报错」——要么去掉 unknown 写成 `as StreamPort`，让类型真能报错；真报错再用 unknown 并注明原因。

---

![maintainability · low](https://img.shields.io/badge/maintainability-low-green)
### 📄 `packages/kernel/test/helpers/runtime.ts` (L90-L90)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category maintainability)

注释答应的隔离范围比代码大。这是浅拷贝：TEST_MODEL_DESCRIPTOR 现在只有 id/name/provider/api 四个字符串，所以看着没事，但只要以后给描述符加个对象字段（cost、input），拷贝就共享同一份子对象，某个测试改一下就漏到下一个测试，而注释还写着“cannot leak”。另外只有默认分支拷了，测试自己传 `model.model` 时用的是原对象引用，改了一样会漏。要么注释写成「浅拷贝，别在测试里改描述符的嵌套字段」，要么直接去掉这个拷贝——全仓没有任何测试改过描述符，是防一个不存在的写入。

---

⚠️ **Warnings:**
- batch 0: 只读审查：本机没有 node_modules，没跑 tsc、没跑 node --test、没跑守卫本身。message-text 那条是按流式分块的实际切法推出来的，没有用例复现，落地前请本地跑一次 kernel 的 test/message-text.test.ts 和 chat-turn 相关测试。
- batch 0: memory-pipeline.ts 的两处改动核对过行为：`reason` 的 if/else 与原来的嵌套三元完全等价（`models` 在 MemoryPipelineDeps:123 仍是可选，所以 `models?.` 和 !models 分支都还在），注释重写也没变意思，没报问题。
- batch 0: stream-collect.ts 新增的 `seen.textSeen = true` 与配套用例（stream-collect.test.ts:83-90）对得上：done 带文本后 text_end 不再重复追加，合法。
- batch 0: check-pi-boundary.mjs / 自测那两个文件只多了一个导出的 allowlistOutOfScope 和两条断言，退出码 2 的行为没变；顺手核对了 ALLOWED 八个条目都落在 packages/*/src/ 里，所以 outOfScope 恒为空是事实，测试没白写。
- batch 1: 没跑 tsc、没跑测试（只读审查，且本机没装依赖）：类型结论都是照 llm-port.ts / stream-collect.ts 的声明读出来的，以 CI 的 check-build 为准。
- batch 1: pi-sdk.ts 这次只删了两处行尾注释（`// model`、`// streamFn`），下标 [1] / [9] 的映射仍由上面那段 0-13 参数表兜着，没新问题；但参数一插就静默指错，属于既有设计取舍，不再重复报。
- batch 1: sufficiency-gate.ts:111 的裸 process.stderr.write 是既有代码，不在本次 diff 内，只在 166 行那条评论里顺带点了一下，没单独计问题。
- batch 1: 验证依据：research-next-query 的错误措辞有 test/research-next-query.test.ts:169/178/190 钉住；consolidation 的截断口径有 test/consolidation-usage.test.ts 的 10b 用例；summary-rebuild 的 truncated 口径有 test/summary-rebuild-injection.test.ts:700/731/757。这些测试文件都不在本批，只作证据引用。
- batch 2: 本批两个文件都只动了注释，各一行；没有任何逻辑改动，所以没有 bug 类意见。
- batch 2: 仓库里没有 node_modules，没跑 tsc。llm-init.ts 的 `as unknown as StreamPort` 是否真有必要只能看 CI 的 check-build。
- batch 2: 本批结论不覆盖 llm-port.ts、stream-collect.ts、pi-runtime.ts 及其测试，它们在别的批次。

_Reviewed `abd1c29..5b2d8d6` only; earlier commits in this PR were reviewed in a previous run._

<!-- ocr-checkpoint:v1 eyJ2IjoxLCJwciI6OTE4LCJoZWFkIjoiNWIyZDhkNjlkZDliOTAyNDk3NDcyYzI0MGY5NzdjMDI0OTgyNmI5MyIsImJhc2VfcmVmIjoibWFpbiIsIm1lcmdlX2Jhc2UiOiJiZmJiZDg5OTE0ZDBkMzViMzUxMDIyMjU5YjY5YTg5ZmIyZWMyNTJhIiwidGVybWluYWxfc3RhdGUiOiJjb21wbGV0ZSIsImZpbmdlcnByaW50IjoiNzM1MDhlZDUwNWI0MDk5NjYyYzI3OTkyM2UxODJkNWY1Njk3Njg5MTAyMDQ0M2Y1ZTI3MmY2OTA0M2E2Mjc4MiIsInJ1biI6IjE3OTY0NzEyMTkyMjk2ODUifQ== -->
