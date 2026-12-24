// Regression (r19 T2, r18 seal-0 finding): the ans agent loop had no stop
// condition besides the wall-clock timeout — on adversarial questions the model
// kept issuing searches (46–62 per question in r18) until the budget ran out.
// Contract: once searches stop yielding new URLs (or a hard call cap is reached),
// further `search` calls are blocked with a reason that tells the model to answer
// from the evidence it has; the run then completes normally.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, fauxText } from "@earendil-works/pi-ai";
import { loadDomainFromString } from "@anysearch-cli/store";
import { PiAgentRuntime, SearchSaturation, SEARCH_SATURATION_DEFAULTS, createSearchTool, resolveSearchLimits } from "../src/pi-runtime";
import type { DomainConfigPort, RetrieverPort, Query } from "../src/ports";
import { makeRuntime } from "./helpers/runtime";

const domain: DomainConfigPort = {
  sources: { enabled: [] }, prompts: [], skills: { active: ["search"] }, hooks: { toolWhitelist: ["search"] }, rag: { adapter: "none" },
};

test("SearchSaturation: stops after consecutive searches with no new URLs", () => {
  const s = new SearchSaturation();
  assert.equal(s.exhausted(), false);
  s.record(["a", "b"]); assert.equal(s.exhausted(), false);
  s.record(["a"]); assert.equal(s.exhausted(), false);          // 1 search with nothing new
  s.record(["b", "a"]); assert.equal(s.exhausted(), true);      // 2 in a row -> saturated
  assert.match(s.reason(), /no new results/);
});

test("SearchSaturation: new URLs reset the streak; hard cap still applies", () => {
  const s = new SearchSaturation({ maxCalls: 4, maxNoNewStreak: 2 });
  s.record(["a"]); s.record(["a"]); s.record(["b"]);            // streak reset by b
  assert.equal(s.exhausted(), false);
  s.record(["c"]);                                              // 4th call -> cap
  assert.equal(s.exhausted(), true);
  assert.match(s.reason(), /limit/);
});

test("SearchSaturation: reserve/settle/release keep the cap exact and expose read-only counts", () => {
  const s = new SearchSaturation({ maxCalls: 3, maxNoNewStreak: 5 });
  assert.equal(s.reserve(), true);
  assert.equal(s.reserve(), true);
  assert.equal(s.reserve(), true);
  assert.equal(s.reserve(), false, "a fourth concurrent search cannot reserve past the cap");
  assert.deepEqual([s.calls, s.inFlight, s.noNewStreak], [0, 3, 0]);

  s.release();
  assert.deepEqual([s.calls, s.inFlight, s.noNewStreak], [0, 2, 0], "release frees the slot without counting");
  assert.equal(s.reserve(), true, "the freed slot can be reserved again");

  s.settle(["a"]);
  s.settle(["b"]);
  s.settle(["c"]);
  assert.deepEqual([s.calls, s.inFlight, s.noNewStreak], [3, 0, 0]);
  assert.equal(s.exhausted(), true);
  assert.match(s.reason(), /search limit of 3 calls/);
});

test("SearchSaturation: failed or cancelled searches free their slot and never burn the streak", () => {
  const s = new SearchSaturation({ maxCalls: 5, maxNoNewStreak: 2 });
  for (let i = 0; i < 4; i++) {
    assert.equal(s.reserve(), true);
    s.release();
  }
  assert.deepEqual([s.calls, s.inFlight, s.noNewStreak], [0, 0, 0], "four failed rounds count nothing");
  s.record(["a"]);
  s.record(["a"]);
  s.record(["a"]);
  assert.deepEqual([s.calls, s.inFlight, s.noNewStreak], [3, 0, 2]);
  assert.equal(s.exhausted(), true);
  assert.match(s.reason(), /last 2 search rounds returned no new results/);
});

test("SearchSaturation: an empty batch burns one streak slot per round, not per search", () => {
  const s = new SearchSaturation({ maxCalls: 12, maxNoNewStreak: 2 });
  for (let round = 1; round <= 2; round++) {
    assert.equal(s.reserve(), true);
    assert.equal(s.reserve(), true);
    assert.equal(s.reserve(), true);
    s.settle([]);
    assert.equal(s.noNewStreak, round - 1, "the round is still open while calls are in flight");
    s.settle([]);
    s.settle([]);
    assert.equal(s.noNewStreak, round, "three empty searches add one to the streak");
    assert.deepEqual([s.calls, s.inFlight], [round * 3, 0]);
  }
  assert.equal(s.exhausted(), true);
  assert.match(s.reason(), /last 2 search rounds/);
});

