// MemoryPipeline unit tests.
// Tests: four-exit behavior (REUSE / COMPRESS / low-watermark / reuse-capped).
// Tests: inject (L1/L2 merged injection), distillGap, adjudicateReuseCompress.
// ponytail: no test framework, assert-based demo.
// Run: tsx test/memory-pipeline.test.ts

import { MemoryPipeline, distillGap, adjudicateReuseCompress, consolidateState, pendingMemoryWrites, resolveLowWatermark, FALLBACK_LOW_WATERMARK_TOKENS } from "../src/memory-pipeline";
import { accumulateUsage, emptyUsageTotals, toSummaryUsage } from "../src/usage";
import { IR_CUSTOM_INSTRUCTIONS, IR_SUMMARY_SECTIONS } from "../src/ir-schema";
import type { RetrieverPort, DomainConfigPort, Query } from "../src/ports";
import type { StreamRequest } from "../src/llm-port";
import type { FusedEnvelope } from "@anysearch-cli/retriever";
import { anchorRow, fakePipelineStore, memoryHit } from "./helpers/fake-store";
import { TEST_MODEL_DESCRIPTOR } from "./helpers/model";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The port keeps `messages` opaque; a test that inspects them reads the one field it needs. */
function roleOf(message: unknown): string | undefined {
  if (message && typeof message === "object" && "role" in message && typeof message.role === "string") {
    return message.role;
  }
  return undefined;
}

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) { failed++; console.error("FAIL: " + msg); return false; }
  passed++; return true;
}

// Mock retriever.
class MockRetriever implements RetrieverPort {
  calls = 0;
  async search(q: Query): Promise<FusedEnvelope> {
    this.calls++;
    return {
      query: q.query,
      mode: q.mode || "fast",
      results: [
        { url: "https://example.com/1", title: "R1", snippet: "S1", source: "tavily", score: 1.0 },
        { url: "https://example.com/2", title: "R2", snippet: "S2", source: "exa", score: 0.9 },
      ],
    } as any;
  }
}

const mockDomain: DomainConfigPort = {
  sources: { enabled: ["tavily", "exa"] },
  prompts: [],
  skills: { active: ["search"] },
  hooks: { toolWhitelist: ["search"] },
  rag: { adapter: "none" },
};

function mockStreamFn(decision: string): any {
  return (_model: any, _context: any, _options?: any) => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "text", text: decision };
    },
  });
}

// StreamFn that tracks calls — for adjudication trigger verification.
function trackingStreamFn(decision: string, callLog: { count: number }): any {
  return (_model: any, _context: any, _options?: any) => ({
    async *[Symbol.asyncIterator]() {
      callLog.count++;
      yield { type: "text", text: decision };
    },
  });
}

// === IR Schema Tests ===

// Test: IR_SUMMARY_SECTIONS has 5 sections.
{
  assert(IR_SUMMARY_SECTIONS.length === 5, "IR: 5 sections");
  assert(IR_SUMMARY_SECTIONS[0] === "Verified Evidence", "IR: section 1");
  assert(IR_SUMMARY_SECTIONS[4] === "Tool Calls & Read Status", "IR: section 5");
}

// Test: IR_CUSTOM_INSTRUCTIONS contains all 5 sections.
{
  assert(IR_CUSTOM_INSTRUCTIONS.includes("Verified Evidence"), "IR instructions: section 1");
  assert(IR_CUSTOM_INSTRUCTIONS.includes("Open Hypotheses"), "IR instructions: section 2");
  assert(IR_CUSTOM_INSTRUCTIONS.includes("Rejected Sources"), "IR instructions: section 3");
  assert(IR_CUSTOM_INSTRUCTIONS.includes("Key Numbers & Sources"), "IR instructions: section 4");
  assert(IR_CUSTOM_INSTRUCTIONS.includes("Tool Calls & Read Status"), "IR instructions: section 5");
  assert(IR_CUSTOM_INSTRUCTIONS.includes("append-only"), "IR instructions: append-only semantics");
}

// === distillGap Tests ===

// Test: distillGap extracts search tool results after summary point.
{
  const msgs = [
    { role: "user", content: "query1" },
    { role: "tool", toolName: "search", content: "result1 about AI" },
    { role: "assistant", content: "answer1" },
    { role: "tool", toolName: "search", content: "result2 about ML" },
  ];
  const gap = distillGap(msgs as any, 2);
  assert(gap.text.includes("result2"), "distillGap: extracts after summary point");
  assert(!gap.text.includes("result1"), "distillGap: excludes before summary point");
}

// Test: distillGap handles empty messages.
{
  assert(distillGap([], 0).text === "", "distillGap: empty messages -> empty");
}

// Test: distillGap handles content array format.
{
  const msgs = [
    { role: "tool", toolName: "search_web", content: [{ type: "text", text: "array result" }] },
  ];
  const gap = distillGap(msgs as any, 0);
  assert(gap.text.includes("array result"), "distillGap: handles content array");
}

// === adjudicateReuseCompress Tests ===

// Test: REUSE path.
{
  const streamFn = mockStreamFn("reuse");
  const result = await adjudicateReuseCompress(streamFn, TEST_MODEL_DESCRIPTOR, "new data", "existing summary");
  assert(result.decision === "reuse", "adjudicate: returns 'reuse'");
}

// Test: COMPRESS path.
{
  const streamFn = mockStreamFn("compress");
  const result = await adjudicateReuseCompress(streamFn, TEST_MODEL_DESCRIPTOR, "new data", "existing summary");
  assert(result.decision === "compress", "adjudicate: returns 'compress'");
}

// Test: failure -> COMPRESS (D10 fail-open).
{
  const failingStreamFn = (_m: any, _c: any, _o?: any) => ({
    async *[Symbol.asyncIterator]() { throw new Error("LLM unavailable"); },
  });
  const result = await adjudicateReuseCompress(failingStreamFn as any, TEST_MODEL_DESCRIPTOR, "new data", "existing summary");
  assert(result.decision === "compress", "adjudicate: D10 failure -> COMPRESS");
}

// Test: unparseable -> COMPRESS (D10).
{
  const streamFn = mockStreamFn("maybe perhaps...");
  const result = await adjudicateReuseCompress(streamFn, TEST_MODEL_DESCRIPTOR, "new data", "existing summary");
  assert(result.decision === "compress", "adjudicate: D10 unparseable -> COMPRESS");
}

