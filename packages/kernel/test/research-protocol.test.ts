// #998: the research tier's protocol. Pure text tests pin every number to the
// supply side; the runtime tests prove the injection point (only a domain that
// declares [research] and actually exposes fetch) and that PI keeps the
// protocol in the system prompt after compaction.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { FetchProvider, FusedEnvelope } from "@anysearch-cli/retriever";
import { FETCH_LIMITS } from "../src/fetch-admission";
import { SEARCH_SATURATION_DEFAULTS, buildSystemPrompt } from "../src/pi-runtime";
import { RESEARCH_LEDGER_NOTE, researchLedgerLine, researchProtocolText, researchQuota, type ResearchLedger } from "../src/research-protocol";
import type { DomainConfigPort, RetrieverPort } from "../src/ports";
import { makeDomain, makeRuntime, makeStore } from "./helpers/runtime";

test("research-protocol stays a zero-import leaf", () => {
  const source = readFileSync(new URL("../src/research-protocol.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^\s*import\b/m, "the protocol leaf must not import anything");
  assert.doesNotMatch(source, /^\s*export\s+[^;]*\bfrom\s/m, "the protocol leaf must not re-export anything");
});

const baseSupply = {
  maxSearches: SEARCH_SATURATION_DEFAULTS.maxCalls,
  maxNoNewStreak: SEARCH_SATURATION_DEFAULTS.maxNoNewStreak,
  maxPages: FETCH_LIMITS.maxPages,
  maxUrlsPerCall: FETCH_LIMITS.maxUrlsPerCall,
};

test("researchQuota: today's supply yields the documented default shape", () => {
  const q = researchQuota(baseSupply);
  assert.deepEqual(
    { searches: q.searches, angles: q.angles, pagesPerAngle: q.pagesPerAngle, reads: q.reads, worstPages: q.worstPages },
    { searches: 6, angles: 3, pagesPerAngle: 3, reads: 4, worstPages: 9 },
  );
  assert.ok(q.worstPages <= q.maxPages, "worstPages <= maxPages");
  assert.ok(q.reads <= q.worstPages, "reads fit the worst-case page plan");
});

test("researchQuota: angles × pagesPerAngle never exceeds maxPages at quota bounds", () => {
  for (const maxSearches of [1, 2, 3, 6, 12, 50]) {
    for (const maxPages of [1, 2, 3, 5, 9, 10, 11, 30]) {
      const q = researchQuota({ ...baseSupply, maxSearches, maxPages });
      assert.ok(q.angles >= 1 && q.angles <= maxSearches, "angles within search cap");
      assert.ok(q.pagesPerAngle >= 1, "pagesPerAngle is at least one");
      assert.ok(q.worstPages <= maxPages, "angles * pagesPerAngle <= maxPages");
      assert.ok(q.reads <= q.worstPages && q.reads <= maxPages, "reads fit the page budget");
      assert.ok(q.searches <= maxSearches, "searches within search cap");
    }
  }
});

test("researchQuota: maxSearches=2 narrows angles and searches instead of a doomed list", () => {
  const supply = { ...baseSupply, maxSearches: 2 };
  const q = researchQuota(supply);
  assert.equal(q.angles, 2);
  assert.equal(q.searches, 2);
  assert.ok(q.reads <= q.worstPages && q.worstPages <= q.maxPages);
  const text = researchProtocolText(supply);
  assert.ok(text.includes("at least 2 searches"));
  assert.ok(text.includes("at most 2."));
  assert.ok(text.includes("at least 2 distinct search angles"));
  assert.ok(!text.includes("at least 3 distinct search angles"));
});

test("researchProtocolText: every number comes from the supply and changes with it", () => {
  const supply = { maxSearches: 7, maxNoNewStreak: 3, maxPages: 11, maxUrlsPerCall: 2 };
  const q = researchQuota(supply);
  const text = researchProtocolText(supply);
  assert.ok(text.includes("at least " + q.searches + " searches"));
  assert.ok(text.includes("at most " + q.maxSearches + "."));
  assert.ok(text.includes("at least " + q.angles + " distinct search angles"));
  assert.ok(text.includes("at least " + q.reads + " full pages"));
  assert.ok(text.includes("at most " + q.pagesPerAngle + " page(s) per angle"));
  assert.ok(text.includes("at most " + q.worstPages + " pages across all angles"));
  assert.ok(text.includes("at most " + q.maxPages + " new pages"));
  assert.ok(text.includes("at most " + q.maxUrlsPerCall + " handles"));
  assert.ok(text.includes("when " + q.maxNoNewStreak + " consecutive searches"));

  const changedSupply = { ...supply, maxSearches: 4, maxPages: 8 };
  const changed = researchProtocolText(changedSupply);
  const changedQuota = researchQuota(changedSupply);
  assert.notEqual(changed, text);
  assert.ok(changed.includes("at most " + changedQuota.maxSearches + "."));
  assert.ok(changed.includes("at most " + changedQuota.maxPages + " new pages"));
});

test("researchProtocolText: gaps rule, final-line suppression and tool-filled ledger are spelled out", () => {
  const text = researchProtocolText(baseSupply);
  assert.match(text, /write the gap in gaps instead of pretending you read it/);
  assert.match(text, /In the final answer do not write this line/);
  assert.match(text, /including after any context compaction/);
  assert.match(text, /filled in by the tool/);
  assert.match(text, /do not write it yourself/);
});

test("researchLedgerLine: counts and page cap print as one line", () => {
  const ledger: ResearchLedger = {
    quota: { searches: 12, pages: 10 },
    searches: 3,
    queries: 2,
    pagesRead: 7,
    pageCap: 10,
    hosts: 4,
    failed: 1,
  };
  assert.equal(
    researchLedgerLine(ledger),
    "研究账：搜索 3 次 · 检索词 2 个 · 读页 7/10 · 域名 4 个 · 失败 1 次",
  );
});

test("researchLedgerLine: no fetch tool prints n/a instead of a fake zero", () => {
  const line = researchLedgerLine({
    quota: { searches: 12, pages: 10 },
    searches: 2,
    queries: 1,
    pagesRead: 0,
    pageCap: null,
    hosts: 2,
    failed: 0,
  });
  assert.match(line, /读页 n\/a/);
  assert.doesNotMatch(line, /读页 0/);
});

test("researchLedgerLine: zero tool calls still prints every zero", () => {
  const line = researchLedgerLine({
    quota: { searches: 12, pages: 10 },
    searches: 0,
    queries: 0,
    pagesRead: 0,
    pageCap: 10,
    hosts: 0,
    failed: 0,
  });
  assert.equal(line, "研究账：搜索 0 次 · 检索词 0 个 · 读页 0/10 · 域名 0 个 · 失败 0 次");
});

test("buildSystemPrompt: unarmed domains keep their exact prompt bytes; armed no-fetch gets only the ledger note", () => {
  const prompts = [{ name: "system", content: "DOMAIN-PROMPT-BYTES" }];
  assert.equal(buildSystemPrompt(makeDomain({ prompts })), "DOMAIN-PROMPT-BYTES");
  assert.equal(
    buildSystemPrompt(makeDomain({ prompts, research: {} })),
    "DOMAIN-PROMPT-BYTES\n\n" + RESEARCH_LEDGER_NOTE,
  );
  assert.equal(
    buildSystemPrompt(makeDomain({ prompts, research: {} }), { hasFetch: true }),
    "DOMAIN-PROMPT-BYTES\n\n" + researchProtocolText(baseSupply),
  );
  assert.equal(
    buildSystemPrompt(makeDomain()),
    "You are a helpful research assistant with web search capabilities.",
  );
  assert.equal(
    buildSystemPrompt(makeDomain({ research: {} })),
    "You are a helpful research assistant with web search capabilities.\n\n" + RESEARCH_LEDGER_NOTE,
  );
});

interface CallRecord {
  kind: string;
  system: string;
  tools: string[];
}

const model = {
  id: "probe-model", name: "probe-model", api: "openai-completions", provider: "probe",
  contextWindow: 200000, maxTokens: 4096, reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => {
    if (block && typeof block === "object" && "text" in block && typeof block.text === "string") {
      return block.text;
    }
    return "";
  }).join("");
}

function systemText(context: unknown): string {
  if (!context || typeof context !== "object") return "";
  const field = "systemPrompt" in context && typeof context.systemPrompt === "string"
    ? context.systemPrompt
    : "";
  const messages = "messages" in context && Array.isArray(context.messages) ? context.messages : [];
  const fromMessages = messages
    .filter((message): message is object =>
      !!message && typeof message === "object" && "role" in message && message.role === "system")
    .map((message) => {
      const content = "content" in message ? contentText(message.content) : "";
      const sections = "sections" in message ? message.sections : undefined;
      return content + "\n" + JSON.stringify(sections ?? {});
    })
    .join("\n");
  return field + "\n" + fromMessages;
}

function toolNamesOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((tool) => {
    if (tool && typeof tool === "object" && "name" in tool && typeof tool.name === "string") {
      return [tool.name];
    }
    return [];
  });
}