test("SearchSaturation: a round with one fresh URL resets the streak; a trailing release still closes the round", () => {
  const s = new SearchSaturation({ maxCalls: 12, maxNoNewStreak: 2 });
  s.reserve(); s.settle([]);
  assert.equal(s.noNewStreak, 1);
  s.reserve(); s.reserve();
  s.settle([]);
  s.settle(["fresh.example/1"]);
  assert.equal(s.noNewStreak, 0, "one fresh result in the round resets the streak");
  s.reserve(); s.reserve();
  s.settle([]);
  s.release();
  assert.equal(s.noNewStreak, 1, "the settled empty search still counts once at the round boundary");
  assert.deepEqual([s.calls, s.inFlight], [4, 0]);
  s.reserve();
  s.release();
  assert.equal(s.noNewStreak, 1, "a round where every search fails does not change the streak");
});

test("createSearchTool: a refused call returns the same stop sentence and failure paths free the slot", async () => {
  const s = new SearchSaturation({ maxCalls: 1, maxNoNewStreak: 2 });
  const failing = createSearchTool(
    { async search() { throw new Error("provider exploded"); } },
    undefined, undefined, undefined, false, s,
  );
  await assert.rejects(() => failing.execute("call-fail", { query: "boom" }, undefined));
  assert.deepEqual([s.calls, s.inFlight, s.noNewStreak], [0, 0, 0], "a thrown search releases its slot and counts nothing");

  const aborted = new AbortController();
  aborted.abort("cancelled before execution");
  const cancelled = createSearchTool(
    { async search(q: Query) {
      if (q.signal?.aborted) throw new Error("Operation aborted");
      throw new Error("the aborted signal was not forwarded");
    } },
    undefined, undefined, undefined, false, s,
  );
  await assert.rejects(() => cancelled.execute("call-abort", { query: "cancel me" }, aborted.signal));
  assert.deepEqual([s.calls, s.inFlight, s.noNewStreak], [0, 0, 0], "a cancelled search leaves no slot behind");

  let searched = 0;
  const ok = createSearchTool(
    { async search() {
      searched++;
      return {
        results: [{ url: "https://example.com/only", title: "R", snippet: "S", source: "tavily" }],
        answers: [],
        metadata: { providersQueried: [], providersFailed: [], providersCancelled: [], elapsedMs: 1, outcome: "empty" },
      };
    } },
    undefined, undefined, undefined, false, s,
  );
  await ok.execute("call-ok", { query: "one allowed" });
  assert.equal(searched, 1);
  assert.deepEqual([s.calls, s.inFlight, s.noNewStreak], [1, 0, 0]);

  const refused = await ok.execute("call-refused", { query: "over the cap" });
  assert.equal(refused.isError, true, "the refused call is reported as a tool error");
  const first = refused.content[0];
  assert.ok(first && first.type === "text", "the refusal is model-visible text");
  assert.equal(first.text, s.reason(), "the model reads the one stop sentence");
  assert.equal(searched, 1, "the refused call never reached the retriever");
});

test("resolveSearchLimits: a declared [research] moves the caps, an absent one keeps today's", () => {
  // #996: the caps come from the domain TOML; the defaults below are what an
  // undeclared section has to keep, byte for byte.
  assert.deepEqual(resolveSearchLimits(undefined), {
    maxCalls: SEARCH_SATURATION_DEFAULTS.maxCalls,
    maxNoNewStreak: SEARCH_SATURATION_DEFAULTS.maxNoNewStreak,
  });
  assert.deepEqual(resolveSearchLimits({}), {
    maxCalls: SEARCH_SATURATION_DEFAULTS.maxCalls,
    maxNoNewStreak: SEARCH_SATURATION_DEFAULTS.maxNoNewStreak,
  });
  assert.deepEqual(resolveSearchLimits({ maxSearches: 6 }), { maxCalls: 6, maxNoNewStreak: 2 });
  assert.deepEqual(resolveSearchLimits({ maxNoNewStreak: 1 }), { maxCalls: 12, maxNoNewStreak: 1 });
  assert.deepEqual(resolveSearchLimits({ maxSearches: 50, maxNoNewStreak: 10 }), { maxCalls: 50, maxNoNewStreak: 10 });
});

