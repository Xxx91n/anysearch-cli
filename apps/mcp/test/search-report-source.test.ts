// #828 characterization: search_web's two halves now come from one report
// value and one serializer. The `preRefactorHalves` function below is the
// frozen projection this ticket replaced; every test asserts the new output
// keeps every one of its keys and values and only adds fields on top.
import assert from "node:assert/strict";
import test from "node:test";
import { registerSearchWeb } from "../src/tools/search-web.tool.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { isInterrupted, outcomeOf, providerFailureMetadata } from "../src/tools/failure.js";
import {
  envelopeArmLists,
  envelopeGeneration,
  isPartialPool,
  reportedDeadlineMs,
  type CompositionResult,
  type Query,
} from "@anysearch-cli/kernel";
import type { FusedEnvelope, RoundReport, VerticalSpec } from "@anysearch-cli/retriever";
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

function makeEngine(envelope: FusedEnvelope): CompositionResult {
  return {
    retriever: { search: async (_q: Query) => envelope, requestTimeoutMs: 8000 },
    store: {
      createSession: async (d: string) => ({ id: "s", domain: d, createdAt: "" }),
      saveResults: async () => {},
    } as unknown as SessionStore,
    observation: { recordOperation: async (_o: unknown, cb: (span: typeof fakeSpan) => unknown) => cb(fakeSpan) },
    providerBuildErrors: {},
    requestTimeoutMs: 9000,
  } as unknown as CompositionResult;
}

function capture(eng: CompositionResult): Handler {
  let handler: Handler | undefined;
  const server = {
    registerTool: (name: string, _def: unknown, h: Handler) => {
      if (name === "search_web") handler = h;
    },
  };
  registerSearchWeb(server as unknown as McpServer, eng);
  assert.ok(handler, "search_web handler registered");
  return handler;
}

interface LegacyHalves {
  text: Record<string, unknown>;
  structured: Record<string, unknown>;
}

/** The pre-#828 projection, copied verbatim from the handler. It is a fixture,
 * not a second implementation: nothing in src imports it. */
function preRefactorHalves(
  envelope: FusedEnvelope,
  eng: CompositionResult,
  query: string,
  vertical: VerticalSpec | undefined,
): LegacyHalves {
  const { queried: queriedProviders, cancelled: cancelledProviders, failed: failedProviders } = envelopeArmLists(envelope.metadata, "search_web");
  const outcome = outcomeOf(envelope);
  const providerElapsedMs = envelope.metadata?.providerElapsedMs ?? {};
  const generation = envelopeGeneration(envelope, {
    credentialSources: eng.credentialSources,
    providerBuildErrors: eng.providerBuildErrors,
  });
  const providerFailures = providerFailureMetadata(failedProviders, generation.providerBuildErrors, envelope.metadata?.providerErrorClasses, envelope.metadata?.providerErrorRetryAfterSeconds);
  const credentialSources = generation.credentialSources;
  const partial = isPartialPool(cancelledProviders);
  const topResults = envelope.results.slice(0, 10);
  const deadlineMs = reportedDeadlineMs(eng);
  const text = {
    query,
    totalResults: envelope.results.length,
    showing: topResults.length,
    results: topResults,
    answers: envelope.answers ?? [],
    answersAvailable: envelope.metadata?.answersAvailable ?? false,
    providerAnswers: envelope.metadata?.providerAnswers ?? [],
    providersQueried: queriedProviders,
    providersCancelled: cancelledProviders,
    partial,
    deadlineMs,
    providerElapsedMs,
    credentialSources,
    attribution: envelope.attribution ?? null,
    abstain: envelope.metadata?.abstain ?? null,
    outcome,
    vertical: vertical ?? null,
    ...(envelope.metadata?.sufficiency ? { sufficiency: envelope.metadata.sufficiency } : {}),
    ...(providerFailures ?? {}),
  };
  const structured = {
    ...(isInterrupted(outcome, undefined) ? { interrupted: true } : {}),
    ...(envelope.metadata?.sufficiency ? { sufficiency: envelope.metadata.sufficiency } : {}),
    ...(envelope.attribution ? { attribution: envelope.attribution } : {}),
    ...(envelope.metadata?.abstain ? { abstain: envelope.metadata.abstain } : {}),
    outcome,
    ...(providerFailures ?? {}),
    providersQueried: queriedProviders,
    providersCancelled: cancelledProviders,
    partial,
    deadlineMs,
    providerElapsedMs,
    credentialSources,
  };
  return { text, structured };
}

