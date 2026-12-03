// The research round loop, tested through its own interface: scripted
// envelopes, a fake abort signal, and assertions on rounds, queries, the merged
// pool, the two failure windows and the call verdict. No MCP server involved.
import assert from "node:assert/strict";
import test from "node:test";
import type {
  AttributionReport,
  EnvelopeCredentialSources,
  FusedEnvelope,
  NormalizedResult,
  SufficiencySignal,
} from "@anysearch-cli/retriever";
import { KernelJsonSchemas } from "../src/tool-json-schemas";
import {
  RESEARCH_DEPTH_DESCRIPTION,
  RESEARCH_DEPTH_ROUNDS,
  RESEARCH_DEPTHS,
  nextQuery,
  researchRoundCount,
  type ResearchDepth,
} from "../src/research-depth";
import { runResearchRounds, type ResearchRoundsEngine } from "../src/research-rounds";

function hit(url: string, title = url): NormalizedResult {
  return { url, title, snippet: "s", source: "exa" };
}

function sufficiency(verdict: SufficiencySignal["verdict"]): SufficiencySignal {
  return {
    verdict,
    agreement: { jaccardAtK: 0, rboAtK: 0 },
    volume: { uniqueResults: 0, uniqueDomains: 0, successfulProviders: 1 },
    spread: { rrfVariance: 0 },
  };
}

/** The raw engine report a round arrives with; the loop must replace it. */
function emptyAttribution(): AttributionReport {
  return {
    schema: "anysearch/attribution-report@1",
    generatedAt: "2026-01-01T00:00:00.000Z",
    claims: [],
    gaps: [],
    supportedCount: 0,
    uncertainCount: 0,
    unsupportedCount: 0,
    judgeEnhanced: false,
  };
}

interface RoundSpec {
  results?: NormalizedResult[];
  outcome?: FusedEnvelope["metadata"]["outcome"];
  queried?: string[];
  failed?: string[];
  cancelled?: string[];
  sufficiency?: SufficiencySignal;
  credentialSources?: EnvelopeCredentialSources;
  errorRetryAfterSeconds?: Record<string, number>;
  /** What each answered arm said it took, for that round's own report. */
  elapsed?: Record<string, number>;
  errorClasses?: FusedEnvelope["metadata"]["providerErrorClasses"];
  /** Answer text the loop re-derives attribution from. */
  answers?: string[];
  /** Presence alone turns on the module's merged attribution pass. */
  attribution?: AttributionReport;
  /** Leave the three arm lists off, so the round reads as a broken envelope. */
  omitArms?: boolean;
}

function envelope(spec: RoundSpec = {}): FusedEnvelope {
  const metadata: Partial<FusedEnvelope["metadata"]> = {
    elapsedMs: 1,
    outcome: spec.outcome ?? "answer",
    ...(spec.sufficiency ? { sufficiency: spec.sufficiency } : {}),
    ...(spec.credentialSources ? { credentialSources: spec.credentialSources } : {}),
    ...(spec.errorRetryAfterSeconds ? { providerErrorRetryAfterSeconds: spec.errorRetryAfterSeconds } : {}),
    ...(spec.elapsed ? { providerElapsedMs: spec.elapsed } : {}),
    ...(spec.errorClasses ? { providerErrorClasses: spec.errorClasses } : {}),
  };
  if (!spec.omitArms) {
    metadata.providersQueried = spec.queried ?? ["exa"];
    metadata.providersFailed = spec.failed ?? [];
    metadata.providersCancelled = spec.cancelled ?? [];
  }
  return {
    results: spec.results ?? [],
    answers: spec.answers ?? [],
    ...(spec.attribution ? { attribution: spec.attribution } : {}),
    // Deliberate: `omitArms` exists to build the broken envelope the loop must
    // refuse, which the full type forbids. Only the arm lists may be missing.
    metadata: metadata as FusedEnvelope["metadata"],
  };
}

function scripted(
  rounds: RoundSpec[] | ((round: number) => RoundSpec),
  onSearch?: (round: number) => void,
): { engine: ResearchRoundsEngine; queries: string[]; searches: number } {
  const queries: string[] = [];
  const state = { searches: 0 };
  const engine: ResearchRoundsEngine = {
    retriever: {
      search: async (q) => {
        const round = state.searches++;
        queries.push(q.query);
        onSearch?.(round);
        const spec = typeof rounds === "function" ? rounds(round) : (rounds[round] ?? rounds[rounds.length - 1] ?? {});
        return envelope(spec);
      },
    },
    credentialSources: undefined,
    providerBuildErrors: {},
  };
  return { engine, queries, get searches() { return state.searches; } };
}

