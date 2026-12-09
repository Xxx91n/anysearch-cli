// Shared mock ToolEngine for the SDK-v2 acceptance tests (#100).
// No real providers / no network / no LLM: the retrieval tools run to a
// successful (non-error) result against this engine, and ans_chat returns its
// missing-configuration ERROR result (#204), so a full 5-tool tools/call smoke
// is safe offline. Mirrors the mock in abstain.test.ts.
//
// Not a *.test.ts file — imported by the acceptance tests, never run directly.

import { captureHostEnv, type Query } from "@anysearch-cli/kernel";
import type { FusedEnvelope } from "@anysearch-cli/retriever";
import type { ToolEngine } from "../../src/tools/engine-port.js";

const emptyEnvelope: FusedEnvelope = {
  results: [],
  answers: [],
  metadata: { providersQueried: [], providersFailed: [], providersCancelled: [], elapsedMs: 0, outcome: "empty" },
};

// Minimal observation span: recordOperation just invokes the callback with it.
const fakeSpan: any = {
  traceId: "mock-trace",
  spanId: "mock-span",
  addEvent: () => {},
  setAttributes: () => {},
  startSpan: async (_o: any, cb: any) => cb(fakeSpan),
  finish: () => {},
};

export function createMockEngine(): ToolEngine {
  const retriever = {
    search: async (_q: Query): Promise<FusedEnvelope> => emptyEnvelope,
  } as unknown as ToolEngine["retriever"];
  const store = {
    createSession: async (d: string) => ({ id: "mock-session", domain: d, createdAt: new Date().toISOString() }),
    // #132: ans_chat registers a threaded handle before reuse.
    ensureSession: async () => {},
    append: async () => {},
    searchFts5: async () => [],
    searchMemory: async () => [],
    saveResults: async () => {},
    saveAnchor: async () => {},
    getAnchors: async () => [],
  } as unknown as ToolEngine["store"];
  const observation = {
    recordOperation: async (_o: any, cb: any) => cb(fakeSpan),
  } as unknown as ToolEngine["observation"];
  // config intentionally omitted: query_knowledge falls back to adapter "none",
  // ans_chat reads env (unset in the smoke) and returns the not-configured
  // error result. `host` is a live getter because callers may rewrite env
  // between calls (the cache suites do exactly that).
  return {
    get host() { return captureHostEnv(); },
    retriever,
    store,
    observation,
    providerBuildErrors: {},
    domainsDirs: [],
  };
}