/** Every old key must survive with the same value; new keys may be added. */
function assertOnlyAdds(oldValue: unknown, nextValue: unknown, path: string): void {
  if (Array.isArray(oldValue) || Array.isArray(nextValue)) {
    assert.deepEqual(nextValue, oldValue, path + " changed");
    return;
  }
  if (oldValue !== null && typeof oldValue === "object") {
    assert.ok(nextValue !== null && typeof nextValue === "object", path + " is no longer an object");
    const next = nextValue as Record<string, unknown>;
    for (const [key, value] of Object.entries(oldValue)) {
      assert.ok(key in next, path + key + " disappeared");
      assertOnlyAdds(value, next[key], path + key + ".");
    }
    return;
  }
  assert.deepEqual(nextValue, oldValue, path + " changed");
}

function withoutNullPlaceholders(wire: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...wire };
  for (const key of ["attribution", "abstain", "vertical"]) {
    if (copy[key] === null) delete copy[key];
  }
  return copy;
}

const attribution = {
  schema: "anysearch/attribution-report@1",
  generatedAt: "2026-12-02T00:00:00.000Z",
  claims: [],
  gaps: [],
  supportedCount: 0,
  uncertainCount: 0,
  unsupportedCount: 0,
  judgeEnhanced: false,
};
const sufficiency = {
  verdict: "correct",
  agreement: { jaccardAtK: 1, rboAtK: 1 },
  volume: { uniqueResults: 2, uniqueDomains: 2, successfulProviders: 1 },
  spread: { rrfVariance: 0.5 },
};
const generation = { status: "resolved", tavily: "env", exa: "none", anysearch: "none" } as const;

function normalEnvelope(): FusedEnvelope {
  return {
    results: [
      { url: "https://a.example/1", title: "A1", snippet: "s1", source: "tavily" },
      { url: "https://b.example/2", title: "B2", snippet: "s2", source: "exa", publishedAt: "2026-01-02", extra: { score: 1 }, entity: "e" },
    ],
    answers: ["answer one"],
    attribution: attribution as FusedEnvelope["attribution"],
    metadata: {
      providersQueried: ["tavily", "exa"],
      providersFailed: ["exa"],
      providersCancelled: [],
      providerElapsedMs: { tavily: 12 },
      providerErrorClasses: { exa: "transient" },
      providerErrorRetryAfterSeconds: { exa: 30 },
      elapsedMs: 42,
      sufficiency: sufficiency as FusedEnvelope["metadata"]["sufficiency"],
      providerAnswers: [{ provider: "tavily", text: "pa", verified: false }],
      answersAvailable: true,
      credentialSources: generation,
      providerBuildErrors: {},
      outcome: "answer",
    },
  };
}

function abstainEnvelope(): FusedEnvelope {
  return {
    results: [],
    answers: [],
    metadata: {
      providersQueried: ["tavily"],
      providersFailed: [],
      providersCancelled: [],
      providerElapsedMs: {},
      elapsedMs: 9,
      answersAvailable: false,
      credentialSources: null,
      providerBuildErrors: {},
      outcome: "abstain",
      abstain: { abstain: true, reason: "domain_filter_empty", preFiltered: 0, postFiltered: 0, gate: "pre" },
    },
  };
}

function cancelledEnvelope(): FusedEnvelope {
  return {
    results: [],
    answers: [],
    metadata: {
      providersQueried: ["tavily"],
      providersFailed: [],
      providersCancelled: ["tavily"],
      providerElapsedMs: {},
      elapsedMs: 3,
      answersAvailable: false,
      credentialSources: null,
      providerBuildErrors: {},
      outcome: "cancelled",
    },
  };
}

