// #608: the runtime hands `fetch` to the model and the generic tool_call hook
// leaves fetch URLs to the tool itself.
//
// Two seams: the model-visible tool list (registration) and the hook (no
// regex/HITL scan for a tool named fetch). The admission decisions are pinned
// separately in fetch-tool.test.ts.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteSessionStore } from "@anysearch-cli/store";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { FetchProvider, FusedEnvelope } from "@anysearch-cli/retriever";
import { Type } from "@sinclair/typebox";
import { fetchTrustPrompt, humanRequestPrompt, type AskHuman, type HumanRequest } from "../src/pi-runtime";
import type { DomainConfigPort, RetrieverPort } from "../src/ports";
import { makeRuntime, makeStore } from "./helpers/runtime";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) { failed++; console.error("FAIL: " + msg); return false; }
  passed++; return true;
}

interface ScriptedContext {
  messages?: Array<{ role?: string; toolsAdded?: Array<{ name?: string }>; content?: unknown }>;
  tools?: Array<{ name?: string }>;
}

function toolNames(context: ScriptedContext): string[] {
  const system = (context.messages ?? []).find((message) => message?.role === "system");
  if (Array.isArray(system?.toolsAdded)) return system.toolsAdded.map((tool) => tool.name ?? "");
  return (context.tools ?? []).map((tool) => tool.name ?? "");
}

interface ScriptedReply {
  content: unknown[];
  [key: string]: unknown;
}

function assistantMessage(content: unknown[], stopReason: string, totalTokens = 200): ScriptedReply {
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

function streamOf(message: ScriptedReply) {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: { ...message, content: [] } };
      yield { type: "done", reason: "stop", message };
    },
    result: async () => message,
  };
}

function scriptedProvider(decide: (context: ScriptedContext) => ScriptedReply) {
  const calls: Array<{ tools: string[] }> = [];
  const fn = (_model: unknown, context: ScriptedContext) => {
    calls.push({ tools: toolNames(context) });
    return streamOf(decide(context));
  };
  return { fn, calls };
}

async function drain(run: AsyncIterable<unknown>) {
  const events: unknown[] = [];
  for await (const event of run) events.push(event);
  return events;
}