function run(depth: ResearchDepth, rounds: RoundSpec[] | ((round: number) => RoundSpec), extra: {
  onSearch?: (round: number) => void;
  signal?: AbortSignal;
} = {}) {
  const script = scripted(rounds, extra.onSearch);
  return {
    script,
    done: runResearchRounds({
      question: "what changed",
      depth,
      ...(extra.signal ? { signal: extra.signal } : {}),
      engine: script.engine,
      progress: { rounds: 0 },
    }),
  };
}

test("each depth runs the round count it promises", async () => {
  for (const depth of ["brief", "standard", "deep"] as const) {
    const { script, done } = run(depth, [{ results: [hit("https://a.test")] }]);
    const merged = await done;
    assert.equal(script.searches, RESEARCH_DEPTH_ROUNDS[depth], depth + " runs its promised rounds");
    assert.equal(merged.roundsStarted, RESEARCH_DEPTH_ROUNDS[depth], depth + " reports the rounds it ran");
    assert.equal(merged.roundReports.length, RESEARCH_DEPTH_ROUNDS[depth], depth + " reports every readable round");
    assert.deepEqual(
      merged.roundReports.map((report) => report.round),
      Array.from({ length: RESEARCH_DEPTH_ROUNDS[depth] }, (_, i) => i + 1),
      depth + " numbers its rounds 1-based",
    );
  }
});

test("a correct verdict stops the loop before the configured count", async () => {
  const { script, done } = run("deep", (round) => ({
    results: [hit("https://a.test/" + round)],
    sufficiency: sufficiency(round === 1 ? "correct" : "ambiguous"),
  }));
  const merged = await done;
  assert.equal(script.searches, 2, "the second round's correct verdict ends a deep call");
  assert.equal(merged.roundsStarted, 2);
  assert.deepEqual(merged.results.map((r) => r.url), ["https://a.test/0", "https://a.test/1"]);
});

test("an abort stops after the round that was already running", async () => {
  const controller = new AbortController();
  const { script, done } = run("deep", (round) => ({ results: [hit("https://a.test/" + round)] }), {
    signal: controller.signal,
    onSearch: (round) => { if (round === 1) controller.abort(); },
  });
  const merged = await done;
  assert.equal(script.searches, 2, "no round starts after the abort");
  assert.equal(merged.roundsStarted, 2, "the aborted round still counts as started");
  assert.equal(merged.roundReports.length, 1, "only the round whose books were read gets a report");
  // The aborted round's envelope is not trusted: its results do not merge.
  assert.deepEqual(merged.results.map((r) => r.url), ["https://a.test/0"]);
  assert.equal(merged.outcome, "answer");
});

test("a broken envelope with results merges them and stops spending", async () => {
  const { script, done } = run("deep", [
    { results: [hit("https://a.test/1")], queried: ["exa"] },
    { results: [hit("https://a.test/2")], omitArms: true },
    { results: [hit("https://a.test/3")] },
  ]);
  const merged = await done;
  assert.equal(script.searches, 2, "the unreadable round ends the loop");
  assert.deepEqual(merged.results.map((r) => r.url), ["https://a.test/1", "https://a.test/2"]);
  assert.equal(merged.armStateUnknown?.round, 2);
  assert.match(merged.armStateUnknown?.message ?? "", /research_web round 2/);
  // Only a readable round may hand over its arm state.
  assert.deepEqual(merged.providersQueried, ["exa"]);
  assert.deepEqual(merged.roundReports.map((report) => report.round), [1], "the unreadable round gets no report");
});

test("a broken envelope with nothing merged leaves the caller to fail closed", async () => {
  const { done } = run("deep", [{ omitArms: true }]);
  const merged = await done;
  assert.equal(merged.roundsStarted, 1);
  assert.deepEqual(merged.results, []);
  assert.equal(merged.armStateUnknown?.round, 1);
  assert.deepEqual(merged.roundReports, [], "an unreadable only round leaves no report");
  assert.equal(merged.lastRoundOutcome, null, "an unreadable round supplies no verdict");
  assert.equal(merged.outcome, null);
});