function systemToolNames(context: unknown): string[] {
  if (!context || typeof context !== "object") return [];
  const messages = "messages" in context && Array.isArray(context.messages) ? context.messages : [];
  const systemMessage = messages.find((message): message is object =>
    !!message && typeof message === "object" && "role" in message && message.role === "system");
  if (systemMessage && "toolsAdded" in systemMessage) return toolNamesOf(systemMessage.toolsAdded);
  return "tools" in context ? toolNamesOf(context.tools) : [];
}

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

function assistantMessage(content: unknown[], stopReason: string, totalTokens = 200): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "probe",
    model: "probe-model",
    usage: {
      input: Math.max(0, totalTokens - 10),
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens,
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
  const calls: CallRecord[] = [];
  let mainTurn = 0;
  const fn = (_model: unknown, context: unknown) => {
    const system = systemText(context);
    const kind = system.includes("context summarization assistant") ? "summary" : "main";
    const reply = kind === "summary"
      ? assistantMessage([{ type: "text", text: "SUMMARY-MARKER: condensed probe history." }], "stop", 100)
      : decide({ turn: mainTurn++, context });
    calls.push({ kind, system, tools: systemToolNames(context) });
    return streamOf(reply);
  };
  return { fn, calls };
}

const searchEnvelope: FusedEnvelope = {
  results: [{ url: "https://example.com/page", title: "Page", snippet: "snippet", source: "exa" }],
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
  async fetch() {
    return { provider: "exa", pages: [], failures: [] };
  },
};

