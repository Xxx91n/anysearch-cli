// The assembly is where the three host-only facts enter a report: the deadline
// the fanout ran with, the credential generation, and construction-time build
// errors. The envelope is the primary source; these are the fallbacks a stored
// envelope or a custom retriever needs.
import assert from "node:assert/strict";
import test from "node:test";
import type { FusedEnvelope } from "@anysearch-cli/retriever";
import { serializeCliSearchReport, serializeSearchReport } from "@anysearch-cli/retriever";
import { assembleSearchReport, type SearchReportFallbacks } from "../src/search-report";

const generation = { status: "resolved", tavily: "env", exa: "none", anysearch: "none" } as const;

function envelope(over: Partial<FusedEnvelope["metadata"]> = {}, results = 2): FusedEnvelope {
  return {
    results: Array.from({ length: results }, (_, i) => ({
      url: "https://e.example/" + i,
      title: "T" + i,
      snippet: "s" + i,
      source: "tavily",
    })),
    answers: ["one answer"],
    metadata: {
      providersQueried: ["tavily", "exa"],
      providersFailed: [],
      providersCancelled: [],
      providerElapsedMs: { tavily: 7 },
      elapsedMs: 42,
      answersAvailable: true,
      outcome: "answer",
      ...over,
    },
  };
}

function fallbacks(over: SearchReportFallbacks = {}): SearchReportFallbacks {
  return {
    deadlineMs: 500,
    credentialSources: generation,
    providerBuildErrors: { exa: "credential fault" },
    ...over,
  };
}

test("the deadline falls back to the caller's value when the envelope has none", () => {
  const report = assembleSearchReport({ envelope: envelope(), fallbacks: fallbacks(), input: { query: "q" } });
  assert.equal(report.timing.deadlineMs, 500);
  assert.equal(report.timing.elapsedMs, 42);
});

test("a malformed recorded deadline is skipped in favour of the fallback", () => {
  const report = assembleSearchReport({
    envelope: envelope({ deadlineMs: 0 }),
    fallbacks: fallbacks(),
    input: { query: "q" },
  });
  assert.equal(report.timing.deadlineMs, 500);
});

test("the envelope's recorded deadline is clamped to setTimeout's ceiling", () => {
  const report = assembleSearchReport({
    envelope: envelope({ deadlineMs: 3_000_000_000 }),
    input: { query: "q" },
  });
  assert.equal(report.timing.deadlineMs, 2_147_483_647);
});

test("a fractional recorded deadline is skipped in favour of the fallback", () => {
  const report = assembleSearchReport({
    envelope: envelope({ deadlineMs: 0.5 }),
    fallbacks: fallbacks(),
    input: { query: "q" },
  });
  assert.equal(report.timing.deadlineMs, 500);
});

test("a wrapper's reported budget does not outrank the envelope's record", () => {
  // A retriever that wraps the built-in engine reports its own outer timer,
  // while the envelope carries the inner engine's budget. The envelope's record
  // wins; the wrapper's number is only the fallback.
  const report = assembleSearchReport({
    envelope: envelope({ deadlineMs: 4000 }),
    fallbacks: fallbacks({ deadlineMs: 9000 }),
    input: { query: "q" },
  });
  assert.equal(report.timing.deadlineMs, 4000);
});

test("the envelope's recorded deadline wins over the fallback", () => {
  const report = assembleSearchReport({
    envelope: envelope({ deadlineMs: 750 }),
    fallbacks: fallbacks(),
    input: { query: "q" },
  });
  assert.equal(report.timing.deadlineMs, 750);
});

test("an envelope carrying all three facts assembles with no fallbacks", () => {
  const report = assembleSearchReport({
    envelope: envelope({
      deadlineMs: 700,
      credentialSources: generation,
      providerBuildErrors: { exa: "credential fault" },
    }),
    input: { query: "q" },
  });
  assert.equal(report.timing.deadlineMs, 700);
  assert.deepEqual(report.credentials.generation, generation);
  assert.deepEqual(report.rounds[0]?.arms.buildErrors, { exa: "credential fault" });
});

