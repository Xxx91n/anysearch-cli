// The research_web round loop: how many rounds run, what each one asks, how
// their results merge, and the arm state of the last readable round. Round 1
// asks the question verbatim; a later round exists only when the injected
// next-question source writes a new sentence. Lifted out of the MCP tool so
// the loop can be tested without a server; the tool keeps the argument check,
// the budget gate, the task/observation wrapper, the rendering and the error
// channels.
//
// Two windows point in opposite directions and must stay that way: the failure
// metadata is a union across rounds, while the arm lists describe only the last
// readable round. See docs/mcp-server.md for the host contract.
import type {
  AttributionReport,
  EnvelopeCredentialSources,
  FusedEnvelope,
  NormalizedResult,
  ProviderErrorClass,
  RoundReport,
  SearchOutcome,
  SearchReportCitation,
  VerticalSpec,
} from "@anysearch-cli/retriever";
import { isPartialPool, pickUnseenUrlResults, redactPaths, redactSecrets, redactedErrorText, writeStderrDiagnostic } from "@anysearch-cli/retriever";
import type { CompositionResult } from "./composition";
import { buildAttributionReport } from "./attribution";
import { envelopeArmLists, type EnvelopeArmLists } from "./envelope-arms";
import { envelopeGeneration } from "./envelope-generation";
import { researchRoundCount, type ResearchDepth } from "./research-depth";
import { buildRoundReport } from "./search-report";
import type { Query, RetrievalObservationSink } from "./ports";

/** The slices of the assembly the loop reads. A test fakes these four. */
export type ResearchRoundsEngine = Pick<
  CompositionResult,
  "retriever" | "credentialSources" | "providerBuildErrors" | "calibration"
>;

/** How many merged results the response carries.
 * Design: results and attribution read this one page — an evidence sourceKey
 * must name a row the caller received; the pool count stays in `totalResults`. */
const RESEARCH_RESULTS_SHOWN = 10;

/** Design: citations are the pool's first five and results its last ten —
 * the head holds the earliest rounds' rows, the tail the latest; the two
 * windows are deliberately not aligned. */
const RESEARCH_CITATIONS_SHOWN = 5;

/** What a round hands the next-question source. */
export interface NextQueryRound {
  /** The query this round sent, verbatim. */
  query: string;
  /** This round's own results, before cross-round dedupe. */
  results: NormalizedResult[];
  /** Every query already asked, trimmed for comparison; the first is the
   * question, and a later entry is a sentence the source wrote. */
  asked: readonly string[];
  /** The call's abort signal, so a source can stop when the caller leaves. */
  signal?: AbortSignal;
}

/**
 * Where the next round's question comes from: a new search sentence, or null
 * when there is none. Who writes it is the host's business (a model, later);
 * the kernel owns only the order and the stop rules. The source owns its own
 * timeout and cancellation: the kernel adds no clock around this await, so a
 * host that calls a model must bound it itself and honour `signal`. A query
 * already in `asked` is read as null — asking it again buys nothing.
 */
export type NextResearchQuery = (
  round: NextQueryRound,
) => string | null | Promise<string | null>;

export interface ResearchRoundsInput {
  question: string;
  depth: ResearchDepth;
  vertical?: VerticalSpec;
  taskBudget?: Query["taskBudget"];
  span?: RetrievalObservationSink;
  signal?: AbortSignal;
  engine: ResearchRoundsEngine;
  /** Round 1 always sends `question`. A later round runs only when this returns
   * a new sentence; absent means no source, so the call stops after round 1. */
  nextQuery?: NextResearchQuery;
  /**
   * Written with the rounds started so far after each round's search returns
   * (an aborted round counts). A throw leaves it readable by the caller.
   */
  progress: { rounds: number };
}

/** A round whose arm lists could not be read. Its results still merged. */
export interface ArmStateUnknown {
  round: number;
  message: string;
}

