// #972: the post-turn body without a PI session.
//
// The installer, its install guards and the `context` consumer stay in
// pi-runtime; this file drives the extracted body with a fake gate, a fake
// pipeline and plain message objects. The contract: an aborted turn ends
// before memory, a gate rewrites the next request's tool result, and a memory
// fault never ends the turn.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  recordTurnEvidence,
  type TurnEvidenceRequest,
  type TurnGateEnvelope,
  type TurnMessage,
} from "../src/turn-evidence";

function request(over: Partial<TurnEvidenceRequest> = {}): TurnEvidenceRequest {
  const controller = new AbortController();
  return {
    messages: [{ role: "user", content: "question" }],
    toolResults: [],
    runSignal: controller.signal,
    lastUsageTokens: 0,
    includeAnswer: false,
    ...over,
  };
}

const rewrittenMessages: TurnMessage[] = [
  { role: "user", content: "question" },
  { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "old envelope" }] },
];

function rewrittenEnvelope(): TurnGateEnvelope {
  return {
    enrichedEnvelope: {
      results: [
        { url: "https://plain.example/a" },
        { url: "https://retrieved.example/b", extra: { sourceUrl: "https://shown.example/c" } },
      ],
    },
    hasRetrievalEvidence: true,
    targetMessageIndex: 1,
  };
}

function gateReturning(env: TurnGateEnvelope, onApply?: (messages: TurnMessage[]) => void) {
  return {
    evaluate: async () => env,
    applyTo: (messages: TurnMessage[]) => {
      onApply?.(messages);
      return messages.map((message, index) => index === env.targetMessageIndex
        ? { ...message, content: [{ type: "text", text: "rewritten" }] }
        : message);
    },
  };
}

test("an aborted turn ends before the memory path", async () => {
  let touched = 0;
  const result = await recordTurnEvidence(
    request({ signal: AbortSignal.abort(), messages: rewrittenMessages }),
    {
      gate: {
        evaluate: async () => { touched++; return rewrittenEnvelope(); },
        applyTo: (messages) => messages,
      },
      pipeline: { consolidate: async () => { touched++; } },
    },
  );
  assert.deepEqual(result, { kind: "end" });
  assert.equal(touched, 0, "neither the gate nor the pipeline runs after a stop");
});