test("agent loop: a domain TOML's [research].maxSearches really caps the run", async () => {
  // The end-to-end proof the ticket asks for: the number starts as TOML text and
  // comes out of the run, so a parser or merge step that drops the section fails
  // here. Two sibling caps so neither can be satisfied by the constant. Every
  // search returns a fresh URL, so the streak never fires first and the cap is
  // what stops the loop.
  const counts: number[] = [];
  for (const maxSearches of [3, 6]) {
    let calls = 0;
    const retriever: RetrieverPort = {
      async search(q: Query) {
        calls++;
        // Fresh URL every call, so the streak never fires first and the cap is
        // what stops the loop.
        return {
          results: [{ url: "https://example.com/" + calls, title: "R" + calls, snippet: "S", source: "tavily" }],
          answers: [],
          metadata: { providersQueried: [], providersFailed: [], providersCancelled: [], elapsedMs: 1, outcome: "empty" },
        };
      },
    };
    const faux = createFauxCore({ provider: "faux", models: [{ id: "faux-1" }] });
    let turns = 0;
    faux.setResponses(Array.from({ length: 40 }, () => (ctx: { messages: Array<{ content?: unknown }> }) => {
      turns++;
      const last = ctx.messages[ctx.messages.length - 1];
      if (/the search limit of/i.test(JSON.stringify(last?.content ?? "")) || turns > 30) {
        return fauxAssistantMessage(fauxText("final answer"));
      }
      return fauxAssistantMessage(fauxToolCall("search", { query: "fresh " + turns }), { stopReason: "toolUse" });
    }));
    // The same cast the real entry points make (`composition.ts` hands the
    // loaded DomainSchema to the port), so this covers loader → schema → port.
    const loaded = loadDomainFromString(
      'name = "r"\n[rag]\nadapter = "none"\n[skills]\nactive = ["search"]\n' +
      '[hooks]\ntoolWhitelist = ["search"]\n[sources]\nenabled = []\n' +
      "[research]\nmaxSearches = " + maxSearches + "\n",
    ) as DomainConfigPort;
    assert.equal(loaded.research?.maxSearches, maxSearches, "the TOML value survives the loader");
    const runtime = makeRuntime({
      domain: { config: loaded },
      model: { model: faux.getModel(), stream: faux.streamSimple },
      retrieval: { retriever },
    });
    for await (const _ev of runtime.run("bash against the cap")) { /* drain */ }
    counts.push(calls);
  }
  assert.deepEqual(counts, [3, 6], "the executed search count follows the configured cap, not the default 12");
});

test("agent loop: a parallel batch never overshoots the cap and both stop paths say the same thing", async () => {
  const maxSearches = 3;
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const retriever: RetrieverPort = {
    async search() {
      calls++;
      const n = calls;
      active++;
      maxActive = Math.max(maxActive, active);
      // Yield one microtask: every call in the batch starts in the same tick,
      // so a parallel batch shows three in flight and a serial one shows one.
      await Promise.resolve();
      active--;
      return {
        results: [{ url: "https://example.com/" + n, title: "R" + n, snippet: "S", source: "tavily" }],
        answers: [],
        metadata: { providersQueried: [], providersFailed: [], providersCancelled: [], elapsedMs: 1, outcome: "empty" },
      };
    },
  };
  const faux = createFauxCore({ provider: "faux", models: [{ id: "faux-1" }] });
  let finalMessages: Array<{ role?: string; content?: unknown }> = [];
  faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall("search", { query: "q1" }),
      fauxToolCall("search", { query: "q2" }),
      fauxToolCall("search", { query: "q3" }),
      fauxToolCall("search", { query: "q4" }),
    ], { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("search", { query: "q5" }), { stopReason: "toolUse" }),
    (ctx: { messages: Array<{ role?: string; content?: unknown }> }) => {
      finalMessages = ctx.messages;
      return fauxAssistantMessage(fauxText("final answer"));
    },
  ]);
  const loaded = loadDomainFromString(
    'name = "r"\n[rag]\nadapter = "none"\n[skills]\nactive = ["search"]\n' +
    '[hooks]\ntoolWhitelist = ["search"]\n[sources]\nenabled = []\n' +
    "[research]\nmaxSearches = " + maxSearches + "\n",
  ) as DomainConfigPort;
  const runtime = makeRuntime({
    domain: { config: loaded },
    model: { model: faux.getModel(), stream: faux.streamSimple },
    retrieval: { retriever },
  });
  for await (const _ev of runtime.run("parallel search cap")) { /* drain */ }
  assert.equal(calls, maxSearches, "the four-call batch stops at the cap instead of overshooting");
  assert.equal(maxActive, 3, "the search-only batch really runs in parallel");
  const stopTexts: string[] = [];
  for (const message of finalMessages) {
    if (message.role !== "toolResult" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block && typeof block === "object" && "type" in block && block.type === "text" &&
          "text" in block && typeof block.text === "string" && block.text.startsWith("Search stopped:")) {
        stopTexts.push(block.text);
      }
    }
  }
  assert.equal(stopTexts.length, 2, "one refusal from execute and one from admission");
  assert.equal(stopTexts[0], stopTexts[1], "both stop paths give the model the same sentence");
  assert.match(stopTexts[0]!, /the search limit of 3 calls was reached/);
});