export interface ResearchRoundsResult {
  /** The batch the caller receives: the merged pool's last
   * RESEARCH_RESULTS_SHOWN. `attribution` is derived over this same array. */
  results: NormalizedResult[];
  /** Size of the merged pool, which can exceed `results.length`. */
  totalResults: number;
  /** The pool's first five — a separate window, kept as it was. */
  citations: SearchReportCitation[];
  /** Attribution re-derived over `results`, so its keys point into this array. */
  attribution: AttributionReport | null;
  /** Rounds actually started, including an aborted or unreadable one. */
  roundsStarted: number;
  /** One report per round whose arm lists could be read; a round cut off by the
   * caller or unreadable for its arm lists is not described here. */
  roundReports: RoundReport[];
  /** The call's verdict, from the merged pool plus the last readable round. */
  outcome: SearchOutcome | null;
  /** The last readable round's own verdict, null when none was readable. */
  lastRoundOutcome: SearchOutcome | null;
  lastRoundSufficiency?: Record<string, unknown>;
  lastRoundAbstain: NonNullable<FusedEnvelope["metadata"]["abstain"]> | null;
  /** Last readable round only, never a union. */
  providersQueried: string[];
  providersCancelled: string[];
  providerElapsedMs: Record<string, number>;
  /** Any readable round was cut short. Call-level, unlike the arm lists. */
  partial: boolean;
  armStateUnknown: ArmStateUnknown | null;
  /** Union across rounds. */
  failedProviders: string[];
  providerErrorClasses: Record<string, ProviderErrorClass>;
  providerErrorRetryAfterSeconds: Record<string, number>;
  /** At least one queried arm answered in some round. */
  anyProviderAnswered: boolean;
  /** The generation of the last round that ran, read before the abort check. */
  credentialSources: EnvelopeCredentialSources | null;
  providerBuildErrors: Record<string, string>;
}

