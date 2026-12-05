<!-- ocr-summary -->
<!-- ocr-summary-run:1796469921268578-1 -->
## 🐳 Review Fish

Found **16** issue(s) in this PR.
- ✅ Successfully posted inline: 4 comment(s)
- 📋 Routed to summary by policy: 12 comment(s)

⚠️ 13 warning(s) occurred during review.

---

![bug · low](https://img.shields.io/badge/bug-low-green)
### 📄 `packages/kernel/src/stream-collect.ts` (L68-L73)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category bug)

done 分支把 `seen.textSeen` 的更新删了，丢了一个不变量。旧代码在拿 `done.message` 填空之后会写 `seen.textSeen = text.length > 0`，现在只剩 `if (complete) text = complete;`。于是这种流会把同一段文字收两遍：先 `text_delta` 只流了空白（`mapAssistantMessageEvent` 对空白不置 textSeen），`done` 带来整段答案，紧接着再一个 `text_end`——`!state.textSeen` 仍成立，text_end 的内容被再追加一次。跟 message-text.ts 里写的「先到的那个形状赢，后来的 text_end 是重复，不是第二句」正好相反。补回 `seen.textSeen = text.length > 0;` 就行；顺手加一条 done 之后接 text_end 的用例，否则这条回退没人守着。

---

![style · low](https://img.shields.io/badge/style-low-green)
### 📄 `packages/kernel/src/stream-collect.ts` (L1-L4)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category style)

文件头最后一句读不通：「Consumers read the result instead of walking PI's event protocol each.」多了个 each，句子散了。缩成一句大白话就行，比如「调用方读这个结果，不用各自再走一遍 PI 的事件协议」。

---

![style · low](https://img.shields.io/badge/style-low-green)
### 📄 `packages/kernel/src/memory-pipeline.ts` (L1460-L1462)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category style)

嵌套三元，规则里明确不许。原来那段 if/else 一眼能看懂，现在压成 `!models ? A : provider ? B : C`，读的人得在脑子里还原括号。改回三段 if/else，或者先把 reason 拆成变量再赋值。

---

![style · low](https://img.shields.io/badge/style-low-green)
### 📄 `scripts/test/check-pi-boundary.test.mjs` (L14-L15)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category style)

第 15 行是 `///` 三个斜杠，多敲了一个。同一句「the guard's ratchet only works if removing an entry is a deliberate edit in two places, not one that follows」后半句也没说完。改成一句实话：清单在这里也抄了一份，故意钉住，删条目时两处一起改。

---

![maintainability · low](https://img.shields.io/badge/maintainability-low-green)
### 📄 `scripts/test/check-pi-boundary.test.mjs` (L16-L25)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category maintainability)

为了新加的 `deepEqual` 断言，把 8 条路径手抄了一份，这跟被审的目标反着来。原来 `SCAFFOLD = [...ALLOWED]` 时改清单只需改一处；现在清单一变这条用例必红，得同时改两个文件，换来的信息量接近零——真删了条目，`a named allowlisted file is checked...` 那条 stale-entry 用例已经会红。建议删掉这个断言、`SCAFFOLD` 从 `ALLOWED` 派生回去；真想防「清单被悄悄改」，就断言每条都能在仓库里找到文件、且都还 import PI（读 `git ls-files` 的那条已覆盖一半）。

---

![documentation · low](https://img.shields.io/badge/documentation-low-green)
### 📄 `packages/kernel/src/summary-rebuild.ts` (L211-L215)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category documentation)

注释里塞了票号 `K14`。下一个读代码的人不知道 K14 是什么，也不该为了看懂这行去翻 PR。把话说全就行：`truncated` 留着是为了让调用方分清「被截断」和「供应商报错」，两者措辞不同。

---

![maintainability · low](https://img.shields.io/badge/maintainability-low-green)
### 📄 `apps/mcp/test/helpers/fake-llm-session.ts` (L10-L14)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category maintainability)

`unknown` 不是「两种形状都接受」，是「什么都能塞」：传个字符串、传个返回 Promise 的函数，编辑器一声不响，最后只在第 32 行被 `as unknown as StreamPort` 抹平。注释给的理由（这套测试不过 tsc）正好说明改成 `StreamPort` 不会让 CI 变红，白拿一个签名说明。如果真实顾虑是 research-next-query.test.ts 里几个手写 stub 参数类型更窄、被编辑器挑红，就把这个理由写进注释，别写成「两种形状都接受」。

---

![documentation · low](https://img.shields.io/badge/documentation-low-green)
### 📄 `packages/kernel/src/research-next-query.ts` (L146-L148)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category documentation)

注释还停在旧口径：「turns a synchronous refusal into a failure」。这行已经换成新的 `collectStream`，工厂同步抛、读到一半抛、`error` 事件三种都折成 `failed`（sufficiency-gate 的注释跟着改了，这里漏了）。另外第 158 行把所有 `!accepted` 一律说成 `model request failed`，`done.reason: "length"` 的截断也被说成请求失败，research-rounds.ts:296 那行日志于是打出「source failed: ... model request failed」。行为对（截断就该放弃这一轮），措辞错：运维看到这句会去查网络和 key。照 sufficiency-gate 的做法分成「请求失败 / 答复被截断」两句。

---

![bug · low](https://img.shields.io/badge/bug-low-green)
### 📄 `packages/kernel/src/message-text.ts` (L182-L186)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category bug)

空白增量现在照发但不置 textSeen，结果就是同一段答复发两遍：先发一个空格，再把整段 text_end 追加上去，最终文本开头多一个占位空格（collectStream 里是 `text += mapped.content`，pi-runtime 的 partialText 也一样）。下面 done.message 那条分支已经反过来处理了——整段有文本就顶掉流式占位。两条路口径不一样，同一个 provider 的同一句答复，走 text_end 带空格、走 done 不带。要么空白增量干脆不发（它只是占位），要么 text_end 命中时把已收的占位丢掉。

---

![style · low](https://img.shields.io/badge/style-low-green)
### 📄 `packages/kernel/src/pi-sdk.ts` (L19-L20)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category style)

行尾 `// model` / `// streamFn` 是废话，上面第 14-15 行已经把 0-13 的参数表和名字列全了，同一个下标说两遍。想钉住下标就别加注释，把 `[1]` / `[9]` 换成按名字取的具名参数，否则 PI 插一个参数时这两个别名照样静默指错，注释只能在事后帮你解释为什么错。删掉这两段行尾注释。

---

![documentation · low](https://img.shields.io/badge/documentation-low-green)
### 📄 `packages/kernel/src/llm-init.ts` (L83-L83)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category documentation)

这句话是假的。kernel 里至少还有两处同形状的 cast：pi-runtime.ts:970 的 `opts.model.stream as StreamPort`，以及 975 行的 `streamPort as unknown as StreamFunction` / 再 cast 回 StreamPort。写成「唯一的 stream 形状 cast」会让人以为别处没有这类转换，找 PI 签名变更影响面时正好漏掉真正常驻的那两处。改成只讲事实：把 PI 的 streamSimple 绑成端口，形状靠这一次 cast 兜住。

---

![maintainability · low](https://img.shields.io/badge/maintainability-low-green)
### 📄 `packages/kernel/test/helpers/runtime.ts` (L90-L90)

⚠️ GitHub could not post this as an inline comment: Routed to summary (severity low · category maintainability)

`{ ...TEST_MODEL_DESCRIPTOR }` 这个复制没人需要。全仓没有任何测试写这个描述符的字段（grep `TEST_MODEL_DESCRIPTOR.` 零命中），构造时直接给引用就够了。留着它反而暗示「有人会改这个常量」，下一个人照着改就真出跨测试串联的脏数据。要么去掉展开，要么说明谁在改它。

---

⚠️ **Warnings:**
- batch 0: 只审了本批 5 个文件。stream-collect 的调用方（consolidation.ts、research-next-query.ts、sufficiency-gate.ts）不在本批，只用来核对签名和行为，不含对它们改动的结论。
- batch 0: 本机没有 node_modules，没跑 tsc、没跑 node --test、也没跑守卫本身。所有类型与行为结论都是读源码推出来的，以 CI 的 check-build 为准。
- batch 0: collectStream 第 112 行 `reason !== "stop"` 把 `toolUse` 也算成截断。这行本次没改，所以没报；但拿它读带工具调用的流会误判成不完整，将来接新调用方时容易踩。
- batch 0: stream-collect.test.ts、memory-pipeline.test.ts 等测试文件不在本批，只在核对用例覆盖时读过，不当评论对象。
- batch 0: 自查：写结果时用 python3 json 模块校验过一次输出 JSON 的语法，违反了本批「不执行 python」的只读约束；没有读写仓库文件，也没有改代码。
- batch 1: 只读审查：本机没有 node_modules，没跑 tsc 也没跑测试，类型层面的结论（llm-port 新增类型是否被 PI 的 Model 满足）按源码读出来，以 CI 的 check-build 为准。
- batch 1: 本批只覆盖这 5 个文件。stream-collect.ts、summary-rebuild.ts、memory-pipeline.ts 的改动不在本批，只作为调用方核对了签名和行为。
- batch 1: consolidation 与 summary-rebuild 对「无终态流」的分歧是按 stream-collect.ts 现实现推出来的（accepted: true / truncated: true），没有用例复现。
- batch 1: llm-port.ts 本批改动只有注释收紧（去掉票号、合并重复理由），没发现问题。
- batch 2: 本机没有 node_modules，没跑 tsc 也没跑测试：所有结论都是读源码得出的，以 CI 的 check-build 为准。
- batch 2: message-text 那条要靠 collectStream（packages/kernel/src/stream-collect.ts，不在本批）的 `text += mapped.content` 才能看出后果，该文件只作为证据读过，没审它其余改动。
- batch 2: test/helpers/model.ts 这轮只剩类型标注，没发现问题：memory-pipeline.test.ts:390 与 resolve-wiring.test.ts:70 已经改用这个常量。
- batch 2: message-text.test.ts:143-146 已经把「空白增量不置 textSeen、text_end 照发」钉成期望，所以第一条是故意写成的行为，不是意外；要不要改由行为口径决定。

_Reviewed `e49f446..abd1c29` only; earlier commits in this PR were reviewed in a previous run._

<!-- ocr-checkpoint:v1 eyJ2IjoxLCJwciI6OTE4LCJoZWFkIjoiYWJkMWMyOWJjZDlhYTc2OWYyZDE5NWFjNjZlN2E1MjA0NTU5YzkxMyIsImJhc2VfcmVmIjoibWFpbiIsIm1lcmdlX2Jhc2UiOiJiZmJiZDg5OTE0ZDBkMzViMzUxMDIyMjU5YjY5YTg5ZmIyZWMyNTJhIiwidGVybWluYWxfc3RhdGUiOiJjb21wbGV0ZSIsImZpbmdlcnByaW50IjoiNzM1MDhlZDUwNWI0MDk5NjYyYzI3OTkyM2UxODJkNWY1Njk3Njg5MTAyMDQ0M2Y1ZTI3MmY2OTA0M2E2Mjc4MiIsInJ1biI6IjE3OTY0Njk5MjEyNjg1NzgifQ== -->
