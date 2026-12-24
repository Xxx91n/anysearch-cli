// PROTOTYPE P3 harness — throwaway. Answers:
//   1. Are 3 search calls in one assistant message executed concurrently?
//   2. Does SearchSaturation count accurately under concurrency (and is the cap enforced)?
//   3. Do concurrent indexSearchResults writes lose rows?
//   4. Does a search+fetch batch become sequential because fetch declares executionMode: "sequential"?
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteSessionStore } from "../../../packages/store/src/index.ts";
import type { FetchProvider } from "../../../packages/retriever/src/index.ts";
import type { DomainConfigPort, RetrieverPort } from "../../../packages/kernel/src/ports.ts";
import { makeRuntime } from "../../../packages/kernel/test/helpers/runtime.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function assistantMessage(content: any[], stopReason: string, totalTokens = 300) {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "probe",
    model: "probe-model",
    usage: {
      input: Math.max(0, totalTokens - 10), output: 10, cacheRead: 0, cacheWrite: 0,
      totalTokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function streamOf(message: any) {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: { ...message, content: [] } };
      for (const block of message.content) {
        if (block?.type === "text" && block.text) {
          yield { type: "text_delta", contentIndex: 0, delta: block.text, partial: message };
        }
      }
      yield { type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message };
    },
    result: async () => message,
  };
}

function toolCall(name: string, args: any, id: string) {
  return { type: "toolCall", id, name, arguments: args };
}

function makeProvider(decide: (ctx: { turn: number; context: any }) => any) {
  let mainTurn = 0;
  const calls: Array<{ kind: string }> = [];
  const fn = (_model: any, context: any, _options: any) => {
    const system = (typeof context?.systemPrompt === "string" ? context.systemPrompt : "") +
      (context?.messages ?? []).filter((m: any) => m?.role === "system")
        .map((m: any) => JSON.stringify(m?.sections ?? {}) + (typeof m?.content === "string" ? m.content : "")).join("");
    const kind = system.includes("context summarization assistant")
      ? "summary"
      : system.includes("memory adjudicator")
        ? "adjudication"
        : "main";
    let reply: any;
    if (kind === "summary") {
      reply = assistantMessage([{ type: "text", text: "SUMMARY" }], "stop", 100);
    } else if (kind === "adjudication") {
      reply = assistantMessage([{ type: "text", text: "reuse" }], "stop", 50);
    } else {
      reply = decide({ turn: mainTurn, context });
      mainTurn++;
    }
    calls.push({ kind });
    return streamOf(reply);
  };
  return { fn, calls };
}

function makeRetriever(opts: { delayMs: number; resultsPerCall: number; sameUrls?: boolean }) {
  const calls: Array<{ query: string; start: number; end: number }> = [];
  const retriever: RetrieverPort = {
    async search(q: any) {
      const start = Date.now();
      await sleep(opts.delayMs);
      const end = Date.now();
      calls.push({ query: String(q.query), start, end });
      const slug = opts.sameUrls ? "same" : (String(q.query).replace(/[^a-z0-9]/gi, "") || "q");
      const results = Array.from({ length: opts.resultsPerCall }, (_, i) => ({
        url: `https://example.com/${slug}/${i}`,
        title: `${q.query} ${i}`,
        snippet: `snippet ${q.query} ${i}`,
        source: "exa",
        score: 1 - i * 0.01,
      }));
      return {
        query: String(q.query), mode: q.mode ?? "fast", results, answers: [],
        metadata: { providersQueried: ["exa"], providersFailed: [], providersCancelled: [], elapsedMs: opts.delayMs, outcome: "ok" },
      } as any;
    },
  };
  return { retriever, calls };
}

function makeFetchProvider(delayMs: number) {
  const calls: Array<{ urls: string[]; start: number; end: number }> = [];
  const provider: FetchProvider = {
    id: "exa",
    maxUrlsPerCall: 5,
    async fetch(req) {
      const start = Date.now();
      await sleep(delayMs);
      const end = Date.now();
      calls.push({ urls: [...req.urls], start, end });
      return {
        provider: "exa",
        pages: req.urls.map((url) => ({ url, title: "page", text: "page text for " + url })),
        failures: [],
      };
    },
  };
  return { provider, calls };
}

const domain: DomainConfigPort = {
  sources: { enabled: ["exa"] },
  prompts: [],
  skills: { active: ["search"] },
  hooks: { toolWhitelist: ["search", "fetch"] },
  rag: { adapter: "none" },
};

