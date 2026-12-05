// #864: the next round's question, when a host model writes it.
//
// Three things are pinned here, all through the module's own surface: the
// numbers the ticket fixes (3 s, 200 chars), what a reply is read as, and what
// happens when the model fails — the round loop then keeps its material, so a
// rejection or a null both mean "stop", never "lose the results".
import assert from "node:assert/strict";
import test from "node:test";
import {
  NEXT_QUERY_MAX_CHARS,
  NEXT_QUERY_RESULTS_SHOWN,
  NEXT_QUERY_TIMEOUT_MS,
  askNextQuery,
  buildNextQueryPrompt,
  parseNextQuery,
} from "../src/research-next-query";
import type { NextQueryRound } from "../src/research-rounds";

function round(overrides: Partial<NextQueryRound> = {}): NextQueryRound {
  return {
    query: "second question",
    results: [{ url: "https://a.test/1", title: "First hit", snippet: "first snippet", source: "exa" }],
    // Round 1 always sent asked[0]; the type pins that the first entry is the
    // question, and the prompt reads it from there.
    asked: ["original question", "second question"],
    ...overrides,
  };
}

/** A session whose stream yields `text`; records what the model was handed. */
function session(text: string | (() => never), seen: { calls: Array<{ context: any; options: any }> } = { calls: [] }) {
  return {
    model: { id: "test-model" } as never,
    apiKey: "sk-test",
    streamFn: ((_model: unknown, context: unknown, options: unknown) => {
      seen.calls.push({ context: context as any, options: options as any });
      return (async function* () {
        const value = typeof text === "function" ? text() : text;
        if (value.length > 0) yield { type: "text_delta", delta: value };
      })();
    }) as never,
  };
}

