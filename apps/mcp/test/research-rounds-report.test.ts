// #835 characterization: research_web's `rounds` used to be a number. The
// `frozenHalves` literals below were captured from the handler at 0f91bb4ec
// with the scenarios in this file; they are fixtures, not a second
// implementation. Each test removes `rounds` from the new output and compares
// the remaining bytes with the frozen half, then asserts the new `rounds`.
import assert from "node:assert/strict";
import test from "node:test";
import { registerResearchWeb } from "../src/tools/research-web.tool.js";
import type { McpServer } from "@modelcontextprotocol/server";
import type { CompositionResult, Query } from "@anysearch-cli/kernel";
import type { FusedEnvelope, RoundReport } from "@anysearch-cli/retriever";
import type { SessionStore } from "@anysearch-cli/store";

interface ToolResult {
  isError?: boolean;
  content?: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
}
type Handler = (args: unknown) => Promise<ToolResult>;

const fakeSpan = {
  traceId: "t",
  spanId: "s",
  addEvent: () => {},
  setAttributes: () => {},
  startSpan: async (_o: unknown, cb: (span: typeof fakeSpan) => unknown) => cb(fakeSpan),
  finish: () => {},
};

/** A fresh engine per run, so the two tests do not share a call counter. */
function makeEngine(rounds: FusedEnvelope[]): CompositionResult {
  let call = 0;
  return {
    retriever: {
      requestTimeoutMs: 9000,
      search: async (_q: Query) => rounds[Math.min(call++, rounds.length - 1)],
    },
    store: {
      createSession: async () => ({ id: "s", domain: "mcp", createdAt: "" }),
      append: async () => {},
      searchFts5: async () => [],
      searchMemory: async () => [],
      saveResults: async () => {},
      saveAnchor: async () => {},
      getAnchors: async () => [],
    } as unknown as SessionStore,
    observation: { recordOperation: async (_o: unknown, cb: (span: typeof fakeSpan) => unknown) => cb(fakeSpan) },
    requestTimeoutMs: 9000,
    providerBuildErrors: {},
  } as unknown as CompositionResult;
}

function capture(eng: CompositionResult): Handler {
  let handler: Handler | undefined;
  const server = {
    registerTool: (name: string, _def: unknown, h: Handler) => {
      if (name === "research_web") handler = h;
    },
  };
  registerResearchWeb(server as unknown as McpServer, eng);
  assert.ok(handler, "research_web handler registered");
  return handler;
}

function envelope(spec: {
  results: Array<{ url: string; title: string; snippet: string; source: string }>;
  queried?: string[];
  failed?: string[];
  cancelled?: string[];
  elapsed?: Record<string, number>;
  outcome?: FusedEnvelope["metadata"]["outcome"];
  omitArms?: boolean;
}): FusedEnvelope {
  const metadata: Partial<FusedEnvelope["metadata"]> = {
    elapsedMs: 7,
    outcome: spec.outcome ?? "answer",
    ...(spec.elapsed ? { providerElapsedMs: spec.elapsed } : {}),
    ...(spec.failed ? { providerErrorClasses: { exa: "transient" } } : {}),
    ...(spec.failed ? { providerErrorRetryAfterSeconds: { exa: 30 } } : {}),
  };
  if (!spec.omitArms) {
    metadata.providersQueried = spec.queried ?? ["exa"];
    metadata.providersFailed = spec.failed ?? [];
    metadata.providersCancelled = spec.cancelled ?? [];
  }
  return {
    results: spec.results,
    answers: [],
    // `omitArms` exists to build the broken envelope the tool must refuse,
    // which the full type forbids; only the arm lists may be missing.
    metadata: metadata as FusedEnvelope["metadata"],
  };
}

const RESULT_A = { url: "https://a.example/1", title: "A1", snippet: "s1", source: "tavily" };
const RESULT_B = { url: "https://b.example/2", title: "B2", snippet: "s2", source: "tavily" };
const RESULT_C = { url: "https://c.example/3", title: "C3", snippet: "s3", source: "exa" };
const RESULT_D = { url: "https://d.example/4", title: "D4", snippet: "s4", source: "exa" };

const FAILURE_HINT = "the upstream had a temporary problem — retry in a moment";