async function run(envelope: FusedEnvelope, args: Record<string, unknown>): Promise<{ result: ToolResult; legacy: LegacyHalves }> {
  const eng = makeEngine(envelope);
  const result = await capture(eng)(args);
  const vertical = args.verticalDomain
    ? { domain: String(args.verticalDomain), subDomain: String(args.verticalSubDomain) }
    : undefined;
  return { result, legacy: preRefactorHalves(envelope, eng, String(args.query), vertical) };
}

test("a successful search keeps every old key and adds results/answers/counts to structuredContent", async () => {
  const { result, legacy } = await run(normalEnvelope(), { query: "q", verticalDomain: "example.com", verticalSubDomain: "news" });
  const text = JSON.parse(String(result.content?.[0]?.text)) as Record<string, unknown>;
  assertOnlyAdds(legacy.text, text, "text.");
  assertOnlyAdds(legacy.structured, result.structuredContent, "structured.");

  assert.equal(text.results instanceof Array, true);
  assert.deepEqual(result.structuredContent?.results, text.results);
  assert.equal(result.structuredContent?.totalResults, 2);
  assert.equal(result.structuredContent?.showing, 2);
  assert.deepEqual(result.structuredContent?.answers, ["answer one"]);
  assert.equal(result.structuredContent?.answersAvailable, true);
  assert.deepEqual(result.structuredContent?.providerAnswers, text.providerAnswers);
  assert.deepEqual(result.structuredContent?.vertical, { domain: "example.com", subDomain: "news" });
  assert.equal(result.structuredContent?.query, "q");
});

test("the text half is the structured half plus the declared null placeholders", async () => {
  for (const envelope of [normalEnvelope(), abstainEnvelope(), cancelledEnvelope()]) {
    const { result } = await run(envelope, { query: "q" });
    const text = JSON.parse(String(result.content?.[0]?.text)) as Record<string, unknown>;
    assert.deepEqual(withoutNullPlaceholders(text), result.structuredContent);
  }
});

test("an abstain keeps the text half's null placeholder and the structured marker", async () => {
  const { result, legacy } = await run(abstainEnvelope(), { query: "q" });
  const text = JSON.parse(String(result.content?.[0]?.text)) as Record<string, unknown>;
  assertOnlyAdds(legacy.text, text, "text.");
  assert.equal(text.abstain === null, false);
  assert.deepEqual(result.structuredContent?.abstain, text.abstain);
});

test("a cancelled search says interrupted in both halves; the text key is the only addition", async () => {
  const { result, legacy } = await run(cancelledEnvelope(), { query: "q" });
  const text = JSON.parse(String(result.content?.[0]?.text)) as Record<string, unknown>;
  assertOnlyAdds(legacy.text, text, "text.");
  assert.equal(text.interrupted, true);
  assert.equal(result.structuredContent?.interrupted, true);
  assert.equal(text.partial, true);
  assert.equal(result.structuredContent?.partial, true);
});

test("both halves carry the same one-round report", async () => {
  const { result } = await run(normalEnvelope(), { query: "q" });
  const text = JSON.parse(String(result.content?.[0]?.text)) as { rounds: RoundReport[] };
  assert.equal(Array.isArray(text.rounds), true);
  assert.equal(text.rounds.length, 1);
  assert.deepEqual(result.structuredContent?.rounds, text.rounds);

  const round = text.rounds[0];
  assert.equal(round.round, 1);
  assert.equal(round.query, "q", "the round names the query search_web sent");
  assert.deepEqual(round.arms.queried, ["tavily", "exa"]);
  assert.deepEqual(round.arms.answered, ["tavily"]);
  assert.deepEqual(round.arms.failed, ["exa"]);
  assert.deepEqual(round.arms.cancelled, []);
  assert.equal(round.failures[0]?.provider, "exa");
  assert.deepEqual(round.timing, { elapsedMs: 42, providerElapsedMs: { tavily: 12 } });
  assert.equal(round.outcome, "answer");
  assert.equal(round.sufficiency?.verdict, "correct");
  assert.equal(round.attribution?.schema, "anysearch/attribution-report@1");
});
