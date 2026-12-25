// #1000: the research ledger's tool-event counts. Real temporary store, fake
// retriever/fetch providers, scripted models; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { FetchProvider, FusedEnvelope } from "@anysearch-cli/retriever";
import { FETCH_LIMITS } from "../src/fetch-admission";
import { SEARCH_SATURATION_DEFAULTS } from "../src/pi-runtime";
import type { DomainConfigPort, RetrieverPort } from "../src/ports";
import { makeDomain, makeRuntime, makeStore } from "./helpers/runtime";

const model = {
  id: "probe-model", name: "probe-model", api: "openai-completions", provider: "probe",
  contextWindow: 200000, maxTokens: 4096, reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

interface AssistantMessage {
  role: "assistant";
  content: unknown[];
  api: string;
  provider: string;
  model: string;
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  };
  stopReason: string;
  timestamp: number;
}

function assistantMessage(content: unknown[], stopReason: string): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "probe",
    model: "probe-model",
    usage: {
      input: 100,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 110,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function streamOf(message: AssistantMessage) {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: { ...message, content: [] } };
      for (const block of message.content) {
        if (block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block) {
          yield { type: "text_delta", contentIndex: 0, delta: String(block.text), partial: message };
        }
      }
      yield { type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message };
    },
    result: async () => message,
  };
}

function scriptedProvider(decide: (ctx: { turn: number; context: unknown }) => AssistantMessage) {
  let turn = 0;
  return (_model: unknown, context: unknown) => {
    // The memory pipeline's adjudication call runs between agent turns on the
    // same stream function; it is not a conversation turn.
    const system = context && typeof context === "object" && "systemPrompt" in context
      ? String(context.systemPrompt)
      : "";
    if (system.includes("memory adjudicator")) {
      return streamOf(assistantMessage([{ type: "text", text: "reuse" }], "stop"));
    }
    return streamOf(decide({ turn: turn++, context }));
  };
}

const searchEnvelope: FusedEnvelope = {
  results: [
    { url: "https://one.example/a", title: "A", snippet: "s", source: "exa" },
    { url: "https://two.example/b", title: "B", snippet: "s", source: "exa" },
  ],
  answers: [],
  metadata: {
    providersQueried: ["exa"],
    providersFailed: [],
    providersCancelled: [],
    elapsedMs: 1,
    outcome: "answer",
  },
};

const retriever: RetrieverPort = {
  async search() {
    return searchEnvelope;
  },
};

const fetchProvider: FetchProvider = {
  id: "exa",
  maxUrlsPerCall: 5,
  async fetch(req) {
    return {
      provider: "exa",
      pages: req.urls.map((url) => ({ url, title: "T", text: "body" })),
      failures: [],
    };
  },
};

const researched = (overrides: Partial<DomainConfigPort> = {}): DomainConfigPort =>
  makeDomain({
    prompts: [{ name: "system", content: "PROBE-DOMAIN-PROMPT" }],
    research: {},
    hooks: { toolWhitelist: ["search", "fetch"] },
    ...overrides,
  });

test("ledger is null when the domain does not declare [research]", async () => {
  const { store, close } = makeStore("ans-research-ledger-unarmed-");
  try {
    const session = await store.createSession("chat");
    const runtime = makeRuntime({
      domain: { config: makeDomain({ prompts: [{ name: "system", content: "P" }] }) },
      model: { model, stream: scriptedProvider(() => assistantMessage([{ type: "text", text: "done" }], "stop")) },
      retrieval: { retriever },
      session: { kind: "memory", sessionId: session.id, store },
    });
    for await (const _event of runtime.run("hello")) { /* drain */ }
    assert.equal(runtime.getResearchLedger(), null);
  } finally {
    close();
  }
});