test("without a gate the plain transcript is consolidated with the search flag", async () => {
  const messages: TurnMessage[] = [{ role: "system", content: "rules" }, { role: "user", content: "q" }];
  const calls: Array<{ messages: TurnMessage[]; totalTokens: number; hasSearchTurn: boolean }> = [];
  const result = await recordTurnEvidence(
    request({ messages, toolResults: [{ toolName: "probe_search" }], lastUsageTokens: 500 }),
    {
      pipeline: {
        consolidate: async (given, totalTokens, hasSearchTurn) => {
          calls.push({ messages: given, totalTokens, hasSearchTurn });
        },
      },
    },
  );
  assert.deepEqual(result, { kind: "continue" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.messages, messages, "no rewrite means the same array is consolidated");
  assert.equal(calls[0]!.totalTokens, 500, "a provider anchor larger than the estimate wins");
  assert.equal(calls[0]!.hasSearchTurn, true);
});

test("a gate hit turns the rewritten tool result into the next request's pending rewrite", async () => {
  const messages = rewrittenMessages;
  const env = rewrittenEnvelope();
  const consolidated: Array<{ messages: TurnMessage[]; hasEvidence: boolean }> = [];
  const result = await recordTurnEvidence(
    request({ messages, toolResults: [{ toolName: "probe_search" }], includeAnswer: true }),
    {
      gate: gateReturning(env),
      pipeline: {
        consolidate: async (given, _tokens, hasEvidence) => {
          consolidated.push({ messages: given, hasEvidence });
        },
      },
    },
  );
  assert.equal(result.kind, "continue");
  assert.deepEqual(result.kind === "continue" ? result.pending : undefined, {
    toolCallId: "call-1",
    text: "rewritten",
    urls: ["https://plain.example/a", "https://shown.example/c"],
  });
  assert.equal(consolidated.length, 1);
  assert.notEqual(consolidated[0]!.messages, messages, "the pipeline sees the rewritten array");
  assert.equal(consolidated[0]!.hasEvidence, true);
});

test("without includeAnswer the rewrite still applies but reports no sources", async () => {
  const result = await recordTurnEvidence(
    request({ messages: rewrittenMessages, includeAnswer: false }),
    {
      gate: gateReturning(rewrittenEnvelope()),
      pipeline: { consolidate: async () => {} },
    },
  );
  assert.equal(result.kind, "continue");
  assert.deepEqual(result.kind === "continue" ? result.pending : undefined, {
    toolCallId: "call-1",
    text: "rewritten",
    urls: [],
  });
});

test("a gate that rewrites nothing leaves no pending change", async () => {
  const messages = rewrittenMessages;
  const result = await recordTurnEvidence(
    request({ messages, includeAnswer: true }),
    {
      gate: { evaluate: async () => rewrittenEnvelope(), applyTo: (given) => given },
      pipeline: { consolidate: async () => {} },
    },
  );
  assert.deepEqual(result, { kind: "continue" });
});

test("the gate's own fault is fail-open and skips consolidation", async () => {
  let consolidated = 0;
  const result = await recordTurnEvidence(
    request({ messages: rewrittenMessages }),
    {
      gate: {
        evaluate: async () => { throw new Error("gate broke"); },
        applyTo: (messages) => messages,
      },
      pipeline: { consolidate: async () => { consolidated++; } },
    },
  );
  assert.deepEqual(result, { kind: "continue" });
  assert.equal(consolidated, 0);
});

test("a consolidation fault is fail-open and keeps the pending rewrite", async () => {
  const result = await recordTurnEvidence(
    request({ messages: rewrittenMessages, includeAnswer: true }),
    {
      gate: gateReturning(rewrittenEnvelope()),
      pipeline: { consolidate: async () => { throw new Error("memory broke"); } },
    },
  );
  assert.equal(result.kind, "continue");
  assert.equal(result.kind === "continue" ? result.pending?.text : undefined, "rewritten");
});

test("a gate without a pipeline does not evaluate at all", async () => {
  let evaluated = 0;
  const result = await recordTurnEvidence(
    request({ messages: rewrittenMessages }),
    {
      gate: {
        evaluate: async () => { evaluated++; return rewrittenEnvelope(); },
        applyTo: (messages) => messages,
      },
    },
  );
  assert.deepEqual(result, { kind: "continue" });
  assert.equal(evaluated, 0);
});

test("the gate receives a signal that follows the run scope", async () => {
  const controller = new AbortController();
  let seen: AbortSignal | undefined;
  await recordTurnEvidence(
    request({ messages: rewrittenMessages, runSignal: controller.signal }),
    {
      gate: {
        evaluate: async (_messages, signal) => {
          seen = signal;
          return rewrittenEnvelope();
        },
        applyTo: (messages) => messages,
      },
      pipeline: { consolidate: async () => {} },
    },
  );
  assert.equal(seen?.aborted, false);
  controller.abort("run stopped");
  assert.equal(seen?.aborted, true, "#259: a stop during the turn reaches the gate");
});

test("the gate's signal also follows a live turn signal", async () => {
  const turn = new AbortController();
  const run = new AbortController();
  let seen: AbortSignal | undefined;
  await recordTurnEvidence(
    request({ messages: rewrittenMessages, signal: turn.signal, runSignal: run.signal }),
    {
      gate: {
        evaluate: async (_messages, signal) => {
          seen = signal;
          return rewrittenEnvelope();
        },
        applyTo: (messages) => messages,
      },
      pipeline: { consolidate: async () => {} },
    },
  );
  assert.equal(seen?.aborted, false);
  turn.abort("turn stopped");
  assert.equal(seen?.aborted, true, "a stop on PI's turn signal reaches the gate");
  assert.equal(run.signal.aborted, false, "the run scope itself did not abort");
});
