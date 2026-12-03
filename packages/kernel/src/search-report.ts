// Assemble one fanout's envelope into a SearchReport.
//
// Design: the retriever owns the report types and the serializer, but three
// facts live only in the wiring around the engine — the deadline the fanout
// ran with, the credential generation's fallback when an envelope omits it,
// and the construction-time build errors. Filling them here keeps the report
// a pure value and keeps the serializer free of engine knowledge.
import type { FusedEnvelope, SearchReport, SearchReportDetail, FailureEntry, RoundReport } from "@anysearch-cli/retriever";
import { isPartialPool, SEARCH_RESULT_PAGE } from "@anysearch-cli/retriever";
import { envelopeArmLists, type EnvelopeArmLists } from "./envelope-arms";
import { envelopeGeneration } from "./envelope-generation";
import { providerErrorHints } from "./provider-error-hints";
import { reportedDeadlineMs } from "./composition";
import type { CompositionResult } from "./composition";

/** The engine facts a report needs; narrower than the whole composition result
 * so a test can pass only what the assembly reads. */
export type SearchReportEngine = Pick<
  CompositionResult,
  "requestTimeoutMs" | "retriever" | "credentialSources" | "providerBuildErrors"
>;

export interface AssembleSearchReportInput {
  envelope: FusedEnvelope;
  engine: SearchReportEngine;
  input: SearchReport["input"];
  /** True when the caller aborted, or the envelope's verdict is `cancelled`. */
  interrupted?: boolean;
  /** Names the caller in a malformed-envelope error, e.g. "search_web". */
  where?: string;
  /** 1-based round number; search_web is round 1. */
  round?: number;
  /** Extra `detail` windows only this surface publishes, e.g. the CLI's
   * env-gated arm snapshot. Merged after the report's own windows so the
   * report stays the only input to every serializer. */
  extraDetail?: Required<Pick<SearchReportDetail, "fusion">>;
}

function reportFailures(envelope: FusedEnvelope, failed: string[]): FailureEntry[] {
  const classes = envelope.metadata.providerErrorClasses;
  const retryAfter = envelope.metadata.providerErrorRetryAfterSeconds;
  const hints = providerErrorHints(failed, classes, retryAfter);
  return failed.map((provider) => {
    const errorClass = classes?.[provider];
    const wait = retryAfter?.[provider];
    return {
      provider,
      ...(errorClass !== undefined ? { errorClass } : {}),
      ...(wait !== undefined ? { retryAfterSeconds: wait } : {}),
      ...(hints[provider] !== undefined ? { hint: hints[provider] } : {}),
    };
  });
}

function reportDetail(envelope: FusedEnvelope): SearchReportDetail {
  return {
    results: envelope.results.slice(0, SEARCH_RESULT_PAGE),
    answers: envelope.answers ?? [],
    answersAvailable: envelope.metadata.answersAvailable ?? false,
    providerAnswers: envelope.metadata.providerAnswers ?? [],
  };
}

/** What one round did, as a report value. Both hosts build it from facts they
 * already read: the arm lists, that round's build errors and its 1-based
 * number. Kept here so the per-round wire has one producer, not one per tool. */
export function buildRoundReport(args: {
  envelope: FusedEnvelope;
  arms: EnvelopeArmLists;
  providerBuildErrors: Record<string, string>;
  /** 1-based, the number a reader sees. */
  round: number;
}): RoundReport {
  const { envelope, arms, providerBuildErrors, round } = args;
  const answered = arms.queried.filter(
    (id) => !arms.failed.includes(id) && !arms.cancelled.includes(id),
  );
  return {
    round,
    arms: {
      queried: arms.queried,
      answered,
      failed: arms.failed,
      cancelled: arms.cancelled,
      buildErrors: providerBuildErrors,
    },
    failures: reportFailures(envelope, arms.failed),
    ...(envelope.metadata.providerErrorClasses !== undefined ? { errorClasses: envelope.metadata.providerErrorClasses } : {}),
    timing: {
      elapsedMs: envelope.metadata.elapsedMs,
      providerElapsedMs: envelope.metadata.providerElapsedMs ?? {},
    },
    outcome: envelope.metadata.outcome,
    ...(envelope.metadata.sufficiency !== undefined ? { sufficiency: envelope.metadata.sufficiency } : {}),
    ...(envelope.metadata.abstain !== undefined ? { abstain: envelope.metadata.abstain } : {}),
    ...(envelope.attribution !== undefined ? { attribution: envelope.attribution } : {}),
  };
}

export function assembleSearchReport(args: AssembleSearchReportInput): SearchReport {
  const { envelope, engine, input, interrupted, where, round = 1, extraDetail } = args;
  const arms = envelopeArmLists(envelope.metadata, where);
  const generation = envelopeGeneration(envelope, engine);
  const detail = reportDetail(envelope);
  const credentials = generation.credentialSources;
  const fileFault = credentials?.status === "resolved" ? credentials.credentialFileFault : undefined;
  const roundReport = buildRoundReport({ envelope, arms, providerBuildErrors: generation.providerBuildErrors, round });
  return {
    input,
    verdict: {
      outcome: envelope.metadata.outcome,
      ...(envelope.metadata.abstain !== undefined ? { abstain: envelope.metadata.abstain } : {}),
      ...(interrupted ? { interrupted: true as const } : {}),
    },
    rounds: [roundReport],
    failures: roundReport.failures,
    coverage: {
      partial: isPartialPool(arms.cancelled),
      total: envelope.results.length,
      shown: detail.results.length,
    },
    timing: {
      elapsedMs: envelope.metadata.elapsedMs,
      deadlineMs: reportedDeadlineMs(engine),
    },
    credentials: {
      generation: credentials,
      ...(fileFault !== undefined ? { fileFault } : {}),
    },
    detail: { ...detail, ...(extraDetail ?? {}) },
  };
}
