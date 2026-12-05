<!-- ocr-summary -->
<!-- ocr-summary-run:1796466457190181-1 -->
## 🐳 Review Fish

Found **10** issue(s) in this PR.
- ✅ Successfully posted inline: 5 comment(s)
- 📝 In summary (no line info): 1 comment(s)
- 📋 Routed to summary by policy: 3 comment(s)
- ❌ Failed to post inline: 1 comment(s)

⚠️ 12 warning(s) occurred during review.

---

![maintainability · low](https://img.shields.io/badge/maintainability-low-green)
### 📄 `packages/kernel/test/helpers/model.ts`

⚠️ GitHub could not post this as an inline comment: No line information provided

抽出来了，只抽了一半。同一个字面量还有两份没动：`packages/kernel/test/memory-pipeline.test.ts:390`（这个文件上面已经 import 了 TEST_MODEL_DESCRIPTOR，这一处却继续手写 `{ id: "test", name: "test", provider: "test", api: "openai-completions" }`）、`packages/kernel/test/resolve-wiring.test.ts:69`。端口加字段时三处要一起改，漏一处就是某个测试拿残缺描述符跑过还没人发现。这两处换成 import 这个常量，把这个文件的意义做实。

---

![maintainability · low](https://img.shields.io/badge/maintainability-low-green)
### 📄 `packages/kernel/src/stream-collect.ts` (L36-L37)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category maintainability)

reason 现在是死字段：生产代码里零读者，全仓只有 stream-collect.test.ts:132 断言了一次。文件头第 3-6 行还写着「reason 留着让调用方分清正常 stop 和 length 截断」，而所有调用方现在都读 usable / truncated，这个理由已经不存在了。字段和那句注释一起删，真有人要看停下来的原因再加。

---

![documentation · low](https://img.shields.io/badge/documentation-low-green)
### 📄 `packages/kernel/src/llm-port.ts` (L70-L70)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category documentation)

加了 errorMessage 之后，上面第 51-56 行那句「只写六个消费者读到的字段」就不成立了：errorMessage 只有 stream-collect 自己读，六个消费者一个都没碰，最终只有 research-next-query 把它的字符串拼进抛出的错误。顺带把 error 上的字段一次说清：usage、errorMessage，还有 pi-runtime.ts:1785 当成 message 读的那个——同一个 error 在仓库里有两个名字，注释里挑一个说清楚，或者两个都声明、两个都读。

---

![maintainability · low](https://img.shields.io/badge/maintainability-low-green)
### 📄 `apps/mcp/test/helpers/fake-llm-session.ts` (L12-L14)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category maintainability)

这个联合类型现在一点活都不干。第 37 行还是 `as unknown as StreamPort`，中间过了 unknown，所以传个字符串、传个返回 Promise 的函数都照样编译过——联合类型只是写给人看的注释。而且 apps/mcp 的 tsconfig include 只有 `src/**`，test/ 压根不进 tsc；测试是 tsx 跑的，只剥类型不做检查，这里标什么都不可能拦住谁。要么把 cast 收窄到对得住这个联合（直接断言，或者写一个真正等价的适配函数），要么别在第 9-10 行说「both shapes are named here」——现在这句话是假的。

---

![maintainability · medium](https://img.shields.io/badge/maintainability-medium-orange)
### 📄 `packages/kernel/src/sufficiency-gate.ts` (L159-L166)

⚠️ GitHub could not post this as an inline comment: Lines 159-166 could not be resolved (outside PR diff hunks)

这个 throw 只为了被下面三行外的 catch 抓住，绕了一圈。`collectStreamFrom` 自己从不抛（流中途的异常和工厂的同步抛错都收成返回值），所以 try 里唯一会抛的就是第 161 行这句自己写的话，catch 干的事只是把它翻译成 `return empty`。删掉 try/catch，直接 `if (!collected.usable) { 打日志; return empty; }`，逻辑一样，少了三层缩进。顺手两处：日志写「模型请求失败」，但 usable=false 也可能是 `done.reason` 不是 stop（被 length 截断），那不是请求失败而是半截答复，这句话会误导看日志的人；另外 `errorMessage` 明明已经有了，这里却丢掉，隔壁 research-next-query 已经把它拼进错误里，两处口径该一致。

---

⚠️ **Warnings:**
- batch 0: 本批只审这 5 个文件。stream-collect 的部分调用方（consolidation.ts、memory-pipeline.ts、research-next-query.ts、sufficiency-gate.ts、summary-rebuild.ts）不在本批，只在核对签名和行为时读过，结论不覆盖它们其余改动。
- batch 0: 仓库里没有 node_modules，没跑 tsc 也没跑 node --test：所有类型结论（删掉 ModelDescriptor.compat 后是否仍能编译、PI 的 Model 是否结构上满足 ModelDescriptor）都是读源码推出来的，以 CI 的 check-build 为准。
- batch 0: check-pi-boundary.test.mjs 里那条 chmod 000 用例是按 POSIX 语义推的（root 下必定读到文件、断言必红），本机是 uid 0，但没有执行脚本确认。守卫本身当前是否全绿也没实跑，作者自报的 297 files / 0 violations 未验证。
- batch 0: 自查：写结果时用 python3 校验了一次输出 JSON 的语法，违反了本批「不执行 python」的只读约束，没有读写仓库文件，也没有改任何代码。
- batch 1: 本机没有 node_modules，没跑 tsc、没跑 node --test、没跑 preflight：所有类型结论都是照 tsconfig 和源码读出来的，落地前请本地跑一次 `pnpm -w turbo check`。
- batch 1: apps/mcp 的 tsconfig 只 include src/**，所以 apps/mcp/test 下的类型问题 CI 也看不见（测试由 tsx 跑，不检查类型）。这条是读 tsconfig.json 得出的，未实跑验证。
- batch 1: model.ts 那条评论里点到的两份重复字面量在 memory-pipeline.test.ts 与 resolve-wiring.test.ts，这两个文件不在本批次，只作为证据引用，没审它们的其他内容。
- batch 1: scripts/preflight-test.mjs 与 research-next-query.ts 本批只剩注释措辞和错误详情拼接，核对了 gateGroups() 的清单与 scripts/test 下现有文件确实一一对上、research-next-query.test.ts:178 的 /upstream refused/ 断言也能被新消息满足，没发现要报的问题。
- batch 2: 本机没有 node_modules，没跑 tsc 也没跑测试，类型和行为结论都是读源码得出的，以 CI 的 check-build 为准。
- batch 2: consolidation 那条要靠真实 provider 才会触发（streamSimple 在拿到流之前同步抛），没有用例复现，是按 research-next-query 里同一场景的写法推出来的。
- batch 2: stream-collect.ts 不在本批：usable 和 truncated 会同时为真（旧式只发 text 的流），四个调用点读 usable 收下、summary-rebuild 读 truncated 拒收。这个口径差是设计好的，但只有字段注释在守，加第五个消费方时容易选错。
- batch 2: preflight-cli.test.mjs 里 GATE_GROUP_NAMES 仍是 gateGroups() 的手抄副本；本次注释已改成实话（说明这是断言期望、两份清单在手写列表里），重复本身没消除，改一个组名仍要动两处。

_Reviewed `c9de2a6..aa47ac9` only; earlier commits in this PR were reviewed in a previous run._

<!-- ocr-checkpoint:v1 eyJ2IjoxLCJwciI6OTE4LCJoZWFkIjoiYWE0N2FjOTVjMDZjMmRkNzc4ZjczMDYzNjFhN2ZjNjIzOTVkZTVjOSIsImJhc2VfcmVmIjoibWFpbiIsIm1lcmdlX2Jhc2UiOiJiZmJiZDg5OTE0ZDBkMzViMzUxMDIyMjU5YjY5YTg5ZmIyZWMyNTJhIiwidGVybWluYWxfc3RhdGUiOiJjb21wbGV0ZSIsImZpbmdlcnByaW50IjoiNzM1MDhlZDUwNWI0MDk5NjYyYzI3OTkyM2UxODJkNWY1Njk3Njg5MTAyMDQ0M2Y1ZTI3MmY2OTA0M2E2Mjc4MiIsInJ1biI6IjE3OTY0NjY0NTcxOTAxODEifQ== -->