test("zero-tool-call turn still reports a zero ledger and n/a pages without fetch", async () => {
  const { store, close } = makeStore("ans-research-ledger-zero-");
  try {
    const session = await store.createSession("chat");
    const runtime = makeRuntime({
      domain: { config: researched({ hooks: { toolWhitelist: ["search"] } }) },
      model: { model, stream: scriptedProvider(() => assistantMessage([{ type: "text", text: "done" }], "stop")) },
      retrieval: { retriever },
      session: { kind: "memory", sessionId: session.id, store },
    });
    for await (const _event of runtime.run("hello")) { /* drain */ }
    assert.deepEqual(runtime.getResearchLedger(), {
      quota: { searches: SEARCH_SATURATION_DEFAULTS.maxCalls, pages: FETCH_LIMITS.maxPages },
      searches: 0,
      queries: 0,
      pagesRead: 0,
      pageCap: null,
      hosts: 0,
      failed: 0,
    });
  } finally {
    close();
  }
});

test("ledger counts unique queries, result hosts, max pages read and failed calls", async () => {
  const { store, close } = makeStore("ans-research-ledger-counts-");
  try {
    const session = await store.createSession("chat");
    const provider = scriptedProvider(({ turn, context }) => {
      if (turn === 0) {
        return assistantMessage([
          { type: "toolCall", id: "s1", name: "search", arguments: { query: "Alpha  Query" } },
          { type: "toolCall", id: "s2", name: "search", arguments: { query: "  alpha query " } },
        ], "toolUse");
      }
      const handles = [...new Set(JSON.stringify(context).match(/m:\d+/g) ?? [])];
      if (turn === 1) {
        return assistantMessage(
          [{ type: "toolCall", id: "f1", name: "fetch", arguments: { handles: ["not-a-handle"] } }],
          "toolUse",
        );
      }
      if (turn === 2) {
        return assistantMessage(
          [{ type: "toolCall", id: "f2", name: "fetch", arguments: { handles: [handles[0]] } }],
          "toolUse",
        );
      }
      if (turn === 3) {
        return assistantMessage(
          [{ type: "toolCall", id: "f3", name: "fetch", arguments: { handles: [handles[1]] } }],
          "toolUse",
        );
      }
      return assistantMessage([{ type: "text", text: "done" }], "stop");
    });
    const runtime = makeRuntime({
      domain: { config: researched() },
      model: { model, stream: provider },
      retrieval: { retriever, fetchProviders: [fetchProvider] },
      session: { kind: "memory", sessionId: session.id, store },
    });
    for await (const _event of runtime.run("hello")) { /* drain */ }
    const ledger = runtime.getResearchLedger();
    assert.ok(ledger);
    assert.equal(ledger.quota?.searches, SEARCH_SATURATION_DEFAULTS.maxCalls);
    assert.equal(ledger.quota?.pages, FETCH_LIMITS.maxPages);
    assert.equal(ledger.searches, 2);
    assert.equal(ledger.queries, 1);
    assert.equal(ledger.hosts, 2);
    assert.equal(ledger.pagesRead, 2);
    assert.equal(ledger.pageCap, FETCH_LIMITS.maxPages);
    assert.equal(ledger.failed, 1);
  } finally {
    close();
  }
});

test("a blocked search counts as failed and never as a successful search or query", async () => {
  const { store, close } = makeStore("ans-research-ledger-blocked-");
  try {
    const session = await store.createSession("chat");
    const provider = scriptedProvider(({ turn }) => {
      if (turn === 0) {
        return assistantMessage(
          [{ type: "toolCall", id: "s1", name: "search", arguments: { query: "first angle" } }],
          "toolUse",
        );
      }
      if (turn === 1) {
        return assistantMessage(
          [{ type: "toolCall", id: "s2", name: "search", arguments: { query: "second angle" } }],
          "toolUse",
        );
      }
      return assistantMessage([{ type: "text", text: "done" }], "stop");
    });
    const runtime = makeRuntime({
      domain: { config: researched({ research: { maxSearches: 1 }, hooks: { toolWhitelist: ["search"] } }) },
      model: { model, stream: provider },
      retrieval: { retriever },
      session: { kind: "memory", sessionId: session.id, store },
    });
    for await (const _event of runtime.run("hello")) { /* drain */ }
    const ledger = runtime.getResearchLedger();
    assert.ok(ledger);
    assert.equal(ledger.searches, 1);
    assert.equal(ledger.queries, 1);
    assert.equal(ledger.failed, 1);
    assert.equal(ledger.pageCap, null);
  } finally {
    close();
  }
});
