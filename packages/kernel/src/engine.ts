// Retrieval engine: bounded budget + serialized sufficiency-gate + fanout convergence + RRF fusion.
// decision 4: Budget in store layer (BudgetLedger), sufficiency gate in retriever fanout layer.
// atomcode research (paperfoot source-level): JoinSet completion-order collect,
// request-level deadline + abort_all + drain, providers_cancelled distinct state, RRF(k=60) fusion.
// JS adaptation: Promise.all + Promise.race + AbortController; the deadline runs from fan-out.

import type { SearchProvider, SearchRequest, NormalizedResult, FusedEnvelope, SufficiencySignal, ProviderAnswer, WebProviderLedger, ProviderEnvelope, ProviderErrorClass, AbstainReason } from "@anysearch-cli/retriever";
import { rrfRank, FUSION_REGISTRY, SCORE_KIND, sanitizeRetrieved, decideUrlPolicy, type UrlPolicyDecision, canonicalizeVertical, classifyProviderError, providerErrorClassOf, providerErrorText, retryAfterSeconds, classifySearchOutcome, isPositiveWholeInt, normalizeUrlIdentity } from "@anysearch-cli/retriever";
import { randomUUID } from "node:crypto";
import type { Query, RetrieverPort } from "./ports";
import type { BudgetLedgerPort, ResumeAnchorsPort } from "./ports";
import { attachAttribution, applyJudgeEscalation, type JudgeFn } from "./attribution";
import type { AttributionCalibration } from "./calibrate";
import { TaskBudgetRejectedError } from "./budget-error";
import type { CredentialSources } from "./credential-sources";

// Sufficiency gate config: minimum quality thresholds for a search result.
// atomcode research: min angles (providers) / min fetches (results) / min domains / cross-engine verify.
export interface SufficiencyGate {
  minProviders: number;       // min providers that must return results (e.g. 2)
  minResults: number;         // min total unique results (e.g. 5)
  minDomains: number;        // min unique domains (e.g. 3)
  crossEngineVerify: boolean; // require at least 2 providers returning overlapping URLs
}

// Default sufficiency gate (atomcode research protocol + TeamLoop loop).
export const DEFAULT_GATE: SufficiencyGate = {
  minProviders: 2,
  minResults: 5,
  minDomains: 3,
  crossEngineVerify: true,
};

// Default 4s per-fanout deadline; 8s is the shared per-fanout budget used by
// MCP tools and `ans chat` (multi-round calls apply it per round). setTimeout
// caps at 2^31-1, so the constructor rejects non-integers, <=0, and larger values.
const DEFAULT_REQUEST_TIMEOUT_MS = 4000;
const PROGRAM_REQUEST_TIMEOUT_MS = 8000;
const MAX_REQUEST_TIMEOUT_MS = 2_147_483_647;
export { DEFAULT_REQUEST_TIMEOUT_MS, PROGRAM_REQUEST_TIMEOUT_MS, MAX_REQUEST_TIMEOUT_MS };

/** A provider id names one live arm; later duplicates replace earlier ones. */
function uniqueById(providers: SearchProvider[]): SearchProvider[] {
  const byId = new Map<string, SearchProvider>();
  for (const provider of providers) byId.set(provider.id, provider);
  return [...byId.values()];
}

/**
 * One credential generation: the provider arms built from one resolution plus
 * the record of where their keys came from. A fanout uses exactly the snapshot
 * handed to it, so a concurrent refresh cannot relabel results that ran on the
 * previous keys.
 */
export interface ProviderGeneration {
  providers: SearchProvider[];
  /** Absent when no `searchCredentials` seam was configured. */
  credentialSources?: CredentialSources;
  providerBuildErrors: Record<string, string>;
}

// Extract domain from URL for sufficiency gate domain counting.
function extractDomain(url: string): string {
  try {
    // Handle normalized URLs without protocol (e.g. "a.com/1" after normalizeUrlIdentity).
    const withProto = url.includes("://") ? url : "https://" + url;
    return new URL(withProto).host.replace(/^www\./, "");
  } catch {
    return "";
  }
}


// computeSufficiency pure function — single computation source, dual output.
// control: internal fanout early-stop booleans (SufficiencyGate config stays as internal threshold).
// mvs: MVSS four-segment signal written to FusedEnvelope.metadata for external consumption.
// Academic: Fagin TA (PODS 2001) threshold early-stop + epsilon-approximation dual-use;
// CRAG same confidence dual-use; Qdrant discipline: same statistic computed twice = redundant.
export interface SufficiencyResult {
  control: {
    gatePassed: boolean;
    crossEngineOk: boolean;
    sufficiencyPassed: boolean;
  };
  mvs: SufficiencySignal;
}

