<!-- ocr-1796471219229685-1-cec0d3c950eef8cc -->
![bug · medium](https://img.shields.io/badge/bug-medium-orange)
这条改动会把答复中间的空格吃掉。原来是「空串丢掉、纯空白照样输出」，现在 `ame.delta.trim().length > 0` 把整段只有空白的 delta 一律当占位符扔掉。问题是流式切分按 token 走，中间出现一个只有 " " 或 "\n" 的 chunk 很正常，扔了之后 "Hello" + " world" 之外的那种切法就变成 "Helloworld"。这条路径不是只给摘要用的：pi-runtime 的 mapSessionEvent 拿它累加 partialText，chat-turn.ts:779 累加的 text 直接就是非 scripted 模式返回的 answer（chat-turn.ts:875），用户看到的就是连在一起的词。

改法：只在还没吐出任何文本时丢空白，即 `ame.delta.length > 0 && (ame.delta.trim().length > 0 || state.textSeen)` 之类的写法——开头的占位符照样丢掉、text_end 兜底照样生效，中间的空格留得住。另外注释是在替改动辩白（"suppress nothing useful"），不如直接写事实：开头的空白占位符丢掉，答复中间的空格照常输出。现有用例只覆盖了开头占位符（message-text.test.ts:142-147），补一条中间空白的。