test("agent loop: three empty searches in one round burn one streak slot, not three", async () => {
  let calls = 0;
  const retriever: RetrieverPort = {
    async search() {
      calls++;
      return {
        results: [],
        answers: [],
        metadata: { providersQueried: [], providersFailed: [], providersCancelled: [], elapsedMs: 1, outcome: "empty" },
      };
    },
  };
  const faux = createFauxCore({ provider: "faux", models: [{ id: "faux-1" }] });
  let turns = 0;
  let stopText = "";
  faux.setResponses(Array.from({ length: 12 }, () => (ctx: { messages: Array<{ content?: unknown }> }) => {
    turns++;
    const last = ctx.messages[ctx.messages.length - 1];
    const lastText = JSON.stringify(last?.content ?? "");
    if (/Search stopped:/.test(lastText) || turns > 8) {
      stopText = lastText;
      return fauxAssistantMessage(fauxText("final answer"));
    }
    return fauxAssistantMessage([
      fauxToolCall("search", { query: "empty one " + turns }),
      fauxToolCall("search", { query: "empty two " + turns }),
      fauxToolCall("search", { query: "empty three " + turns }),
    ], { stopReason: "toolUse" });
  }));
  const runtime = makeRuntime({
    domain: { config: domain },
    model: { model: faux.getModel(), stream: faux.streamSimple },
    retrieval: { retriever },
  });
  let text = "";
  for await (const ev of runtime.run("three empty searches per round")) if (ev.type === "text") text += ev.content;
  assert.equal(calls, 6, "two empty rounds of three run before the streak stop, not one round");
  assert.match(stopText, /last 2 search rounds returned no new results/);
  assert.match(text, /final answer/);
});

test("defaults are sane", () => {
  assert.ok(SEARCH_SATURATION_DEFAULTS.maxCalls >= 6 && SEARCH_SATURATION_DEFAULTS.maxCalls <= 20);
  assert.equal(SEARCH_SATURATION_DEFAULTS.maxNoNewStreak, 2);
});

test("agent loop: a model that keeps searching stale results is stopped and still answers", async () => {
  let calls = 0;
  const retriever: RetrieverPort = {
    async search(q: Query) {
      calls++;
      return { query: q.query, mode: "fast", results: [
        { url: "https://example.com/1", title: "R1", snippet: "S1", source: "tavily", score: 1 },
        { url: "https://example.com/2", title: "R2", snippet: "S2", source: "exa", score: 0.9 },
      ], answers: [], metadata: { providersQueried: [], providersFailed: [], providersCancelled: [], elapsedMs: 1, outcome: "empty" } } as any;
    },
  };
  const faux = createFauxCore({ provider: "faux", models: [{ id: "faux-1" }] });
  let turns = 0;
  faux.setResponses(Array.from({ length: 40 }, () => (ctx: any) => {
    turns++;
    const last = ctx.messages[ctx.messages.length - 1];
    const lastText = JSON.stringify(last?.content ?? "");
    // Answer once the loop tells us to stop, or give up after 30 turns (pre-fix behaviour).
    if (/no new results|search limit/i.test(lastText) || turns > 30) return fauxAssistantMessage(fauxText("final answer"));
    return fauxAssistantMessage(fauxToolCall("search", { query: "same question " + turns }), { stopReason: "toolUse" });
  }));
  const runtime = makeRuntime({
    domain: {
      config: domain,
    },
    model: {
      model: faux.getModel(),
      stream: faux.streamSimple,
    },
    retrieval: {
      retriever: retriever,
    },
  });
  let text = "";
  for await (const ev of runtime.run("adversarial question")) if (ev.type === "text") text += ev.content;
  assert.ok(calls <= 3, "searches executed before saturation stop: " + calls);
  assert.match(text, /final answer/);
});
