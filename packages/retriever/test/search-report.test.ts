// The serializers are the one seam every surface calls. These tests pin what
// they emit and the single difference the wire contract allows between the text
// half and structuredContent: the null placeholders declared in the serializer.
import assert from "node:assert/strict";
import test from "node:test";
import type { SearchReport } from "../src/search-report";
import { serializeCliSearchReport, serializeSearchReport } from "../src/search-report";

const generation = { status: "resolved", tavily: "env", exa: "none", anysearch: "none" } as const;

function report(over: Partial<SearchReport> = {}): SearchReport {
  return {
    input: { query: "q", vertical: null },
    verdict: { outcome: "answer" },
    rounds: [{
      round: 1,
      query: "q",
      arms: { queried: ["tavily"], answered: ["tavily"], failed: [], cancelled: [], buildErrors: {} },
      failures: [],
      timing: { elapsedMs: 5, providerElapsedMs: { tavily: 4 } },
      outcome: "answer",
    }],
    failures: [],
    coverage: { partial: false, total: 2, shown: 2 },
    timing: { elapsedMs: 5, deadlineMs: 8000 },
    credentials: { generation },
    detail: {
      results: [
        { url: "https://a.example/1", title: "A1", snippet: "s1", source: "tavily" },
        { url: "https://b.example/2", title: "B2", snippet: "s2", source: "exa" },
      ],
      answers: ["answer one"],
      answersAvailable: true,
      providerAnswers: [{ provider: "tavily", text: "pa", verified: false }],
    },
    ...over,
  };
}

function withoutNullPlaceholders(wire: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...wire };
  for (const key of ["attribution", "abstain", "vertical"]) {
    if (copy[key] === null) delete copy[key];
  }
  return copy;
}

test("the text half carries the page of results, answers, counts and routing", () => {
  const wire = serializeSearchReport(report(), "text");
  assert.equal(wire.query, "q");
  assert.equal(wire.totalResults, 2);
  assert.equal(wire.showing, 2);
  assert.equal(wire.results.length, 2);
  assert.deepEqual(wire.answers, ["answer one"]);
  assert.equal(wire.answersAvailable, true);
  assert.equal(wire.providerAnswers?.[0]?.provider, "tavily");
  assert.equal(wire.vertical, null);
});

test("both halves are the same report; only the null placeholders differ", () => {
  const text = serializeSearchReport(report(), "text");
  const structured = serializeSearchReport(report(), "structured");
  assert.deepEqual(withoutNullPlaceholders(text as unknown as Record<string, unknown>), structured);
  // The text half keeps the keys even when absent; the structured half drops them.
  assert.equal(text.abstain, null);
  assert.equal(text.attribution, null);
  assert.equal(text.vertical, null);
  assert.equal("abstain" in structured, false);
  assert.equal("attribution" in structured, false);
  assert.equal("vertical" in structured, false);
});

test("a present marker, attribution and vertical ride in both halves", () => {
  const abstain = { abstain: true as const, reason: "domain_filter_empty" as const, preFiltered: 0, postFiltered: 0, gate: "pre" as const };
  const attribution = {
    schema: "anysearch/attribution-report@1" as const,
    generatedAt: "2026-12-02T00:00:00.000Z",
    claims: [],
    gaps: [],
    supportedCount: 0,
    uncertainCount: 0,
    unsupportedCount: 0,
    judgeEnhanced: false,
  };
  const value = report({
    verdict: { outcome: "abstain", abstain },
    rounds: [{
      round: 1,
      query: "q",
      arms: { queried: ["tavily"], answered: ["tavily"], failed: [], cancelled: [], buildErrors: {} },
      failures: [],
      timing: { elapsedMs: 5, providerElapsedMs: {} },
      outcome: "abstain",
      abstain,
      attribution,
    }],
    input: { query: "q", vertical: { domain: "example.com", subDomain: "news" } },
  });
  for (const surface of ["text", "structured"] as const) {
    const wire = serializeSearchReport(value, surface);
    assert.deepEqual(wire.abstain, abstain);
    assert.deepEqual(wire.attribution, attribution);
    assert.deepEqual(wire.vertical, { domain: "example.com", subDomain: "news" });
  }
});