test("the same URL is merged once across rounds", async () => {
  const { done } = run("standard", [
    { results: [hit("https://a.test/x")] },
    { results: [hit("https://a.test/x"), hit("https://a.test/y")] },
  ]);
  const merged = await done;
  assert.deepEqual(merged.results.map((r) => r.url), ["https://a.test/x", "https://a.test/y"]);
});

test("the response carries the display window and attribution indexes that same array", async () => {
  // 15 merged results: attribution over the whole pool would name rows the
  // response never carries, which is the sourceKey bug this batch closes.
  const pool: NormalizedResult[] = Array.from({ length: 15 }, (_, i) => ({
    ...hit("https://a.test/" + i, "row " + i),
    snippet: i === 8 ? "alpha beta gamma" : "unrelated wording",
  }));
  const { done } = run("brief", [{
    results: pool,
    answers: ["alpha beta gamma claim"],
    attribution: {
      schema: "anysearch/attribution-report@1",
      generatedAt: "2026-01-01T00:00:00.000Z",
      claims: [],
      gaps: [],
      supportedCount: 0,
      uncertainCount: 0,
      unsupportedCount: 0,
      judgeEnhanced: false,
    },
  }]);
  const merged = await done;

  assert.equal(merged.totalResults, 15, "the count covers the merged pool");
  assert.deepEqual(
    merged.results.map((r) => r.url),
    pool.slice(-10).map((r) => r.url),
    "the response carries the pool's last 10",
  );
  assert.deepEqual(
    merged.citations.map((r) => r.url),
    pool.slice(0, 5).map((r) => r.url),
    "citations keep the pool's first five, unchanged",
  );

  const evidence = merged.attribution?.claims.flatMap((c) => c.evidence) ?? [];
  assert.ok(evidence.length > 0, "the claim found its evidence");
  for (const e of evidence) {
    const key = /^retrieval_results\[(\d+)\]$/.exec(e.sourceKey);
    assert.ok(key, "sourceKey keeps its wire form: " + e.sourceKey);
    const resolved = merged.results[Number(key[1])];
    assert.ok(resolved, "sourceKey points inside the returned batch: " + e.sourceKey);
    assert.equal(resolved.url, e.url, "sourceKey names the row the evidence quotes");
  }
});

test("failures union across rounds while the arm lists stay last-round", async () => {
  const { done } = run("standard", [
    {
      queried: ["exa", "tavily"],
      failed: ["exa"],
      errorRetryAfterSeconds: { exa: 30 },
      results: [hit("https://a.test/1")],
    },
    {
      queried: ["tavily"],
      failed: ["tavily"],
      cancelled: ["exa"],
      results: [hit("https://a.test/2")],
    },
  ]);
  const merged = await done;
  assert.deepEqual(merged.failedProviders, ["exa", "tavily"], "the failure set is a union");
  // exa failed in round 1 with a wait and is not in round 2's failed list, so
  // its number stays; only a later failure of the same arm can replace it.
  assert.deepEqual(merged.providerErrorRetryAfterSeconds, { exa: 30 });
  assert.deepEqual(merged.providersQueried, ["tavily"], "arm lists describe only the last readable round");
  assert.deepEqual(merged.providersCancelled, ["exa"]);
  assert.equal(merged.partial, true, "a cancelled arm in any readable round marks the call partial");
});