// Test (#261 D4): the adjudication call's own usage travels back with the
// decision, so the pipeline can keep it in its own book instead of losing it.
{
  const usage = { input: 120, output: 5, totalTokens: 125 };
  const streamFn = (_m: any, _c: any, _o?: any) => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "text_delta", delta: "reuse" };
      yield { type: "done", message: { role: "assistant", usage } };
    },
  });
  const result = await adjudicateReuseCompress(streamFn as any, TEST_MODEL_DESCRIPTOR, "new data", "existing summary");
  assert(result.decision === "reuse", "adjudicate: usage-bearing stream still decides");
  assert(result.usage === usage, "adjudicate: the provider usage travels back with the decision");
}

// Test (#261 D4 review): a stream that ends with `error` still reports the
// spend it incurred — pi-ai 1.5.x puts the failed turn's usage there.
{
  const usage = { input: 90, output: 2, totalTokens: 92 };
  const streamFn = (_m: any, _c: any, _o?: any) => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "text_delta", delta: "reuse" };
      yield { type: "error", error: { role: "assistant", usage } };
    },
  });
  const result = await adjudicateReuseCompress(streamFn as any, TEST_MODEL_DESCRIPTOR, "new data", "existing summary");
  assert(result.usage === usage, "adjudicate: an error event's usage is not dropped");
  assert(result.decision === "compress", "adjudicate: a failed turn never decides reuse");
}

// Test (#273): a token-cut answer is a fragment, not a reuse verdict.
{
  const streamFn = (_m: any, _c: any, _o?: any) => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "text_delta", delta: "reuse" };
      yield { type: "done", reason: "length" };
    },
  });
  const result = await adjudicateReuseCompress(streamFn as any, TEST_MODEL_DESCRIPTOR, "new data", "existing summary");
  assert(result.decision === "compress", "adjudicate: a `length` cut defaults to COMPRESS");
}

// === MemoryPipeline inject Tests ===

// Test: inject with no anchors returns messages unchanged.
{
  const store = fakePipelineStore();
  const pipeline = new MemoryPipeline({
    store,
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: mockStreamFn("reuse"),
    sessionId: "s1",
  });
  const msgs = [{ role: "user", content: "hello" }];
  const result = await pipeline.inject(msgs as any);
  assert(result.length === 1, "inject: no anchors -> unchanged length");
  assert(result[0].content === "hello", "inject: no anchors -> unchanged content");
}

// Test: inject with L1 summary anchor prepends [Session Memory].
{
  const store = fakePipelineStore();
  store.anchors.push(anchorRow("rolling_summary", { summary: "test summary" }, "s1"));
  const pipeline = new MemoryPipeline({
    store,
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: mockStreamFn("reuse"),
    sessionId: "s1",
  });
  const msgs = [{ role: "user", content: "question" }];
  const result = await pipeline.inject(msgs as any);
  assert(result[0].content.includes("[Session Memory]"), "inject: L1 [Session Memory] tag");
  assert(result[0].content.includes("test summary"), "inject: L1 summary content");
  assert(result[0].content.includes("question"), "inject: original content preserved");
}

// Test: L1/L2 injection on a BLOCK-shape user turn (what pi-agent-core
// actually produces) must append and never replace the user's question.
// Before #129 this path was unreachable (the pipeline was never constructed);
// once wired it was reachable and string-only, which dropped the question.
{
  const store = fakePipelineStore();
  store.anchors.push(anchorRow("rolling_summary", { summary: "block summary" }, "s1"));
  store.anchors.push(anchorRow("l2_recall", { hits: "block recall" }, "s1"));
  const pipeline = new MemoryPipeline({
    store,
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: mockStreamFn("reuse"),
    sessionId: "s1",
  });
  const msgs = [{ role: "user", content: [{ type: "text", text: "keep my question" }] }];
  const result = await pipeline.inject(msgs as any);
  const blocks = result[0].content as any[];
  assert(Array.isArray(blocks), "inject blocks: content stays a block array");
  assert(blocks.length === 1 && blocks[0].type === "text", "inject blocks: single text block preserved");
  const text = blocks[0].text as string;
  assert(text.includes("keep my question"), "inject blocks: the user's question is NOT lost");
  assert(text.startsWith("keep my question"), "inject blocks: injection is appended, not prepended over the question");
  assert(text.includes("[Session Memory]") && text.includes("block summary"), "inject blocks: L1 still injected");
  assert(text.includes("[Research Recall]") && text.includes("block recall"), "inject blocks: L2 still injected");
}

// Test: a user turn with no text channel is left untouched (never replaced).
{
  const store = fakePipelineStore();
  store.anchors.push(anchorRow("rolling_summary", { summary: "s" }, "s1"));
  const pipeline = new MemoryPipeline({
    store,
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: mockStreamFn("reuse"),
    sessionId: "s1",
  });
  const msgs = [{ role: "user", content: [{ type: "image", source: {} }] }];
  const result = await pipeline.inject(msgs as any);
  const blocks = result[0].content as any[];
  assert(blocks.length === 1 && blocks[0].type === "image",
    "inject no-text: an image-only turn is not rewritten and gets no injection");
}

// Test: inject with L2 recall anchor prepends [Research Recall].
{
  const store = fakePipelineStore();
  store.anchors.push(anchorRow("l2_recall", { hits: "recall data" }, "s1"));
  const pipeline = new MemoryPipeline({
    store,
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: mockStreamFn("reuse"),
    sessionId: "s1",
  });
  const msgs = [{ role: "user", content: "question" }];
  const result = await pipeline.inject(msgs as any);
  assert(result[0].content.includes("[Research Recall]"), "inject: L2 [Research Recall] tag");
  assert(result[0].content.includes("recall data"), "inject: L2 recall content");
}

// Test: inject L1 budget cap = 4000 chars.
{
  const longSummary = "x".repeat(5000);
  const store = fakePipelineStore();
  store.anchors.push(anchorRow("rolling_summary", { summary: longSummary }, "s1"));
  const pipeline = new MemoryPipeline({
    store,
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: mockStreamFn("reuse"),
    sessionId: "s1",
  });
  const msgs = [{ role: "user", content: "q" }];
  const result = await pipeline.inject(msgs as any);
  const injection = result[0].content;
  const sessionPart = injection.split("[Session Memory] ")[1] || "";
  assert(sessionPart.length <= 4000, "inject: L1 budget cap 4000 chars");
}