test("failed arms become the frozen wire keys, with hints and build errors", () => {
  const failures = [
    { provider: "exa", errorClass: "transient" as const, hint: "the upstream had a temporary problem — retry in a moment" },
    { provider: "anysearch", errorClass: "unknown" as const },
  ];
  const value = report({
    failures,
    rounds: [{
      round: 1,
      query: "q",
      arms: { queried: ["tavily", "exa", "anysearch"], answered: ["tavily"], failed: ["exa", "anysearch"], cancelled: [], buildErrors: { anysearch: "credential fault" } },
      failures,
      timing: { elapsedMs: 5, providerElapsedMs: { tavily: 4 } },
      outcome: "answer",
    }],
  });
  const wire = serializeSearchReport(value, "text");
  assert.deepEqual(wire.providersFailed, ["exa", "anysearch"]);
  assert.deepEqual(wire.providerErrorClasses, { exa: "transient", anysearch: "unknown" });
  assert.deepEqual(wire.providerErrorHints, { exa: "the upstream had a temporary problem — retry in a moment" });
  assert.deepEqual(wire.providerBuildErrors, { anysearch: "credential fault" });
});

test("the engine's whole class map survives, not just the failed arms", () => {
  const failures = [{ provider: "exa", errorClass: "transient" as const }];
  const value = report({
    failures,
    rounds: [{
      round: 1,
      query: "q",
      arms: { queried: ["tavily", "exa"], answered: ["tavily"], failed: ["exa"], cancelled: [], buildErrors: {} },
      errorClasses: { exa: "transient", tavily: "quota-exhausted" },
      failures,
      timing: { elapsedMs: 5, providerElapsedMs: { tavily: 4 } },
      outcome: "answer",
    }],
  });
  const wire = serializeSearchReport(value, "text");
  assert.deepEqual(wire.providerErrorClasses, { exa: "transient", tavily: "quota-exhausted" });
});

test("a clean search writes no failure group at all", () => {
  const wire = serializeSearchReport(report(), "text");
  for (const key of ["providersFailed", "providerErrorClasses", "providerErrorHints", "providerBuildErrors"]) {
    assert.equal(key in wire, false, key + " must be absent when nothing failed");
  }
});

test("unknown arm state drops partial and names the round", () => {
  const wire = serializeSearchReport(report({
    coverage: { partial: "unknown", armStateUnknown: { round: 2, message: "missing providersQueried" }, total: 0, shown: 0 },
  }), "structured");
  assert.equal("partial" in wire, false);
  assert.deepEqual(wire.armStateUnknown, { round: 2, message: "missing providersQueried" });
});

test("a report with no rounds is refused, not serialized empty", () => {
  assert.throws(() => serializeSearchReport(report({ rounds: [] })), /search_web reads one round; the report has 0 rounds/);
});

test("one round travels in rounds[], in both halves", () => {
  const text = serializeSearchReport(report(), "text");
  const structured = serializeSearchReport(report(), "structured");
  assert.equal(text.rounds.length, 1);
  assert.equal(text.rounds[0].round, 1);
  assert.equal(text.rounds[0].query, "q", "the round names the query it sent");
  assert.deepEqual(text.rounds, structured.rounds);
  assert.deepEqual(text.rounds[0].arms.queried, ["tavily"]);
  assert.deepEqual(text.rounds[0].timing, { elapsedMs: 5, providerElapsedMs: { tavily: 4 } });
  assert.equal(text.rounds[0].outcome, "answer");
  assert.equal(text.rounds[0].sufficiency, undefined);
});

test("a multi-round report is refused; search_web has one round", () => {
  const one = report();
  const two = report({
    rounds: [
      one.rounds[0],
      {
        round: 2,
        query: "q round 2",
        arms: { queried: ["exa"], answered: ["exa"], failed: [], cancelled: [], buildErrors: {} },
        failures: [],
        timing: { elapsedMs: 7, providerElapsedMs: { exa: 6 } },
        outcome: "answer",
      },
    ],
  });
  assert.throws(() => serializeSearchReport(two, "structured"), /search_web reads one round; the report has 2 rounds/);
});