test("each readable round records its own arms, failures, timing, verdict and attribution", async () => {
  const roundAttribution = emptyAttribution();
  const { done } = run("standard", [
    {
      queried: ["exa", "tavily"],
      failed: ["exa"],
      errorClasses: { exa: "transient" },
      errorRetryAfterSeconds: { exa: 30 },
      elapsed: { tavily: 5 },
      sufficiency: sufficiency("ambiguous"),
      results: [hit("https://a.test/1")],
    },
    {
      queried: ["tavily"],
      cancelled: ["exa"],
      errorClasses: { tavily: "quota-exhausted" },
      elapsed: { tavily: 12 },
      outcome: "cancelled",
      sufficiency: sufficiency("correct"),
      answers: ["alpha beta gamma claim"],
      attribution: roundAttribution,
      results: [{ ...hit("https://a.test/2"), snippet: "alpha beta gamma" }],
    },
  ]);
  const merged = await done;
  assert.equal(merged.roundReports.length, 2);

  const first = merged.roundReports[0];
  assert.equal(first.round, 1);
  assert.deepEqual(first.arms.queried, ["exa", "tavily"]);
  assert.deepEqual(first.arms.answered, ["tavily"]);
  assert.deepEqual(first.arms.failed, ["exa"]);
  assert.deepEqual(first.arms.cancelled, []);
  assert.equal(first.failures.length, 1, "the round names only its own failed arm");
  assert.equal(first.failures[0].provider, "exa");
  assert.equal(first.failures[0].errorClass, "transient");
  assert.equal(typeof first.failures[0].hint, "string", "the round keeps the remedy hint");
  assert.deepEqual(first.timing, { elapsedMs: 1, providerElapsedMs: { tavily: 5 } });
  assert.equal(first.outcome, "answer");
  assert.equal(first.sufficiency?.verdict, "ambiguous");
  assert.equal(first.attribution, undefined, "a round with no attribution says so by omitting it");

  const second = merged.roundReports[1];
  assert.equal(second.round, 2);
  assert.deepEqual(second.arms.queried, ["tavily"]);
  assert.deepEqual(second.arms.failed, []);
  assert.deepEqual(second.arms.cancelled, ["exa"]);
  assert.deepEqual(second.errorClasses, { tavily: "quota-exhausted" }, "the engine's whole map stays on that round");
  assert.deepEqual(second.timing, { elapsedMs: 1, providerElapsedMs: { tavily: 12 } });
  assert.equal(second.outcome, "cancelled");
  assert.equal(second.sufficiency?.verdict, "correct");
  assert.equal(second.attribution?.schema, "anysearch/attribution-report@1");
  assert.ok((second.attribution?.claims.length ?? 0) > 0, "the round's own answer produced claims");
  for (const claim of second.attribution?.claims ?? []) {
    for (const evidence of claim.evidence) {
      const key = /^retrieval_results\[(\d+)\]$/.exec(evidence.sourceKey);
      assert.ok(key, "sourceKey keeps its wire form: " + evidence.sourceKey);
      const row = merged.results[Number(key[1])];
      assert.ok(row, "the round's sourceKey indexes the returned batch: " + evidence.sourceKey);
      assert.equal(row.url, evidence.url, "the round's sourceKey names the row the evidence quotes");
    }
  }

  // The call-level union still spans rounds; the per-round reports do not.
  assert.deepEqual(merged.failedProviders, ["exa"]);
  assert.deepEqual(merged.providersQueried, ["tavily"], "the call-level arm list stays last-round");
});

test("an earlier round's attribution is re-derived over the returned batch, not copied", async () => {
  const { done } = run("standard", [
    {
      answers: ["alpha beta gamma claim"],
      attribution: emptyAttribution(),
      results: [{ ...hit("https://a.test/1"), snippet: "alpha beta gamma" }],
    },
    {
      answers: ["delta epsilon zeta claim"],
      attribution: emptyAttribution(),
      results: [{ ...hit("https://a.test/2"), snippet: "delta epsilon zeta" }],
    },
  ]);
  const merged = await done;
  assert.equal(merged.roundReports.length, 2);
  assert.ok(merged.attribution, "the last round supplies the call-level report");

  const early = merged.roundReports[0].attribution;
  assert.ok(early, "the earlier round keeps its own report");
  assert.notEqual(early, merged.attribution, "the earlier round builds its own, not the call-level one");
  assert.ok(early.claims.length > 0, "the raw empty report was replaced");
  for (const claim of early.claims) {
    for (const evidence of claim.evidence) {
      const key = /^retrieval_results\[(\d+)\]$/.exec(evidence.sourceKey);
      assert.ok(key, "sourceKey keeps its wire form: " + evidence.sourceKey);
      const row = merged.results[Number(key[1])];
      assert.ok(row, "the earlier round's sourceKey indexes the returned batch: " + evidence.sourceKey);
      assert.equal(row.url, evidence.url, "the earlier round's sourceKey names the row the evidence quotes");
    }
  }

  assert.equal(
    merged.roundReports[1].attribution,
    merged.attribution,
    "the last round reuses the call-level report",
  );
});

