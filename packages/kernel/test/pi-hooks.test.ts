// #913: the three post-construction hooks are one. These tests drive the real
// AgentSession through PiAgentRuntime.run() for three of the four behaviours
// the collapse must keep:
//
//   1. a sufficiency reround reaches the NEXT request and done.sources, and the
//      session record keeps the original tool result;
//   2. a completed turn really runs pipeline.consolidate;
//   3. a cancel during a tool call stops the loop before a second request.
//
// The fourth — PI's own finishTurn still runs, so `turn_end` is not swallowed —
// is locked on a bare AgentSession: `turn_end` is a PI extension event, and the
// runtime does not hand its extension factory to a test.
//
// The install checks (frozen / renamed / not-a-function) and the "target tool
// result is gone" half of the request rewrite are locked here too.
//
// Run: pnpm --filter @anysearch-cli/kernel run test

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { applyToolResultEnrichment, attachPiAgentFinishTurn, piSessionKey } from "../src/pi-runtime";
import { findPiSessionRecord } from "../src/pi-session";
import type { RetrieverPort } from "../src/ports";
import {
  createContractHarness,
  contractReply,
  contractStream,
  drainEvents,
  expectSame,
  sequenceStream,
  transcriptText,
} from "./helpers/pi-contract";
import { makeDomain, makeRuntime, makeStore } from "./helpers/runtime";

const OUTER_URL = "https://outer-913.example/a";
const REROUND_URL = "https://reround-913.example/b";

const model: any = {
  id: "probe-model", name: "probe-model", api: "openai-completions", provider: "probe",
  contextWindow: 200000, maxTokens: 4096, reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function assistantMessage(content: any[], stopReason: "stop" | "toolUse" | "length", totalTokens = 300) {
  const base = contractReply("", { stopReason });
  return {
    ...base,
    content,
    provider: "probe",
    model: "probe-model",
    usage: { ...base.usage, input: Math.max(0, totalTokens - 10), output: 10, totalTokens },
  };
}

interface ProviderCall { kind: "main" | "gap" | "summary" | "adjudication"; context: any }

/** Classify a scripted call by the prompt the caller sent, then reply. */
function scriptedProvider(reply: (call: ProviderCall, mainIndex: number) => any) {
  const calls: ProviderCall[] = [];
  let mainIndex = 0;
  const fn = (_model: any, context: any) => {
    // The memory pipeline and PI's summarizer pass `systemPrompt`; the gate
    // passes a system message. Read both, or a side call looks like a chat turn.
    const system = [
      typeof context?.systemPrompt === "string" ? context.systemPrompt : "",
      ...(context?.messages ?? [])
        .filter((message: any) => message?.role === "system")
        .map((message: any) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""))),
    ].join("\n");
    const kind: ProviderCall["kind"] = system.includes("search sufficiency evaluator")
      ? "gap"
      : system.includes("memory adjudicator")
        ? "adjudication"
        : system.includes("context summarization assistant")
          ? "summary"
          : "main";
    const call: ProviderCall = { kind, context };
    calls.push(call);
    return contractStream(reply(call, kind === "main" ? mainIndex++ : 0));
  };
  return { fn, calls, main: () => calls.filter((call) => call.kind === "main") };
}

/** One tool result whose text is a fused envelope the sufficiency gate reads. */
function envelopeText(): string {
  return JSON.stringify({
    query: "original question",
    mode: "fast",
    results: [{ url: OUTER_URL, title: "Outer", snippet: "outer snippet", source: "tavily" }],
    metadata: { sufficiency: { verdict: "insufficient" } },
  });
}

function probeSearchTool(text: string, onRun?: () => void): AgentTool {
  return {
    name: "probe_search",
    label: "probe_search",
    description: "PI contract probe: returns one fused envelope",
    parameters: Type.Object({ query: Type.String() }),
    execute: async () => {
      onRun?.();
      return { content: [{ type: "text", text }], details: {} };
    },
  } as unknown as AgentTool;
}

function reroundRetriever(searches: string[]): RetrieverPort {
  return {
    async search(query: any) {
      searches.push(String(query.query));
      return {
        query: String(query.query), mode: "fast",
        results: [{ url: REROUND_URL, title: "Reround", snippet: "new fact", source: "tavily" }],
        answers: [],
        metadata: { providersQueried: ["tavily"], providersFailed: [], providersCancelled: [], elapsedMs: 1, outcome: "answer" },
      } as any;
    },
  };
}

const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("the hook helpers stay out of the package API", async () => {
  const api = await import("../src/index");
  expectSame("attachPiAgentFinishTurn is not re-exported", "attachPiAgentFinishTurn" in api, false);
  expectSame("applyToolResultEnrichment is not re-exported", "applyToolResultEnrichment" in api, false);
});

test("the package re-exports every pi-runtime value except the test seams", async () => {
  const [runtime, api] = await Promise.all([
    import("../src/pi-runtime"),
    import("../src/index"),
  ]);
  const helpers = ["attachPiAgentFinishTurn", "applyToolResultEnrichment"];
  const missing = Object.keys(runtime).filter((name) => !helpers.includes(name) && !(name in api));
  expectSame("every value export stays reachable from the package entry", missing, []);
});