test("a stored envelope without the three facts rebuilds the same report from fallbacks", () => {
  const complete = assembleSearchReport({
    envelope: envelope({
      deadlineMs: 500,
      credentialSources: generation,
      providerBuildErrors: { exa: "credential fault" },
    }),
    input: { query: "q" },
  });
  const replayed = assembleSearchReport({
    envelope: envelope(),
    fallbacks: fallbacks(),
    input: { query: "q" },
  });
  assert.deepEqual(replayed, complete);
});

test("an envelope without a credential generation falls back to the caller's record", () => {
  const report = assembleSearchReport({ envelope: envelope(), fallbacks: fallbacks(), input: { query: "q" } });
  assert.deepEqual(report.credentials.generation, generation);
  assert.deepEqual(report.rounds[0].arms.buildErrors, { exa: "credential fault" });
});

test("the assembled round names the query the surface asked", () => {
  const report = assembleSearchReport({ envelope: envelope(), fallbacks: fallbacks(), input: { query: "q" } });
  assert.equal(report.rounds[0].query, "q");
});

test("the envelope's own generation wins over the fallback", () => {
  const own = { status: "failed", error: "unreadable file" } as const;
  const report = assembleSearchReport({
    envelope: envelope({ credentialSources: own, providerBuildErrors: {} }),
    fallbacks: fallbacks(),
    input: { query: "q" },
  });
  assert.deepEqual(report.credentials.generation, own);
  assert.deepEqual(report.rounds[0].arms.buildErrors, {});
});

test("a resolved generation carries its file fault into the report", () => {
  const fault = { kind: "unreadable" as const, notice: "cannot read the credential file", errno: "EACCES" as const };
  const report = assembleSearchReport({
    envelope: envelope({ credentialSources: { ...generation, credentialFileFault: fault }, providerBuildErrors: undefined }),
    fallbacks: fallbacks(),
    input: { query: "q" },
  });
  assert.deepEqual(report.credentials.fileFault, fault);
});

test("arm lists, failures, answered arms and the crowned page are one report", () => {
  const report = assembleSearchReport({
    envelope: envelope({
      providersQueried: ["tavily", "exa", "anysearch"],
      providersFailed: ["exa"],
      providersCancelled: ["anysearch"],
      providerErrorClasses: { exa: "transient", tavily: "quota-exhausted" },
      providerErrorRetryAfterSeconds: { exa: 12 },
    }, 12),
    fallbacks: fallbacks(),
    input: { query: "q" },
  });
  assert.deepEqual(report.rounds[0].arms.queried, ["tavily", "exa", "anysearch"]);
  assert.deepEqual(report.rounds[0].arms.answered, ["tavily"]);
  assert.deepEqual(report.rounds[0].arms.failed, ["exa"]);
  assert.deepEqual(report.rounds[0].arms.cancelled, ["anysearch"]);
  assert.deepEqual(report.rounds[0].errorClasses, { exa: "transient", tavily: "quota-exhausted" });
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0]?.errorClass, "transient");
  assert.equal(report.failures[0]?.retryAfterSeconds, 12);
  assert.match(report.failures[0]?.hint ?? "", /temporary problem/);
  assert.equal(report.coverage.total, 12);
  assert.equal(report.coverage.shown, 10);
  assert.equal(report.detail?.results.length, 10);
  assert.equal(report.coverage.partial, true);
  assert.equal(report.verdict.outcome, "answer");
});

test("interrupted and abstain live on the verdict, not re-derived here", () => {
  const abstain = { abstain: true as const, reason: "domain_filter_empty" as const, preFiltered: 0, postFiltered: 0, gate: "pre" as const };
  const report = assembleSearchReport({
    envelope: envelope({ outcome: "abstain", abstain }, 0),
    fallbacks: fallbacks(),
    input: { query: "q" },
    interrupted: true,
    round: 2,
  });
  assert.equal(report.verdict.outcome, "abstain");
  assert.deepEqual(report.verdict.abstain, abstain);
  assert.equal(report.verdict.interrupted, true);
  assert.equal(report.rounds[0]?.round, 2);
});

