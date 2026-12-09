// #651 — both MCP search tools say when the pool was cut short and what
// budget the call ran on. `partial` and `deadlineMs` ride in the text half and
// in `structuredContent`; `partial` comes from the engine's arm lists (any
// completed round for research_web, the one fanout for search_web), and
// `deadlineMs` is the same resolved budget the engine ran with.
//
// Test setup: real registered handlers, in-process, over a fake
// CompositionResult (no providers, no network, no LLM).
// ponytail: no test framework, assert-based demo.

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

const fakeSpan: any = {
  traceId: "t",
  spanId: "s",
  addEvent: () => {},
  setAttributes: () => {},
  startSpan: async (_o: any, cb: any) => cb(fakeSpan),
  finish: () => {},
};

function makeEngine(envelopes: FusedEnvelope[], requestTimeoutMs?: number, engineTimeoutMs?: number): CompositionResult {
  let i = 0;
  return {
    host: captureHostEnv(),
    retriever: {
      search: async (_q: Query) => envelopes[Math.min(i++, envelopes.length - 1)],
      ...(engineTimeoutMs !== undefined ? { requestTimeoutMs: engineTimeoutMs } : {}),
    },
    store: {
      createSession: async (d: string) => ({ id: "s", domain: d, createdAt: "" }),
      saveResults: async () => {},
    } as unknown as SessionStore,
    observation: { recordOperation: async (_o: any, cb: any) => cb(fakeSpan) },
    providerBuildErrors: {},
    ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
  } as unknown as CompositionResult;
}

function captureHandlers(eng: CompositionResult) {
  const handlers: Record<string, any> = {};
  const server = {
    registerTool: (name: string, _def: unknown, h: unknown) => { handlers[name] = h; },
  } as any;
  registerSearchWeb(server, eng);
  registerResearchWeb(server, eng, noModelState());
  return handlers;
}

function envelope(over: { providersCancelled?: string[]; outcome?: FusedEnvelope["metadata"]["outcome"]; results?: any[] }): FusedEnvelope {
  return {
    results: (over.results ?? []) as FusedEnvelope["results"],
    answers: [],
    metadata: {
      providersQueried: ["anysearch"],
      providersFailed: [],
      providersCancelled: over.providersCancelled ?? [],
      elapsedMs: 1,
      outcome: over.outcome ?? "empty",
    },
  };
}

async function main() {
  // 1. search_web, one arm cut: partial is true and the budget travels whole.
  {
    const cut = envelope({ providersCancelled: ["anysearch"], outcome: "cancelled" });
    const res = await captureHandlers(makeEngine([cut], 500)).search_web({ query: "q" });
    assert(res?.isError !== true, "1: a cut search is not an error");
    assert(res?.structuredContent?.partial === true, "1: structuredContent says the pool was cut");
    assert(res?.structuredContent?.deadlineMs === 500, "1: structuredContent carries the budget the engine used");
    const doc = JSON.parse(String(res?.content?.[0]?.text));
    assert(doc.partial === true, "1: text half carries partial too");
    assert(doc.deadlineMs === 500, "1: text half carries deadlineMs too");
  }

  // 2. search_web, nothing cut: partial is still present, and false.
  {
    const whole = envelope({});
    const res = await captureHandlers(makeEngine([whole], 8000)).search_web({ query: "q" });
    assert(res?.structuredContent?.partial === false, "2: a complete pool reads partial=false, never a missing key");
    assert(res?.structuredContent?.deadlineMs === 8000, "2: the budget is not assumed to be the default");
  }

  // 3. research_web: the last completed round was cut, so the call says so.
  {
    const cut = envelope({ providersCancelled: ["anysearch"], outcome: "cancelled" });
    const res = await captureHandlers(makeEngine([cut], 500)).research_web({ question: "q", depth: "brief" });
    assert(res?.isError !== true, "3: a cut research call is not an error");
    assert(res?.structuredContent?.partial === true, "3: research_web says the pool was cut");
    assert(res?.structuredContent?.deadlineMs === 500, "3: research_web carries the engine's per-round budget");
    const doc = JSON.parse(String(res?.content?.[0]?.text));
    assert(doc.partial === true, "3: text half agrees on partial");
    assert(doc.deadlineMs === 500, "3: text half agrees on deadlineMs");
  }

  // 4. The "early round cut, last round whole" window lives in
  // packages/kernel/test/research-rounds.test.ts: the tool reaches one round
  // until a next-question source is wired (#860), so two rounds cannot be staged
  // here.

  // 5. A hand-built CompositionResult without the budget field: the surface
  // still reports a number (the engine's default), never a dropped key.
  {
    const whole = envelope({});
    const res = await captureHandlers(makeEngine([whole])).search_web({ query: "q" });
    assert(res?.structuredContent?.deadlineMs === 4000, "5: a missing budget falls back to the engine default");
    const doc = JSON.parse(String(res?.content?.[0]?.text));
    assert(doc.deadlineMs === 4000, "5: the text half keeps the key too");
  }

  // 6. The result carries a copy and the engine has its own budget. The engine
  // ran the fanout, so its number wins; the copy is only a fallback. Both are
  // set at construction: the field is public and readonly, so only a test-side
  // cast could change it later, and that would be the one thing this case is
  // meant to rule out.
  {
    const whole = envelope({});
    const eng = makeEngine([whole], 4000, 8000);
    const res = await captureHandlers(eng).research_web({ question: "q", depth: "brief" });
    assert(res?.structuredContent?.deadlineMs === 8000, "6: the engine's own budget wins over the result's copy");
  }

  console.log("--- mcp partial/deadline tests: " + passed + " passed, " + failed + " failed ---");
  if (failed > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
