// One search's report, and the one pure serializer every surface calls.
//
// Design: the report is the value both halves of a tool response come from.
// Types live here (retriever) because both hosts read them; the facts only the
// engine knows — deadline, credential-generation fallback, build errors — are
// filled by kernel's assembleSearchReport, so this module stays a pure function
// over a report value.
import type { AttributionReport } from "./attribution";
import type {
  AbstainMarker,
  EnvelopeCredentialFileFault,
  EnvelopeCredentialSources,
  NormalizedResult,
  ProviderAnswer,
  ProviderErrorClass,
  SufficiencySignal,
  VerticalSpec,
} from "./contract";
import type { SearchOutcome } from "./outcome";

/** One arm's failure, as the report keeps it. `errorClass` may be absent: a
 * failed arm the engine could not classify stays unclassified rather than
 * gaining an invented tag, and the wire keeps that hole. */
export interface FailureEntry {
  provider: string;
  errorClass?: ProviderErrorClass;
  retryAfterSeconds?: number;
  /** The plain-language remedy, already filled by the kernel's hint table. */
  hint?: string;
}

/** One fanout's arm bookkeeping. `buildErrors` are construction-time facts
 * from the credential generation, not runtime failures. */
export interface RoundArms {
  queried: string[];
  answered: string[];
  failed: string[];
  cancelled: string[];
  buildErrors: Record<string, string>;
}

/** What one round did, told on its own. `search_web` has exactly one of these;
 * `research_web` has one per round. The call-level `failures` is the union. */
export interface RoundReport {
  /** 1-based, the number a reader sees. */
  round: number;
  arms: RoundArms;
  /** This round's failures. The whole call's union lives on SearchReport. */
  failures: FailureEntry[];
  /** The engine's class channel exactly as written, whole map — `failures`
   * names only the arms that failed, and a host envelope may carry more. */
  errorClasses?: Record<string, ProviderErrorClass>;
  timing: { elapsedMs: number; providerElapsedMs: Record<string, number> };
  outcome: SearchOutcome;
  sufficiency?: SufficiencySignal;
  abstain?: AbstainMarker;
  attribution?: AttributionReport;
}

/** The windows this report publishes: a page of results, the answers, and
 * whatever citations the surface renders. Counts and arm facts stay above. */
export interface SearchReportCitation {
  title: string;
  url: string;
  source: string;
}

export interface SearchReportDetail {
  results: NormalizedResult[];
  answers?: string[];
  answersAvailable?: boolean;
  providerAnswers?: ProviderAnswer[];
  citations?: SearchReportCitation[];
}

export interface SearchReport {
  input: {
    query?: string;
    question?: string;
    mode?: string;
    depth?: string;
    vertical?: VerticalSpec | null;
  };
  verdict: { outcome: SearchOutcome; abstain?: AbstainMarker; interrupted?: true };
  rounds: RoundReport[];
  /** The whole call: across-round union. For `search_web`, the one round. */
  failures: FailureEntry[];
  coverage: {
    partial: boolean | "unknown";
    armStateUnknown?: { round: number; message: string };
    total: number;
    shown: number;
  };
  /** `deadlineMs` is the per-round budget. */
  timing: { elapsedMs: number; deadlineMs: number };
  credentials: { generation: EnvelopeCredentialSources | null; fileFault?: EnvelopeCredentialFileFault };
  detail?: SearchReportDetail;
}

/** One serialized report object. The text half is this object as JSON; the
 * structured half is the same object with the null placeholders dropped, which
 * is the only difference the wire contract allows.
 *
 * A type alias, not an interface: an interface has no implicit index signature,
 * so it would not assign to the SDK's `Record<string, unknown>` structured
 * content slot, while this object type does. */
export type SerializedSearchReport = {
  query?: string;
  question?: string;
  depth?: string;
  totalResults: number;
  showing: number;
  results: NormalizedResult[];
  citations?: SearchReportCitation[];
  answers: string[];
  answersAvailable: boolean;
  providerAnswers: ProviderAnswer[];
  providersQueried: string[];
  providersCancelled: string[];
  partial?: boolean;
  deadlineMs: number;
  providerElapsedMs: Record<string, number>;
  credentialSources: EnvelopeCredentialSources | null;
  attribution?: AttributionReport | null;
  abstain?: AbstainMarker | null;
  outcome: SearchOutcome;
  vertical?: VerticalSpec | null;
  sufficiency?: SufficiencySignal;
  interrupted?: true;
  providersFailed?: string[];
  providerErrorClasses?: Record<string, ProviderErrorClass>;
  providerErrorHints?: Record<string, string>;
  providerBuildErrors?: Record<string, string>;
  armStateUnknown?: { round: number; message: string };
};

export type SearchReportSurface = "text" | "structured";

/** The four frozen wire keys for a degraded fanout, or undefined when nothing
 * failed and every arm built. */
export type FailureWireFields = Pick<
  SerializedSearchReport,
  "providersFailed" | "providerErrorClasses" | "providerErrorHints" | "providerBuildErrors"
>;