test("the assembled report serializes to the historical wire keys", () => {
  const report = assembleSearchReport({
    envelope: envelope({ providerBuildErrors: { exa: "credential fault" } }),
    fallbacks: fallbacks(),
    input: { query: "q" },
  });
  const wire = serializeSearchReport(report, "text");
  assert.equal(wire.query, "q");
  assert.equal(wire.totalResults, 2);
  assert.equal(wire.showing, 2);
  assert.equal(wire.deadlineMs, 500);
  assert.equal(wire.providerElapsedMs.tavily, 7);
  assert.deepEqual(wire.providerBuildErrors, { exa: "credential fault" });
  assert.equal(wire.answersAvailable, true);
});

test("a surface's extra detail rides the report without changing the other windows", () => {
  const fusion = {
    instance: "web" as const,
    labels: ["tavily"],
    lists: [["https://e.example/0"]],
    weights: [1],
    fusedIds: ["https://e.example/0"],
    scoreKind: "rank_fusion" as const,
    nativeScores: { tavily: { "https://e.example/0": 0.9 } },
  };
  const report = assembleSearchReport({
    envelope: envelope(),
    fallbacks: fallbacks(),
    input: { query: "q" },
    extraDetail: { fusion },
  });
  assert.deepEqual(report.detail?.fusion, fusion);
  assert.equal(report.detail?.results.length, 2, "the result window is untouched");
  assert.equal("fusion" in (serializeSearchReport(report, "text") as unknown as Record<string, unknown>), false);
});

test("the CLI view is the pre-report document for the same envelope, byte for byte", () => {
  // The "before" side is the old `if (isJson)` projection transcribed from
  // f55ef9b34; the "after" side is the report plus its serializer. Same facts,
  // same bytes, key order included.
  const fusion = {
    instance: "web" as const,
    labels: ["tavily"],
    lists: [["https://e.example/0"]],
    weights: [1],
    fusedIds: ["https://e.example/0"],
    scoreKind: "rank_fusion" as const,
    nativeScores: { tavily: { "https://e.example/0": 0.9 } },
  };
  const env = envelope({
    providersFailed: ["exa"],
    providerErrorClasses: { exa: "transient" },
    providerErrorRetryAfterSeconds: { exa: 3 },
    fusion,
  });
  const fb = fallbacks();
  const report = assembleSearchReport({
    envelope: env,
    fallbacks: fb,
    input: { query: "q", mode: "fast", vertical: null },
    where: "ans search",
    extraDetail: { fusion: env.metadata?.fusion ?? null },
  });

  // The literal below is the document the old `if (isJson)` block produced for
  // this fixture, transcribed from f55ef9b34. It is deliberately not built
  // from today's helpers: the point is to catch a moved value, not to compare
  // two callers of the same function.
  assert.equal(JSON.stringify(serializeCliSearchReport(report), null, 2), `{
  "query": "q",
  "mode": "fast",
  "requestTimeoutMs": 500,
  "deadlineMs": 500,
  "results": [
    {
      "url": "https://e.example/0",
      "title": "T0",
      "snippet": "s0",
      "source": "tavily"
    },
    {
      "url": "https://e.example/1",
      "title": "T1",
      "snippet": "s1",
      "source": "tavily"
    }
  ],
  "providersFailed": [
    "exa"
  ],
  "providersQueried": [
    "tavily",
    "exa"
  ],
  "providersCancelled": [],
  "partial": false,
  "providerElapsedMs": {
    "tavily": 7
  },
  "providerErrorClasses": {
    "exa": "transient"
  },
  "providerBuildErrors": {
    "exa": "credential fault"
  },
  "credentialSources": {
    "status": "resolved",
    "tavily": "env",
    "exa": "none",
    "anysearch": "none"
  },
  "answers": [
    "one answer"
  ],
  "sufficiency": null,
  "attribution": null,
  "abstain": null,
  "outcome": "answer",
  "vertical": null,
  "fusion": {
    "instance": "web",
    "labels": [
      "tavily"
    ],
    "lists": [
      [
        "https://e.example/0"
      ]
    ],
    "weights": [
      1
    ],
    "fusedIds": [
      "https://e.example/0"
    ],
    "scoreKind": "rank_fusion",
    "nativeScores": {
      "tavily": {
        "https://e.example/0": 0.9
      }
    }
  }
}`);
});