// Test: inject L2 budget cap = 1500 chars.
{
  const longHits = "y".repeat(2000);
  const store = fakePipelineStore();
  store.anchors.push(anchorRow("l2_recall", { hits: longHits }, "s1"));
  const pipeline = new MemoryPipeline({
    store,
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: mockStreamFn("reuse"),
    sessionId: "s1",
  });
  const msgs = [{ role: "user", content: "q" }];
  const result = await pipeline.inject(msgs as any);
  const recallPart = result[0].content.split("[Research Recall] ")[1] || "";
  assert(recallPart.length <= 1500, "inject: L2 budget cap 1500 chars");
}

// Test: inject reads LATEST anchor (D12).
{
  const store = fakePipelineStore();
  store.anchors.push(
    anchorRow("rolling_summary", { summary: "old" }, "s1"),
    anchorRow("rolling_summary", { summary: "new" }, "s1"),
  );
  const pipeline = new MemoryPipeline({
    store,
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: mockStreamFn("reuse"),
    sessionId: "s1",
  });
  const result = await pipeline.inject([{ role: "user", content: "q" }] as any);
  assert(result[0].content.includes("new"), "inject: reads latest anchor (D12)");
  assert(!result[0].content.includes("old"), "inject: does not read old anchor");
}

// === MemoryPipeline consolidate Tests ===
// NOTE: generateSummaryWithUsage is a real pi-agent-core import; cannot mock at test level.
// Trigger verification: we verify the adjudication streamFn is called (post-search path)
// or NOT called (low watermark bypasses adjudication).

// Test: low watermark bypasses adjudication (streamFn NOT called for adjudication).
{
  const callLog = { count: 0 };
  const store = fakePipelineStore();
  const pipeline = new MemoryPipeline({
    store,
    models: undefined, // no models -> fireCompress is no-op, but trigger logic still runs.
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: trackingStreamFn("reuse", callLog),
    sessionId: "s1",
  });
  const msgs = Array.from({ length: 6 }, (_, i) => ({ role: "user", content: `msg${i}` }));
  await pipeline.consolidate(msgs as any, 200000, true); // above low watermark.
  await new Promise(r => setTimeout(r, 100));
  assert(callLog.count === 0, "consolidate: low watermark bypasses adjudication (no streamFn call)");
}

// A later turn can summarize an earlier interrupted answer. Keep its tools,
// but ensure the half-finished answer cannot be copied into session memory.
{
  const store = fakePipelineStore();
  const requests: StreamRequest[] = [];
  const pipeline = new MemoryPipeline({
    store,
    models: { getModel: () => undefined },
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: TEST_MODEL_DESCRIPTOR,
    streamFn: (_model, context) => {
      requests.push(context);
      const message = { stopReason: "stop", content: [{ type: "text", text: "已完成内容的摘要" }] };
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "done" as const, message };
        },
      };
    },
    sessionId: "s1",
  });
  const interrupted = {
    role: "assistant", stopReason: "aborted", content: [
      { type: "text", text: "这段半截原文不进摘要" },
      { type: "thinking", thinking: "这里的推理不进摘要" },
      { type: "toolCall", id: "search-1", name: "search", arguments: { query: "前一轮的搜索" } },
    ],
  };
  await pipeline.consolidate([
    interrupted,
    { role: "toolResult", toolCallId: "search-1", content: [{ type: "text", text: "前一轮的结果" }] },
    { role: "assistant", stopReason: "error", content: [{ type: "text", text: "供应商报错前的半截原文" }] },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "后续的完整回答" }] },
  ], 200000, true);
  await pipeline.flush();
  assert(requests.length === 1 && requests[0]?.messages.every((message) => roleOf(message) !== "assistant"),
    "PI 把历史转成摘要提示，没有发送 assistant 消息");
  const prompt = JSON.stringify(requests[0]?.messages ?? []);
  assert(prompt.includes("后续的完整回答") && prompt.includes("前一轮的搜索") && prompt.includes("前一轮的结果"),
    "滚动摘要的请求保留完整回答和工具记录");
  assert(!prompt.includes("这段半截原文不进摘要"), "滚动摘要的请求略过半截原文");
  assert(!prompt.includes("供应商报错前的半截原文"), "滚动摘要略过报错前的半截原文");
  assert(!prompt.includes("这里的推理不进摘要"), "PI 不把推理块写进摘要请求");
  assert(interrupted.content[0].text === "这段半截原文不进摘要", "生成滚动摘要时保留原消息");
  assert(store.saveAnchorCalls.some((call) => call.type === "rolling_summary"), "滚动摘要正常写入");
}

// #775: the summary model's provider comes from model.provider. An unknown
// provider keeps the main model; it never guesses "openai".
{
  // Empty provider = the run could not name one (a custom endpoint); the
  // pipeline must keep the main model instead of guessing a catalog provider.
  const mainModel = { id: "main-model", name: "main-model", provider: "", api: "openai-completions" };
  const lookups: string[] = [];
  const seen: unknown[] = [];
  const summaryResult = {
    result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "摘要" }] }),
  };
  const pipeline = new MemoryPipeline({
    store: fakePipelineStore(),
    models: {
      getModel: (provider: string, id: string) => {
        lookups.push(provider + "/" + id);
        return { id: "summary-model", name: "summary-model", provider: "test", api: "openai-completions" };
      },
    },
    retriever: new MockRetriever(),
    domain: { ...mockDomain, compaction: { model: "summary-model" } } as DomainConfigPort,
    model: mainModel,
    streamFn: ((model: unknown) => { seen.push(model); return summaryResult; }) as any,
    sessionId: "s1",
  });
  await pipeline.consolidate(
    Array.from({ length: 6 }, (_, i) => ({ role: "user", content: `msg${i}` })) as any,
    200000,
    true,
  );
  await pipeline.flush();
  assert(lookups.length === 0, "#775: an unknown provider does not look up a summary model");
  assert(seen.length === 1 && seen[0] === mainModel, "#775: an unknown provider uses the main model");
}