async function withStore<T>(fn: (store: SqliteSessionStore, sessionId: string, dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "ans-p3-"));
  const store = new SqliteSessionStore(join(dir, "test.db"));
  try {
    const session = await store.createSession("chat");
    return await fn(store, session.id, dir);
  } finally {
    try { store.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

function parseSearchEnvelopes(events: any[]) {
  const ids: number[] = [];
  const counts: number[] = [];
  for (const e of events) {
    if (e.type !== "tool_result" || e.name !== "search") continue;
    const text = e.result?.content?.[0]?.text;
    if (typeof text !== "string") continue;
    try {
      const outer = JSON.parse(text);
      const inner = JSON.parse(outer.snippet);
      const results = inner.results ?? [];
      counts.push(results.length);
      for (const r of results) if (typeof r.archiveRowId === "number") ids.push(r.archiveRowId);
    } catch {}
  }
  return { ids, counts };
}

function overlapStats(calls: Array<{ start: number; end: number }>) {
  const sorted = [...calls].sort((a, b) => a.start - b.start);
  let maxConcurrent = 0;
  for (const c of sorted) {
    const concurrent = sorted.filter((o) => o.start <= c.start && o.end > c.start).length;
    if (concurrent > maxConcurrent) maxConcurrent = concurrent;
  }
  const wall = sorted.length ? Math.max(...sorted.map((c) => c.end)) - Math.min(...sorted.map((c) => c.start)) : 0;
  const sum = sorted.reduce((acc, c) => acc + (c.end - c.start), 0);
  return { maxConcurrent, wallMs: wall, sumMs: sum, calls: sorted };
}

async function scenarioSearchOnly() {
  return withStore(async (store, sessionId) => {
    const { retriever, calls } = makeRetriever({ delayMs: 300, resultsPerCall: 3 });
    const { provider: fetchProvider } = makeFetchProvider(10);
    const provider = makeProvider(({ turn }) => {
      if (turn === 0) {
        return assistantMessage([
          toolCall("search", { query: "alpha" }, "call_a"),
          toolCall("search", { query: "beta" }, "call_b"),
          toolCall("search", { query: "gamma" }, "call_c"),
        ], "toolUse");
      }
      return assistantMessage([{ type: "text", text: "done" }], "stop");
    });
    const runtime = makeRuntime({
      domain: { config: domain },
      model: { stream: provider.fn },
      retrieval: { retriever, fetchProviders: [fetchProvider] },
      session: { kind: "memory", sessionId, store },
    });
    const events: any[] = [];
    const t0 = Date.now();
    for await (const e of runtime.run("test three searches")) events.push({ ...e, at: Date.now() - t0 });
    const rows = store.dbQuery<{ n: number }>("SELECT COUNT(*) AS n FROM retrieval_results WHERE session_id = ?", sessionId)[0]!.n;
    const tickets = store.dbQuery<{ n: number }>("SELECT COUNT(*) AS n FROM fetch_tickets WHERE session_id = ? AND kind = 'search'", sessionId)[0]!.n;
    const env = parseSearchEnvelopes(events);
    const toolCalls = events.filter((e) => e.type === "tool_call").map((e) => ({ name: e.name, at: e.at }));
    const toolResults = events.filter((e) => e.type === "tool_result").map((e) => ({ name: e.name, at: e.at }));
    return {
      scenario: "search-only-3",
      retrieverCalls: calls.length,
      retrieverTiming: overlapStats(calls),
      toolCalls,
      toolResults,
      archiveRows: rows,
      searchTickets: tickets,
      envelopeResultCounts: env.counts,
      envelopeArchiveIds: env.ids.length,
      distinctArchiveIds: new Set(env.ids).size,
      mainModelCalls: provider.calls.filter((c) => c.kind === "main").length,
      summaryModelCalls: provider.calls.filter((c) => c.kind === "summary").length,
    };
  });
}

async function scenarioSearchPlusFetch() {
  return withStore(async (store, sessionId) => {
    const { retriever, calls } = makeRetriever({ delayMs: 300, resultsPerCall: 2 });
    const { provider: fetchProvider, calls: fetchCalls } = makeFetchProvider(300);
    const provider = makeProvider(({ turn }) => {
      if (turn === 0) {
        return assistantMessage([
          toolCall("search", { query: "alpha" }, "call_a"),
          toolCall("search", { query: "beta" }, "call_b"),
          toolCall("search", { query: "gamma" }, "call_c"),
          toolCall("fetch", { handles: ["https://example.com/user-page"] }, "call_f"),
        ], "toolUse");
      }
      return assistantMessage([{ type: "text", text: "done" }], "stop");
    });
    const runtime = makeRuntime({
      domain: { config: domain },
      model: { stream: provider.fn },
      retrieval: { retriever, fetchProviders: [fetchProvider] },
      session: { kind: "memory", sessionId, store },
    });
    const events: any[] = [];
    const t0 = Date.now();
    for await (const e of runtime.run("read https://example.com/user-page and search alpha beta gamma")) events.push({ ...e, at: Date.now() - t0 });
    const toolCalls = events.filter((e) => e.type === "tool_call").map((e) => ({ name: e.name, at: e.at }));
    const toolResults = events.filter((e) => e.type === "tool_result").map((e) => ({ name: e.name, at: e.at }));
    return {
      scenario: "search+fetch-3+1",
      retrieverCalls: calls.length,
      retrieverTiming: overlapStats(calls),
      fetchCalls: fetchCalls.length,
      fetchTiming: overlapStats(fetchCalls),
      toolCalls,
      toolResults,
    };
  });
}

async function scenarioSaturationCap() {
  return withStore(async (store, sessionId) => {
    const { retriever, calls } = makeRetriever({ delayMs: 50, resultsPerCall: 2 });
    const { provider: fetchProvider } = makeFetchProvider(10);
    const batches = [
      ["s1", "s2", "s3"],
      ["s4", "s5", "s6"],
      ["s7", "s8", "s9"],
      ["s10", "s11"],
      ["s12", "s13", "s14"],
    ];
    let batchIndex = 0;
    const decisions: any[] = [];
    const provider = makeProvider(({ turn, context }) => {
      const last = context.messages[context.messages.length - 1];
      const lastText = JSON.stringify(last?.content ?? "");
      const matched = /Search stopped|search limit/i.test(lastText);
      if (matched || batchIndex >= batches.length) {
        decisions.push({ turn, matched, returned: "final", lastRole: last?.role, lastHead: lastText.slice(0, 120) });
        return assistantMessage([{ type: "text", text: "final answer" }], "stop");
      }
      const batch = batches[batchIndex++]!;
      decisions.push({ turn, matched, returned: batch, lastRole: last?.role, lastHead: lastText.slice(0, 120) });
      return assistantMessage(batch.map((q, i) => toolCall("search", { query: q }, `call_${batchIndex}_${i}`)), "toolUse");
    });
    const runtime = makeRuntime({
      domain: { config: domain },
      model: { stream: provider.fn },
      retrieval: { retriever, fetchProviders: [fetchProvider] },
      session: { kind: "memory", sessionId, store },
    });
    const events: any[] = [];
    for await (const e of runtime.run("saturation cap test")) events.push(e);
    const blocked = events.filter((e) => e.type === "tool_result" && e.name === "search").map((e) => {
      const text = e.result?.content?.[0]?.text ?? "";
      return /Search stopped|search limit/i.test(text) ? "blocked" : "executed";
    });
    return {
      scenario: "saturation-cap-11-then-3",
      retrieverCalls: calls.length,
      expectedStrictCap: 12,
      overshoot: calls.length - 12,
      toolResults: blocked,
      queries: calls.map((c) => c.query),
      mainModelCalls: provider.calls.filter((c) => c.kind === "main").length,
      decisions,
      debug: events.filter((e) => e.type === "tool_result" || e.type === "tool_call").map((e) => ({
        type: e.type, name: e.name,
        text: e.type === "tool_result" ? String(e.result?.content?.[0]?.text ?? "").slice(0, 160) : JSON.stringify(e.args),
      })),
    };
  });
}

async function scenarioSaturationNoNew() {
  return withStore(async (store, sessionId) => {
    const { retriever, calls } = makeRetriever({ delayMs: 50, resultsPerCall: 2, sameUrls: true });
    const { provider: fetchProvider } = makeFetchProvider(10);
    const batches = [
      ["n1"],
      ["n2", "n3", "n4"],
      ["n5"],
    ];
    let batchIndex = 0;
    const decisions: any[] = [];
    const provider = makeProvider(({ turn, context }) => {
      const last = context.messages[context.messages.length - 1];
      const lastText = JSON.stringify(last?.content ?? "");
      const matched = /Search stopped|search limit/i.test(lastText);
      if (matched || batchIndex >= batches.length) {
        decisions.push({ turn, matched, returned: "final", lastRole: last?.role, lastHead: lastText.slice(0, 120) });
        return assistantMessage([{ type: "text", text: "final answer" }], "stop");
      }
      const batch = batches[batchIndex++]!;
      decisions.push({ turn, matched, returned: batch, lastRole: last?.role, lastHead: lastText.slice(0, 120) });
      return assistantMessage(batch.map((q, i) => toolCall("search", { query: q }, `call_${batchIndex}_${i}`)), "toolUse");
    });
    const runtime = makeRuntime({
      domain: { config: domain },
      model: { stream: provider.fn },
      retrieval: { retriever, fetchProviders: [fetchProvider] },
      session: { kind: "memory", sessionId, store },
    });
    const events: any[] = [];
    for await (const e of runtime.run("saturation no-new test")) events.push(e);
    const results = events.filter((e) => e.type === "tool_result" && e.name === "search").map((e) => {
      const text = e.result?.content?.[0]?.text ?? "";
      return /Search stopped|search limit/i.test(text) ? "blocked" : "executed";
    });
    return {
      scenario: "saturation-no-new-1-then-3",
      retrieverCalls: calls.length,
      expectedStrictStreakStop: 2,
      overshoot: calls.length - 2,
      toolResults: results,
      queries: calls.map((c) => c.query),
    };
  });
}

async function scenarioArchiveStress() {
  return withStore(async (store, sessionId) => {
    const { retriever, calls } = makeRetriever({ delayMs: 20, resultsPerCall: 20 });
    const { provider: fetchProvider } = makeFetchProvider(10);
    const rounds = 4;
    let round = 0;
    const provider = makeProvider(({ context }) => {
      const last = context.messages[context.messages.length - 1];
      const lastText = JSON.stringify(last?.content ?? "");
      if (/Search stopped|search limit/i.test(lastText) || round >= rounds) {
        return assistantMessage([{ type: "text", text: "final answer" }], "stop");
      }
      const r = round++;
      return assistantMessage([
        toolCall("search", { query: `r${r}a` }, `call_${r}_a`),
        toolCall("search", { query: `r${r}b` }, `call_${r}_b`),
        toolCall("search", { query: `r${r}c` }, `call_${r}_c`),
      ], "toolUse");
    });
    const runtime = makeRuntime({
      domain: { config: domain },
      model: { stream: provider.fn },
      retrieval: { retriever, fetchProviders: [fetchProvider] },
      session: { kind: "memory", sessionId, store },
    });
    const events: any[] = [];
    for await (const e of runtime.run("archive stress test")) events.push(e);
    const rows = store.dbQuery<{ n: number }>("SELECT COUNT(*) AS n FROM retrieval_results WHERE session_id = ?", sessionId)[0]!.n;
    const tickets = store.dbQuery<{ n: number }>("SELECT COUNT(*) AS n FROM fetch_tickets WHERE session_id = ? AND kind = 'search'", sessionId)[0]!.n;
    const env = parseSearchEnvelopes(events);
    return {
      scenario: "archive-stress-4x3x20",
      retrieverCalls: calls.length,
      expectedRows: 4 * 3 * 20,
      archiveRows: rows,
      searchTickets: tickets,
      envelopeResultCounts: env.counts.length,
      envelopeArchiveIds: env.ids.length,
      distinctArchiveIds: new Set(env.ids).size,
      missingIds: 4 * 3 * 20 - env.ids.length,
    };
  });
}

const scenarios: Record<string, () => Promise<any>> = {
  searchOnly: scenarioSearchOnly,
  searchPlusFetch: scenarioSearchPlusFetch,
  saturationCap: scenarioSaturationCap,
  saturationNoNew: scenarioSaturationNoNew,
  archiveStress: scenarioArchiveStress,
};

const which = process.argv[2] ?? "all";
const names = which === "all" ? Object.keys(scenarios) : [which];
const out: any[] = [];
for (const name of names) {
  const fn = scenarios[name];
  if (!fn) { console.error("unknown scenario", name); process.exit(2); }
  out.push(await fn());
}
console.log(JSON.stringify(out, null, 2));