/**
 * Design: the one mapping from arm facts to the failure keys. The report
 * serializer and apps/mcp's `providerFailureMetadata` both call this, so a
 * change to the gating, the maps, or the hint slot cannot land in one surface
 * alone. `hints` is passed in because only the kernel owns the remedy table.
 */
export function failureWireFields(input: {
  failed: readonly string[];
  classes?: Record<string, ProviderErrorClass>;
  hints?: Record<string, string>;
  buildErrors?: Record<string, string>;
}): FailureWireFields | undefined {
  const buildErrors = input.buildErrors ?? {};
  if (input.failed.length === 0 && Object.keys(buildErrors).length === 0) return undefined;
  const classes = input.classes ?? {};
  const hints = input.hints ?? {};
  return {
    providersFailed: [...input.failed],
    providerErrorClasses: { ...classes },
    ...(Object.keys(hints).length > 0 ? { providerErrorHints: { ...hints } } : {}),
    providerBuildErrors: { ...buildErrors },
  };
}

/**
 * The two halves' one sanctioned difference lives in `placeholders` inside
 * `serializeSearchReport`: the text half always writes those keys (null when
 * absent) so a model reading only the text never has to tell "absent" from
 * "this build forgot"; the structured half omits them when absent. Do not add
 * per-surface field lists anywhere else.
 */

function failureFields(
  report: SearchReport,
  buildErrors: Record<string, string>,
  engineClasses: Record<string, ProviderErrorClass> | undefined,
): FailureWireFields | undefined {
  const derivedClasses: Record<string, ProviderErrorClass> = {};
  const hints: Record<string, string> = {};
  for (const failure of report.failures) {
    if (failure.errorClass !== undefined) derivedClasses[failure.provider] = failure.errorClass;
    if (failure.hint !== undefined) hints[failure.provider] = failure.hint;
  }
  return failureWireFields({
    failed: report.failures.map((failure) => failure.provider),
    // The engine's own map wins when the report kept it: an entry for an arm
    // that did not fail rides along exactly as the old projection spread it.
    classes: engineClasses ?? derivedClasses,
    hints,
    buildErrors,
  });
}

/**
 * The one serializer. Same report in, one wire object out; the surface picks
 * the null-placeholder rule above and nothing else. Field order follows the
 * historical text half so moving onto this function does not reorder output.
 */
export function serializeSearchReport(report: SearchReport, surface: SearchReportSurface = "text"): SerializedSearchReport {
  // Design: this serializer projects exactly one round. search_web is the only
  // caller; research_web's per-round `rounds[]` output lands in its own
  // migration. Until then a multi-round report fails loudly instead of
  // silently serializing only the last round. The failure fields stay the
  // call-level union.
  if (report.rounds.length !== 1) {
    throw new Error(report.rounds.length === 0
      ? "search report has no rounds"
      : "search report has more than one round; rounds[] is not serialized yet");
  }
  const round = report.rounds[0];
  const detail = report.detail;
  const failures = failureFields(report, round.arms.buildErrors, round.errorClasses);
  const attribution = round.attribution ?? null;
  const abstain = report.verdict.abstain ?? null;
  const vertical = report.input.vertical ?? null;
  // The explicit null-placeholder table: the text half keeps these keys, the
  // structured half drops a null. This is the only difference between the two
  // serializations of the same report value.
  const placeholders = { attribution, abstain, vertical };
  // Field order follows the historical text half, so moving onto this function
  // does not reorder its output. The structured half uses the same order: one
  // serializer, one shape, the placeholders below pick what is emitted.
  return {
    ...(report.input.query !== undefined ? { query: report.input.query } : {}),
    ...(report.input.question !== undefined ? { question: report.input.question } : {}),
    ...(report.input.depth !== undefined ? { depth: report.input.depth } : {}),
    totalResults: report.coverage.total,
    showing: report.coverage.shown,
    results: detail?.results ?? [],
    ...(detail?.citations ? { citations: detail.citations } : {}),
    answers: detail?.answers ?? [],
    answersAvailable: detail?.answersAvailable ?? false,
    providerAnswers: detail?.providerAnswers ?? [],
    providersQueried: round.arms.queried,
    providersCancelled: round.arms.cancelled,
    // "unknown" means the arm state could not be read; false would claim a
    // complete pool, so the key is left out and armStateUnknown names the round.
    ...(report.coverage.armStateUnknown
      ? { armStateUnknown: report.coverage.armStateUnknown }
      : report.coverage.partial === "unknown"
        ? {}
        : { partial: report.coverage.partial }),
    deadlineMs: report.timing.deadlineMs,
    providerElapsedMs: round.timing.providerElapsedMs,
    credentialSources: report.credentials.generation,
    ...(surface === "text" || placeholders.attribution !== null ? { attribution } : {}),
    ...(surface === "text" || placeholders.abstain !== null ? { abstain } : {}),
    outcome: report.verdict.outcome,
    ...(surface === "text" || placeholders.vertical !== null ? { vertical } : {}),
    ...(round.sufficiency !== undefined ? { sufficiency: round.sufficiency } : {}),
    ...(report.verdict.interrupted ? { interrupted: true as const } : {}),
    ...(failures ?? {}),
  };
}