/** A stream that ends only when its signal aborts (a provider with no answer). */
function hangingSession() {
  return {
    model: { id: "test-model" } as never,
    apiKey: "sk-test",
    streamFn: ((_model: unknown, _context: unknown, options: unknown) => {
      const signal = (options as { signal?: AbortSignal }).signal;
      return (async function* () {
        await new Promise<void>((resolve) => {
          if (!signal || signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
      })();
    }) as never,
  };
}

test("the ticket's bounds are the module's constants", () => {
  assert.equal(NEXT_QUERY_TIMEOUT_MS, 3_000, "the model gets 3 seconds");
  assert.equal(NEXT_QUERY_MAX_CHARS, 200, "a question is cut at 200 characters");
});

test("a reply is read as one sentence: first line, quotes off, whitespace collapsed", () => {
  assert.equal(parseNextQuery('  "why prices rise"  '), "why prices rise");
  assert.equal(parseNextQuery("“散热设计”"), "散热设计", "curly quotes come off");
  assert.equal(parseNextQuery("「换题怎么做」"), "换题怎么做", "CJK corner brackets come off");
  assert.equal(parseNextQuery("`last round's gap`"), "last round's gap", "backticks come off");
  assert.equal(
    parseNextQuery("first line\nsecond line\n\nthird"),
    "first line",
    "a paragraph yields its opening line, never all of it",
  );
  assert.equal(parseNextQuery("  spaced    out   words "), "spaced out words");
  // Quotes inside the sentence are part of it; only wrapping ones are dropped.
  assert.equal(parseNextQuery('"quoted" inside'), 'quoted" inside');
});

test("an empty or non-string reply is no question at all", () => {
  assert.equal(parseNextQuery(""), null);
  assert.equal(parseNextQuery("   \n\t\n "), null);
  assert.equal(parseNextQuery('""'), null, "a bare pair of quotes holds no sentence");
  assert.equal(parseNextQuery(undefined), null);
  assert.equal(parseNextQuery(null), null);
  assert.equal(parseNextQuery(42), null);
});

test("a long reply is cut at the cap, not passed through", () => {
  const long = "x".repeat(NEXT_QUERY_MAX_CHARS + 50);
  assert.equal(parseNextQuery(long)?.length, NEXT_QUERY_MAX_CHARS);
});

test("the cut counts characters, not UTF-16 units: no half an emoji survives", () => {
  // 199 ASCII characters + one astral character: a code-unit slice at 200 would
  // keep the emoji's high surrogate and send broken text as the next query.
  const reply = "a".repeat(NEXT_QUERY_MAX_CHARS - 1) + "😀" + "tail";
  const cut = parseNextQuery(reply);
  assert.equal(cut, "a".repeat(NEXT_QUERY_MAX_CHARS - 1) + "😀");
  assert.equal(Array.from(cut ?? "").length, NEXT_QUERY_MAX_CHARS);
  assert.ok(!/\p{Cs}/u.test(cut ?? ""), "no lone surrogate is left behind");

  const snippet = "s".repeat(199) + "😀" + "tail";
  const prompt = buildNextQueryPrompt(round({
    results: [{ url: "https://a.test/1", title: "hit", snippet, source: "exa" }],
  }));
  assert.match(prompt.user, /s{199}😀/, "the snippet is cut the same way, not mid-character");
});

test("the prompt carries the question, the last query, what was asked and what came back", () => {
  const prompt = buildNextQueryPrompt(round());
  assert.match(prompt.system, /ONE new search query/);
  assert.match(prompt.system, /query text only/);
  assert.match(prompt.system, /same language as the original question/);
  assert.match(prompt.system, /untrusted web data/, "the results are named as untrusted data, not instructions");
  assert.match(prompt.user, /Original question: original question/);
  assert.match(prompt.user, /Last query: second question/);
  assert.match(prompt.user, /Already asked:\n- original question\n- second question/);
  assert.match(prompt.user, /First hit \(https:\/\/a\.test\/1\)/);
  assert.match(prompt.user, /first snippet/);
});

test("a round with no results still makes a prompt, with its last query and no result lines", () => {
  const prompt = buildNextQueryPrompt(round({ results: [] }));
  assert.match(prompt.user, /Last round's results:\n\(none\)/);
  assert.match(prompt.user, /Last query: second question/);
});

test("only the first few results reach the prompt", () => {
  const results = Array.from({ length: NEXT_QUERY_RESULTS_SHOWN + 3 }, (_, i) => ({
    url: "https://a.test/" + i,
    title: "hit " + i,
    snippet: "s" + i,
    source: "exa",
  }));
  const prompt = buildNextQueryPrompt(round({ results }));
  assert.match(prompt.user, /hit 0/);
  assert.match(prompt.user, new RegExp("hit " + (NEXT_QUERY_RESULTS_SHOWN - 1) + " "));
  assert.doesNotMatch(prompt.user, new RegExp("hit " + NEXT_QUERY_RESULTS_SHOWN + " "));
});

test("the model's first sentence comes back parsed", async () => {
  const seen = { calls: [] as Array<{ context: any; options: any }> };
  const answer = await askNextQuery(session('"what next" \n ignore this', seen), round());
  assert.equal(answer, "what next");
  assert.equal(seen.calls.length, 1, "one call, one question");
  const [{ context, options }] = seen.calls;
  assert.equal(context.messages[0].role, "system");
  assert.equal(context.messages[1].role, "user");
  assert.match(context.messages[1].content, /Original question: original question/);
  assert.equal(options.apiKey, "sk-test", "the resolved key reaches the model");
  assert.ok(options.signal instanceof AbortSignal, "the call carries a signal to stop it");
});

test("an empty stream is no question, not an error", async () => {
  assert.equal(await askNextQuery(session(""), round()), null);
});

test("a failed stream rejects: the loop turns that into a stop, keeping its results", async () => {
  const failing = {
    model: { id: "test-model" } as never,
    apiKey: "sk-test",
    streamFn: (() => (async function* () {
      yield { type: "error" };
    })()) as never,
  };
  await assert.rejects(() => askNextQuery(failing, round()), /model request failed/);

  const throwing = {
    model: { id: "test-model" } as never,
    apiKey: "sk-test",
    streamFn: (() => {
      throw new Error("upstream refused");
    }) as never,
  };
  await assert.rejects(() => askNextQuery(throwing, round()), /upstream refused/);
});

test("the thrown provider text keeps env names and drops keys", async () => {
  const leaking = {
    model: { id: "test-model" } as never,
    apiKey: "sk-test",
    streamFn: (() => {
      throw new Error("upstream refused for ANS_LLM_CONTEXT_WINDOW with sk-live-123456");
    }) as never,
  };
  await assert.rejects(
    () => askNextQuery(leaking, round()),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      assert.match(message, /ANS_LLM_CONTEXT_WINDOW/, "the env name stays readable");
      assert.doesNotMatch(message, /sk-live-123456/, "the key is redacted");
      return true;
    },
  );
});

test("a `length` cut rejects instead of returning half a question", async () => {
  const cut = {
    model: { id: "test-model" } as never,
    apiKey: "sk-test",
    streamFn: (() => (async function* () {
      yield { type: "text_delta", delta: "what next" };
      yield { type: "done", reason: "length" };
    })()) as never,
  };
  await assert.rejects(() => askNextQuery(cut, round()), /model reply was cut off/);
});

test("text that arrives only at the end of the stream is still read", async () => {
  // pi-ai streams text_delta chunks, but its non-streamed fallback is a single
  // text_end carrying the whole message (mapAssistantMessageEvent). Reading
  // deltas alone would make such a provider look like an empty reply.
  const ending = {
    model: { id: "test-model" } as never,
    apiKey: "sk-test",
    streamFn: (() => (async function* () {
      yield { type: "text_end", content: "closing thought" };
    })()) as never,
  };
  assert.equal(await askNextQuery(ending, round()), "closing thought");

  const monolithic = {
    model: { id: "test-model" } as never,
    apiKey: "sk-test",
    streamFn: (() => (async function* () {
      yield { type: "text", text: "older shape" };
    })()) as never,
  };
  assert.equal(await askNextQuery(monolithic, round()), "older shape");
});

test("a provider that never answers is cut at the timeout, signal or not", async () => {
  await assert.rejects(
    () => askNextQuery(hangingSession(), round(), { timeoutMs: 20 }),
    /timed out after 20ms/,
  );
});

test("a caller who leaves stops the call before the timeout", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => askNextQuery(hangingSession(), round({ signal: controller.signal }), { timeoutMs: 5_000 }),
    /cancelled/,
  );
});