// Resume Anchoring write side landed in #106 (T7 decision #93): a search that
// reaches this point attempts one append-only "sufficiency" resume_anchor write
// via the injected ResumeAnchorsPort, after computeSufficiency and before the
// envelope assembles (see the Design note at the write site). It is an attempt,
// not a guaranteed row: early throws (no providers / budget exceeded) write
// nothing, it needs both anchors and sessionId, a store error is logged without
// failing the search, and the store skips secret-matching payloads.
// computeSufficiency itself stays a pure single-computation source with no I/O.
// Read side stays out of the engine (#93 ruling, reaffirmed in #186 decision 10;
// decision 8 makes recovery digest injection, not mechanical replay). The digest
// is built and injected by the kernel memory pipeline (#189); this file still
// only writes the anchor.
export function computeSufficiency(
  rankedResults: NormalizedResult[],
  providerLists: string[][],
  gate: SufficiencyGate,
  rrfRanks: number[] = [],
  providerScores: Record<string, number[]> = {},
): SufficiencyResult {
  const uniqueUrls = new Set(rankedResults.map((r) => normalizeUrlIdentity(r.url)));
  const uniqueDomains = new Set(rankedResults.map((r) => extractDomain(r.url)));
  const successfulProviders = providerLists.length;

  // Control booleans (internal fanout early-stop).
  const gatePassed =
    successfulProviders >= gate.minProviders &&
    uniqueUrls.size >= gate.minResults &&
    uniqueDomains.size >= gate.minDomains;
  const crossEngineOk = !gate.crossEngineVerify || checkCrossEngine(providerLists);
  const sufficiencyPassed = gatePassed && crossEngineOk;

  // MVSS: verdict (CRAG three-state quantifier aggregation).
  const allProvidersHaveResults = providerLists.every(l => l.length > 0);
  const someProvidersHaveResults = providerLists.some(l => l.length > 0);
  let verdict: SufficiencySignal["verdict"] = "ambiguous";
  if (sufficiencyPassed) {
    verdict = allProvidersHaveResults ? "correct" : "ambiguous";
  } else if (!someProvidersHaveResults) {
    verdict = "incorrect";
  }

  // MVSS: agreement (Jaccard@K + RBO@K, rank-derived, always computable).
  const K = Math.min(10, ...providerLists.map(l => l.length));
  const jaccardAtK = computeJaccardAtK(providerLists, K);
  const rboAtK = computeRboAtK(providerLists, K);

  // MVSS: spread (rrfVariance + scoreScale).
  const rrfVariance = rrfRanks.length > 1 ? computeVariance(rrfRanks) : 0;
  let scoreScale: { min: number; max: number } | undefined;
  const allScores = Object.values(providerScores).flat();
  if (allScores.length > 0) {
    scoreScale = { min: Math.min(...allScores), max: Math.max(...allScores) };
  }

  const mvs: SufficiencySignal = {
    verdict,
    agreement: { jaccardAtK, rboAtK },
    volume: {
      uniqueResults: uniqueUrls.size,
      uniqueDomains: uniqueDomains.size,
      successfulProviders,
    },
    spread: { rrfVariance, scoreScale },
  };
  if (Object.keys(providerScores).length > 0) {
    mvs.perProvider = providerScores;
  }

  return { control: { gatePassed, crossEngineOk, sufficiencyPassed }, mvs };
}

// Jaccard@K: intersection over union of top-K URLs across all provider pairs.
function computeJaccardAtK(providerLists: string[][], k: number): number {
  if (providerLists.length < 2 || k === 0) return 0;
  let totalJ = 0, pairs = 0;
  for (let i = 0; i < providerLists.length; i++) {
    for (let j = i + 1; j < providerLists.length; j++) {
      const a = new Set(providerLists[i].slice(0, k));
      const b = new Set(providerLists[j].slice(0, k));
      let inter = 0;
      for (const u of a) if (b.has(u)) inter++;
      const union = a.size + b.size - inter;
      totalJ += union > 0 ? inter / union : 0;
      pairs++;
    }
  }
  return pairs > 0 ? totalJ / pairs : 0;
}

// RBO@K: Rank-Biased Overlap (simplified, p=0.9).
function computeRboAtK(providerLists: string[][], k: number): number {
  if (providerLists.length < 2 || k === 0) return 0;
  const p = 0.9;
  let totalRbo = 0, pairs = 0;
  for (let i = 0; i < providerLists.length; i++) {
    for (let j = i + 1; j < providerLists.length; j++) {
      let sum = 0, inter = 0;
      for (let d = 1; d <= k; d++) {
        const a = new Set(providerLists[i].slice(0, d));
        const b = new Set(providerLists[j].slice(0, d));
        for (const u of a) if (b.has(u)) inter++;
        sum += Math.pow(p, d - 1) * (inter / d);
      }
      totalRbo += (1 - p) * sum;
      pairs++;
    }
  }
  return pairs > 0 ? totalRbo / pairs : 0;
}

function computeVariance(values: number[]): number {
  if (values.length === 0) return 0;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  return values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length;
}

// post-filter adjudication — reuses decideUrlPolicy so the gate
// shares the store-level policy semantics (deny evaluated first; an allow entry
// matches host or subdomain suffix; every verdict but "allow" drops).
// Scheme-less normalized URLs get an https:// prefix so URL parsing sees the
// same host.
function adjudicateUrlPolicy(
  url: string,
  policy: { allow: readonly string[]; deny: readonly string[] },
): UrlPolicyDecision {
  const withScheme = url.includes("://") ? url : "https://" + url;
  return decideUrlPolicy(withScheme, policy.allow, policy.deny);
}

