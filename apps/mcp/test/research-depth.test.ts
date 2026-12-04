// #860: each research round asks a new question, and the call stops when there
// is none. #864 wired the host model as the source, but only when one is
// configured; this suite pins the no-model path — every depth runs exactly one
// round and sends the question verbatim, because `depth` is a cap, not a
// promise. The fixture answers with a fresh URL every call, so "nothing new
// came back" is not what stops it: the missing model is.
//
// Test setup: real registered tool handler, invoked in-process with a counting
// retriever (external behavior: how many search calls the engine sees).

import { registerResearchWeb } from "../src/tools/research-web.tool.js";
import { createMcpToolState } from "../src/tool-state.js";
import type { McpServer } from "@modelcontextprotocol/server";
import type { CompositionResult, Query } from "@anysearch-cli/kernel";
import type { FusedEnvelope, SufficiencySignal } from "@anysearch-cli/retriever";
import type { SessionStore } from "@anysearch-cli/store";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) { failed++; console.error("FAIL: " + msg); return false; }
  passed++; return true;
}

interface ToolResult {
  content?: Array<{ type: string; text: string }>;
  structuredContent?: { rounds: unknown[] };
}
type Handler = (args: unknown) => Promise<ToolResult>;

const fakeSpan = {
  traceId: "t", spanId: "s",
  addEvent: () => { }, setAttributes: () => { },
  startSpan: async (_o: unknown, cb: (span: typeof fakeSpan) => unknown) => cb(fakeSpan),
  finish: () => { },
};

function sufficiency(verdict: SufficiencySignal["verdict"]): SufficiencySignal {
  return {
    verdict,
    agreement: { jaccardAtK: 0, rboAtK: 0 },
    volume: { uniqueResults: 0, uniqueDomains: 0, successfulProviders: 1 },
    spread: { rrfVariance: 0 },
  };
}

// verdictFor receives the 1-based call index so a test can turn the verdict
// `correct` on a chosen round (early stop) or keep it non-correct throughout.
function makeEngine(verdictFor: (call: number) => SufficiencySignal["verdict"]) {
  let calls = 0;
  const retriever = {
    search: async (_q: Query): Promise<FusedEnvelope> => {
      calls++;
      return {
        // A fresh URL per call: a round that brought nothing new would stop the
        // loop by itself, and these tests are about the missing source.
        results: [{ url: "https://a.example/" + calls, title: "r" + calls, snippet: "s", source: "exa" }],
        answers: [],
        metadata: {
          providersQueried: ["exa"],
          providersFailed: [],
          providersCancelled: [],
          elapsedMs: 1,
          outcome: "answer",
          sufficiency: sufficiency(verdictFor(calls)),
        },
      };
    },
  };
  const store = {
    createSession: async () => ({ id: "s", domain: "mcp", createdAt: "" }),
    append: async () => { }, searchFts5: async () => [], searchMemory: async () => [],
    saveResults: async () => { }, saveAnchor: async () => { }, getAnchors: async () => [],
  } as unknown as SessionStore;
  const eng = {
    retriever,
    store,
    observation: { recordOperation: async (_o: any, cb: any) => cb(fakeSpan) },
  } as unknown as CompositionResult;
  return { eng, calls: () => calls };
}

/** #864: the suite's premise is the no-model path. Refusing at the resolver
 * keeps it true whatever the operator's shell has exported; the live env must
 * not turn these runs into multi-round ones. */
function noModelState() {
  return createMcpToolState({
    resolveLlmConfig: () => ({
      provider: undefined,
      model: undefined,
      apiKey: undefined,
      sources: {},
      configFiles: {
        user: { layer: "user", status: "missing", present: [], diagnostics: [], displayPath: "~/.ans/config.toml" },
        project: { layer: "project", status: "missing", present: [], diagnostics: [], displayPath: ".ans/config.toml" },
      },
      valueDiagnostics: [],
    }),
  });
}

async function runResearch(
  verdictFor: (call: number) => SufficiencySignal["verdict"],
  args: Record<string, unknown>,
) {
  const { eng, calls } = makeEngine(verdictFor);
  let handler: Handler | null = null;
  const fakeServer = {
    registerTool: (_n: string, _c: unknown, h: Handler) => { handler = h; },
  };
  registerResearchWeb(fakeServer as unknown as McpServer, eng, noModelState());
  const res = await handler!(args);
  return { calls: calls(), res, doc: JSON.parse(String(res.content?.[0]?.text)) };
}

async function main() {
  const nonCorrect = () => "ambiguous" as const;

  for (const depth of ["brief", "standard", "deep"] as const) {
    const r = await runResearch(nonCorrect, { question: "q", depth });
    assert(r.calls === 1, depth + " runs the one round it can ask (got " + r.calls + ")");
    assert(r.doc.roundsStarted === 1, depth + " counts the round that ran");
    assert(r.doc.rounds.length === 1, depth + " reports the round it ran");
    assert(r.res.structuredContent.rounds.length === 1, depth + "'s structuredContent carries the same round");
    assert(
      JSON.stringify(r.res.structuredContent.rounds) === JSON.stringify(r.doc.rounds),
      depth + ": both halves carry the same round reports",
    );
    assert(
      r.doc.rounds[0].query === "q",
      depth + " sends the question verbatim; got " + JSON.stringify(r.doc.rounds[0].query),
    );
    assert(r.doc.depth === depth, depth + " result echoes depth");
  }

  // No depth argument keeps the documented default; the cap still does not
  // create a question the call does not have.
  const omitted = await runResearch(nonCorrect, { question: "q" });
  assert(omitted.doc.depth === "deep", "omitted depth defaults to deep");
  assert(omitted.calls === 1, "deep still runs the one question it has (got " + omitted.calls + ")");

  // A correct verdict still stops the call; here it simply agrees with the
  // source's absence.
  const correct = await runResearch(() => "correct", { question: "q", depth: "deep" });
  assert(correct.calls === 1, "a correct verdict stops after round 1 (got " + correct.calls + ")");

  console.log("--- mcp research_web depth tests: " + passed + " passed, " + failed + " failed ---");
  if (failed > 0) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
