// #864 acceptance — research_web asks the host's own model what to search next.
//
// External behavior only: what queries the engine was asked, how many rounds
// ran, what `rounds[].query` says, and whether the call still returns its
// material when the model is absent, broken or repeats itself. The stub
// session stands in for the model; no network, no real provider.
//
// Test setup: the registered research_web handler with an injected
// McpToolState (config resolver + session factory), the same seam ans_chat's
// tests use.

import { registerResearchWeb } from "../src/tools/research-web.tool.js";
import { createMcpToolState, type McpToolState } from "../src/tool-state.js";
import { resolvedConfig } from "./helpers/resolved-config.js";
import { fakeLlmSession } from "./helpers/fake-llm-session.js";
import type { McpServer } from "@modelcontextprotocol/server";
import type { CompositionResult, LlmSession, Query } from "@anysearch-cli/kernel";
import type { FusedEnvelope, SufficiencySignal } from "@anysearch-cli/retriever";
import type { SessionStore, ResolvedLlmConfig } from "@anysearch-cli/store";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) { failed++; console.error("FAIL: " + msg); return false; }
  passed++; return true;
}

/** Run `work` with stderr captured: the diagnostics this tool writes are part
 * of its external behavior (which faults are named, and how often). */
async function captureStderr<T>(work: () => Promise<T>): Promise<{ value: T; text: string }> {
  const sink = process.stderr as unknown as { write: (chunk: unknown) => boolean };
  const original = sink.write;
  let text = "";
  sink.write = (chunk: unknown) => { text += String(chunk); return true; };
  try {
    return { value: await work(), text };
  } finally {
    sink.write = original;
  }
}

