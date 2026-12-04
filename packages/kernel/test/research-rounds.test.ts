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
  researchRoundCount,
  type ResearchDepth,
} from "../src/research-depth";
import {
  runResearchRounds,
  type NextQueryRound,
  type NextResearchQuery,
  type ResearchRoundsEngine,
  type ResearchRoundsResult,
} from "../src/research-rounds";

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
  /** This round's abstain marker, when the domain gate emptied its pool. */
  abstain?: NonNullable<FusedEnvelope["metadata"]["abstain"]>;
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
    ...(spec.abstain ? { abstain: spec.abstain } : {}),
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
  /** null = no source at all, the MCP wiring until the host model lands. */
  nextQuery?: NextResearchQuery | null;
  onAsked?: (round: NextQueryRound) => void;
} = {}) {
  const script = scripted(rounds, extra.onSearch);
  // Default: a fresh sentence every round, so the existing multi-round tests
  // keep exercising the loop without each one writing its own source.
  const source: NextResearchQuery | null = extra.nextQuery === undefined
    ? ({ asked }: NextQueryRound) => "follow-up " + asked.length
    : extra.nextQuery;
  return {
    script,
    done: runResearchRounds({
      question: "what changed",
      depth,
      ...(extra.signal ? { signal: extra.signal } : {}),
      ...(source ? { nextQuery: (round: NextQueryRound) => { extra.onAsked?.(round); return source(round); } } : {}),
      engine: script.engine,
      progress: { rounds: 0 },
    }),
  };
}

test("each depth runs up to its round count when every round has a new question and new URLs", async () => {
  for (const depth of ["brief", "standard", "deep"] as const) {
    const { script, done } = run(depth, (round) => ({ results: [hit("https://a.test/" + round)] }));
    const merged = await done;
    const count = RESEARCH_DEPTH_ROUNDS[depth];
    assert.equal(script.searches, count, depth + " runs its promised rounds");
    assert.equal(merged.roundsStarted, count, depth + " reports the rounds it ran");
    assert.equal(merged.roundReports.length, count, depth + " reports every readable round");
    assert.deepEqual(
      merged.roundReports.map((report) => report.round),
      Array.from({ length: count }, (_, i) => i + 1),
      depth + " numbers its rounds 1-based",
    );
    assert.deepEqual(
      merged.roundReports.map((report) => report.query),
      ["what changed", "follow-up 1", "follow-up 2"].slice(0, count),
      depth + " reports the query each round sent",
    );
  }
});

test("no next-question source stops after round 1, which sends the question verbatim", async () => {
  for (const depth of ["brief", "standard", "deep"] as const) {
    const { script, done } = run(depth, [{ results: [hit("https://a.test/1")] }], { nextQuery: null });
    const merged = await done;
    assert.equal(script.searches, 1, depth + " stops after the only question it has");
    assert.deepEqual(script.queries, ["what changed"], "round 1 sends the question verbatim, with no suffix");
    assert.equal(merged.roundReports[0]?.query, "what changed");
  }
});

test("a new question starts the next round, and the source sees this round's material", async () => {
  const asked: NextQueryRound[] = [];
  const { script, done } = run("standard", (round) => ({ results: [hit("https://a.test/" + round)] }), {
    nextQuery: () => "a new angle",
    onAsked: (round) => { asked.push(round); },
  });
  const merged = await done;

  assert.deepEqual(script.queries, ["what changed", "a new angle"], "round 2 sends the new sentence");
  assert.deepEqual(
    merged.roundReports.map((report) => report.query),
    ["what changed", "a new angle"],
    "rounds[] names the sentence each round sent",
  );
  assert.equal(asked.length, 1, "the cap is checked before the source, so the last allowed round asks nothing");
  assert.equal(asked[0]?.query, "what changed");
  assert.deepEqual(asked[0]?.asked, ["what changed"]);
  assert.deepEqual(asked[0]?.results.map((r) => r.url), ["https://a.test/0"], "the source sees this round's own results");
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
    runResearchRounds({
      question: "q",
      depth: "deep",
      engine,
      progress,
      // A source is what makes a second round exist now; without one the loop
      // stops after round 1 and the throw is never reached.
      nextQuery: ({ asked }) => "q " + asked.length,
    }),
    /boom/,
  );
  assert.equal(progress.rounds, 1, "the first round settled before the second threw");
});

