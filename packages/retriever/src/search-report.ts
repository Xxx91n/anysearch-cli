// One search's report and the pure serializers every surface calls.
//
// Types live here because both hosts read them; the facts only the engine
// knows — deadline, credential-generation fallback, build errors — are filled
// by kernel's assembleSearchReport, so this module stays a pure function over
// a report value.
import type { AttributionReport } from "./attribution";
import type {
  AbstainMarker,
  EnvelopeCredentialFileFault,
  EnvelopeCredentialSources,
  FusionProvenance,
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
  /** Env-gated eval provenance (`ANS_ARM_SNAPSHOT=1`). Only the CLI view
   * publishes it; the MCP halves never did. */
  fusion?: SearchFusionSnapshot | null;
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

/** The web fusion provenance the eval channel snapshots. `null` is the old
 * document's placeholder when the engine wrote none. */
export type SearchFusionSnapshot = FusionProvenance & {
  nativeScores: Record<string, Record<string, number>>;
};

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

/** One page of results every surface publishes. The CLI asks providers for
 * exactly this many, so its frozen `results` array is the whole page rather
 * than a truncated view of a larger pool. */
export const SEARCH_RESULT_PAGE = 10;

/** `ans search --json`'s document. Its bytes were frozen before the report
 * existed (#831), so the keys are all-or-nothing and keep the historical
 * order; this is the only place the CLI shape is written down, and it reads
 * the report like every other surface. */
export type SerializedCliSearchReport = {
  query: string;
  mode: string;
  requestTimeoutMs: number;
  deadlineMs: number;
  results: NormalizedResult[];
  providersFailed: string[];
  providersQueried: string[];
  providersCancelled: string[];
  partial: boolean;
  providerElapsedMs: Record<string, number>;
  providerErrorClasses: Record<string, ProviderErrorClass>;
  providerBuildErrors: Record<string, string>;
  credentialSources: EnvelopeCredentialSources | null;
  answers: string[];
  sufficiency: SufficiencySignal | null;
  attribution: AttributionReport | null;
  abstain: AbstainMarker | null;
  outcome: SearchOutcome;
  vertical: VerticalSpec | null;
  fusion?: SearchFusionSnapshot | null;
};

/** The four failure keys a successful result carries. They only appear when an
 * arm failed or a build failed; a clean result has none of them. */
export type FailureWireFields = Required<
  Pick<SerializedSearchReport, "providersFailed" | "providerErrorClasses" | "providerBuildErrors">
> & Pick<SerializedSearchReport, "providerErrorHints">;

/**
 * Returns undefined when no arm failed and no arm failed to build; otherwise
 * the four wire keys. `hints` arrives precomputed because only the kernel owns
 * the remedy table.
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

function armStateFields(
  coverage: SearchReport["coverage"],
): Pick<SerializedSearchReport, "partial" | "armStateUnknown"> {
  if (coverage.armStateUnknown) return { armStateUnknown: coverage.armStateUnknown };
  if (coverage.partial === "unknown") return {};
  return { partial: coverage.partial };
}

/**
 * Both serializers read exactly one round today. Failing loudly beats
 * silently publishing the last round; `research_web` gets its own multi-round
 * mapping when it migrates.
 */
function soleRound(report: SearchReport): RoundReport {
  if (report.rounds.length !== 1) {
    throw new Error(report.rounds.length === 0
      ? "search report has no rounds"
      : "search report has more than one round; rounds[] is not serialized yet");
  }
  return report.rounds[0];
}

/**
 * The values both wire views publish, derived once here so a field's source
 * cannot drift between them. Each view still owns its key order and its
 * placeholder rules (the CLI's bytes are a frozen contract).
 */
function sharedWireValues(report: SearchReport, round: RoundReport) {
  const detail = report.detail;
  return {
    results: detail?.results ?? [],
    answers: detail?.answers ?? [],
    providersQueried: round.arms.queried,
    providersCancelled: round.arms.cancelled,
    providerElapsedMs: round.timing.providerElapsedMs,
    credentialSources: report.credentials.generation,
    sufficiency: round.sufficiency,
    attribution: round.attribution,
    abstain: report.verdict.abstain,
    outcome: report.verdict.outcome,
    vertical: report.input.vertical,
  };
}

/**
 * The MCP serializer. Same report in, one wire object out. The text half keeps
 * the three null placeholders (attribution, abstain, vertical) so a model
 * reading only the text never has to tell "absent" from "this build forgot";
 * the structured half omits them when absent. That is the only difference.
 * Field order follows the historical text half, so moving onto this function
 * does not reorder output.
 */
export function serializeSearchReport(report: SearchReport, surface: SearchReportSurface = "text"): SerializedSearchReport {
  // Design: this serializer projects exactly one round. search_web is the only
  // caller; research_web's per-round `rounds[]` output lands in its own
  // migration. Until then a multi-round report fails loudly instead of
  // silently serializing only the last round. The failure fields stay the
  // call-level union.
  const round = soleRound(report);
  const detail = report.detail;
  const shared = sharedWireValues(report, round);
  const failures = failureFields(report, round.arms.buildErrors, round.errorClasses);
  const attribution = shared.attribution ?? null;
  const abstain = shared.abstain ?? null;
  const vertical = shared.vertical ?? null;
  return {
    ...(report.input.query !== undefined ? { query: report.input.query } : {}),
    ...(report.input.question !== undefined ? { question: report.input.question } : {}),
    ...(report.input.depth !== undefined ? { depth: report.input.depth } : {}),
    totalResults: report.coverage.total,
    showing: report.coverage.shown,
    results: shared.results,
    ...(detail?.citations ? { citations: detail.citations } : {}),
    answers: shared.answers,
    answersAvailable: detail?.answersAvailable ?? false,
    providerAnswers: detail?.providerAnswers ?? [],
    providersQueried: shared.providersQueried,
    providersCancelled: shared.providersCancelled,
    // "unknown" means the arm state could not be read; false would claim a
    // complete pool, so the key is left out and armStateUnknown names the round.
    ...armStateFields(report.coverage),
    deadlineMs: report.timing.deadlineMs,
    providerElapsedMs: shared.providerElapsedMs,
    credentialSources: shared.credentialSources,
    ...(surface === "text" || attribution !== null ? { attribution } : {}),
    ...(surface === "text" || abstain !== null ? { abstain } : {}),
    outcome: shared.outcome,
    ...(surface === "text" || vertical !== null ? { vertical } : {}),
    ...(shared.sufficiency !== undefined ? { sufficiency: shared.sufficiency } : {}),
    ...(report.verdict.interrupted ? { interrupted: true as const } : {}),
    ...(failures ?? {}),
  };
}

/**
 * The CLI `--json` view. Same report, the bytes `ans search --json` published
 * before it moved onto the report (#831). That document is all-or-nothing —
 * empty failure maps, `null` placeholders, and both deadline names are always
 * present — so it cannot reuse the MCP text view's "add only when there is a
 * value" rules. Keeping the view here means the command no longer picks
 * envelope fields itself.
 */
export function serializeCliSearchReport(report: SearchReport): SerializedCliSearchReport {
  const round = soleRound(report);
  const detail = report.detail;
  const shared = sharedWireValues(report, round);
  // The CLI always had a crude boolean here. "unknown" cannot be published
  // honestly, and the command's arm-list guard already refuses that envelope;
  // throwing keeps a hand-built report from claiming a complete pool.
  const partial = report.coverage.partial;
  if (partial === "unknown") {
    throw new Error("cli search report cannot publish an unknown arm state");
  }
  return {
    query: report.input.query ?? "",
    // Every search names its mode; the fallback exists only so a hand-built
    // report still gets the historical key.
    mode: report.input.mode ?? "fast",
    // The eval harness reads requestTimeoutMs; deadlineMs is the report's own
    // name for the same per-round budget.
    requestTimeoutMs: report.timing.deadlineMs,
    deadlineMs: report.timing.deadlineMs,
    results: shared.results,
    providersFailed: round.arms.failed,
    providersQueried: shared.providersQueried,
    providersCancelled: shared.providersCancelled,
    partial,
    providerElapsedMs: shared.providerElapsedMs,
    // The engine's whole class map, exactly as the command spread it before:
    // {} rather than absent when nothing failed.
    providerErrorClasses: round.errorClasses ?? {},
    providerBuildErrors: round.arms.buildErrors,
    credentialSources: shared.credentialSources,
    answers: shared.answers,
    sufficiency: shared.sufficiency ?? null,
    attribution: shared.attribution ?? null,
    abstain: shared.abstain ?? null,
    outcome: shared.outcome,
    vertical: shared.vertical ?? null,
    // Env-gated eval provenance: absent unless the command asked the report
    // for it, and last so the historical byte order holds.
    ...(detail !== undefined && "fusion" in detail ? { fusion: detail.fusion } : {}),
  };
}