export async function runResearchRounds(input: ResearchRoundsInput): Promise<ResearchRoundsResult> {
  const { question, depth, vertical, taskBudget, span, signal, engine } = input;
  const maxRounds = researchRoundCount(depth);
  // A reused object must not carry the previous call's count into this one.
  input.progress.rounds = 0;

  let allResults: NormalizedResult[] = [];
  let lastRoundSufficiency: Record<string, unknown> | undefined;
  // Arms asked and arms cut off, for the last readable round only: unioning
  // rounds would call an arm cancelled that answered later, and a round cut
  // short by the caller is `interrupted`'s story.
  let lastRoundQueried: string[] = [];
  let lastRoundCancelled: string[] = [];
  // The last READABLE round's table, same window as the arm lists above. A
  // round the caller aborted is dropped whole (the break runs before this
  // assignment), so the table can still be an earlier round's.
  let lastRoundProviderElapsedMs: Record<string, number> = {};
  let lastEnvelope: FusedEnvelope | null = null;
  // The credential generation follows the last round that actually ran, not an
  // earlier envelope whose arm lists happened to be readable.
  // The engine's startup record, in the shape the envelope helper reads. A
  // custom retriever that omits these fields falls back to it.
  const generationFallback = {
    credentialSources: engine.credentialSources,
    providerBuildErrors: engine.providerBuildErrors,
  };
  let lastCredentialSources: EnvelopeCredentialSources | null = null;
  let lastProviderBuildErrors: Record<string, string> = generationFallback.providerBuildErrors;
  // Any readable round that was cut short means the merged pool is missing
  // results, even when the last round came back whole. The arm list stays
  // last-round only; this flag is the call-level fact.
  let partial = false;
  let rounds = 0;
  const readableRounds: Array<{
    round: number;
    query: string;
    envelope: FusedEnvelope;
    arms: EnvelopeArmLists;
    providerBuildErrors: Record<string, string>;
  }> = [];
  const progress = input.progress;
  // Failure metadata is aggregated across rounds and exposed once on the merged
  // result — an arm that failed in any round counts, so this set is a union
  // while the arm lists above are last-round only. The two answer different
  // questions, and an arm can therefore appear in both: it failed early and was
  // cut off later. anyProviderAnswered pins "zero results with at least one
  // successful arm" as success, not outage.
  const failedProviders = new Set<string>();
  const providerErrorClasses: ResearchRoundsResult["providerErrorClasses"] = {};
  const providerErrorRetryAfterSeconds: Record<string, number> = {};
  let anyProviderAnswered = false;
  const seenUrls = new Set<string>();
  // Set when a round's envelope cannot be read for its arm lists: the round's
  // results are still merged, but its arm state is unknown.
  let armStateUnknown: ArmStateUnknown | null = null;
  // Every query already asked, trimmed for comparison. The first is the
  // question as asked; round 1 still goes out with the caller's exact bytes.
  const asked = new Set<string>([question.trim()]);
  let roundQuery = question;
  // Rounds dedupe on the URL identity using the same rule as the engine.
  const mergeNewResults = (envelope: FusedEnvelope): number => {
    const fresh = pickUnseenUrlResults(seenUrls, envelope.results ?? []);
    allResults = allResults.concat(fresh);
    return fresh.length;
  };

  for (let roundIndex = 0; roundIndex < maxRounds; roundIndex++) {
    const roundNo = roundIndex + 1;
    const envelope = await engine.retriever.search({
      query: roundQuery,
      mode: "deep" as const,
      maxResults: 10,
      ...(vertical ? { vertical } : {}),
      ...(taskBudget ? { taskBudget } : {}),
      span,
      signal,
    });
    rounds++;
    progress.rounds = rounds;
    // A custom RetrieverPort may omit these; the shared helper falls back to
    // the record captured before the loop and keeps the key present.
    const generation = envelopeGeneration(envelope, generationFallback);
    lastCredentialSources = generation.credentialSources;
    lastProviderBuildErrors = generation.providerBuildErrors;
    // #209: a cancelled research call stops after the aborted round — no
    // further provider quota, no post-cancellation work. The generation above
    // is read first on purpose (#715): a round that ran still reports the
    // credentials it used.
    if (signal?.aborted) break;
    let arms: EnvelopeArmLists;
    try {
      arms = envelopeArmLists(envelope.metadata, "research_web round " + roundNo);
    } catch (e) {
      // One round's arm lists are unreadable. Merge what that round did
      // return, stop spending, and let the response name the round: an earlier
      // round's paid results are not this round's to throw away.
      // Host-facing: this text reaches toolError and structuredContent, so it
      // gets the pair llm-failure.ts uses — paths go, setting names stay.
      armStateUnknown = {
        round: roundNo,
        message: redactSecrets(redactPaths(e instanceof Error ? e.message : String(e)), { keepEnvNames: true }),
      };
      mergeNewResults(envelope);
      break;
    }
    // Only a readable round may hand over its sufficiency, abstain and
    // attribution: read after the arm lists, a broken round would pair its
    // verdict with the round before it.
    lastRoundSufficiency = envelope.metadata?.sufficiency as unknown as Record<string, unknown> | undefined;
    lastEnvelope = envelope;
    const { queried: queriedProviders, cancelled: cancelledProviders, failed: roundFailed } = arms;
    // Overwritten every round: the last readable round wins, the same round
    // abstain and sufficiency describe.
    lastRoundQueried = queriedProviders;
    lastRoundCancelled = cancelledProviders;
    partial = partial || isPartialPool(cancelledProviders);
    lastRoundProviderElapsedMs = envelope.metadata?.providerElapsedMs ?? {};
    readableRounds.push({
      round: roundNo,
      query: roundQuery,
      envelope,
      arms,
      providerBuildErrors: generation.providerBuildErrors,
    });
    for (const id of roundFailed) failedProviders.add(id);
    Object.assign(providerErrorClasses, envelope.metadata?.providerErrorClasses ?? {});
    // Follows each arm's latest failure: overwrite when it gave a number, drop
    // when it failed again without one, keep the last otherwise
    // (providerErrorClasses above accumulates the same way).
    for (const id of roundFailed) {
      const wait = envelope.metadata?.providerErrorRetryAfterSeconds?.[id];
      if (wait !== undefined) providerErrorRetryAfterSeconds[id] = wait;
      else delete providerErrorRetryAfterSeconds[id];
    }
    if (queriedProviders.some((id) => !roundFailed.includes(id) && !cancelledProviders.includes(id))) {
      anyProviderAnswered = true;
    }

    // Stop order, cheapest first: the caller's cancellation already returned
    // above; a round that brought no new URL bought nothing; a `correct`
    // verdict says the evidence is enough; only then is it worth asking for a
    // new question.
    const fresh = mergeNewResults(envelope);
    if (fresh === 0) break;
    if (envelope.metadata?.sufficiency?.verdict === "correct") break;
    // A question asked after the last allowed round would never run, so the
    // cap is checked before the source: no extra model call for a round the
    // depth cannot start.
    if (roundNo >= maxRounds) break;
    let next: string | null | undefined;
    try {
      next = await input.nextQuery?.({
        query: roundQuery,
        // A copy: a source that sorts or filters in place must not reorder the
        // round's own envelope, which the merge and the report still read.
        results: [...(envelope.results ?? [])],
        asked: [...asked],
        ...(signal ? { signal } : {}),
      });
    } catch (e) {
      // The question source is best-effort: a host model that times out or
      // throws must not cost the caller the material already merged. No
      // sentence means no next round, the same as an empty answer. The note
      // goes through the guarded writer: a closed stderr must not crash either.
      next = null;
      writeStderrDiagnostic("[anysearch] research next-question source failed: " + redactedErrorText(e) + "\n");
    }
    // #209 still holds across the host await: a caller who left while the
    // source was writing gets no further round.
    if (signal?.aborted) break;
    // No source, no question, or a repeat: stop rather than pay for it. A
    // non-string is no question; a padded copy is still a repeat.
    const sentence = typeof next === "string" ? next.trim() : "";
    if (sentence.length === 0 || asked.has(sentence)) break;
    asked.add(sentence);
    roundQuery = sentence;
  }

  const lastRoundOutcome: SearchOutcome | null = lastEnvelope ? lastEnvelope.metadata.outcome : null;
  // This call's verdict. `failed` and `cancelled` both describe a round that
  // came back empty, and the docs table ties them to "nothing came back" — a
  // call holding merged results ended with an answer, whatever the last round
  // said. With nothing in hand, a dead last round is the call's `empty` when an
  // arm answered earlier. The dead and cut-off arms still ride
  // providersFailed / providersCancelled.
  let outcome: SearchOutcome | null = lastRoundOutcome;
  if (allResults.length > 0) outcome = "answer";
  else if (lastRoundOutcome === "failed") outcome = "empty";

  // Design: the response carries the merged pool's last page, and attribution
  // is re-derived over that same array — an evidence sourceKey must index a row
  // the caller received. `totalResults` keeps the pool count.
  const displayed = allResults.slice(-RESEARCH_RESULTS_SHOWN);

  const deriveAttribution = (envelope: FusedEnvelope) => buildAttributionReport(
    { ...envelope, results: displayed },
    { ...(engine.calibration ? { calibration: engine.calibration } : {}) },
  );

  let attribution: AttributionReport | null = null;
  if (lastEnvelope?.attribution) {
    attribution = deriveAttribution(lastEnvelope);
  }

  // Design: only a round whose arm lists could be read gets a report, and it is
  // built after the display window is known. A round's raw engine attribution
  // indexes that round's own pool, whose rows the caller never receives, so it
  // is re-derived over the returned batch; the last round reuses the call-level
  // report already computed from the same input.
  const roundReports: RoundReport[] = readableRounds.map(({ round, query, envelope, arms, providerBuildErrors }, index) => {
    const report = buildRoundReport({ envelope, arms, providerBuildErrors, round, query });
    if (envelope.attribution) {
      report.attribution = index === readableRounds.length - 1 && attribution
        ? attribution
        : deriveAttribution(envelope);
    }
    return report;
  });

  return {
    results: displayed,
    totalResults: allResults.length,
    citations: allResults
      .slice(0, RESEARCH_CITATIONS_SHOWN)
      .map((r) => ({ title: r.title, url: r.url, source: r.source })),
    attribution,
    roundsStarted: rounds,
    roundReports,
    outcome,
    lastRoundOutcome,
    lastRoundSufficiency,
    // The last readable round's marker — the same round sufficiency describes,
    // never a union. An interrupted round's envelope is not trusted, so a
    // caller that aborts during the first round leaves the verdict null.
    lastRoundAbstain: lastEnvelope?.metadata?.abstain ?? null,
    providersQueried: lastRoundQueried,
    providersCancelled: lastRoundCancelled,
    providerElapsedMs: lastRoundProviderElapsedMs,
    partial,
    armStateUnknown,
    failedProviders: [...failedProviders],
    providerErrorClasses,
    providerErrorRetryAfterSeconds,
    anyProviderAnswered,
    credentialSources: lastCredentialSources,
    providerBuildErrors: lastProviderBuildErrors,
  };
}