// #831: the CLI document was frozen before the report existed. These pin its
// bytes, key order and all-or-nothing keys, so moving the command onto the
// report cannot quietly "improve" the output.
function cliReport(over: Partial<SearchReport> = {}): SearchReport {
  return {
    input: { query: "q", mode: "fast", vertical: null },
    verdict: { outcome: "answer" },
    rounds: [{
      round: 1,
      query: "q",
      arms: { queried: ["tavily"], answered: ["tavily"], failed: [], cancelled: [], buildErrors: {} },
      failures: [],
      timing: { elapsedMs: 5, providerElapsedMs: { tavily: 4 } },
      outcome: "answer",
    }],
    failures: [],
    coverage: { partial: false, total: 1, shown: 1 },
    timing: { elapsedMs: 5, deadlineMs: 8000 },
    credentials: { generation },
    detail: {
      results: [{ url: "https://a.example/1", title: "A1", snippet: "s1", source: "tavily" }],
      answers: ["answer one"],
    },
    ...over,
  };
}

test("the CLI view is the frozen document, byte for byte", () => {
  const json = JSON.stringify(serializeCliSearchReport(cliReport()), null, 2);
  assert.equal(json, `{
  "query": "q",
  "mode": "fast",
  "requestTimeoutMs": 8000,
  "deadlineMs": 8000,
  "results": [
    {
      "url": "https://a.example/1",
      "title": "A1",
      "snippet": "s1",
      "source": "tavily"
    }
  ],
  "providersFailed": [],
  "providersQueried": [
    "tavily"
  ],
  "providersCancelled": [],
  "partial": false,
  "providerElapsedMs": {
    "tavily": 4
  },
  "providerErrorClasses": {},
  "providerBuildErrors": {},
  "credentialSources": {
    "status": "resolved",
    "tavily": "env",
    "exa": "none",
    "anysearch": "none"
  },
  "answers": [
    "answer one"
  ],
  "sufficiency": null,
  "attribution": null,
  "abstain": null,
  "outcome": "answer",
  "vertical": null
}`);
});

test("the CLI view keeps empty failure maps instead of dropping them", () => {
  const wire = serializeCliSearchReport(cliReport());
  assert.deepEqual(wire.providersFailed, []);
  assert.deepEqual(wire.providerErrorClasses, {});
  assert.deepEqual(wire.providerBuildErrors, {});
  assert.equal("providerErrorHints" in wire, false, "the CLI never published hints");
});

test("the CLI view carries the engine's whole class map and the build errors", () => {
  const failures = [{ provider: "exa", errorClass: "transient" as const, retryAfterSeconds: 12, hint: "retry" }];
  const wire = serializeCliSearchReport(cliReport({
    failures,
    rounds: [{
      round: 1,
      query: "q",
      arms: { queried: ["tavily", "exa"], answered: ["tavily"], failed: ["exa"], cancelled: [], buildErrors: { anysearch: "credential fault" } },
      errorClasses: { exa: "transient", tavily: "quota-exhausted" },
      failures,
      timing: { elapsedMs: 5, providerElapsedMs: { tavily: 4 } },
      outcome: "answer",
    }],
  }));
  assert.deepEqual(wire.providersFailed, ["exa"]);
  assert.deepEqual(wire.providerErrorClasses, { exa: "transient", tavily: "quota-exhausted" });
  assert.deepEqual(wire.providerBuildErrors, { anysearch: "credential fault" });
});

test("fusion is the CLI view's last key and only when the report carries it", () => {
  const plain = serializeCliSearchReport(cliReport());
  assert.equal("fusion" in plain, false);

  const fusion: NonNullable<SearchReport["detail"]>["fusion"] = {
    instance: "web",
    labels: ["anysearch"],
    lists: [["https://a.example/1"]],
    weights: [1],
    fusedIds: ["https://a.example/1"],
    scoreKind: "rank_fusion",
    nativeScores: { anysearch: { "https://a.example/1": 0.9 } },
  };
  const wire = serializeCliSearchReport(cliReport({
    detail: { results: [], fusion },
  }));
  assert.equal(Object.keys(wire).at(-1), "fusion");
  assert.deepEqual(wire.fusion, fusion);
});

test("the CLI view refuses an arm state it cannot publish", () => {
  assert.throws(
    () => serializeCliSearchReport(cliReport({
      coverage: { partial: "unknown", armStateUnknown: { round: 1, message: "missing providersQueried" }, total: 0, shown: 0 },
    })),
    /unknown arm state/,
  );
});

test("the CLI view refuses a report without the mode its document always had", () => {
  assert.throws(
    () => serializeCliSearchReport(cliReport({ input: { query: "q", vertical: null } })),
    /requires a mode/,
  );
});