export class RetroaererdEngine {
  // One object holds both the arms and the credential record of that
  // generation. A fanout keeps the object it took; a swap installs a new one.
  private currentGeneration: ProviderGeneration;
  private ledger?: BudgetLedgerPort;
  private sessionId?: string;
  // Design: the resume-anchor sink arrives as an injected port, never a store
  // import — the wiring connects SqliteSessionStore.saveAnchor (T7 decision #93).
  private anchors?: ResumeAnchorsPort;
  // step 6: host-injected claim judge. The LLM and its budget ledger live in the host;
  // kernel stays pure. Previously shouldEscalateToJudge had zero callers.
  private attributionJudge?: JudgeFn;
  // optional domain sources.weights overlay (user preference, never gained from
  // observation). Invalid values are rejected at domain load (fail-fast); absent = equal weights.
  private sourceWeights?: Record<string, number>;
  // active attribution calibration, injected once by the composition
  // root (which owns the revision-root file I/O). Absent = legacy 0.6 floor.
  private attributionCalibration?: AttributionCalibration;
  // request-time domain URL policy resolver (allow/deny/
  // policyVersion) + active domain name for audit attributes. Absent resolver =
  // filtering inactive (full fanout, legacy behavior); a deny list alone still
  // counts as active, and an empty allow list is no cap rather than an off switch. The
  // resolver is invoked inside every search() — no cached policy snapshot lives
  // in the retriever (AFR tag-freshness lesson: 9.7% re-leak on stale snapshots).
  private urlPolicy?: () => { allow: readonly string[]; deny: readonly string[]; policyVersion: string };
  private domainName?: string;
  // repo-level vertical default resolver (domain
  // TOML sources.vertical), consulted per request like urlPolicy. Query-level
  // q.vertical replaces it wholesale (no deep-merge).
  private repoVertical?: () => SearchRequest["vertical"];
  // The sufficiency gate is fixed at construction and consulted per request.
  private readonly gate: SufficiencyGate;
  // The per-fanout budget the caller picked: MCP tools and `ans chat` pass
  // PROGRAM_REQUEST_TIMEOUT_MS (8s), `ans search --deadline` passes the
  // terminal's choice, eval raises it, tests shrink it; absent is 4s.
  // Public and readonly only because RetrieverPort declares the same field.
  readonly requestTimeoutMs: number;
  // Off-port refresh hook. It runs before a fanout snapshots providers
  // and returns the generation that fanout must use, so a swap during the call
  // cannot relabel the result. Absent on directly constructed engines.
  private beforeSearch?: () => ProviderGeneration | Promise<ProviderGeneration> | undefined;
  // Arms added through the test seam stay attached across credential swaps;
  // the composition root never owns them, so merging here is the only place
  // that can keep them.
  private manualProviders: SearchProvider[] = [];

  // decision 1C: constructor accepts providers array.
  // decision 2A: optional BudgetLedger + sessionId for per-call billing.
  constructor(providers: SearchProvider[] = [], opts?: { ledger?: BudgetLedgerPort; sessionId?: string; anchors?: ResumeAnchorsPort; attributionJudge?: JudgeFn; sourceWeights?: Record<string, number>; attributionCalibration?: AttributionCalibration; urlPolicy?: () => { allow: readonly string[]; deny: readonly string[]; policyVersion: string }; domainName?: string; repoVertical?: () => SearchRequest["vertical"]; gate?: Partial<SufficiencyGate>; requestTimeoutMs?: number; beforeSearch?: () => ProviderGeneration | Promise<ProviderGeneration> | undefined }) {
    this.currentGeneration = { providers: uniqueById(providers), providerBuildErrors: {} };
    this.ledger = opts?.ledger;
    this.sessionId = opts?.sessionId;
    this.anchors = opts?.anchors;
    this.attributionJudge = opts?.attributionJudge;
    this.sourceWeights = opts?.sourceWeights;
    this.gate = { ...DEFAULT_GATE, ...opts?.gate };
    const requestedTimeout = opts?.requestTimeoutMs;
    // setTimeout truncates fractions and clamps values above 2^31-1 ms to 1ms;
    // both would cut a search off at once, so reject them here.
    if (requestedTimeout !== undefined && (!isPositiveWholeInt(requestedTimeout) || requestedTimeout > MAX_REQUEST_TIMEOUT_MS)) {
      throw new RangeError("requestTimeoutMs must be a positive whole number of milliseconds no greater than " + MAX_REQUEST_TIMEOUT_MS);
    }
    this.requestTimeoutMs = requestedTimeout ?? DEFAULT_REQUEST_TIMEOUT_MS;
    // immutable at the injection seam, even when the caller
    // bypasses the wiring.
    const cal = opts?.attributionCalibration;
    this.attributionCalibration = cal
      ? Object.freeze({ params: Object.freeze({ ...cal.params }), thresholds: Object.freeze({ ...cal.thresholds }) })
      : undefined;
    this.urlPolicy = opts?.urlPolicy;
    this.domainName = opts?.domainName;
    this.repoVertical = opts?.repoVertical;
    this.beforeSearch = opts?.beforeSearch;
  }

  // Test-only helper: production adds arms by constructing a generation and
  // calling replaceProviders. A manually added arm survives credential swaps.
  private registerProvider(provider: SearchProvider): void {
    const without = this.manualProviders.filter((p) => p.id !== provider.id);
    this.manualProviders = [...without, provider];
    this.currentGeneration = this.withManualProviders(this.currentGeneration);
  }

  private withManualProviders(generation: ProviderGeneration): ProviderGeneration {
    if (this.manualProviders.length === 0) return generation;
    const manualIds = new Set(this.manualProviders.map((p) => p.id));
    return {
      ...generation,
      providers: [
        ...generation.providers.filter((p) => !manualIds.has(p.id)),
        ...this.manualProviders,
      ],
    };
  }

  /**
   * Swap the whole generation at once: arms plus the credential record they
   * were built from. Not on RetrieverPort; the composition root is the only
   * caller. An in-flight search holds its own generation object, so this only
   * changes what later searches take.
   */
  replaceProviders(generation: ProviderGeneration): void {
    this.currentGeneration = this.withManualProviders({ ...generation, providers: uniqueById(generation.providers) });
  }