// #775: a known provider asks the model registry for the declared summary
// model, and that model is what the summary call receives.
{
  const mainModel = { id: "main-model", name: "main-model", provider: "probe", api: "openai-completions" };
  const summaryModel = { id: "summary-model", name: "summary-model", provider: "probe", api: "openai-completions" };
  const lookups: string[] = [];
  const seen: unknown[] = [];
  const pipeline = new MemoryPipeline({
    store: fakePipelineStore(),
    models: {
      getModel: (provider: string, id: string) => {
        lookups.push(provider + "/" + id);
        return summaryModel;
      },
    },
    retriever: new MockRetriever(),
    domain: { ...mockDomain, compaction: { model: "summary-model" } } as DomainConfigPort,
    model: mainModel,
    streamFn: ((model: unknown) => {
      seen.push(model);
      return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "摘要" }] }) };
    }) as any,
    sessionId: "s1",
  });
  await pipeline.consolidate(
    Array.from({ length: 6 }, (_, i) => ({ role: "user", content: `msg${i}` })) as any,
    200000,
    true,
  );
  await pipeline.flush();
  assert(lookups.length === 1 && lookups[0] === "probe/summary-model",
    "#775: the declared summary model is looked up under the run's provider");
  assert(seen.length === 1 && seen[0] === summaryModel, "#775: the looked-up summary model is used");
}

// Test: post-search (below watermark) triggers adjudication (streamFn called).
{
  const callLog = { count: 0 };
  const store = fakePipelineStore();
  const pipeline = new MemoryPipeline({
    store,
    models: undefined,
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: trackingStreamFn("compress", callLog),
    sessionId: "s1",
  });
  const msgs = Array.from({ length: 6 }, (_, i) => ({ role: "user", content: `msg${i}` }));
  await pipeline.consolidate(msgs as any, 1000, true); // below low watermark.
  await new Promise(r => setTimeout(r, 100));
  assert(callLog.count > 0, "consolidate: post-search triggers adjudication (streamFn called)");
}

// Test (#261 D4): one adjudication call lands in its own book — the
// adjudication slice has the numbers and the summary slice stays at 0, so a
// judgment never reads as a summary the summarizer did not make.
{
  const store = fakePipelineStore();
  const pipeline = new MemoryPipeline({
    store,
    models: undefined, // no summarize path can fire
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: (_m: any, _c: any, _o?: any) => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "text_delta", delta: "reuse" };
        yield {
          type: "done",
          message: {
            role: "assistant",
            usage: { input: 130, output: 4, cacheRead: 30, cacheWrite: 0, totalTokens: 164, cost: { total: 0, totalFromProvider: false } },
          },
        };
      },
    }) as any,
    sessionId: "s1",
  });
  const msgs = Array.from({ length: 6 }, (_, i) => ({ role: "user", content: `msg${i}` }));
  await pipeline.consolidate(msgs as any, 1000, true); // post-search path -> adjudication only
  await pipeline.flush();
  const usage = pipeline.getSummaryUsage();
  assert(usage.adjudication.calls === 1, "adjudication: the judgment call is counted in its own book (calls=" + usage.adjudication.calls + ")");
  assert(usage.adjudication.totalTokens === 164, "adjudication: the judgment tokens are in its own book (total=" + usage.adjudication.totalTokens + ")");
  assert(usage.calls === 0, "adjudication: the summary book is not inflated by the judgment (calls=" + usage.calls + ")");
  assert(usage.totalTokens === 0, "adjudication: the summary tokens stay at 0 (total=" + usage.totalTokens + ")");
  assert(usage.adjudication.missing.length > 0, "adjudication: an all-zero price is named missing, not free");
}

// Test: an adjudication call that reports NO usage still names its unknown
// tokens. Counting the call alone left `in=0 out=0` looking like a free call,
// and when other calls had already set cache/cost the MISSING line could vanish
// entirely (#273 review).
{
  const store = fakePipelineStore();
  const pipeline = new MemoryPipeline({
    store,
    models: undefined,
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: ((_m: any, _c: any) => (async function* () {
      // A stream that ends without ever naming a final message: no usage block.
      yield { type: "text_delta", delta: "reuse" };
    })()) as any,
    sessionId: "s1",
  });
  const msgs = Array.from({ length: 6 }, (_, i) => ({ role: "user", content: `msg${i}` }));
  await pipeline.consolidate(msgs as any, 1000, true); // post-search path -> adjudication only
  await pipeline.flush();
  const usage = pipeline.getSummaryUsage();
  assert(usage.adjudication.calls === 1, "adjudication no-usage: the call is still counted (calls=" + usage.adjudication.calls + ")");
  assert(usage.adjudication.totalTokens === 0, "adjudication no-usage: no tokens were reported (total=" + usage.adjudication.totalTokens + ")");
  assert(usage.adjudication.missing.some((m) => m.includes("token usage")),
    "adjudication no-usage: the unknown tokens are named, not rendered as free (missing=" + JSON.stringify(usage.adjudication.missing) + ")");
}

// Test: consecutive REUSE cap = 3 forces direct COMPRESS (D8) — no adjudication on 4th.
{
  const callLog = { count: 0 };
  const store = fakePipelineStore();
  const pipeline = new MemoryPipeline({
    store,
    models: undefined,
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: trackingStreamFn("reuse", callLog), // LLM always says REUSE.
    sessionId: "s1",
  });
// Simulate 3 consecutive REUSE by calling consolidate 3 times.
  // consecutiveReuses tracked in ConsolidationState (sync via pure function result.state).
  for (let i = 0; i < 3; i++) {
    callLog.count = 0;
    const msgs = Array.from({ length: 6 }, (_, j) => ({ role: "user", content: "msg" + j }));
    await pipeline.consolidate(msgs as any, 1000, true);
    await new Promise(r => setTimeout(r, 200));
  }
  // 4th call: reuse-capped, should bypass adjudication.
  callLog.count = 0;
  const msgs4 = Array.from({ length: 6 }, (_, j) => ({ role: "user", content: "msg" + j }));
  await pipeline.consolidate(msgs4 as any, 1000, true);
  await new Promise(r => setTimeout(r, 100));
  assert(callLog.count === 0, "consolidate: D8 4th call after 3 REUSE -> no adjudication (direct COMPRESS)");
}