/** Captured from the handler at 0f91bb4ec for the two scenarios below. */
function frozenHalves(kind: "multi-round" | "unreadable"): { text: Record<string, unknown>; structured: Record<string, unknown> } {
  if (kind === "multi-round") {
    return {
      text: {
        question: "q",
        depth: "standard",
        rounds: 2,
        totalResults: 2,
        results: [RESULT_A, RESULT_B],
        citations: [
          { title: "A1", url: RESULT_A.url, source: "tavily" },
          { title: "B2", url: RESULT_B.url, source: "tavily" },
        ],
        attribution: null,
        abstain: null,
        outcome: "answer",
        providersQueried: ["tavily"],
        providersCancelled: ["exa"],
        partial: true,
        deadlineMs: 9000,
        providerElapsedMs: { tavily: 12 },
        credentialSources: null,
        vertical: null,
        providersFailed: ["exa"],
        providerErrorClasses: { exa: "transient" },
        providerErrorHints: { exa: FAILURE_HINT },
        providerBuildErrors: {},
      },
      structured: {
        outcome: "answer",
        providersFailed: ["exa"],
        providerErrorClasses: { exa: "transient" },
        providerErrorHints: { exa: FAILURE_HINT },
        providerBuildErrors: {},
        providersQueried: ["tavily"],
        providersCancelled: ["exa"],
        partial: true,
        deadlineMs: 9000,
        providerElapsedMs: { tavily: 12 },
        credentialSources: null,
      },
    };
  }
  return {
    text: {
      question: "q",
      depth: "standard",
      rounds: 2,
      totalResults: 2,
      results: [RESULT_C, RESULT_D],
      citations: [
        { title: "C3", url: RESULT_C.url, source: "exa" },
        { title: "D4", url: RESULT_D.url, source: "exa" },
      ],
      attribution: null,
      abstain: null,
      outcome: "answer",
      providersQueried: ["exa"],
      providersCancelled: [],
      deadlineMs: 9000,
      providerElapsedMs: {},
      armStateUnknown: {
        round: 2,
        message: "retriever envelope metadata missing providersQueried, providersCancelled, providersFailed (research_web round 2)",
      },
      credentialSources: null,
      vertical: null,
    },
    structured: {
      outcome: "answer",
      providersQueried: ["exa"],
      providersCancelled: [],
      deadlineMs: 9000,
      providerElapsedMs: {},
      armStateUnknown: {
        round: 2,
        message: "retriever envelope metadata missing providersQueried, providersCancelled, providersFailed (research_web round 2)",
      },
      credentialSources: null,
    },
  };
}

/** The old halves without the fields this ticket adds; key order is part of the
 * bytes this ticket promises not to disturb. `roundsStarted` is derived from
 * `rounds`, so the acceptance exempts it with `rounds`. */
function withoutRoundFields(wire: Record<string, unknown>): string {
  const copy = { ...wire };
  delete copy.rounds;
  delete copy.roundsStarted;
  return JSON.stringify(copy, null, 2);
}

function parseRounds(wire: Record<string, unknown>): RoundReport[] {
  const rounds = wire.rounds;
  assert.ok(Array.isArray(rounds), "rounds is an array");
  return rounds as RoundReport[];
}

test("a multi-round call keeps both halves byte-identical except rounds", async () => {
  const rounds = [
    envelope({
      queried: ["exa", "tavily"],
      failed: ["exa"],
      elapsed: { tavily: 5 },
      results: [RESULT_A],
    }),
    envelope({
      queried: ["tavily"],
      cancelled: ["exa"],
      elapsed: { tavily: 12 },
      results: [RESULT_B],
    }),
  ];
  const result = await capture(makeEngine(rounds))({ question: "q", depth: "standard" });
  const frozen = frozenHalves("multi-round");

  const text = JSON.parse(String(result.content?.[0]?.text)) as Record<string, unknown>;
  assert.equal(withoutRoundFields(text), withoutRoundFields(frozen.text));
  assert.equal(withoutRoundFields(result.structuredContent ?? {}), withoutRoundFields(frozen.structured));

  const textRounds = parseRounds(text);
  const structuredRounds = parseRounds(result.structuredContent ?? {});
  assert.equal(text.roundsStarted, 2, "two rounds actually ran");
  assert.equal(result.structuredContent?.roundsStarted, 2);
  assert.equal(textRounds.length, 2, "one report per readable round");
  assert.deepEqual(textRounds, structuredRounds, "both halves carry the same reports");
  assert.deepEqual(textRounds.map((round) => round.round), [1, 2]);

  assert.deepEqual(textRounds[0].arms.queried, ["exa", "tavily"]);
  assert.deepEqual(textRounds[0].arms.answered, ["tavily"]);
  assert.deepEqual(textRounds[0].arms.failed, ["exa"]);
  assert.equal(textRounds[0].failures[0]?.provider, "exa");
  assert.equal(textRounds[0].failures[0]?.hint, FAILURE_HINT);
  assert.deepEqual(textRounds[0].timing, { elapsedMs: 7, providerElapsedMs: { tavily: 5 } });
  assert.equal(textRounds[0].outcome, "answer");
  assert.deepEqual(textRounds[1].arms.cancelled, ["exa"]);
  assert.deepEqual(textRounds[1].timing, { elapsedMs: 7, providerElapsedMs: { tavily: 12 } });
});

test("an unreadable round keeps the old absence rules and adds no fake report", async () => {
  const rounds = [
    envelope({ queried: ["exa"], results: [RESULT_C] }),
    envelope({ omitArms: true, results: [RESULT_D] }),
  ];
  const result = await capture(makeEngine(rounds))({ question: "q", depth: "standard" });
  const frozen = frozenHalves("unreadable");

  const text = JSON.parse(String(result.content?.[0]?.text)) as Record<string, unknown>;
  assert.equal(withoutRoundFields(text), withoutRoundFields(frozen.text));
  assert.equal(withoutRoundFields(result.structuredContent ?? {}), withoutRoundFields(frozen.structured));

  // The pre-change rule still holds: partial is absent, armStateUnknown names
  // the unreadable round.
  assert.equal("partial" in text, false);
  assert.equal("partial" in (result.structuredContent ?? {}), false);

  const textRounds = parseRounds(text);
  assert.equal(text.roundsStarted, 2, "the unreadable round still ran");
  assert.deepEqual(textRounds.map((round) => round.round), [1], "only the readable round gets a report");
  assert.deepEqual(textRounds, parseRounds(result.structuredContent ?? {}));
});
