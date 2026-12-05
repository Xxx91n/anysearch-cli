// #775 step 1/2: the five states the PiAgentRuntime constructor used to derive
// from "which field is present" now have names. These tests pin each state,
// including the half-wired shapes that used to close a gate silently.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  resolveWiring,
  type BudgetWiring,
  type DomainWiring,
  type HostWiring,
  type ModelWiring,
  type PiAgentRuntimeOptions,
  type RetrievalWiring,
  type RunWiring,
  type RuntimeStorePort,
  type SessionWiring,
} from "../src/pi-runtime";
import type { BudgetLedgerPort, Query, RetrieverPort, TaskBudgetScope } from "../src/ports";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { TEST_MODEL_DESCRIPTOR } from "./helpers/model";
import { makeDomain } from "./helpers/runtime";

const domain = makeDomain();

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

interface WireOverrides {
  host?: Partial<HostWiring>;
  domain?: Partial<DomainWiring>;
  model?: Partial<ModelWiring>;
  retrieval?: Partial<RetrievalWiring>;
  session?: SessionWiring;
  budget?: BudgetWiring;
  run?: RunWiring;
}

function options(overrides: WireOverrides = {}): PiAgentRuntimeOptions {
  return {
    host: { env: process.env, cwd: process.cwd(), ...overrides.host },
    domain: { config: domain, ...overrides.domain },
    model: {
      model: TEST_MODEL_DESCRIPTOR,
      stream: () => ({ async *[Symbol.asyncIterator]() {} }),
      ...overrides.model,
    },
    retrieval: { retriever: retriever(), ...overrides.retrieval },
    session: overrides.session ?? { kind: "none" },
    budget: overrides.budget ?? { kind: "unmetered" },
    run: overrides.run ?? { includeAnswer: false },
  };
}

test("no session and no store: both halves absent is a named no-memory state", () => {
  const wiring = resolveWiring(options());
  assert.equal(wiring.memory.kind, "none");
  assert.deepEqual(wiring.memory, { kind: "none", missing: "store and sessionId" });
  assert.equal(wiring.archive, undefined);
  assert.equal(wiring.billingScope, undefined);
});

test("a session without a store is the remaining half-wiring", () => {
  const wiring = resolveWiring(options({ session: { kind: "serialize", sessionId: "s1" } }));
  assert.deepEqual(wiring.memory, { kind: "none", missing: "store" });
  assert.equal(wiring.archive, undefined);
  assert.equal(wiring.billingScope, undefined);
});

test("a store always carries its sessionId now, so the memory gate is wired", () => {
  const memoryStore = store();
  const wiring = resolveWiring(options({ session: { kind: "memory", sessionId: "s1", store: memoryStore } }));
  assert.equal(wiring.memory.kind, "wired");
  assert.deepEqual(wiring.archive, { store: memoryStore, sessionId: "s1" });
  if (wiring.memory.kind === "wired") {
    assert.equal(wiring.memory.archive.store, memoryStore);
    assert.equal(wiring.memory.archive.sessionId, "s1");
  }
});

test("session billing needs the registered row; the mismatched pair keeps the gate closed", () => {
  const billingLedger = ledger();
  assert.deepEqual(
    resolveWiring(options({
      session: { kind: "memory", sessionId: "s1", store: store() },
      budget: { kind: "session", ledger: billingLedger },
    })).billingScope,
    { taskId: "s1", ledger: billingLedger },
  );
  // An id without a store is the old #178 half-wiring: the gate stays closed.
  assert.equal(
    resolveWiring(options({
      session: { kind: "serialize", sessionId: "s1" },
      budget: { kind: "session", ledger: ledger() },
    })).billingScope,
    undefined,
  );
  // No session arm at all has no row id to bill; that pair cannot be built.
  assert.throws(
    () => resolveWiring(options({
      session: { kind: "none" },
      budget: { kind: "session", ledger: ledger() },
    })),
    /budget.*session/,
  );
});

test("a task budget wins over session billing and needs no session", () => {
  const task: TaskBudgetScope = { taskId: "t1", ledger: ledger() };
  const wiring = resolveWiring(options({ budget: { kind: "task", scope: task } }));
  assert.equal(wiring.billingScope, task);
});

test("scoped retriever carries the wired session, task budget and answer sources", async () => {
  const seen: Query[] = [];
  const wiring = resolveWiring(options({
    retrieval: { retriever: retriever(seen) },
    session: { kind: "memory", sessionId: "s1", store: store() },
    run: { includeAnswer: true },
  }));
  await wiring.scopedRetriever.search({ query: "q", mode: "fast" });
  assert.equal(seen[0]?.sessionId, "s1");
  assert.equal(seen[0]?.includeSourceUrls, true);
});

test("fetch registers only when policy, providers, archive seams and no collision all hold", () => {
  const wired = resolveWiring(options({
    session: { kind: "memory", sessionId: "s1", store: store() },
    retrieval: {
      fetchProviders: [{ id: "exa", maxUrlsPerCall: 1, fetch: async () => ({ provider: "exa", pages: [], failures: [] }) }],
    },
  }));
  assert.equal(wired.fetch().registered, true);

  const noProviders = resolveWiring(options({ session: { kind: "memory", sessionId: "s1", store: store() } }));
  assert.equal(noProviders.fetch().registered, false);

  const collisionTool: AgentTool = {
    name: "fetch",
    label: "Fetch",
    description: "host tool",
    parameters: {} as AgentTool["parameters"],
    execute: async () => ({ content: [], details: {} }),
  };
  const collision = resolveWiring(options({
    session: { kind: "memory", sessionId: "s1", store: store() },
    retrieval: {
      fetchProviders: [{ id: "exa", maxUrlsPerCall: 1, fetch: async () => ({ provider: "exa", pages: [], failures: [] }) }],
      tools: [collisionTool],
    },
  }));
  assert.equal(collision.fetch().registered, false);
  assert.equal(collision.fetch().collision, true);

  const policyClosed = resolveWiring(options({
    domain: { config: { ...domain, hooks: { toolWhitelist: ["search"] } } },
    session: { kind: "memory", sessionId: "s1", store: store() },
    retrieval: {
      fetchProviders: [{ id: "exa", maxUrlsPerCall: 1, fetch: async () => ({ provider: "exa", pages: [], failures: [] }) }],
    },
  }));
  assert.equal(policyClosed.fetch().allowed, false);
  assert.equal(policyClosed.fetch().registered, false);
});