test("a zero-result call with an answering arm is not an outage", async () => {
  const { done } = run("brief", [{ queried: ["exa"], outcome: "empty" }]);
  const merged = await done;
  assert.equal(merged.anyProviderAnswered, true);
  assert.equal(merged.outcome, "empty");
});

test("a zero-result call whose every arm failed reads as empty, not answer", async () => {
  const { done } = run("brief", [{ queried: ["exa"], failed: ["exa"], outcome: "failed" }]);
  const merged = await done;
  assert.equal(merged.anyProviderAnswered, false);
  assert.equal(merged.lastRoundOutcome, "failed");
  assert.equal(merged.outcome, "empty");
});

test("the credential generation is read before the abort check (#715)", async () => {
  const generation: EnvelopeCredentialSources = { status: "failed", error: "generation 2" };
  const controller = new AbortController();
  const { done } = run("deep", [{ credentialSources: generation }], {
    signal: controller.signal,
    onSearch: () => controller.abort(),
  });
  const merged = await done;
  assert.deepEqual(merged.credentialSources, generation, "a round that ran still reports the generation it used");
  assert.equal(merged.roundsStarted, 1);
});

test("a throw later still reports how many rounds settled", async () => {
  const progress = { rounds: 0 };
  let calls = 0;
  const engine: ResearchRoundsEngine = {
    retriever: {
      search: async () => {
        if (calls++ === 1) throw new Error("boom");
        return envelope({ results: [hit("https://a.test/1")] });
      },
    },
    credentialSources: undefined,
    providerBuildErrors: {},
  };
  await assert.rejects(
    runResearchRounds({ question: "q", depth: "deep", engine, progress }),
    /boom/,
  );
  assert.equal(progress.rounds, 1, "the first round settled before the second threw");
});

test("a caller's progress object cannot change the returned round count", async () => {
  const progress = { rounds: 99 };
  const { engine } = scripted([{ results: [hit("https://a.test/1")] }]);
  const merged = await runResearchRounds({ question: "q", depth: "standard", engine, progress });
  assert.equal(merged.roundsStarted, 2, "the call counts its own rounds");
  assert.equal(progress.rounds, 2, "the mirror is overwritten with the real count");
});

test("a reused progress object starts each call from zero", async () => {
  const progress = { rounds: 99 };
  const engine: ResearchRoundsEngine = {
    retriever: { search: async () => { throw new Error("refused"); } },
    credentialSources: undefined,
    providerBuildErrors: {},
  };
  await assert.rejects(
    runResearchRounds({ question: "q", depth: "brief", engine, progress }),
    /refused/,
  );
  assert.equal(progress.rounds, 0, "the first round never returned, so nothing settled");
});

test("nextQuery keeps round 0 as asked and labels later rounds 1-based", async () => {
  assert.equal(nextQuery(0, "q"), "q");
  assert.equal(nextQuery(1, "q"), "q (round 2)");
  assert.equal(nextQuery(2, "q"), "q (round 3)");

  const { script, done } = run("deep", [{ results: [] }]);
  await done;
  assert.deepEqual(script.queries, ["what changed", "what changed (round 2)", "what changed (round 3)"]);
});

test("the schema's promised round counts come from the one table", () => {
  // KernelJsonSchemas' declared value type is `{}` for wire purity; tests read
  // its properties, so name the shape once here instead of inline at the read.
  const researchSchema = KernelJsonSchemas.research_web as {
    properties: { depth: { description: string; anyOf: Array<{ const: string }> } };
  };
  const depth = researchSchema.properties.depth;

  assert.equal(depth.description, RESEARCH_DEPTH_DESCRIPTION, "the schema reads the shared description");
  // Membership, not order: the union is generated, so a table reorder is a
  // schema change, but the accepted set must stay exactly the table's keys.
  assert.deepEqual(
    depth.anyOf.map((option) => option.const).sort(),
    [...RESEARCH_DEPTHS].sort(),
  );
  for (const value of Object.keys(RESEARCH_DEPTH_ROUNDS) as ResearchDepth[]) {
    assert.equal(researchRoundCount(value), RESEARCH_DEPTH_ROUNDS[value]);
    assert.match(depth.description, new RegExp(value + " \\(" + RESEARCH_DEPTH_ROUNDS[value] + " round"));
  }
});