  // Fanout search: parallel provider queries, one request-level deadline, RRF fusion.
  // decision 1A: implements RetrieverPort.
  // decision 1B: accepts Query (superset with provider filter + kernel-side extras).
  async search(q: Query): Promise<FusedEnvelope> {
    // Reread credentials before every fanout, outside the request deadline:
    // that is request preparation, not provider work. An already-cancelled
    // call skips the refresh; the fanout still runs so each arm sees the abort.
    // The hook returns one whole generation, so providers and their credential
    // record cannot come from different snapshots.
    let refreshed: ProviderGeneration | undefined;
    if (!q.signal?.aborted && this.beforeSearch) {
      try {
        refreshed = await this.beforeSearch();
      } catch {
        // A refresh fault must not fail the search; keep the current generation.
        refreshed = undefined;
      }
    }
    const generation = refreshed ? this.withManualProviders(refreshed) : this.currentGeneration;
    if (refreshed) this.currentGeneration = generation;
    const start = Date.now();
    const gate = this.gate;
    const retrievalTraceId = randomUUID().replace(/-/g, "");

    // Select providers from this call's generation (the registered set when no
    // refresh hook was configured); subset via Query.providers filter.
    let allProviders = [...generation.providers];
    if (q.providers && q.providers.length > 0) {
      const allowed = new Set(q.providers);
      allProviders = allProviders.filter((p) => allowed.has(p.id));
    }
    if (allProviders.length === 0) {
      throw new Error("No providers registered");
    }

    // domain policy resolved per request — the resolver reads
    // the single source via a lazy-mtime reloader; nothing is cached in the retriever.
    const domainPolicy = this.urlPolicy?.() ?? null;
    // Design: a deny list alone still decides something — results from those hosts
    // must be dropped. An empty allow list is no cap, not an inactive policy.
    const domainActive = !!domainPolicy && (domainPolicy.allow.length > 0 || domainPolicy.deny.length > 0);
    // Only a non-empty allow list can be sent to a provider as includeDomains.
    const domainCapped = !!domainPolicy && domainPolicy.allow.length > 0;
    // Capability-negotiated pre-filter: includeDomains is sent only to providers
    // that declare domainFilterSupported; the rest degrade to post-filter-only
    // and are named in the pre audit event (no faked filtering).
    const sentProviders = domainCapped
      ? allProviders.filter((p) => p.domainFilterSupported).map((p) => p.id)
      : [];
    // Design: with no allow list there is nothing to send as includeDomains, so
    // every provider filters afterwards — naming them keeps a deny-only audit row
    // from reading as "nothing was filtered".
    let degradedProviders: string[] = [];
    if (domainCapped) {
      degradedProviders = allProviders.filter((p) => !p.domainFilterSupported).map((p) => p.id);
    } else if (domainActive) {
      degradedProviders = allProviders.map((p) => p.id);
    }
    if (domainActive) {
      q.span?.addEvent("retrieval.domain_filter.pre", {
        "anysearch.domain": this.domainName ?? "",
        "anysearch.policy_version": domainPolicy.policyVersion,
        "anysearch.domain_filter.allow_count": domainPolicy.allow.length,
        "anysearch.domain_filter.deny_count": domainPolicy.deny.length,
        "anysearch.domain_filter.sent": sentProviders,
        "anysearch.domain_filter.degraded": degradedProviders,
      });
    }
    // vertical resolution — query-level
    // q.vertical replaces the repo default wholesale (no deep-merge). The
    // retrieval.vertical.pre audit event fires when the resolved spec is
    // non-empty, independently of domainActive (the two axes are orthogonal).
    const repoV = this.repoVertical?.();
    // (draft): canonicalize at the shared choke — empty
    // or non-object params never reach the wire, the audit event, or the
    // result marker (empty params ≡ absent; sub_domain_params serializes only
    // for a non-empty Record). One normalization point covers all three entry
    // surfaces (CLI flags / MCP tool args / TOML repo default).
    const resolvedVertical = (q.vertical ?? repoV) ? canonicalizeVertical(q.vertical ?? repoV!) : undefined;
    const verticalActive = !!resolvedVertical && typeof resolvedVertical.domain === "string" && resolvedVertical.domain.length > 0;
    const verticalSent = verticalActive
      ? allProviders.filter((p) => p.verticalDomainSupported).map((p) => p.id)
      : [];
    const verticalDegraded = verticalActive
      ? allProviders.filter((p) => !p.verticalDomainSupported).map((p) => p.id)
      : [];
    if (verticalActive) {
      q.span?.addEvent("retrieval.vertical.pre", {
        "anysearch.domain": this.domainName ?? "",
        "anysearch.vertical.domain": resolvedVertical.domain,
        "anysearch.vertical.sub_domain": resolvedVertical.subDomain ?? "",
        // params_keys carries the key list only — param values never enter audit.
        "anysearch.vertical.params_keys": Object.keys(resolvedVertical.params ?? {}),
        "anysearch.vertical.source": q.vertical ? "query" : "repo",
        "anysearch.vertical.sent": verticalSent,
        "anysearch.vertical.degraded": verticalDegraded,
      });
    }
    // Provider-facing request carries only SearchRequest fields — kernel-side
    // Query extras (taskBudget/providers/span/sessionId/signal) never cross the provider boundary.
    const providerRequest = (p: SearchProvider): SearchRequest => {
      const req: SearchRequest = { query: q.query, mode: q.mode };
      if (q.maxResults !== undefined) req.maxResults = q.maxResults;
      if (domainCapped && p.domainFilterSupported) req.includeDomains = [...domainPolicy.allow];
      // Capability-negotiated vertical passthrough: non-declaring providers keep
      // the general fanout (hint semantics — a lost hint never kills the arm).
      if (verticalActive && p.verticalDomainSupported) req.vertical = resolvedVertical;
      return req;
    };

    // decision 2C: reserve per-call budget by provider count (MoleAPI pre-consumption).
    // T2 #177: the caller-supplied session id wins over the construction-time one
    // (PiAgentRuntime threads the wired handle per search). The gate itself is
    // unchanged: ledger work needs both the port and a scope id.
    // #302: a task-scoped budget (the chat run's own task) bills this search to
    // the task's ledger — one execution's internal searches belong to that
    // execution, not to the conversation's history. Callers without one keep the
    // session form; the anchor write below stays session-scoped either way,
    // because anchors are context, and the session handle is what context keys on.
    const sessionId = q.sessionId || this.sessionId;
    const taskBudget = q.taskBudget;
    const budgetLedger = taskBudget ? taskBudget.ledger : this.ledger;
    const budgetScope = taskBudget ? taskBudget.taskId : sessionId;
    const hasLedger = !!(budgetLedger && budgetScope);
    // 2C: per-call cost = 1 unit per provider. Coarse upper bound, settle actual.
    // answer mode doubles cost for answer-capable providers
    // (Exa answer() is a second upstream /answer call). Reserve 2 units per such provider
    // when mode === "answer"; other modes keep the 1-per-provider upper bound.
    // #178: settle must release the SAME upper bound it reserved — using
    // allProviders.length here left one reserved unit behind per answer-capable
    // provider (the #177 review's deferred finding).
    const perCallEstimate = q.mode === "answer"
      ? allProviders.reduce((acc, p) => acc + (p.modes.includes("answer") ? 2 : 1), 0)
      : allProviders.length;
    if (hasLedger) {
      const reserved = budgetLedger!.reserveCalls(budgetScope!, perCallEstimate);
      if (!reserved) {
        throw new TaskBudgetRejectedError(
          "Budget exceeded: per-call cap reached (reserved " + perCallEstimate + " calls)",
        );
      }
    }

    // Per-provider AbortController. The caller's signal and the request deadline
    // both abort an arm; each abort schedules the cancellation mark and then
    // aborts, so settle handlers on either side land in the right bucket.
    const controllers = allProviders.map(() => new AbortController());
    const providerIds = allProviders.map((p) => p.id);

    // Each provider outcome lands in out[i] on arrival; a slot left null at
    // snapshot time is a cancelled arm (aborted at the deadline/caller, or it
    // resolved only after that abort). A rejected provider counts as arrived —
    // failure is a completed fanout answer.
    type ProviderOutcome =
      | { provider: string; status: "fulfilled"; envelope: ProviderEnvelope }
      // providerErrorClass: the class the adapter declared; absent means the
      // text decides.
      | { provider: string; status: "rejected"; error: string; providerErrorClass?: ProviderErrorClass };
    const out: Array<ProviderOutcome | null> = new Array(allProviders.length).fill(null);
    // #209: the caller's request signal (MCP tools/call cancellation) is combined
    // with the engine's per-provider controllers. Aborting it stops in-flight
    // provider work and releases the fanout wait below; it is read again after
    // the wait to suppress post-cancellation anchor writes.
    const callerSignal = q.signal;
    // Arms the engine aborted, either for the caller or at the deadline.
    const abortedArms = new Set<number>();
    // One abort attempt per arm, so the deadline cannot re-schedule a mark.
    const abortingArms = new Set<number>();
    // ES2022 libs (apps/mcp, apps/cli) have no Promise.withResolvers; keep the
    // resolver-store shape so this shared source typechecks everywhere.
    let callerAbortResolve: () => void = () => { };
    const callerAborted = new Promise<void>((r) => { callerAbortResolve = r; });
    const abortArm = (i: number, reason?: unknown) => {
      if (out[i] !== null || abortingArms.has(i)) return;
      abortingArms.add(i);
      // The mark is queued, not applied inline: an arm that already fulfilled
      // has its settle handler queued first, so a landed envelope is kept. A
      // pending arm settles inside abort() below, after this mark, so it stays
      // cancelled.
      queueMicrotask(() => abortedArms.add(i));
      controllers[i].abort(reason);
    };
    // One implementation for "stop every arm that has not landed" — the deadline,
    // a fan-out construction failure, and caller cancellation all use it.
    const abortAllUnsettled = (reason?: unknown) => {
      for (let i = 0; i < controllers.length; i++) abortArm(i, reason);
    };
    const cancelProviders = () => {
      abortAllUnsettled(callerSignal?.reason);
      callerAbortResolve();
    };
    if (callerSignal) {
      // Pre-aborted callers still fan out once: each provider observes an
      // already-aborted signal (the #209 acceptance seam) and is expected to
      // skip upstream work. The race below returns immediately.
      if (callerSignal.aborted) cancelProviders();
      else callerSignal.addEventListener("abort", cancelProviders, { once: true });
    }

    // post-gate counters — gateIn = raw provider results that reached
    // the authoritative gate (post-pre-filter arrivals); gateDropped counts only
    // gate removals (dedup collapse must not inflate it); survivors = allResults.size.
    let gateIn = 0;
    let gateDropped = 0;
    let gateDenied = 0;
    let gateAllowMissed = 0;
    let gateSurvivors = 0;
    // Request-level deadline: the clock starts at fan-out, not when enough
    // results arrive. Unsettled arms are aborted at the deadline; if every arm
    // lands first, the race finishes without waiting it out.
    let deadlineResolve: () => void = () => { };
    const deadline = new Promise<void>((r) => { deadlineResolve = r; });
    // The timer stays ref'd: the request itself waits on it.
    const deadlineTimer = setTimeout(() => {
      abortAllUnsettled();
      deadlineResolve();
    }, this.requestTimeoutMs);
    // A non-async adapter may throw before returning a promise; turn that into
    // a rejection so the fanout still settles. Request construction stays outside
    // the try: a kernel-side bug there must not look like a provider failure.
    const startArm = (p: SearchProvider, i: number): Promise<ProviderEnvelope> => {
      const req = providerRequest(p);
      try {
        return Promise.resolve(p.search(req, controllers[i].signal));
      } catch (err) {
        return Promise.reject(err);
      }
    };
    // A construction throw can interrupt the map; the catch below releases the
    // reservation and the finally clears the timer and caller listener.
    try {
      const promises = allProviders.map((p, i) =>
        // One `.then` with both handlers: a `.catch` chain would delay the
        // rejection handler by a microtask and let an abort mark overtake it.
        startArm(p, i).then(
          (env) => {
            // An arm that settles only after our abort counts as cancelled, not answered.
            if (abortedArms.has(i)) return;
            out[i] = { provider: p.id, status: "fulfilled", envelope: env };
          },
          (err) => {
            // An abort we issued is cancellation, not failure: leave the slot null.
            if (abortedArms.has(i)) return;
            out[i] = { provider: p.id, status: "rejected", error: providerErrorText(err), providerErrorClass: providerErrorClassOf(err) };
          },
        ),
      );

      await Promise.race([Promise.all(promises).then(() => undefined), deadline, callerAborted]);
    } catch (err) {
      // Never reached by a provider outcome (both handlers return normally); a
      // throw here is fan-out construction. Stop the arms already started, and
      // release the reserve: a failed construction bills nothing.
      abortAllUnsettled();
      if (hasLedger) budgetLedger!.settleCalls(budgetScope!, perCallEstimate, 0);
      throw err;
    } finally {
      clearTimeout(deadlineTimer);
      callerSignal?.removeEventListener("abort", cancelProviders);
    }
    // Cancelled = queried but still unsettled when the wait ended. Caller
    // cancellation and the request deadline share this state (an aborted caller
    // never becomes providersFailed: it did not fail, it was cancelled).
    // Array.prototype.map skips sparse holes — fill(null) keeps every slot materialized.
    const collected: Array<ProviderOutcome | "cancelled"> = out.map((w) => w ?? "cancelled");

    // Collect results into per-provider URL lists for RRF.
    const providerLists: string[][] = [];
    // ids + native scores parallel to providerLists (provenance snapshot inputs).
    const listedProviderIds: string[] = [];
    const nativeScores: Record<string, Record<string, number>> = {};
    const allResults = new Map<string, NormalizedResult>(); // keyed by normalized URL
    const providersQueried: string[] = [];
    const providersFailed: string[] = [];
    const providerErrorClasses: Record<string, ProviderErrorClass> = {};
    // seconds the failing arm asked us to wait; recorded whenever it gave one.
    const providerErrorRetryAfterSeconds: Record<string, number> = {};
    const providersCancelled: string[] = [];
    // What each answered arm said it took (ms). A cut or failed arm has no
    // number; its state is in providersCancelled / providersFailed.
    const providerElapsedMs: Record<string, number> = {};
    const answers: string[] = [];
    // per-provider attribution in metadata, not in answers[].
    const providerAnswers: ProviderAnswer[] = [];

    for (let i = 0; i < collected.length; i++) {
      const s = collected[i];
      providersQueried.push(providerIds[i]);
      if (s === "cancelled") {
        providersCancelled.push(providerIds[i]);
        continue;
      }
      {
        // Inner outcome: provider resolved (fulfilled) or threw (rejected).
        const inner = s;
        if (inner.status === "fulfilled" && inner.envelope) {
          providerElapsedMs[providerIds[i]] = inner.envelope.elapsedMs;
          // #214: upstream correlation ids are observation-only. They land on the
          // span (and therefore the trace store) and never on the fused envelope,
          // so normal results and user-facing output stay free of transport metadata.
          const providerRequestId = inner.envelope.diagnostics?.requestId;
          if (typeof providerRequestId === "string" && providerRequestId.length > 0) {
            q.span?.addEvent("retrieval.provider.diagnostic", {
              "anysearch.provider": providerIds[i],
              "anysearch.provider.request_id": providerRequestId,
            });
          }
          const urls: string[] = [];
          const native: Record<string, number> = {};
          for (const original of inner.envelope.results) {
            gateIn += 1;
            const trusted = sanitizeRetrieved({
              url: original.url,
              title: original.title,
              snippet: original.snippet,
              entity: original.entity,
              source: original.source,
              label: { source: "retrieved", traceId: retrievalTraceId },
            });
            const r: NormalizedResult = {
              ...original,
              url: trusted.content.url,
              title: trusted.content.title,
              snippet: trusted.content.snippet,
              ...(trusted.content.entity !== undefined ? { entity: trusted.content.entity } : {}),
              extra: {
                ...(original.extra ?? {}),
                trustLabel: trusted.content.label,
                trustDisposal: trusted.content.disposal,
                trustSuspicious: trusted.suspicious,
              },
            };
            // authoritative egress gate — adjudicated on the
            // sanitized result URL so out-of-domain entries never reach fusion,
            // MVSS, attribution, or output. Deny wins (decideUrlPolicy order).
            if (domainActive) {
              const verdict = adjudicateUrlPolicy(r.url, domainPolicy);
              if (verdict !== "allow") {
                gateDropped += 1;
                if (verdict === "deny") gateDenied += 1;
                else if (verdict === "ask") gateAllowMissed += 1;
                continue;
              }
            }
            gateSurvivors += 1;
            const norm = normalizeUrlIdentity(r.url);
            if (!allResults.has(norm)) {
              // Keep the existing archive key and carry the full link for display.
              const extra = q.includeSourceUrls ? { ...r.extra, sourceUrl: r.url } : r.extra;
              allResults.set(norm, { ...r, url: norm, extra });
            }
            urls.push(norm);
            // web native-score snapshot (raw provider score; never fused).
            const ns = r.extra?.score;
            if (typeof ns === "number" && Number.isFinite(ns)) native[norm] = ns;
          }
          providerLists.push(urls);
          listedProviderIds.push(providerIds[i]);
          nativeScores[providerIds[i]] = native;
          if (inner.envelope.answers) {
            answers.push(...inner.envelope.answers);
            // prefer provider-supplied answersMeta (citations + verified=false);
            // fall back to re-deriving from answers with verified=false for older adapters.
            if (inner.envelope.answersMeta && inner.envelope.answersMeta.length === inner.envelope.answers.length) {
              for (const m of inner.envelope.answersMeta) providerAnswers.push(m);
            } else {
              for (const text of inner.envelope.answers) {
                providerAnswers.push({ provider: providerIds[i], text, verified: false });
              }
            }
          }
        } else if (inner.status === "rejected") {
          providersFailed.push(providerIds[i]);
          // keep the captured error's CLASS beside the flag —
          // the "flag without error text" generic-wrapping defect ends here
          // (enum only; forensic name+message stays with the probe channel).
          providerErrorClasses[providerIds[i]] = classifyProviderError(inner.error, inner.providerErrorClass);
          // Recorded whenever the arm said one: whether any sentence uses it is
          // the hint table's business, not this engine's.
          const wait = retryAfterSeconds(inner.error);
          if (wait !== null) providerErrorRetryAfterSeconds[providerIds[i]] = wait;
        }
      }
    }

    // providersCancelled is populated by the deadline/caller abort above.

    // decision 2C: settle per-call budget — actual = successful providers.
    // #209: a cancelled caller still settles so the reservation cannot leak; the
    // actual count only bills arms that answered, never a completed search.
    // #302: the settle lands on the same scope the reserve did (task id when the
    // search was billed to a task, session id otherwise) — splitting the two
    // would leave one ledger holding the reservation and another the spend.
    if (hasLedger) {
      budgetLedger!.settleCalls(budgetScope!, perCallEstimate, providerLists.length);
    }

    // WebFusion consumes the registry k and registered web weights (equal-weight
    // null model). A domain sources.weights value overrides per provider id (user preference);
    // unregistered/extra providers stay fail-open at weight 1.
    const fusedWeights = listedProviderIds.map((id) =>
      this.sourceWeights?.[id] ?? FUSION_REGISTRY.weights.web[id as keyof typeof FUSION_REGISTRY.weights.web] ?? 1);
    const rankedUrls = rrfRank(providerLists, FUSION_REGISTRY.k_fusion.web, fusedWeights);

    // pre-truncation provenance snapshot — common six-field shape + web
    // nativeScores extension. scoreKind marks the fused score as a rank_fusion signal only
    // (never confidence / threshold / cross-query comparable); NormalizedResult stays clean.

    // Map back to NormalizedResult in full ranked order.
    const fullRankedResults: NormalizedResult[] = [];
    for (const url of rankedUrls) {
      const r = allResults.get(url);
      if (r) {
        // Restore original URL for output.
        fullRankedResults.push({ ...r, url: String(r.extra?.originalUrl ?? r.url) });
      }
    }

    // top-k is a pure prefix truncation. MVSS still sees the full fused pool.
    const rankedResults = q.maxResults && q.maxResults > 0
      ? fullRankedResults.slice(0, q.maxResults)
      : fullRankedResults;

    // single computation source, dual output (control + MVSS).
    // Dead booleans deleted; computeSufficiency() replaces scattered logic.
    const suff = computeSufficiency(fullRankedResults, providerLists, gate);

    // observational-only ledger. It is emitted next to, never consumed
    // by, the sufficiency/fusion gate.
    const webProviderLedger = buildWebProviderLedger(listedProviderIds, providerLists, nativeScores, providersFailed);

    // Design: one append-only sufficiency checkpoint attempt per search that
    // reaches this single point — after computeSufficiency, before the envelope
    // assembles (T7 decision #93). Early throws never arrive here, so no row is
    // guaranteed for every search. The payload carries the state crash-recovery
    // replay needs (fanout pool is rebuildable from this anchor + retrieval_results).
    // Anchors are a recovery gain layer: a write failure fails open with a named
    // stderr line and never blocks the envelope. Requires both port and
    // sessionId — mirrors hasLedger; the per-search Query.sessionId wins over
    // construction-time opts.
    // #209: cancellation is not a completed search. A cancelled caller skips the
    // anchor write entirely — the search never reached a trustworthy checkpoint,
    // and crash recovery must not replay a half-aborted fanout as a result.
    if (this.anchors && sessionId && !callerSignal?.aborted) {
      const anchorDomains = new Set([...allResults.keys()].map(extractDomain).filter(Boolean));
      const anchorPayload = {
        retrievalTraceId,
        query: q.query,
        mode: q.mode,
        mvs: suff.mvs,
        perProvider: listedProviderIds.map((id, i) => ({ id, results: providerLists[i] ?? [] })),
        providersFailed,
        providersCancelled,
        uniqueResults: allResults.size,
        uniqueDomains: [...anchorDomains],
      };
      try {
        await this.anchors.saveAnchor(sessionId, "sufficiency", anchorPayload);
      } catch (e) {
        process.stderr.write("[anysearch] resume anchor write failed: " + String(e instanceof Error ? e.message : e) + "\n");
      }
    }

    // Outcome dimension + post-gate audit event. The verdict is classified
    // once, here, from evidence this search already produced; the span, the
    // envelope and all three surfaces read that one value. abstain is its own
    // outcome value on the span — criterion 6 keeps it out of error counts.
    // outcome === "abstain" iff the envelope carries the marker below.
    const outcome = classifySearchOutcome({
      resultCount: rankedResults.length,
      answerCount: answers.length,
      providersQueried,
      providersFailed,
      providersCancelled,
      domainActive,
      gateDropped,
    });
    // Arm-state counts ride every search, not just domain ones: they are what
    // separates a clean `empty` from one with a failed arm, and most searches
    // never fire the domain event below.
    const armCounts = {
      "anysearch.providers.failed_count": providersFailed.length,
      "anysearch.providers.cancelled_count": providersCancelled.length,
    };
    q.span?.setAttributes?.({ "anysearch.outcome": outcome, ...armCounts });
    if (domainActive) {
      q.span?.addEvent("retrieval.domain_filter.post", {
        "anysearch.domain": this.domainName ?? "",
        "anysearch.policy_version": domainPolicy.policyVersion,
        "anysearch.domain_filter.pre": gateIn,
        // survivors counted at the gate (pre-dedup) so pre = post + dropped
        // arithmetically closes; allResults.size stays the fused unique pool.
        "anysearch.domain_filter.post": gateSurvivors,
        "anysearch.domain_filter.dropped": gateDropped,
        "anysearch.outcome": outcome,
        ...armCounts,
      });
    }
    // Attribute the drop only when one cause accounts for every removal. A deny
    // match is not "outside the allowed domains": the denylist overrode the
    // allowlist. A pure allowlist miss is the allowlist story. Anything else —
    // both lists contributing, or an arrival whose URL did not parse — cannot
    // be pinned on one list, so the reason stays neutral and the CLI/MCP line
    // names neither.
    let abstainReason: AbstainReason;
    if (!domainPolicy || gateDropped === 0 || gateAllowMissed === gateDropped) {
      abstainReason = "domain_filter_empty";
    } else if (gateDenied === gateDropped) {
      abstainReason = "domain_filter_denied";
    } else {
      abstainReason = "domain_filter_blocked";
    }

    const envelope: FusedEnvelope = {
      results: rankedResults,
      answers,
      metadata: {
        providersQueried,
        providersFailed,
        providersCancelled,
        providerElapsedMs,
        ...(providersFailed.length > 0 ? { providerErrorClasses } : {}),
        ...(Object.keys(providerErrorRetryAfterSeconds).length > 0 ? { providerErrorRetryAfterSeconds } : {}),
        elapsedMs: Date.now() - start,
        // The budget this fanout actually ran with, so a stored envelope can
        // be replayed into a report without asking a live engine.
        deadlineMs: this.requestTimeoutMs,
        // MVSS four-segment sufficiency signal.
        sufficiency: suff.mvs,
        // provenance + fail-open marker.
        providerAnswers,
        // capability marker — provider.modes covers answer mode.
        // Round-47 fix: not output-derived. providerAnswers.length > 0 reflects OUTPUT; if a
        // provider fails to produce an answer for this query (quota/exception/empty), the
        // CAPABILITY still exists; consumers should read this as "can serve answer mode"
        // and inspect providerAnswers (plus its length) for actually-returned answers.
        answersAvailable: allProviders.some((p) => p.modes.includes("answer")),
        fusion: {
          instance: "web",
          labels: [...listedProviderIds],
          lists: providerLists.map((l) => [...l]),
          weights: fusedWeights,
          fusedIds: [...rankedUrls],
          scoreKind: SCORE_KIND,
          nativeScores,
        },
        observational: { webProviderLedger },
        // The one judgment every surface reads (see outcome.ts).
        outcome,
        // The generation this fanout used. A tool reports these two, not
        // the engine's live fields, because another request may have swapped the
        // generation while this search was running.
        credentialSources: generation.credentialSources ?? null,
        providerBuildErrors: { ...generation.providerBuildErrors },
        // abstain marker — written only when shouldAbstain says the domain
        // policy is the evidence-backed reason (see contract.ts metadata.abstain).
        // All-failed and all-cancelled searches never abstain. Never an error.
        ...(outcome === "abstain"
          ? { abstain: { abstain: true as const, reason: abstainReason, ...(this.domainName ? { domain: this.domainName } : {}), preFiltered: gateIn, postFiltered: gateSurvivors, gate: gateIn === 0 ? "pre" as const : "post" as const } }
          : {}),
      },
    };
    // claim-level fused confidence is the only calibrated object;
    // an absent or degraded calibration keeps the legacy 0.6 floor.
    const attributionReport = attachAttribution(
      envelope,
      this.attributionCalibration ? { calibration: this.attributionCalibration } : undefined,
    );
    if (this.attributionJudge && !callerSignal?.aborted) {
      // Judge escalation is bounded inside applyJudgeEscalation (max 3 calls/envelope).
      // #209: a cancelled search does not pay for a post-cancellation judge call.
      await applyJudgeEscalation(attributionReport, this.attributionJudge);
    }
    return envelope;
  }
}

