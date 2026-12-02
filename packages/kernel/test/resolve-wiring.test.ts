// #775 step 1: the five states the PiAgentRuntime constructor used to derive
// from "which field is present" now have names. These tests pin each state,
// including the half-wired shapes that used to close a gate silently.
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveWiring, type PiAgentRuntimeOptions, type RuntimeStorePort } from "../src/pi-runtime";
import type { BudgetLedgerPort, DomainConfigPort, Query, RetrieverPort, TaskBudgetScope } from "../src/ports";
import type { AgentTool } from "@earendil-works/pi-agent-core";

const domain: DomainConfigPort = {
  sources: { enabled: [] },
  prompts: [],
  skills: { active: ["search"] },
  hooks: { toolWhitelist: ["search", "fetch"] },
  rag: { adapter: "none" },
};

function retriever(seen: Query[] = []): RetrieverPort {
  return {
    async search(q) {
      seen.push(q);
      return { query: q.query, mode: q.mode ?? "fast", results: [] } as never;
    },
  };
}

function store(): RuntimeStorePort {
  // Structural stand-in: resolveWiring only inspects the fetch seams.
  return {
    savePage: async () => {},
    saveFetchTickets: async () => {},
    hasFetchTicket: () => false,
    searchRowForFetch: () => undefined,
  } as unknown as RuntimeStorePort;
}

function ledger(): BudgetLedgerPort {
  return {
    reserveCalls: () => true,
    settleCalls: () => {},
    reserveTokens: () => true,
    settleTokens: () => {},
    reserveUsd: () => true,
    settleUsd: () => {},
  };
}

function options(overrides: Partial<PiAgentRuntimeOptions> = {}): PiAgentRuntimeOptions {
  return {
    env: process.env,
    cwd: process.cwd(),
    retriever: retriever(),
    domain,
    model: { id: "test" },
    streamFn: () => {},
    ...overrides,
  };
}

test("no session and no store: both halves absent is a named no-memory state", () => {
  const wiring = resolveWiring(options());
  assert.equal(wiring.memory.kind, "none");
  assert.deepEqual(wiring.memory, { kind: "none", missing: "store and sessionId" });
  assert.equal(wiring.archive, undefined);
  assert.equal(wiring.billingScope, undefined);
});

test("store without sessionId keeps the old half-wiring visible", () => {
  const wiring = resolveWiring(options({ store: store() }));
  assert.deepEqual(wiring.memory, { kind: "none", missing: "sessionId" });
  assert.equal(wiring.archive, undefined);
  assert.equal(wiring.billingScope, undefined);
});

test("sessionId without store is the other half-wiring", () => {
  const wiring = resolveWiring(options({ sessionId: "s1" }));
  assert.deepEqual(wiring.memory, { kind: "none", missing: "store" });
  assert.equal(wiring.archive, undefined);
  assert.equal(wiring.billingScope, undefined);
});

test("store + sessionId wires the archive and the memory gate", () => {
  const memoryStore = store();
  const wiring = resolveWiring(options({ store: memoryStore, sessionId: "s1" }));
  assert.equal(wiring.memory.kind, "wired");
  assert.deepEqual(wiring.archive, { store: memoryStore, sessionId: "s1" });
  if (wiring.memory.kind === "wired") {
    assert.equal(wiring.memory.store, memoryStore);
    assert.equal(wiring.memory.sessionId, "s1");
  }
});

test("session billing needs store + sessionId + ledger, and uses the session as the row id", () => {
  const billingLedger = ledger();
  assert.equal(resolveWiring(options({ store: store(), sessionId: "s1" })).billingScope, undefined);
  assert.deepEqual(
    resolveWiring(options({ store: store(), sessionId: "s1", ledger: billingLedger })).billingScope,
    { taskId: "s1", ledger: billingLedger },
  );
});

test("a task budget wins over session billing and needs no session", () => {
  const task: TaskBudgetScope = { taskId: "t1", ledger: ledger() };
  const wiring = resolveWiring(options({ taskBudget: task }));
  assert.equal(wiring.billingScope, task);
});

test("scoped retriever carries the wired session, task budget and answer sources", async () => {
  const seen: Query[] = [];
  const wiring = resolveWiring(options({
    retriever: retriever(seen),
    store: store(),
    sessionId: "s1",
    includeAnswer: true,
  }));
  assert.notEqual(wiring.scopedRetriever, undefined);
  await wiring.scopedRetriever.search({ query: "q" });
  assert.equal(seen[0]?.sessionId, "s1");
  assert.equal(seen[0]?.includeSourceUrls, true);
});

test("fetch registers only when policy, providers, archive seams and no collision all hold", () => {
  const wired = resolveWiring(options({
    store: store(),
    sessionId: "s1",
    fetchProviders: [{ id: "exa", maxUrlsPerCall: 1, fetch: async () => ({ provider: "exa", pages: [], failures: [] }) }],
  }));
  assert.deepEqual(wired.fetch().registered, true);

  const noProviders = resolveWiring(options({ store: store(), sessionId: "s1" }));
  assert.equal(noProviders.fetch().registered, false);

  const collisionTool: AgentTool = {
    name: "fetch",
    label: "Fetch",
    description: "host tool",
    parameters: {} as AgentTool["parameters"],
    execute: async () => ({ content: [], details: {} }),
  };
  const collision = resolveWiring(options({
    store: store(),
    sessionId: "s1",
    fetchProviders: [{ id: "exa", maxUrlsPerCall: 1, fetch: async () => ({ provider: "exa", pages: [], failures: [] }) }],
    tools: [collisionTool],
  }));
  assert.equal(collision.fetch().registered, false);
  assert.equal(collision.fetch().collision, true);

  const policyClosed = resolveWiring(options({
    domain: { ...domain, hooks: { toolWhitelist: ["search"] } },
    store: store(),
    sessionId: "s1",
    fetchProviders: [{ id: "exa", maxUrlsPerCall: 1, fetch: async () => ({ provider: "exa", pages: [], failures: [] }) }],
  }));
  assert.equal(policyClosed.fetch().allowed, false);
  assert.equal(policyClosed.fetch().registered, false);
});