test("a caller's progress object cannot change the returned round count", async () => {
  const progress = { rounds: 99 };
  const { engine } = scripted((round) => ({ results: [hit("https://a.test/" + round)] }));
  const merged = await runResearchRounds({
    question: "q",
    depth: "standard",
    engine,
    progress,
    nextQuery: ({ asked }) => "q " + asked.length,
  });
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

test("a repeated sentence stops the loop instead of asking it twice", async () => {
  const { script, done } = run("deep", (round) => ({ results: [hit("https://a.test/" + round)] }), {
    nextQuery: ({ asked }) => asked[0] ?? null,
  });
  const merged = await done;
  assert.equal(script.searches, 1, "the question coming back unchanged ends the call");
  assert.deepEqual(script.queries, ["what changed"]);
  assert.equal(merged.roundsStarted, 1);
});

test("a padded or blank sentence is not a new question", async () => {
  const padded = await run("deep", (round) => ({ results: [hit("https://a.test/" + round)] }), {
    nextQuery: ({ asked }) => "  " + asked[0] + "  ",
  }).done;
  assert.equal(padded.roundsStarted, 1, "a padded copy of an earlier question is still a repeat");

  const blank = await run("deep", (round) => ({ results: [hit("https://a.test/" + round)] }), {
    nextQuery: () => "   ",
  }).done;
  assert.equal(blank.roundsStarted, 1, "whitespace alone is no question");

  const nonString = await run("deep", (round) => ({ results: [hit("https://a.test/" + round)] }), {
    nextQuery: () => 42 as unknown as string,
  }).done;
  assert.equal(nonString.roundsStarted, 1, "a non-string is no question");
});

test("a padded question still goes out verbatim, and its trimmed copy is a repeat", async () => {
  const script = scripted((round) => ({ results: [hit("https://a.test/" + round)] }));
  const merged = await runResearchRounds({
    question: "  what changed  ",
    depth: "deep",
    engine: script.engine,
    progress: { rounds: 0 },
    nextQuery: ({ asked }) => asked[0]?.trim() ?? null,
  });
  assert.equal(script.searches, 1, "the trimmed copy of a padded question is still a repeat");
  assert.deepEqual(script.queries, ["  what changed  "], "round 1 still sends the caller's exact bytes");
  assert.equal(merged.roundReports[0]?.query, "  what changed  ");
});

test("a failing question source logs one redacted diagnostic and keeps going", async () => {
  const original = process.stderr.write;
  let captured = "";
  process.stderr.write = ((chunk: unknown) => { captured += String(chunk); return true; }) as typeof process.stderr.write;
  let merged: ResearchRoundsResult | undefined;
  try {
    const { done } = run("deep", (round) => ({ results: [hit("https://a.test/" + round)] }), {
      nextQuery: () => { throw new Error("model failed for key sk-live-abcdefghijklmnopqrstuvwxyz012345"); },
    });
    merged = await done;
  } finally {
    process.stderr.write = original;
  }
  assert.equal(merged?.roundsStarted, 1, "no next round after the source failed");
  assert.deepEqual(merged?.results.map((r) => r.url), ["https://a.test/0"], "the paid material is kept");
  assert.equal(merged?.outcome, "answer");
  assert.match(captured, /\[anysearch\] research next-question source failed:/);
  assert.match(captured, /\[redacted\]/);
  assert.doesNotMatch(captured, /sk-live-abcdefghijklmnopqrstuvwxyz012345/);
});

test("a round that brings no new URL stops before the source is asked", async () => {
  let asked = 0;
  const { script, done } = run("deep", [{ results: [] }], {
    nextQuery: () => "next",
    onAsked: () => { asked++; },
  });
  await done;
  assert.equal(script.searches, 1, "an empty round is not worth another call");
  assert.equal(asked, 0, "the source is not consulted when the round brought nothing");
});

test("a round whose URLs were all seen before stops the loop", async () => {
  const { script, done } = run("deep", [
    { results: [hit("https://a.test/x")] },
    { results: [hit("https://a.test/x")] },
    { results: [hit("https://a.test/y")] },
  ]);
  await done;
  assert.equal(script.searches, 2, "the repeat round ends a deep call before its third slot");
});

test("a correct verdict stops before the next question is requested", async () => {
  let asked = 0;
  const { script, done } = run("deep", (round) => ({
    results: [hit("https://a.test/" + round)],
    sufficiency: sufficiency("correct"),
  }), {
    nextQuery: () => "next",
    onAsked: () => { asked++; },
  });
  const merged = await done;
  assert.equal(script.searches, 1);
  assert.equal(asked, 0, "an already-correct round does not pay for another question");
  assert.equal(merged.lastRoundSufficiency?.verdict, "correct");
});

test("a cut arm in an early round marks the call partial while the arm list stays last-round", async () => {
  const { done } = run("standard", [
    { results: [hit("https://a.test/1")], cancelled: ["b"] },
    { results: [hit("https://a.test/2")] },
  ]);
  const merged = await done;
  assert.equal(merged.partial, true, "one cut round makes the whole call partial");
  assert.deepEqual(merged.providersCancelled, [], "the arm list is still the last round's, so the two answer differently");
  assert.deepEqual(merged.failedProviders, []);
});

test("the call-level timing table is the last readable round's, never a union", async () => {
  const { done } = run("standard", [
    { results: [hit("https://a.test/1")], elapsed: { exa: 5 } },
    { results: [hit("https://a.test/2")], elapsed: { tavily: 12 } },
  ]);
  const merged = await done;
  assert.deepEqual(merged.providerElapsedMs, { tavily: 12 }, "the last round's table wins");
  assert.deepEqual(merged.roundReports[0]?.timing.providerElapsedMs, { exa: 5 }, "the earlier round keeps its own");
});

test("merged results make the call answer even when the last round says cancelled", async () => {
  const { done } = run("standard", [
    { results: [hit("https://a.test/1")] },
    { outcome: "cancelled", cancelled: ["exa"] },
  ]);
  const merged = await done;
  assert.equal(merged.outcome, "answer", "the pool holds a result, so the call ended with an answer");
  assert.equal(merged.lastRoundOutcome, "cancelled", "the last readable round's own verdict is still reported");
  assert.deepEqual(merged.providersCancelled, ["exa"]);
});

test("the abstain marker follows the last readable round while earlier results stay", async () => {
  const marker = {
    abstain: true as const,
    reason: "domain_filter_empty" as const,
    preFiltered: 3,
    postFiltered: 0,
    gate: "post" as const,
  };
  const { done } = run("standard", [
    { results: [hit("https://a.test/1")] },
    { abstain: marker, outcome: "abstain" },
  ]);
  const merged = await done;
  assert.equal(merged.outcome, "answer");
  assert.deepEqual(merged.lastRoundAbstain, marker, "the marker is the last round's, not a union");
  assert.deepEqual(merged.results.map((r) => r.url), ["https://a.test/1"], "the earlier round's material stays");
});

test("a caller who leaves while the source is writing gets no further round", async () => {
  const controller = new AbortController();
  let sawSignal: AbortSignal | undefined;
  const { script, done } = run("deep", (round) => ({ results: [hit("https://a.test/" + round)] }), {
    signal: controller.signal,
    nextQuery: (round) => {
      sawSignal = round.signal;
      controller.abort();
      return "another angle";
    },
  });
  await done;
  assert.equal(sawSignal, controller.signal, "the source can see the caller's abort signal");
  assert.equal(script.searches, 1, "the abort during the source wins over the question it returned");
});

test("the schema's depth caps come from the one table", () => {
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
    // A depth is a cap now, not a promise: the copy has to say "at most".
    assert.match(depth.description, new RegExp(value + " \\(at most " + RESEARCH_DEPTH_ROUNDS[value] + " round"));
  }
  assert.match(depth.description, /stops early when a round brings no new URLs/);
  // All three stop reasons live in one constant; a two-way or `correct` stop
  // missing from the model-facing copy would be a lie the loop tells.
  assert.match(depth.description, /the evidence is already enough/);
  assert.match(depth.description, /there is no new question/);
});