interface ToolResult {
  content?: Array<{ type: string; text: string }>;
  structuredContent?: { rounds: unknown[]; roundsStarted: number };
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

/** A resolved config with a usable model; pass undefined fields to remove them. */
function config(partial: Partial<ResolvedLlmConfig> = {}): ResolvedLlmConfig {
  return resolvedConfig({ provider: "openai", model: "gpt-test", apiKey: "sk-test", ...partial });
}

interface Seen {
  /** The user half of each prompt the stub model received. */
  prompts: string[];
  /** The options each call handed the stream (apiKey, signal). */
  calls: Array<{ apiKey?: string; signal?: AbortSignal }>;
}

/** A session whose stream answers with `replies` in order (the last repeats). */
function stubSession(seen: Seen, replies: string[]): () => Promise<LlmSession> {
  return async () => fakeLlmSession({
    model: { id: "stub" },
    apiKey: "sk-test",
    streamFn: (
      _model: unknown,
      context: { messages: Array<{ content: string }> },
      options: Seen["calls"][number],
    ) => {
      seen.prompts.push(context.messages[1]!.content);
      seen.calls.push(options);
      const reply = replies[Math.min(seen.prompts.length - 1, replies.length - 1)] ?? "";
      return (async function* () {
        if (reply.length > 0) yield { type: "text_delta", delta: reply };
      })();
    },
  });
}

interface Harness {
  searches: Query[];
  builds: number;
  result: ToolResult;
  doc: any;
}

interface StateOptions {
  resolveLlmConfig?: () => ResolvedLlmConfig;
  createAnsChatSession?: () => Promise<LlmSession>;
}

/** One process state, plus the box its session factory counts into. */
function makeState(opts: StateOptions, builds: { count: number }): McpToolState {
  return createMcpToolState({
    resolveLlmConfig: () => (opts.resolveLlmConfig ? opts.resolveLlmConfig() : config()),
    createAnsChatSession: async () => {
      builds.count++;
      return opts.createAnsChatSession
        ? opts.createAnsChatSession()
        : stubSession({ prompts: [], calls: [] }, [])();
    },
  });
}

async function runResearch(
  stateOpts: StateOptions & { state?: McpToolState },
  args: Record<string, unknown> = {},
): Promise<Harness & { state: McpToolState }> {
  const searches: Query[] = [];
  const builds = { count: 0 };
  let calls = 0;
  const retriever = {
    search: async (q: Query): Promise<FusedEnvelope> => {
      searches.push(q);
      calls++;
      return {
        // A fresh URL per round: "nothing new came back" is never what stops
        // these runs, so every stop is the one under test.
        results: [{ url: "https://a.example/" + calls, title: "r" + calls, snippet: "s", source: "exa" }],
        answers: [],
        metadata: {
          providersQueried: ["exa"],
          providersFailed: [],
          providersCancelled: [],
          elapsedMs: 1,
          outcome: "answer",
          sufficiency: sufficiency("ambiguous"),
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
    // An explicit empty environment: the operator's own ANS_LLM_* must never
    // steer a test.
    host: { env: {}, cwd: "/tmp", home: "/tmp" },
    observation: { recordOperation: async (_o: any, cb: any) => cb(fakeSpan) },
  } as unknown as CompositionResult;
  // A caller may hand the same state to a second call, to show what one call
  // builds and leaves behind (the one-shot session test below).
  const state = stateOpts.state ?? makeState(stateOpts, builds);
  let handler: Handler | null = null;
  const fakeServer = {
    registerTool: (_n: string, _c: unknown, h: Handler) => { handler = h; },
  };
  registerResearchWeb(fakeServer as unknown as McpServer, eng, state);
  const result = await handler!({ question: "q", depth: "deep", ...args });
  return {
    searches,
    builds: builds.count,
    result,
    doc: JSON.parse(String(result.content?.[0]?.text)),
    state,
  };
}

async function main() {
  const seen: Seen = { prompts: [], calls: [] };
  {
    const h = await runResearch({
      createAnsChatSession: stubSession(seen, ["second angle", "third angle"]),
    });
    assert(h.searches.length === 3, "a configured model lets deep run its three rounds (got " + h.searches.length + ")");
    assert(h.searches[0]!.query === "q", "round 1 still asks the question verbatim");
    assert(h.searches[1]!.query === "second angle", "round 2 asks what the model wrote; got " + JSON.stringify(h.searches[1]!.query));
    assert(h.searches[2]!.query === "third angle", "round 3 asks the model's next sentence");
    assert(h.doc.rounds[1].query === "second angle", "the round report names the sentence that round sent");
    assert(
      JSON.stringify(h.result.structuredContent!.rounds) === JSON.stringify(h.doc.rounds),
      "both halves carry the same round reports",
    );
    assert(seen.prompts.length === 2, "the model is asked once per extra round (got " + seen.prompts.length + ")");
    // Each ask carries the results of the round that just ran, not the whole pool.
    assert(seen.prompts[0]!.includes("https://a.example/1"), "the first ask shows round 1's results");
    assert(seen.prompts[1]!.includes("https://a.example/2"), "the second ask shows round 2's results");
    assert(seen.prompts[1]!.includes("- q") && seen.prompts[1]!.includes("- second angle"), "the prompt lists what was already asked");
    assert(seen.calls[0]!.apiKey === "sk-test", "the resolved key reaches the call");
    assert(h.builds === 1, "one session per research call, not one per round (got " + h.builds + ")");
  }

  {
    // The next-question session is one-shot: the same process state serving two
    // research calls builds two sessions, and none of them enters ans_chat's
    // cache. A cached session would build one and leave a slot behind.
    const builds = { count: 0 };
    const state = makeState({ createAnsChatSession: stubSession({ prompts: [], calls: [] }, ["second angle"]) }, builds);
    const first = await runResearch({ state });
    const second = await runResearch({ state });
    assert(first.searches.length === 2 && second.searches.length === 2, "both calls run to the model's second round");
    assert(builds.count === 2, "each call builds its own session (got " + builds.count + " builds for 2 calls)");
    assert(state.ansChatSessionCache.size === 0, "neither session enters ans_chat's cache");
  }

  {
    const quiet = await captureStderr(() => runResearch({
      resolveLlmConfig: () => config({ provider: undefined, model: undefined, apiKey: undefined }),
    }));
    const h = quiet.value;
    assert(h.searches.length === 1, "without a model deep runs one round (got " + h.searches.length + ")");
    assert(h.builds === 0, "no session is built when there is no model");
    assert(h.doc.roundsStarted === 1 && h.doc.totalResults === 1, "the one round's results still come back");
    assert(!quiet.text.includes("cannot ask a model"), "an unconfigured machine is not a fault: it says nothing about a model");
  }

  {
    // A broken TOML throws out of the resolver. That is a configuration fault a
    // research call must not turn into a failed search.
    const h = await runResearch({ resolveLlmConfig: () => { throw new Error("config.toml is broken"); } });
    assert(h.searches.length === 1, "a resolver fault is no model (got " + h.searches.length + " rounds)");
    assert(h.doc.totalResults === 1 && h.doc.outcome === "answer", "and the material still comes back");
  }

  {
    const first = await captureStderr(() => runResearch({ resolveLlmConfig: () => config({ apiKey: undefined }) }));
    assert(first.value.searches.length === 1, "a config with no key is no model (got " + first.value.searches.length + " rounds)");
    assert(first.value.builds === 0, "and builds no session");
    assert(first.text.includes("cannot ask a model: no api key configured"), "a half configuration names the piece that is missing");

    const second = await captureStderr(() => runResearch({ resolveLlmConfig: () => config({ apiKey: undefined }) }));
    assert(second.value.searches.length === 1, "the second call stops the same way");
    assert(!second.text.includes("cannot ask a model"), "and the line is said once per process, not once per call");
  }

  {
    // The provider/model gap is described by the store, which knows which file or
    // layer is half-written; the tool must not paraphrase it into "no provider".
    const half = await captureStderr(() => runResearch({
      resolveLlmConfig: () => config({
        provider: undefined,
        configFiles: {
          user: { layer: "user", status: "half", present: ["model"], diagnostics: [], displayPath: "~/.ans/config.toml" },
          project: { layer: "project", status: "missing", present: [], diagnostics: [], displayPath: ".ans/config.toml" },
        },
      }),
    }));
    assert(half.value.searches.length === 1, "a half-written file is no model either");
    assert(
      half.text.includes("The user config file sets model but not provider."),
      "the line carries the store's own sentence, naming the file and the missing key (got: " + half.text.trim() + ")",
    );
  }

  {
    // The dedupe key is the gap, not "a warning happened once": fixing one gap
    // into a different one must speak again.
    const otherGap = await captureStderr(() => runResearch({
      resolveLlmConfig: () => config({ provider: undefined, apiKey: undefined }),
    }));
    assert(otherGap.value.searches.length === 1, "a model with no provider and no key is no model");
    assert(otherGap.text.includes("cannot ask a model:"), "a different gap gets its own line");
    assert(!otherGap.text.includes("no api key configured"), "and it does not repeat the previous gap's line");
  }

  {
    const h = await runResearch({
      resolveLlmConfig: () => config({ baseUrl: "http://127.0.0.1:1234/v1", api: undefined }),
    });
    assert(h.searches.length === 1, "a custom endpoint without its API kind is no model (got " + h.searches.length + " rounds)");
    assert(h.builds === 0, "the incomplete endpoint never reaches the session factory");
  }

  {
    const h = await runResearch({
      createAnsChatSession: async () => { throw new Error("provider registry exploded"); },
    });
    assert(h.searches.length === 1, "a session that fails to build is no model (got " + h.searches.length + " rounds)");
    assert(h.doc.totalResults === 1 && h.doc.outcome === "answer", "the material from round 1 still comes back");
  }

  {
    // A build that never settles is capped by boundedBuild: the round loop must
    // not hang because a session factory did. 3 seconds, then "no model".
    const started = Date.now();
    const h = await runResearch({ createAnsChatSession: () => new Promise<LlmSession>(() => { }) });
    const elapsed = Date.now() - started;
    assert(h.searches.length === 1, "a session build that never returns stops the call after round 1 (got " + h.searches.length + ")");
    assert(h.doc.totalResults === 1, "and the call still returns what round 1 found");
    assert(elapsed >= 2_900, "the build is capped at the question's 3 seconds (took " + elapsed + "ms)");
    assert(elapsed < 15_000, "and the cap is what ended it, not a slow test (took " + elapsed + "ms)");
  }

  {
    const throwing = async () => fakeLlmSession({
      model: { id: "stub" },
      apiKey: "sk-test",
      streamFn: () => { throw new Error("upstream refused"); },
    });
    const h = await runResearch({ createAnsChatSession: throwing });
    assert(h.searches.length === 1, "a model that throws stops the call after round 1 (got " + h.searches.length + ")");
    assert(h.doc.totalResults === 1, "and the call still returns what round 1 found");
    assert(h.doc.outcome === "answer", "the call is an answer, not a failure");
    assert(h.result.content?.[0]?.text && !String(h.result.content[0].text).includes("error"), "the caller sees no error text");
  }

  {
    // A `length` cut is a fragment; spending a search round on it buys nothing.
    const h = await runResearch({
      createAnsChatSession: async () => fakeLlmSession({
        model: { id: "stub" },
        apiKey: "sk-test",
        streamFn: () => (async function* () {
          yield { type: "text_delta", delta: "second angle" };
          yield { type: "done", reason: "length" };
        })(),
      }),
    });
    assert(h.searches.length === 1, "a cut-off next question stops the call after round 1 (got " + h.searches.length + ")");
    assert(h.doc.outcome === "answer", "and the call still returns round 1 as an answer");
  }

  {
    // "q" is the question already asked; a repeat buys nothing and must stop.
    const h = await runResearch({ createAnsChatSession: stubSession({ prompts: [], calls: [] }, ["q"]) });
    assert(h.searches.length === 1, "a repeated question stops the call (got " + h.searches.length + " rounds)");
  }

  {
    const distinct: Seen = { prompts: [], calls: [] };
    const h = await runResearch({ createAnsChatSession: stubSession(distinct, ['  "second angle"  ']) });
    assert(h.searches.length === 2, "a quoted answer still becomes a question (got " + h.searches.length + " rounds)");
    assert(h.searches[1]!.query === "second angle", "quotes and padding come off before the round sends it");
  }

  {
    const brief: Seen = { prompts: [], calls: [] };
    const h = await runResearch({ createAnsChatSession: stubSession(brief, ["never"]) }, { depth: "brief" });
    assert(h.searches.length === 1, "brief never runs a second round");
    assert(brief.prompts.length === 0, "and never asks the model at all");
  }

  console.log("--- mcp research_web next-query tests: " + passed + " passed, " + failed + " failed ---");
  if (failed > 0) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