// Test: consolidate with no store/sessionId is a no-op (guard clause).
{
  const pipeline = new MemoryPipeline({
    store: null as any,
    models: undefined,
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: mockStreamFn("reuse"),
    sessionId: "s1",
  });
  const before = JSON.stringify(pipeline.getConsolidationState());
  const msgs = [{ role: "user", content: "q" }];
  await pipeline.consolidate(msgs as any, 200000, false);
  assert(
    JSON.stringify(pipeline.getConsolidationState()) === before,
    "consolidate: no store -> guard returns before touching state",
  );
}

// An empty sessionId is the other half of the guard: the store must not be read.
{
  let storeTouched = 0;
  const sentinelStore = {
    getAnchors() { storeTouched++; return Promise.resolve([]); },
    saveAnchor() { storeTouched++; return Promise.resolve(); },
    searchMemory() { storeTouched++; return Promise.resolve([]); },
  };
  const pipeline = new MemoryPipeline({
    store: sentinelStore as any,
    models: undefined,
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: mockStreamFn("reuse"),
    sessionId: "",
  });
  await pipeline.consolidate([{ role: "user", content: "q" }] as any, 200000, false);
  assert(storeTouched === 0, "consolidate: empty sessionId -> store never touched");
}

// signalSearchTurn deleted, replaced by hasRetrievalEvidence parameter.
{
  const store = fakePipelineStore();
  const pipeline = new MemoryPipeline({
    store,
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: mockStreamFn("reuse"),
    sessionId: "s1",
  });
  const msgs = Array.from({ length: 6 }, (_, j) => ({ role: "user", content: `msg${j}` }));
  await pipeline.consolidate(msgs as any, 1000, true);
  await pipeline.flush();
  assert(
    store.saveAnchorCalls.some((c) => c.type === "consolidation_state"),
    "hasRetrievalEvidence with >4 messages triggers consolidation (state anchor written)",
  );
}

// #113 shell: domain.compaction {fraction} resolves against the REAL window
// passed by the wiring (LlmSession.contextWindow). A trigger writes
// consolidation_state; a skip returns before any anchor write.
{
  const store = fakePipelineStore();
  const pipeline = new MemoryPipeline({
    store,
    retriever: new MockRetriever(),
    domain: { ...mockDomain, compaction: { lowWatermark: { fraction: 0.1 } } },
    model: { id: "wide" } as any,
    contextWindow: 1_000_000,
    streamFn: mockStreamFn("reuse"),
    sessionId: "s1",
  });
  // 120000 sits between 0.1 x 1M (100000) and the old 128000 absolute, so this
  // assertion actually distinguishes the new behaviour from the old one.
  await pipeline.consolidate(["m1", "m2", "m3", "m4", "m5"] as any, 120000, false);
  assert(store.saveAnchorCalls.some(c => c.type === "consolidation_state"),
    "#113 shell: 0.1 x 1M resolves to 100K and triggers at 120K (old 128K would skip)");
}
{
  const store = fakePipelineStore();
  const pipeline = new MemoryPipeline({
    store,
    retriever: new MockRetriever(),
    domain: { ...mockDomain, compaction: { lowWatermark: { fraction: 0.5 } } },
    model: { id: "wide" } as any,
    contextWindow: 1_000_000,
    streamFn: mockStreamFn("reuse"),
    sessionId: "s1",
  });
  await pipeline.consolidate(["m1", "m2", "m3", "m4", "m5"] as any, 120000, false);
  assert(!store.saveAnchorCalls.some(c => c.type === "consolidation_state"),
    "#113 shell: 0.5 x 1M resolves to 500K and skips at 120K");
}
// Unknown window must use the ABSOLUTE 128000 watermark, never scale the
// custom endpoint's 128000 placeholder into 12800 (AC2).
{
  const store = fakePipelineStore();
  const pipeline = new MemoryPipeline({
    store,
    retriever: new MockRetriever(),
    domain: { ...mockDomain, compaction: { lowWatermark: { fraction: 0.1 } } },
    model: { id: "custom", contextWindow: 128000 } as any, // pi-ai placeholder, NOT a known window
    streamFn: mockStreamFn("reuse"),
    sessionId: "s1",
  });
  await pipeline.consolidate(["m1", "m2", "m3", "m4", "m5"] as any, 15000, false);
  assert(!store.saveAnchorCalls.some(c => c.type === "consolidation_state"),
    "#113 shell: unknown window falls back to 128K watermark (15000 must skip)");
}

// Test: L2 FTS5 recall writes l2_recall anchor.
{
  const store = fakePipelineStore();
  store.memoryHits = [memoryHit("recall hit 1")];
  const pipeline = new MemoryPipeline({
    store,
    models: undefined,
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: mockStreamFn("reuse"),
    sessionId: "s1",
  });
  const msgs = [
    { role: "assistant", content: [{ type: "tool_use", name: "search", input: { query: "AI research" } }] },
    ...Array.from({ length: 5 }, (_, j) => ({ role: "user", content: `msg${j}` })),
  ];
  await pipeline.consolidate(msgs as any, 1000, true);
  await new Promise(r => setTimeout(r, 100));
  assert(store.saveAnchorCalls.some(c => c.type === "l2_recall"), "consolidate: L2 FTS5 recall writes l2_recall anchor");
}