test("a malformed turn fails loudly, after PI's own hook ran", async () => {
  let originalCalls = 0;
  const agent = { finishTurn: () => { originalCalls++; } } as any;
  const finishTurnCalls = attachPiAgentFinishTurn(agent, (next) => next);

  await assert.rejects(() => agent.finishTurn({}, undefined), /turn shape \(context\.messages\)/);
  expectSame("PI's own hook ran before the throw", originalCalls, 1);
  await assert.rejects(
    () => agent.finishTurn({ context: { messages: [] } }, undefined),
    /turn shape \(toolResults\)/,
  );
  expectSame("the wrapper counted both turns", finishTurnCalls(), 2);

  // A PI hook that chokes on the same shape must not replace the named failure.
  const chokes = { finishTurn: () => { throw new TypeError("PI cannot read this turn"); } } as any;
  attachPiAgentFinishTurn(chokes, (next) => next);
  await assert.rejects(
    () => chokes.finishTurn({}, undefined),
    /turn shape \(context\.messages\)/,
  );
});

test("install checks reject a frozen, renamed or empty finishTurn", async () => {
  const frozen = await createContractHarness({ stream: sequenceStream(contractReply("ok")) });
  try {
    Object.freeze(frozen.session.agent);
    assert.throws(
      () => attachPiAgentFinishTurn(frozen.session.agent, (next) => next),
      /agent\.finishTurn is not writable/,
    );
  } finally {
    frozen.cleanup();
  }

  const renamed = await createContractHarness({ stream: sequenceStream(contractReply("ok")) });
  try {
    delete (renamed.session.agent as { finishTurn?: unknown }).finishTurn;
    assert.throws(
      () => attachPiAgentFinishTurn(renamed.session.agent, (next) => next),
      /agent\.finishTurn is gone/,
    );
  } finally {
    renamed.cleanup();
  }

  const empty = await createContractHarness({ stream: sequenceStream(contractReply("ok")) });
  try {
    (empty.session.agent as { finishTurn?: unknown }).finishTurn = undefined;
    assert.throws(
      () => attachPiAgentFinishTurn(empty.session.agent, (next) => next),
      /agent\.finishTurn is not a function/,
    );
  } finally {
    empty.cleanup();
  }
});

test("the wrapper still runs PI's own finishTurn, so turn_end is not swallowed", async () => {
  let turnEnds = 0;
  const extension: ExtensionFactory = (pi) => {
    pi.on("turn_end", () => { turnEnds++; });
  };
  const harness = await createContractHarness({
    extension,
    stream: sequenceStream(contractReply("answer")),
  });
  try {
    // Same shape as the runtime's wrapper: run our work, then PI's own hook.
    const finishTurnCalls = attachPiAgentFinishTurn(harness.session.agent, (next) => async (turn, signal) => {
      const decision = await next(turn, signal);
      if (decision === undefined) return undefined;
      return decision;
    });

    await harness.session.prompt("record exactly one turn", { expandPromptTemplates: false });

    expectSame("the wrapper ran once", finishTurnCalls(), 1);
    expectSame("PI's turn_end boundary still fired", turnEnds, 1);
  } finally {
    harness.cleanup();
  }
});

test("the request rewrite patches only the live target tool result", () => {
  const target = { role: "toolResult", toolCallId: "call-live", content: [{ type: "text", text: "ORIGINAL" }] };
  const other = { role: "toolResult", toolCallId: "call-other", content: [{ type: "text", text: "OTHER" }] };
  const sources: string[] = [];

  const patched = applyToolResultEnrichment(
    [target, other] as any,
    { toolCallId: "call-live", text: "REWRITTEN", urls: [REROUND_URL] },
    (url) => sources.push(url),
  );

  assert.ok(patched, "the live target is rewritten");
  expectSame("the target text is the rewritten envelope", (patched![0] as any).content[0].text, "REWRITTEN");
  expectSame("the other tool result is untouched", (patched![1] as any).content[0].text, "OTHER");
  expectSame("the target is a copy, not the original object", patched![0] === (target as any), false);
  expectSame("the new source is recorded", sources, [REROUND_URL]);
});

test("a tool result compaction dropped is not rewritten and adds no source", () => {
  const sources: string[] = [];
  const messages = [
    { role: "user", content: [{ type: "text", text: "question" }] },
    { role: "assistant", content: [{ type: "text", text: "answer" }] },
  ];

  const patched = applyToolResultEnrichment(
    messages as any,
    { toolCallId: "call-compacted-away", text: "REWRITTEN", urls: [REROUND_URL] },
    (url) => sources.push(url),
  );

  expectSame("a compacted-away target leaves the request alone", patched, undefined);
  expectSame("its sources never reach done.sources", sources, []);
});