function buildWebProviderLedger(
  providerIds: string[],
  providerLists: string[][],
  nativeScores: Record<string, Record<string, number>>,
  providersFailed: string[],
): WebProviderLedger {
  const providerOverlap: Record<string, number> = {};
  const exclusiveHits: Record<string, number> = {};
  const nativeScoresMissing: Record<string, number> = {};
  const sets = providerLists.map((list) => new Set(list));
  for (let i = 0; i < providerIds.length; i++) {
    const pid = providerIds[i]!;
    let exclusive = 0;
    let missing = 0;
    for (const url of sets[i]!) {
      let seenElsewhere = false;
      for (let j = 0; j < sets.length; j++) {
        if (j !== i && sets[j]!.has(url)) {
          seenElsewhere = true;
          const other = providerIds[j]!;
          const pair = [pid, other].sort().join("|");
          providerOverlap[pair] = (providerOverlap[pair] ?? 0) + 1;
        }
      }
      if (!seenElsewhere) exclusive += 1;
      if (typeof nativeScores[pid]?.[url] !== "number") missing += 1;
    }
    exclusiveHits[pid] = exclusive;
    nativeScoresMissing[pid] = missing;
  }
  return { providerOverlap, exclusiveHits, nativeScoresMissing, failures: [...providersFailed] };
}

// Check cross-engine verify: at least one URL appears in 2+ provider lists.
function checkCrossEngine(providerLists: string[][]): boolean {
  if (providerLists.length < 2) return false;
  const urlProviders = new Map<string, Set<number>>();
  for (let i = 0; i < providerLists.length; i++) {
    for (const url of providerLists[i]) {
      if (!urlProviders.has(url)) urlProviders.set(url, new Set());
      urlProviders.get(url)!.add(i);
    }
  }
  for (const providers of urlProviders.values()) {
    if (providers.size >= 2) return true;
  }
  return false;
}