// Test: flush() waits for the fire-and-forget anchor write, so a caller can
// close the store right after it without losing the write (CodeRabbit #136).
{
  let releaseWrite!: () => void;
  const gate = new Promise<void>((resolve) => { releaseWrite = resolve; });
  const saved: string[] = [];
  const slowStore = {
    getAnchors() { return []; },
    async saveAnchor(_s: string, type: string) {
      // Only the background l2_recall write is held open. The consolidation_state
      // write is awaited by consolidate() itself and must stay fast.
      if (type === "l2_recall") await gate;
      saved.push(type);
    },
    searchMemory(_q: string, _n: number) { return Promise.resolve([{ content: "hit" }]); },
  };
  const pipeline = new MemoryPipeline({
    store: slowStore as any,
    models: undefined,
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: mockStreamFn("reuse"),
    sessionId: "s1",
  });
  const msgs = [
    { role: "assistant", content: [{ type: "tool_use", name: "search", input: { query: "AI research" } }] },
    ...Array.from({ length: 5 }, (_, j) => ({ role: "user", content: `msg${j}` })),
  ];
  const beforePending = pendingMemoryWrites();
  await pipeline.consolidate(msgs as any, 1000, true);
  assert(pendingMemoryWrites() > beforePending, "flush: the in-flight background write counts as process activity");

  let flushResolutions = 0;
  const flushPromise = pipeline.flush().then(() => { flushResolutions += 1; });
  await new Promise(r => setTimeout(r, 20));
  assert(flushResolutions === 0, "flush: does not resolve while the anchor write is still in flight");

  releaseWrite();
  await flushPromise;
  assert(flushResolutions === 1, "flush: resolves once the pending write completes");
  assert(saved.includes("l2_recall"), "flush: the l2_recall anchor write actually landed before flush returned");
  assert(pendingMemoryWrites() === beforePending, "flush: the process activity count returns to its prior value");
}

// Test: a failed/timed-out adjudication does NOT spend a second model call on
// compression — one background deadline per turn (CodeRabbit #136 review).
{
  const failingStreamFn = () => ({
    async *[Symbol.asyncIterator]() {
      throw new Error("adjudication aborted");
      // eslint-disable-next-line no-unreachable
      yield undefined as any;
    },
  });
  // generateSummaryWithUsage is only reached through fireCompress; count via the
  // models seam by giving the pipeline a store that records compress writes.
  const store = fakePipelineStore();
  const pipeline = new MemoryPipeline({
    store,
    models: { getModel: () => ({ id: "summary-model" }), streamSimple: () => failingStreamFn() } as any,
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: failingStreamFn as any,
    sessionId: "s1",
  });
  const msgs = [
    { role: "assistant", content: [{ type: "tool_use", name: "search", input: { query: "AI research" } }] },
    ...Array.from({ length: 5 }, (_, j) => ({ role: "user", content: `msg${j}` })),
  ];
  await pipeline.consolidate(msgs as any, 1000, true);
  await pipeline.flush();
  // No rolling_summary anchor: compression was not fired after the failed adjudication.
  assert(!store.saveAnchorCalls.some(c => c.type === "rolling_summary"),
    "adjudication failure: no compression model call is fired on the same deadline");
}

// #113: the fallback absolute stays 128000; {fraction} only applies when an
// operator writes it into TOML — the default does not silently move.
{
  assert(FALLBACK_LOW_WATERMARK_TOKENS === 128000, "#113: unknown-window fallback 128000");
  assert(resolveLowWatermark({ fraction: 0.1 }, 1_000_000) === 100000, "#113: 1M window @ 0.1 = 100K");
}

// Test: MemoryPipeline constructs with all deps.
{
  const pipeline = new MemoryPipeline({
    store: fakePipelineStore(),
    retriever: new MockRetriever(),
    domain: mockDomain,
    model: { id: "test" } as any,
    streamFn: mockStreamFn("reuse"),
    sessionId: "s1",
  });
  assert(typeof pipeline.inject === "function", "MemoryPipeline.inject is function");
  assert(typeof pipeline.consolidate === "function", "MemoryPipeline.consolidate is function");
  assert(typeof pipeline.consolidate === "function" && pipeline.consolidate.length === 3, "MemoryPipeline.consolidate has 3 params");
}

console.log("---");
console.log(`MemoryPipeline tests: ${passed} passed, ${failed} failed`);

