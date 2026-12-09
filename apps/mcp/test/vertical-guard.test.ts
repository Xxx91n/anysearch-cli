// ③: byte-identical golden for the require-domain
// guard on both MCP surfaces. The consolidation (a06 buildVerticalSpec)
// must not alter the error text by one byte — exact-string asserts are
// the assertion carrier (Pact Golden Rule: contract frozen by test, not
// by the implementation that happens to be live).
// Test setup: real registered tool handlers, in-process mock engine (no network).

import { registerSearchWeb } from "../src/tools/search-web.tool.js";
import { registerResearchWeb } from "../src/tools/research-web.tool.js";
import { noModelState } from "./helpers/no-model-state.js";
import { captureHostEnv, type CompositionResult, type Query } from "@anysearch-cli/kernel";
import type { FusedEnvelope } from "@anysearch-cli/retriever";
import type { SessionStore } from "@anysearch-cli/store";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) { failed++; console.error("FAIL: " + msg); return false; }
  passed++; return true;
}

// #204: the guard is a tool-execution failure, so the byte-frozen text now
// travels with isError:true and no structuredContent.
function assertGuardFailure(res: any, tool: string, label: string) {
  assert(
    res?.content?.[0]?.text === tool + " error: verticalSubDomain/verticalParams require verticalDomain",
    label + ": golden text",
  );
  assert(res?.isError === true, label + ": isError true");
  assert(res?.structuredContent === undefined, label + ": no structuredContent");
}

const emptyEnvelope: FusedEnvelope = {
  results: [],
  answers: [],
  metadata: { providersQueried: [], providersFailed: [], providersCancelled: [], elapsedMs: 1, outcome: "empty" },
};

const fakeSpan = {
  traceId: "t", spanId: "s",
  addEvent: () => { }, setAttributes: () => { },
  startSpan: async (_o: any, cb: any) => cb(fakeSpan),
  finish: () => { },
};

let lastQuery: Query | null = null;
const eng = {
  host: captureHostEnv(),
  retriever: { search: async (q: Query) => { lastQuery = q; return emptyEnvelope; } },
  store: {
    createSession: async () => ({ id: "s", domain: "mcp", createdAt: "" }),
    append: async () => { }, searchFts5: async () => [], searchMemory: async () => [],
    saveResults: async () => { }, saveAnchor: async () => { }, getAnchors: async () => [],
  } as unknown as SessionStore,
  observation: { recordOperation: async (_o: any, cb: any) => cb(fakeSpan) },
} as unknown as CompositionResult;

async function main() {
  let swHandler: ((args: unknown) => Promise<unknown>) | null = null;
  let rwHandler: ((args: unknown) => Promise<unknown>) | null = null;
  const fakeServer = {
    registerTool: (n: string, _c: unknown, h: any) => {
      if (n === "search_web") swHandler = h;
      if (n === "research_web") rwHandler = h;
    },
  };
  registerSearchWeb(fakeServer as any, eng);
  registerResearchWeb(fakeServer as any, eng, noModelState());
  assert(swHandler !== null && rwHandler !== null, "both tool handlers registered");

  // Golden: subDomain without domain → byte-exact error text, retriever untouched.
  let res = (await swHandler!({ query: "x", verticalSubDomain: "earnings" })) as any;
  assertGuardFailure(res, "search_web", "search_web require-domain golden (subDomain only)");
  assert(lastQuery === null, "search_web: retriever not called on guard failure");

  res = (await swHandler!({ query: "x", verticalParams: { k: "v" } })) as any;
  assertGuardFailure(res, "search_web", "search_web require-domain golden (params only)");

  res = (await rwHandler!({ question: "x", verticalSubDomain: "earnings" })) as any;
  assertGuardFailure(res, "research_web", "research_web require-domain golden (subDomain only)");
  assert(lastQuery === null, "research_web: retriever not called on guard failure");

  res = (await rwHandler!({ question: "x", verticalParams: { k: "v" } })) as any;
  assertGuardFailure(res, "research_web", "research_web require-domain golden (params only)");

  // whitespace-only domain counts as
  // absent — minLength:1 lets " " through AJV, so this leg is the shared
  // function's defensive floor, pinned here as the legislated behavior.
  res = (await swHandler!({ query: "x", verticalDomain: " ", verticalSubDomain: "earnings" })) as any;
  assertGuardFailure(res, "search_web", "search_web whitespace-only domain treated as absent (reject)");
  res = (await rwHandler!({ question: "x", verticalDomain: " ", verticalParams: { k: "v" } })) as any;
  assertGuardFailure(res, "research_web", "research_web whitespace-only domain treated as absent (reject)");

  // Positive control: domain alone assembles a canonical vertical spec and
  // reaches the retriever with it.
  res = (await swHandler!({ query: "x", verticalDomain: "finance" })) as any;
  assert(lastQuery?.vertical?.domain === "finance", "search_web: canonical vertical reaches retriever");

  // Whitespace-only domain alone assembles nothing — the spec is dropped at
  // the guard layer rather than sent upstream as domain:" ".
  res = (await swHandler!({ query: "x", verticalDomain: " " })) as any;
  assert(lastQuery !== null && lastQuery.vertical === undefined, "search_web: whitespace-only domain alone assembles no vertical");

  console.log("--- mcp vertical-guard golden tests: " + passed + " passed, " + failed + " failed ---");
  if (failed > 0) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