async function runSystemPrompt(
  domain: DomainConfigPort,
  extraTools: AgentTool[] = [],
): Promise<{ system: string; tools: string[] }> {
  const { store, close } = makeStore("ans-research-protocol-");
  try {
    const session = await store.createSession("chat");
    const provider = scriptedProvider(() => assistantMessage([{ type: "text", text: "done" }], "stop"));
    const runtime = makeRuntime({
      domain: { config: domain },
      model: { model, stream: provider.fn },
      retrieval: { retriever, fetchProviders: [fetchProvider], ...(extraTools.length ? { tools: extraTools } : {}) },
      session: { kind: "memory", sessionId: session.id, store },
    });
    for await (const _event of runtime.run("hello")) { /* drain */ }
    const main = provider.calls.find((call) => call.kind === "main");
    return { system: main?.system ?? "", tools: main?.tools ?? [] };
  } finally {
    close();
  }
}

test("agent loop: research domain with fetch gets the protocol in the system prompt", async () => {
  const domain = makeDomain({
    prompts: [{ name: "system", content: "PROBE-DOMAIN-PROMPT" }],
    research: {},
  });
  const { system, tools } = await runSystemPrompt(domain);
  assert.ok(tools.includes("fetch"), "fetch is model-visible");
  assert.ok(system.includes("PROBE-DOMAIN-PROMPT"));
  assert.ok(system.includes("# Research mode protocol"));
  const quota = researchQuota(baseSupply);
  assert.ok(system.includes("at least " + quota.searches + " searches"));
  assert.ok(system.includes("at least " + quota.angles + " distinct search angles"));
  assert.ok(system.includes("at least " + quota.reads + " full pages"));
});