// Layer 1: Pure function tests for consolidateState — zero mock, zero I/O.
{
  // consolidateState already imported at top of file
  
  function assertPure(cond: boolean, msg: string) {
    if (!cond) { console.error("FAIL: " + msg); failed++; }
    else { passed++; }
  }

  // Test 1: Skip when no triggers (below watermark, no retrieval evidence)
  {
    const state = { version: 1, consecutiveReuses: 0, lastSummaryMsgCount: 0 };
    const result = consolidateState(state, ["m1", "m2"], 1000, false);
    assertPure(result.decision === "skip", "pure: skip when no triggers");
    assertPure(result.state === state, "pure: skip returns same state reference");
    assertPure(result.summaryRequest === undefined, "pure: skip has no summaryRequest");
  }

  // Test 2: Trigger COMPRESS on low watermark
  {
    const state = { version: 1, consecutiveReuses: 0, lastSummaryMsgCount: 0 };
    const result = consolidateState(state, ["m1", "m2", "m3"], 200000, false);
    assertPure(result.decision === "compress", "pure: compress on low watermark");
    assertPure(result.state.consecutiveReuses === 0, "pure: compress resets consecutiveReuses");
    assertPure(result.summaryRequest !== undefined, "pure: compress has summaryRequest");
    assertPure(result.summaryRequest!.msgCountAtTrigger === 3, "pure: msgCountAtTrigger = 3");
  }

  // Test 3: Trigger REUSE on post-search with retrieval evidence
  {
    const state = { version: 1, consecutiveReuses: 0, lastSummaryMsgCount: 0 };
    const msgs = ["m1", "m2", "m3", "m4", "m5"];
    const result = consolidateState(state, msgs, 1000, true);
    assertPure(result.decision === "reuse", "pure: reuse on post-search with evidence");
    assertPure(result.state.consecutiveReuses === 1, "pure: reuse increments consecutiveReuses to 1");
  }

  // Test 4: REUSE cap at 3 forces COMPRESS (D8)
  {
    const state = { version: 1, consecutiveReuses: 3, lastSummaryMsgCount: 0 };
    const msgs = ["m1", "m2", "m3", "m4", "m5"];
    const result = consolidateState(state, msgs, 1000, true);
    assertPure(result.decision === "compress", "pure: REUSE cap 3 forces COMPRESS (D8)");
    assertPure(result.state.consecutiveReuses === 0, "pure: cap-forced compress resets consecutiveReuses");
  }

  // Test 5: Idempotency — same input produces same output (pure function property)
  {
    const state = { version: 1, consecutiveReuses: 1, lastSummaryMsgCount: 2 };
    const msgs = ["a", "b", "c", "d", "e"];
    const r1 = consolidateState(state, msgs, 50000, true);
    const r2 = consolidateState(state, msgs, 50000, true);
    assertPure(r1.decision === r2.decision, "pure: idempotent decision");
    assertPure(r1.state.consecutiveReuses === r2.state.consecutiveReuses, "pure: idempotent state");
  }

  // Test 6: No mutation of input state (pure function property)
  {
    const state = { version: 1, consecutiveReuses: 0, lastSummaryMsgCount: 0 };
    const stateCopy = { ...state };
    consolidateState(state, ["m1", "m2", "m3", "m4", "m5"], 1000, true);
    assertPure(state.consecutiveReuses === stateCopy.consecutiveReuses, "pure: no mutation of input state");
    assertPure(state.lastSummaryMsgCount === stateCopy.lastSummaryMsgCount, "pure: no mutation of lastSummaryMsgCount");
  }

  
// opts injection — overwrite lowWatermark triggers compress below default 128K
{
  const state = { version: 1, consecutiveReuses: 0, lastSummaryMsgCount: 0 };
  const r = consolidateState(state, ["m1","m2","m3"], 60000, false, { lowWatermark: 50000 });
  assertPure(r.decision === "compress", "pure: opts.lowWatermark=50000 forces compress at 60K");
}
// fraction is resolved inside the pure fn (#113); absolute numbers unchanged.
// Verify that with default watermark (128000) and 60K totalTokens, no trigger fires.
{
  const state = { version: 1, consecutiveReuses: 0, lastSummaryMsgCount: 0 };
  const r = consolidateState(state, ["m1","m2","m3"], 60000, false);
  assertPure(r.decision === "skip", "pure: default 128K watermark skips at 60K");
}
// reuseCap overwrite — cap=1 with consecutiveReuses=1 forces compress (cap hit).
{
  const state = { version: 1, consecutiveReuses: 1, lastSummaryMsgCount: 0 };
  const msgs = ["m1","m2","m3","m4","m5"];
  const r = consolidateState(state, msgs, 1000, true, { reuseCap: 1 });
  assertPure(r.decision === "compress", "pure: reuseCap=1 with consecutiveReuses=1 forces compress");
  assertPure(r.state.consecutiveReuses === 0, "pure: cap-forced compress resets consecutiveReuses");
}

// absolute lowWatermark keeps working; opts pass-through wins (#113).
{
  const state = { version: 1, consecutiveReuses: 0, lastSummaryMsgCount: 0 };
  const withOpts = consolidateState(state, ["m1"], 60000, false, { lowWatermark: 50000 });
  const withoutOpts = consolidateState(state, ["m1"], 60000, false);
  assertPure(withOpts.decision === "compress" && withoutOpts.decision === "skip",
    "pure: opts lowWatermark overrides default (function-level pass-through)");
}

// === #113: fraction × contextWindow watermark ===
// A 1M-window model must not use the historical 128K absolute: 0.1 × 1M = 100K,
// so 120K compresses while the old absolute would skip.
{
  const state = { version: 1, consecutiveReuses: 0, lastSummaryMsgCount: 0 };
  const r = consolidateState(state, ["m1", "m2", "m3"], 120000, false, {
    lowWatermark: { fraction: 0.1 }, contextWindow: 1_000_000,
  });
  assertPure(r.decision === "compress", "#113: 0.1 x 1M triggers at 120K (old 128K would skip)");
}
// Same token count on a 1M window with a higher fraction stays below the line.
{
  const state = { version: 1, consecutiveReuses: 0, lastSummaryMsgCount: 0 };
  const r = consolidateState(state, ["m1", "m2", "m3"], 120000, false, {
    lowWatermark: { fraction: 0.5 }, contextWindow: 1_000_000,
  });
  assertPure(r.decision === "skip", "#113: fraction scales with the context window (0.5 x 1M = 500K)");
}
// AC1 second half: a 128K model scales too (0.5 x 128K = 64K).
{
  assertPure(resolveLowWatermark({ fraction: 0.5 }, 128000) === 64000, "#113: 128K model @ 0.5 = 64K");
  const state = { version: 1, consecutiveReuses: 0, lastSummaryMsgCount: 0 };
  const above = consolidateState(state, ["m1"], 65000, false, { lowWatermark: { fraction: 0.5 }, contextWindow: 128000 });
  const below = consolidateState(state, ["m1"], 63000, false, { lowWatermark: { fraction: 0.5 }, contextWindow: 128000 });
  assertPure(above.decision === "compress", "#113: 128K model compresses above 64K");
  assertPure(below.decision === "skip", "#113: 128K model skips below 64K");
}
// Unknown window falls back to the current absolute 128000 — no silent default change.
{
  assertPure(resolveLowWatermark({ fraction: 0.2 }, undefined) === FALLBACK_LOW_WATERMARK_TOKENS,
    "#113: unknown window -> 128000 fallback");
  assertPure(resolveLowWatermark({ fraction: 0.2 }, 0) === FALLBACK_LOW_WATERMARK_TOKENS,
    "#113: non-positive window -> 128000 fallback");
  assertPure(FALLBACK_LOW_WATERMARK_TOKENS === 128000, "#113: fallback constant stays 128000");
  const state = { version: 1, consecutiveReuses: 0, lastSummaryMsgCount: 0 };
  const r = consolidateState(state, ["m1"], 150000, false, { lowWatermark: { fraction: 0.2 }, contextWindow: undefined });
  assertPure(r.decision === "compress", "#113: unknown window still compares against 128000");
}
// Absolute shape keeps precedence over window resolution.
{
  assertPure(resolveLowWatermark(50000, 1_000_000) === 50000, "#113: absolute lowWatermark is not scaled");
}
// Malformed shapes fail fast, never silently fall back.
{
  for (const bad of [{ fraction: 0 }, { fraction: 1 }, { fraction: -0.1 }, { fraction: NaN }, { fraction: "0.2" as any }]) {
    let threw = false;
    try { resolveLowWatermark(bad as any, 1_000_000); } catch { threw = true; }
    assertPure(threw, "#113: malformed fraction throws: " + JSON.stringify(bad));
  }
  let threwNum = false;
  try { resolveLowWatermark(0, 1_000_000); } catch { threwNum = true; }
  assertPure(threwNum, "#113: non-positive absolute lowWatermark throws");
}
console.log("consolidateState pure function tests: " + passed + " assertions passed, " + failed + " failed");
}