test("a sufficiency reround reaches the next request and done.sources", async () => {
  const { store, dir, close } = makeStore();
  const searches: string[] = [];
  const provider = scriptedProvider((call, mainIndex) => {
    if (call.kind === "gap") {
      return assistantMessage([{ type: "text", text: "gap query for the missing fact" }], "stop", 50);
    }
    if (call.kind === "adjudication") {
      // "reuse" keeps the pipeline on the no-summary path, so this test's call
      // list stays deterministic.
      return assistantMessage([{ type: "text", text: "reuse" }], "stop", 20);
    }
    return mainIndex === 0
      ? assistantMessage([{ type: "toolCall", id: "call-913", name: "probe_search", arguments: { query: "q" } }], "toolUse", 300)
      : assistantMessage([{ type: "text", text: "FINAL-ANSWER-913" }], "stop", 100);
  });
  try {
    const session = await store.createSession("chat");
    const piSessionDir = join(dir, "pi-sessions");
    const runtime = makeRuntime({
      domain: {
        config: makeDomain({
          hooks: { toolWhitelist: ["search", "probe_search"] },
          compaction: { sufficiencyMaxRerounds: 1 },
        }),
      },
      model: { model, stream: provider.fn as any },
      retrieval: { retriever: reroundRetriever(searches), tools: [probeSearchTool(envelopeText())] },
      session: { kind: "full", sessionId: session.id, store, piSessionDir },
      run: { includeAnswer: true },
    });

    const events = await drainEvents(runtime.run("question 913"));

    const done = events.find((event) => event.type === "done");
    assert.ok(done, "the run completed");
    assert.ok(Array.isArray(done.sources) && done.sources.includes(REROUND_URL),
      "done.sources carries the reround url (got " + JSON.stringify(done.sources) + ")");
    assert.ok(searches.length >= 1, "the gate really searched for the gap");

    const main = provider.main();
    assert.equal(main.length, 2, "exactly two main provider requests; calls: " +
      JSON.stringify(provider.calls.map((call) => ({
        kind: call.kind,
        text: transcriptText(call.context).slice(0, 160),
      }))));
    assert.ok(!transcriptText(main[0]!.context).includes(REROUND_URL),
      "the first request does not carry the reround yet");
    const second = transcriptText(main[1]!.context);
    assert.ok(second.includes(REROUND_URL), "the reround reached the second request");
    assert.ok(second.includes(OUTER_URL), "the rewritten envelope kept the outer result");

    const recordPath = findPiSessionRecord(piSessionDir, piSessionKey(session.id));
    assert.ok(recordPath, "the PI session record exists");
    const record = readFileSync(recordPath, "utf8");
    assert.ok(record.includes("outer snippet"), "the record kept the original tool result");
    assert.ok(!record.includes(REROUND_URL), "the request-only rewrite never reached the record");
  } finally {
    close();
  }
});

test("a completed turn really runs pipeline.consolidate", async () => {
  const { store, close } = makeStore();
  const provider = scriptedProvider(() => assistantMessage([{ type: "text", text: "ANSWER-913" }], "stop", 5000));
  try {
    const session = await store.createSession("chat");
    const runtime = makeRuntime({
      domain: { config: makeDomain({ compaction: { lowWatermark: 1000 } }) },
      model: { model, stream: provider.fn as any },
      session: { kind: "memory", sessionId: session.id, store },
    });

    const events = await drainEvents(runtime.run("question 913"));
    assert.ok(events.some((event) => event.type === "done"), "the run completed");

    const anchors = await store.getAnchors(session.id);
    assert.ok(anchors.some((anchor) => anchor.anchorType === "consolidation_state"),
      "finishTurn ran pipeline.consolidate (anchors: " + JSON.stringify(anchors.map((a) => a.anchorType)) + ")");
  } finally {
    close();
  }
});

test("a cancel during a tool call stops the loop before a second request", async () => {
  const { store, close } = makeStore();
  const caller = new AbortController();
  const provider = scriptedProvider((_call, mainIndex) => mainIndex === 0
    ? assistantMessage([{ type: "toolCall", id: "call-cancel-913", name: "probe_search", arguments: { query: "q" } }], "toolUse", 300)
    : assistantMessage([{ type: "text", text: "SHOULD-NOT-BE-SENT" }], "stop", 100));
  try {
    const session = await store.createSession("chat");
    const runtime = makeRuntime({
      domain: { config: makeDomain({ hooks: { toolWhitelist: ["search", "probe_search"] } }) },
      model: { model, stream: provider.fn as any },
      retrieval: {
        retriever: reroundRetriever([]),
        tools: [probeSearchTool(envelopeText(), () => caller.abort("client cancelled"))],
      },
      session: { kind: "memory", sessionId: session.id, store },
      run: { signal: caller.signal },
    });

    const events = await drainEvents(runtime.run("question 913"));
    assert.ok(!events.some((event) => event.type === "done"),
      "a cancelled run does not report done");

    // The run's generator returns as soon as the caller signal aborts; PI's
    // turn loop finishes a moment later. Give the loop that moment, then the
    // assertion is about the loop, not about scheduling.
    await settle(200);
    assert.equal(provider.main().length, 1,
      "the aborted turn did not buy a second provider request");
  } finally {
    close();
  }
});