const model = {
  id: "probe-model", name: "probe-model", api: "openai-completions", provider: "probe",
  contextWindow: 200000, maxTokens: 4096, reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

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

async function main() {
  // ---- the user-facing TOFU text names the URLs and the domain -----------
  {
    const prompt = fetchTrustPrompt({
      domain: "docs.example.com",
      urls: ["https://docs.example.com/guide", "https://docs.example.com/\u001b[31mred"],
    });
    assert(prompt.includes("https://docs.example.com/guide"), "the prompt shows the full URL");
    assert(prompt.includes("信任 docs.example.com 这个主机"), "the prompt names the exact host");
    assert(!prompt.includes("含子域"), "the prompt never claims a subdomain-wide grant");
    assert(!prompt.includes("\u001b"), "the prompt strips terminal control characters");
    const urlPrompt = humanRequestPrompt({ kind: "url-once", url: "https://docs.example.com/\u001b[31mred" });
    assert(!urlPrompt.includes("\u001b"), "the url-once prompt strips terminal control characters");
  }

  // ---- registration: store + providers make fetch model-visible ----------
  {
    const workDir = mkdtempSync(join(tmpdir(), "ans-fetch-runtime-"));
    const store = new SqliteSessionStore(join(workDir, "test.db"));
    try {
      const session = await store.createSession("chat");
      const retriever: RetrieverPort = { async search() { return searchEnvelope; } };
      const fetchProvider: FetchProvider = {
        id: "exa",
        maxUrlsPerCall: 100,
        async fetch() {
          return { provider: "exa", pages: [], failures: [] };
        },
      };
      const domain: DomainConfigPort = {
        sources: { enabled: ["exa"] },
        prompts: [],
        skills: { active: ["search"] },
        hooks: { toolWhitelist: ["search", "fetch"] },
        rag: { adapter: "none" },
      };
      const provider = scriptedProvider(() => assistantMessage([{ type: "text", text: "hello" }], "stop"));
      const runtime = makeRuntime({
        domain: {
          config: domain,
        },
        model: {
          model: model,
          stream: provider.fn,
        },
        retrieval: {
          retriever: retriever,
          fetchProviders: [fetchProvider],
        },
        session: {
          kind: "memory",
          sessionId: session.id,
          store: store,
        },
      });
      const events = await drain(runtime.run("hello"));
      const tools = provider.calls[0]?.tools ?? [];
      assert(tools.includes("search") && tools.includes("fetch"),
        "the model sees fetch next to search when both halves are wired (got " + JSON.stringify(tools) + ")");
      assert(events.some((event) => (event as { type?: string }).type === "done"),
        "the scripted run completes");
      store.close();
    } finally {
      try { rmSync(workDir, { recursive: true, force: true }); } catch {}
    }
  }

  // ---- registration: a domain whitelist without fetch wins -----------------
  {
    const workDir = mkdtempSync(join(tmpdir(), "ans-fetch-runtime-domain-"));
    const store = new SqliteSessionStore(join(workDir, "test.db"));
    try {
      const session = await store.createSession("chat");
      const retriever: RetrieverPort = { async search() { return searchEnvelope; } };
      const fetchProvider: FetchProvider = {
        id: "exa",
        maxUrlsPerCall: 5,
        async fetch() { return { provider: "exa", pages: [], failures: [] }; },
      };
      const domain: DomainConfigPort = {
        sources: { enabled: ["exa"] },
        prompts: [],
        skills: { active: ["search"] },
        hooks: { toolWhitelist: ["search"] },
        rag: { adapter: "none" },
      };
      const provider = scriptedProvider(() => assistantMessage([{ type: "text", text: "hello" }], "stop"));
      const runtime = makeRuntime({
        domain: {
          config: domain,
        },
        model: {
          model: model,
          stream: provider.fn,
        },
        retrieval: {
          retriever: retriever,
          fetchProviders: [fetchProvider],
        },
        session: {
          kind: "memory",
          sessionId: session.id,
          store: store,
        },
      });
      await drain(runtime.run("hello"));
      const tools = provider.calls[0]?.tools ?? [];
      assert(!tools.includes("fetch"), "a domain whitelist without fetch keeps it out");
      store.close();
    } finally {
      try { rmSync(workDir, { recursive: true, force: true }); } catch {}
    }
  }

  // ---- user message: a pasted URL becomes a ticket only when fetch registers --
  {
    const workDir = mkdtempSync(join(tmpdir(), "ans-fetch-runtime-user-"));
    const store = new SqliteSessionStore(join(workDir, "test.db"));
    try {
      const session = await store.createSession("chat");
      const retriever: RetrieverPort = { async search() { return searchEnvelope; } };
      const fetchProvider: FetchProvider = {
        id: "exa",
        maxUrlsPerCall: 5,
        async fetch() { return { provider: "exa", pages: [], failures: [] }; },
      };
      const domain: DomainConfigPort = {
        sources: { enabled: ["exa"] },
        prompts: [],
        skills: { active: ["search"] },
        hooks: { toolWhitelist: ["search", "fetch"] },
        rag: { adapter: "none" },
      };
      const provider = scriptedProvider(() => assistantMessage([{ type: "text", text: "ok" }], "stop"));
      const runtime = makeRuntime({
        domain: {
          config: domain,
        },
        model: {
          model: model,
          stream: provider.fn,
        },
        retrieval: {
          retriever: retriever,
          fetchProviders: [fetchProvider],
        },
        session: {
          kind: "memory",
          sessionId: session.id,
          store: store,
        },
      });
      await drain(runtime.run("读 https://example.com/page"));
      assert(store.hasFetchTicket(session.id, "user", "example.com/page"),
        "a pasted URL becomes a user ticket when fetch registers");

      const noFetch = makeRuntime({
        domain: {
          config: domain,
        },
        model: {
          model: model,
          stream: provider.fn,
        },
        retrieval: {
          retriever: retriever,
        },
        session: {
          kind: "memory",
          sessionId: session.id,
          store: store,
        },
      });
      await drain(noFetch.run("读 https://example.com/other"));
      assert(!store.hasFetchTicket(session.id, "user", "example.com/other"),
        "no user ticket is written when fetch does not register");
      store.close();
    } finally {
      try { rmSync(workDir, { recursive: true, force: true }); } catch {}
    }
  }

  // ---- #612/#775: no human is unavailable; yes grants; cannot-ask stays unavailable ----
  {
    const retriever: RetrieverPort = { async search() { return searchEnvelope; } };
    const fetchProvider: FetchProvider = {
      id: "exa",
      maxUrlsPerCall: 5,
      async fetch() { return { provider: "exa", pages: [], failures: [] }; },
    };
    const domain: DomainConfigPort = {
      sources: { enabled: ["exa"] },
      prompts: [],
      skills: { active: ["search"] },
      hooks: { toolWhitelist: ["search", "fetch"] },
      rag: { adapter: "none" },
    };
    const scenarios: Array<{ label: string; human?: AskHuman; expected: string; ticket: boolean }> = [
      { label: "no human", expected: "没能向用户确认", ticket: false },
      { label: "human yes", human: async () => "yes", expected: "已信任", ticket: true },
      { label: "human cannot-ask", human: async () => "cannot-ask", expected: "没能向用户确认", ticket: false },
    ];
    for (const scenario of scenarios) {
      const { store, close } = makeStore("ans-fetch-runtime-trust-");
      try {
        const session = await store.createSession("chat");
        let seen = "";
        let turn = 0;
        const provider = scriptedProvider((context) => {
          turn++;
          if (turn === 1) {
            return assistantMessage([{
              type: "toolCall",
              id: "f1",
              name: "fetch",
              arguments: {
                handles: ["https://docs.trust.example/guide"],
                requestTrustFor: "docs.trust.example",
              },
            }], "toolUse");
          }
          seen = JSON.stringify(context.messages ?? []);
          return assistantMessage([{ type: "text", text: "ok" }], "stop");
        });
        const runtime = makeRuntime({
          domain: { config: domain },
          model: { model, stream: provider.fn },
          retrieval: { retriever, fetchProviders: [fetchProvider] },
          session: { kind: "memory", sessionId: session.id, store },
          ...(scenario.human ? { human: scenario.human } : {}),
        });
        await drain(runtime.run("read the docs"));
        assert(store.hasFetchTicket(session.id, "tofu", "docs.trust.example") === scenario.ticket,
          scenario.label + ": ticket state");
        assert(seen.includes(scenario.expected),
          scenario.label + ": the model reads the expected answer");
      } finally {
        close();
      }
    }
  }

  // ---- hook: a host tool named fetch keeps the generic URL scan -------------
  {
    const hitlDir = mkdtempSync(join(tmpdir(), "ans-715-hitl-"));
    let executed = 0;
    const customFetch: AgentTool = {
      name: "fetch",
      label: "Fetch",
      description: "probe fetch",
      parameters: Type.Object({ url: Type.String() }),
      execute: async () => {
        executed++;
        return { content: [{ type: "text", text: "FETCH-EXECUTED" }], details: {} };
      },
    };
    type ProbeDomain = DomainConfigPort & {
      sources: DomainConfigPort["sources"] & { urlAllowlist?: string[]; urlDenylist?: string[] };
    };
    const domain: ProbeDomain = {
      sources: { enabled: ["exa"], urlAllowlist: ["allowed.example"], urlDenylist: [] },
      prompts: [],
      skills: { active: ["search"] },
      hooks: { toolWhitelist: ["search", "fetch"] },
      rag: { adapter: "none" },
    };
    let turn = 0;
    const provider = scriptedProvider(() => {
      turn++;
      if (turn === 1) {
        return assistantMessage([{
          type: "toolCall",
          id: "f1",
          name: "fetch",
          arguments: { url: "https://evil.example/secret" },
        }], "toolUse");
      }
      return assistantMessage([{ type: "text", text: "answered" }], "stop");
    });
    const runtime = makeRuntime({
      host: {
        cwd: hitlDir,
      },
      domain: {
        config: domain,
      },
      model: {
        model: model,
        stream: provider.fn,
      },
      retrieval: {
        retriever: { async search() { return searchEnvelope; } },
        tools: [customFetch],
      },
    });
    try {
      const events = await drain(runtime.run("read this page"));
      assert(executed === 0, "a host tool named fetch is still URL-scanned without the built-in tool");
      assert(/URL rejected by trust boundary|Blocked retrieved-derived URL/.test(JSON.stringify(events)),
        "the generic trust boundary blocks the non-allowlisted URL");
      const queue = join(hitlDir, ".ans", "hitl.pending");
      assert(existsSync(queue), "the blocked URL is queued under the runtime cwd");
      assert(readFileSync(queue, "utf8").includes("https://evil.example/secret"),
        "the queued record names the blocked URL");
    } finally {
      rmSync(hitlDir, { recursive: true, force: true });
    }
  }

  for (const scenario of [
    { label: "yes", answer: "yes" as const, executed: 1, queued: false },
    { label: "cannot-ask", answer: "cannot-ask" as const, executed: 0, queued: true },
  ]) {
    const hitlDir = mkdtempSync(join(tmpdir(), "ans-775-hitl-" + scenario.label + "-"));
    let executed = 0;
    const customFetch: AgentTool = {
      name: "fetch",
      label: "Fetch",
      description: "probe fetch",
      parameters: Type.Object({ url: Type.String() }),
      execute: async () => {
        executed++;
        return { content: [{ type: "text", text: "FETCH-EXECUTED" }], details: {} };
      },
    };
    type ProbeDomain = DomainConfigPort & {
      sources: DomainConfigPort["sources"] & { urlAllowlist?: string[]; urlDenylist?: string[] };
    };
    const domain: ProbeDomain = {
      sources: { enabled: ["exa"], urlAllowlist: ["allowed.example"], urlDenylist: [] },
      prompts: [],
      skills: { active: ["search"] },
      hooks: { toolWhitelist: ["search", "fetch"] },
      rag: { adapter: "none" },
    };
    const asked: HumanRequest[] = [];
    let turn = 0;
    const provider = scriptedProvider(() => {
      turn++;
      if (turn === 1) {
        return assistantMessage([{
          type: "toolCall",
          id: "f1",
          name: "fetch",
          arguments: { url: "https://evil.example/secret" },
        }], "toolUse");
      }
      return assistantMessage([{ type: "text", text: "answered" }], "stop");
    });
    const runtime = makeRuntime({
      host: { cwd: hitlDir },
      domain: { config: domain },
      model: { model, stream: provider.fn },
      retrieval: {
        retriever: { async search() { return searchEnvelope; } },
        tools: [customFetch],
      },
      human: async (request) => {
        asked.push(request);
        return scenario.answer;
      },
    });
    try {
      await drain(runtime.run("read this page"));
      assert(executed === scenario.executed,
        scenario.label + ": retrieved-derived URL execution");
      assert(asked.length === 1, scenario.label + ": the human is asked once");
      const question = asked[0];
      assert(question?.kind === "url-once" && question.url === "https://evil.example/secret",
        scenario.label + ": the question names the exact URL");
      assert(existsSync(join(hitlDir, ".ans", "hitl.pending")) === scenario.queued,
        scenario.label + ": blocked URL queue state");
    } finally {
      rmSync(hitlDir, { recursive: true, force: true });
    }
  }

  // ---- #862: a host the user typed is theirs to open -------------------------
  // The gate waives the ask for a host that shows up in the user's own prompt —
  // never a deny, and nothing lands in the queue. The deleted label-pair helper
  // used to assert this half; the gate now owns it.
  {
    const hitlDir = mkdtempSync(join(tmpdir(), "ans-862-waive-"));
    let executed = 0;
    const customFetch: AgentTool = {
      name: "fetch",
      label: "Fetch",
      description: "probe fetch",
      parameters: Type.Object({ url: Type.String() }),
      execute: async () => {
        executed++;
        return { content: [{ type: "text", text: "FETCH-EXECUTED" }], details: {} };
      },
    };
    type ProbeDomain = DomainConfigPort & {
      sources: DomainConfigPort["sources"] & { urlAllowlist?: string[]; urlDenylist?: string[] };
    };
    const domain: ProbeDomain = {
      sources: { enabled: ["exa"], urlAllowlist: ["allowed.example"], urlDenylist: [] },
      prompts: [],
      skills: { active: ["search"] },
      hooks: { toolWhitelist: ["search", "fetch"] },
      rag: { adapter: "none" },
    };
    const asked: HumanRequest[] = [];
    let turn = 0;
    const provider = scriptedProvider(() => {
      turn++;
      if (turn === 1) {
        return assistantMessage([{
          type: "toolCall",
          id: "f1",
          name: "fetch",
          arguments: { url: "https://evil.example/secret" },
        }], "toolUse");
      }
      return assistantMessage([{ type: "text", text: "answered" }], "stop");
    });
    const runtime = makeRuntime({
      host: { cwd: hitlDir },
      domain: { config: domain },
      model: { model, stream: provider.fn },
      retrieval: {
        retriever: { async search() { return searchEnvelope; } },
        tools: [customFetch],
      },
      human: async (request) => {
        asked.push(request);
        return "cannot-ask" as const;
      },
    });
    try {
      await drain(runtime.run("please open https://evil.example/secret for me"));
      assert(asked.length === 0, "a host the user typed is not asked about");
      assert(executed === 1, "the user-typed host runs without a human gate");
      assert(!existsSync(join(hitlDir, ".ans", "hitl.pending")), "nothing is queued for a user-typed host");
    } finally {
      rmSync(hitlDir, { recursive: true, force: true });
    }
  }

  // ---- #972: cancelling the run aborts the confirmation, writes no HITL row
  {
    const hitlDir = mkdtempSync(join(tmpdir(), "ans-972-cancel-prompt-"));
    let executed = 0;
    const customFetch: AgentTool = {
      name: "fetch",
      label: "Fetch",
      description: "probe fetch",
      parameters: Type.Object({ url: Type.String() }),
      execute: async () => {
        executed++;
        return { content: [{ type: "text", text: "FETCH-EXECUTED" }], details: {} };
      },
    };
    type ProbeDomain = DomainConfigPort & {
      sources: DomainConfigPort["sources"] & { urlAllowlist?: string[]; urlDenylist?: string[] };
    };
    const domain: ProbeDomain = {
      sources: { enabled: ["exa"], urlAllowlist: ["allowed.example"], urlDenylist: [] },
      prompts: [],
      skills: { active: ["search"] },
      hooks: { toolWhitelist: ["search", "fetch"] },
      rag: { adapter: "none" },
    };
    const asked = Promise.withResolvers<void>();
    const caller = new AbortController();
    let askSawAbort = false;
    let turn = 0;
    const provider = scriptedProvider(() => {
      turn++;
      if (turn === 1) {
        return assistantMessage([{
          type: "toolCall",
          id: "f1",
          name: "fetch",
          arguments: { url: "https://slow.example/x" },
        }], "toolUse");
      }
      return assistantMessage([{ type: "text", text: "answered" }], "stop");
    });
    const runtime = makeRuntime({
      host: { cwd: hitlDir },
      domain: { config: domain },
      model: { model, stream: provider.fn },
      retrieval: {
        retriever: { async search() { return searchEnvelope; } },
        tools: [customFetch],
      },
      human: async (_request, signal) => {
        asked.resolve();
        if (!signal) return "cannot-ask";
        const stopped = Promise.withResolvers<void>();
        // Integration test: the timer only bounds the failure path where PI
        // does not forward the cancellation to the handler.
        const timer = setTimeout(() => stopped.resolve(), 2000);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          stopped.resolve();
        }, { once: true });
        await stopped.promise;
        askSawAbort = signal.aborted;
        return "cannot-ask";
      },
      run: { signal: caller.signal },
    });
    try {
      const events = drain(runtime.run("read this page"));
      await asked.promise;
      caller.abort("test cancellation");
      await events;
      assert(askSawAbort, "the run's cancellation reaches the confirmation prompt");
      assert(executed === 0, "the cancelled tool call never runs");
      assert(!existsSync(join(hitlDir, ".ans", "hitl.pending")),
        "a cancelled confirmation leaves no HITL row");
    } finally {
      rmSync(hitlDir, { recursive: true, force: true });
    }
  }

  console.log("fetch-runtime.test.ts: " + passed + " passed, " + failed + " failed");
  if (failed > 0) process.exit(1);
}

main().catch((error) => { console.error(error); process.exit(1); });