// T0 user_preferences injection position assertion.
// The fake's listPreferences is replaced for this test block only.
{
  const mock = fakePipelineStore();
  mock.listPreferences = async (scope?: string) => [{
    key: "output.language", value: "Chinese",
    scope: scope ?? "global",
    modified: "2026-08-25T00:00:00.000Z",
    lastAccessed: "2026-08-25T00:00:00.000Z",
    source: "explicit", invalidAt: null, demoteReason: null,
    correctionCount: 1, provenance: null,
  }];
  const pipeline = new MemoryPipeline({
    store: mock, retriever: new MockRetriever(), domain: mockDomain,
    model: {} as any, streamFn: mockStreamFn("compress"), sessionId: "sess-1",
  });
  const msgs = [
    { role: "user", content: "What are T0 preferences?" },
    { role: "user", content: "Second user message" },
  ];
  const out = await pipeline.inject(msgs);
  const first = out[0] as any;
  // Stage-1: must be a PREFIX (block before original text).
  assert(first.content.startsWith("<user_preferences"), "T0 inject: block is prefix of first user message");
  assert(first.content.includes("</user_preferences>"), "T0 inject: closing tag present");
  assert(first.content.includes("**output.language**: Chinese"), "T0 inject: markdown list inside block");
  assert(first.content.includes("updated=\"2026-08-25T00:00:00.000Z\""), "T0 inject: updated attribute present");
  assert(first.content.includes("What are T0 preferences?"), "T0 inject: original user text preserved after block");
  // Second (latest) user message must NOT have the block (Stage-1 only).
  const second = out[out.length - 1] as any;
  assert(!second.content.includes("<user_preferences"), "T0 inject: block NOT appended to latest user message");
  // Idempotency: inject again should NOT duplicate.
  const out2 = await pipeline.inject(out);
  assert((out2[0].content.match(/<user_preferences/g) || []).length === 1, "T0 inject: idempotent (no duplicate block)");
}

// leading/trailing non-user messages must not receive injections.
{
  const store = fakePipelineStore();
  store.anchors = [anchorRow("rolling_summary", { summary: "sys-safe summary" }, "sess-role")];
  const pipeline = new MemoryPipeline({
    store, retriever: new MockRetriever(), domain: mockDomain,
    model: {} as any, streamFn: mockStreamFn("compress"), sessionId: "sess-role",
  });
  const msgs = [
    { role: "system", content: "system prompt" },
    { role: "user", content: "u1" },
    { role: "assistant", content: "a1" },
    { role: "tool", content: "t1" },
  ];
  const out = await pipeline.inject(msgs as any);
  assert((out[0] as any).content === "system prompt", "system message untouched");
  assert((out[1] as any).content.includes("[Session Memory]"), "L1 lands on latest USER message");
  assert(!(out[3] as any).content.includes("[Session Memory]"), "trailing tool message not injected");
}

// === #259 leftover: the two books stay separate ===
// A report shape assertion, not a pipeline run: the summary slice must never
// absorb the adjudication spend, and the adjudication slice must name its own
// gaps. This is the contract the CLI line and the MCP `memorySummary` block
// are read by, so it is pinned where the shape is built.
{
  const summaryTotals = emptyUsageTotals();
  accumulateUsage(summaryTotals, { role: "assistant", usage: { input: 800, output: 100, totalTokens: 900 } });
  const adjudicationTotals = emptyUsageTotals();
  accumulateUsage(adjudicationTotals, { role: "assistant", usage: { input: 130, output: 4, totalTokens: 134 } });

  const report = toSummaryUsage(summaryTotals, adjudicationTotals);
  assert(report.calls === 1 && report.totalTokens === 900,
    "two books: the summary slice counts only the summary call (calls=" + report.calls + ")");
  assert(report.adjudication.calls === 1 && report.adjudication.totalTokens === 134,
    "two books: the adjudication slice counts only the judgment call");
  assert(report.adjudication.inputTokens === 130, "two books: the judgment tokens are not shared with the summary");
  assert(report.totalTokens !== report.adjudication.totalTokens,
    "two books: the two token figures are independent");
  // Each slice names its own gaps, with its own label.
  assert(report.missing.some((m) => m.includes("summary")), "two books: the summary gaps are labelled summary");
  assert(report.adjudication.missing.some((m) => m.includes("adjudication")),
    "two books: the adjudication gaps carry their own label");

  // A run that only adjudicated: the summary book stays at zero, not empty-looking.
  const onlyAdjudication = toSummaryUsage(emptyUsageTotals(), adjudicationTotals);
  assert(onlyAdjudication.calls === 0, "two books: no summary call means the summary calls stay 0");
  assert(onlyAdjudication.adjudication.calls === 1, "two books: the adjudication call is still counted");
  assert(onlyAdjudication.totalTokens === 0, "two books: the summary tokens stay 0, so nothing is double counted");
}

// #1123: T0 preference injection reads process.cwd(), so the shared daemon's
// neutral cwd makes the lookup project-neutral even when it was launched from
// inside a project.
{
  const neutral = mkdtempSync(join(tmpdir(), "ans-neutral-cwd-"));
  const previous = process.cwd();
  const scopes: Array<string | undefined> = [];
  try {
    process.chdir(neutral);
    const cwd = process.cwd();
    const mock = fakePipelineStore();
    mock.listPreferences = async (scope?: string) => {
      scopes.push(scope);
      return [];
    };
    const pipeline = new MemoryPipeline({
      store: mock, retriever: new MockRetriever(), domain: mockDomain,
      model: TEST_MODEL_DESCRIPTOR, streamFn: mockStreamFn("compress"), sessionId: "sess-neutral",
    });
    await pipeline.inject([{ role: "user", content: "hello" }]);
    assert(scopes.length === 1 && scopes[0] === cwd,
      "T0 inject reads process.cwd(); in the daemon that is ~/.ans/mcp-neutral");
  } finally {
    process.chdir(previous);
    rmSync(neutral, { recursive: true, force: true });
  }
}

if (failed > 0) process.exit(1);
// Tally for the whole file. The per-section prints above fire mid-file, before
// the later blocks run; this one is the number that covers every assertion.
console.log("memory-pipeline total: " + passed + " passed, " + failed + " failed");