test("agent loop: a research domain without fetch never gets the read-pages protocol", async () => {
  const domain = makeDomain({
    prompts: [{ name: "system", content: "PROBE-DOMAIN-PROMPT" }],
    hooks: { toolWhitelist: ["search"] },
    research: {},
  });
  const { system, tools } = await runSystemPrompt(domain);
  assert.ok(!tools.includes("fetch"), "fetch is filtered out by the domain whitelist");
  assert.ok(!system.includes("# Research mode protocol"));
  assert.ok(!system.includes("full pages"));
});

test("agent loop: a host tool named fetch does not arm the protocol", async () => {
  const hostFetch: AgentTool = {
    name: "fetch",
    label: "Fetch",
    description: "host fetch",
    parameters: Type.Object({ url: Type.String() }),
    execute: async () => ({ content: [{ type: "text", text: "host" }], details: {} }),
  };
  const domain = makeDomain({
    prompts: [{ name: "system", content: "PROBE-DOMAIN-PROMPT" }],
    research: {},
  });
  const { system, tools } = await runSystemPrompt(domain, [hostFetch]);
  assert.ok(tools.includes("fetch"), "host fetch is model-visible");
  assert.ok(!system.includes("# Research mode protocol"),
    "a colliding host tool never gets the kernel fetch protocol");
});

test("agent loop: maxSearches=2 narrows the injected protocol", async () => {
  const domain = makeDomain({
    prompts: [{ name: "system", content: "P" }],
    research: { maxSearches: 2 },
  });
  const { system } = await runSystemPrompt(domain);
  assert.ok(system.includes("at least 2 searches"));
  assert.ok(system.includes("at most 2."));
  assert.ok(system.includes("at least 2 distinct search angles"));
  assert.ok(!system.includes("at least 3 distinct search angles"));
});

test("agent loop: the protocol survives PI compaction in the system prompt", async () => {
  const { store, dir, close } = makeStore("ans-research-protocol-compact-");
  const piDir = join(dir, "pi-sessions");
  try {
    const session = await store.createSession("chat");
    const domain = makeDomain({
      prompts: [{ name: "system", content: "PROBE-DOMAIN-PROMPT" }],
      research: {},
    });
    const provider = scriptedProvider(({ turn }) => {
      if (turn === 0) {
        return assistantMessage(
          [{ type: "toolCall", id: "s1", name: "search", arguments: { query: "compaction probe" } }],
          "toolUse",
          4000,
        );
      }
      return assistantMessage([{ type: "text", text: "COMPACTED-ANSWER" }], "stop", 4000);
    });
    const runtime = makeRuntime({
      domain: { config: domain },
      model: {
        model: { ...model, contextWindow: 2000 },
        stream: provider.fn,
        getApiKey: async () => "probe-key",
        contextWindow: 2000,
        piCompaction: { reserveTokens: 500, keepRecentTokens: 60 },
      },
      retrieval: { retriever, fetchProviders: [fetchProvider] },
      session: { kind: "full", sessionId: session.id, store, piSessionDir: piDir },
    });
    for await (const _event of runtime.run("please search and answer")) { /* drain */ }
    const summaryIndex = provider.calls.findIndex((call) => call.kind === "summary");
    assert.ok(summaryIndex >= 0, "PI ran its own compaction summary call");
    const afterCompaction = provider.calls.slice(summaryIndex + 1).filter((call) => call.kind === "main");
    assert.ok(afterCompaction.length >= 1, "the run continued after compaction");
    assert.ok(afterCompaction[0]!.system.includes("# Research mode protocol"),
      "the protocol is still in the system prompt after compaction");
    assert.ok(afterCompaction[0]!.system.includes("PROBE-DOMAIN-PROMPT"));
  } finally {
    close();
  }
});
