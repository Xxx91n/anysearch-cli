import type { AttributionReport } from "./attribution";
import type { SearchOutcome } from "./outcome";

// SearchProvider contract: normalized interface for all search providers.
// Split 1 from the atomcode kernel-split research.

export type Mode = "fast" | "index" | "deep" | "answer";

export interface SearchRequest {
  query: string;
  mode: Mode;
  maxResults?: number;
  // capability-negotiated provider pre-filter. Kernel sets this
  // per provider to the domain's canonical allow hosts; only adapters that declare
  // domainFilterSupported forward it (tavily include_domains / exa includeDomains).
  // The provider parameter is an entry-convergence hint, never the authority —
  // the kernel post-filter remains the fail-closed egress gate.
  includeDomains?: string[];
  // vertical-domain routing spec — orthogonal to
  // includeDomains (host allowlist axis ≠ provider-side vertical route enum).
  // Internal field is vertical*; the wire mapping to MCP domain/sub_domain/
  // sub_domain_params happens only inside the anysearch provider adapter.
  // Query-level callers set this wholesale (no deep-merge with repo defaults).
  vertical?: {
    domain: string;
    subDomain?: string;
    params?: Record<string, unknown>;
  };
}

export type VerticalSpec = NonNullable<SearchRequest["vertical"]>;

// (draft): canonical vertical spec — the single truth
// source for wire semantics. sub_domain_params serializes only when params is
// a non-empty Record: an empty object, a non-object, or an array all
// canonicalize to ABSENT (empty carries no signal; protobuf/JSON API
// convention: empty map ≈ unset). params_keys audit attrs read the
// canonicalized spec, so [] and wire-absent are the same truth.
// Entry surfaces (CLI flags / MCP tool args / engine resolution) all converge
// through this function so the echoed spec IS the sent spec.
export function canonicalizeVertical(v: VerticalSpec): VerticalSpec {
  const params = v.params;
  const paramsOk =
    params !== undefined &&
    typeof params === "object" &&
    params !== null &&
    !Array.isArray(params) &&
    Object.keys(params).length > 0;
  return {
    domain: v.domain,
    ...(v.subDomain !== undefined ? { subDomain: v.subDomain } : {}),
    ...(paramsOk ? { params } : {}),
  };
}

// -D2: single authority for vertical-spec guard +
// assembly. The three entry surfaces (CLI flags, search_web, research_web)
// share this layer; the guard verdict travels as a structured reason and
// each surface renders its own copy (IpcError-pattern: the enum travels,
// the surface renders — the reason→copy map is legislated in ②).
// "domain absent" covers undefined AND empty/whitespace-only — empty carries
// no signal (same convention as params:{} ≡ absent); entry surfaces reject
// empty domains earlier (CLI non-empty-string check, schema minLength:1), so
// the whitespace leg here is a defensive floor only — it can fire only on an
// MCP surface passing a whitespace-only domain past minLength:1.
export type VerticalSpecRejectReason = "missing-domain";

// Guard predicate alone — surfaces that must render the rejection before
// decoding the params payload (CLI flag path) take the verdict from here;
// params is accepted as unknown so a not-yet-parsed value still counts as
// present.
export function verticalSpecReject(input: {
  domain?: string;
  subDomain?: string;
  params?: unknown;
}): VerticalSpecRejectReason | null {
  const domainAbsent = input.domain === undefined || input.domain.trim() === "";
  return domainAbsent && (input.subDomain !== undefined || input.params !== undefined)
    ? "missing-domain"
    : null;
}

export type BuildVerticalSpecResult =
  | { ok: true; vertical: VerticalSpec | undefined }
  | { ok: false; reason: VerticalSpecRejectReason };

export function buildVerticalSpec(input: {
  domain?: string;
  subDomain?: string;
  params?: Record<string, unknown>;
}): BuildVerticalSpecResult {
  const reason = verticalSpecReject(input);
  if (reason !== null) return { ok: false, reason };
  if (input.domain === undefined || input.domain.trim() === "") return { ok: true, vertical: undefined };
  return {
    ok: true,
    vertical: canonicalizeVertical({
      domain: input.domain,
      ...(input.subDomain !== undefined ? { subDomain: input.subDomain } : {}),
      ...(input.params !== undefined ? { params: input.params } : {}),
    }),
  };
}

export interface NormalizedResult {
  url: string;
  title: string;
  snippet: string;
  source: string; // provider id
  publishedAt?: string;
  extra?: Record<string, unknown>;
  // entity configurable — overrides URL as entity key for multi-URL same-entity scenarios.
  entity?: string;
}

// Upstream transport diagnostics. Correlation ids only — never result data and
// never idempotency keys (AnySearch's reply `_meta.request_id` is a
// server-generated diagnostic UUID). The engine forwards them to the
// observation span; the fused envelope stays free of transport metadata.
export interface ProviderDiagnostics {
  requestId?: string;
}

export interface ProviderEnvelope {
  provider: string;
  results: NormalizedResult[];
  answers?: string[]; // for "answer" mode providers
  // parallel provider-attributed answers with optional citations.
  // answers and answersMeta must have the same length when both are populated; the engine
  // aligns per-index and prefers answersMeta over re-deriving provider attribution.
  // Answers remain text-only in FusedEnvelope.answers; provenance moves to metadata.providerAnswers.
  answersMeta?: ProviderAnswer[];
  // the arm's own elapsed time in milliseconds: the provider's reported value when it
  // gives one, else the wall clock measured around the call.
  elapsedMs: number;
  usage?: UsageInfo;
  // #214: observation-only seam — consumed by the engine's observation span,
  // never merged into results or user-facing output.
  diagnostics?: ProviderDiagnostics;
}

export interface UsageInfo {
  remaining?: number;
  limit?: number;
  resetAt?: string;
}

export interface SearchProvider {
  readonly id: string;
  readonly modes: readonly Mode[];
  // domain-filter capability bit. true = the adapter forwards
  // SearchRequest.includeDomains to a provider-side domain parameter. Absent or
  // false = unsupported; the engine degrades that provider to post-filter-only
  // and records it in the retrieval.domain_filter.pre audit event.
  readonly domainFilterSupported?: boolean;
  // vertical-domain capability bit — same shape as
  // domainFilterSupported. true = the adapter maps SearchRequest.vertical to
  // provider-side domain/sub_domain/sub_domain_params. Absent/false = the
  // provider fans out on the general axis and is named in the
  // retrieval.vertical.pre audit event's degraded list (a hint, never abstain).
  readonly verticalDomainSupported?: boolean;
  search(req: SearchRequest, signal: AbortSignal): Promise<ProviderEnvelope>;
  usage?(): Promise<UsageInfo | undefined>;
}

// Four-segment sufficiency signal.
// verdict: CRAG three-state quantifier aggregation (correct/incorrect/ambiguous).
// agreement: rank-derived (Jaccard@K + RBO@K), always computable.
// volume: hygiene signals (uniqueResults/uniqueDomains/successfulProviders).
// spread: rrfVariance (rank-derived weak signal) + scoreScale (native score dimension).
// perProvider: native scores attached, explicitly not cross-source normalized.
// Hard ceiling: cheap-signal AUC ceiling approx 0.76 — the signal only promises escalate.
export interface SufficiencySignal {
  verdict: "correct" | "incorrect" | "ambiguous";
  agreement: {
    jaccardAtK: number;
    rboAtK: number;
  };
  volume: {
    uniqueResults: number;
    uniqueDomains: number;
    successfulProviders: number;
  };
  spread: {
    rrfVariance: number;
    scoreScale?: { min: number; max: number };
  };
  perProvider?: Record<string, number[]>;
}

// provider answer with mandatory unverified marker + optional citations.
// Single source of truth for the providerAnswers item shape — ProviderEnvelope.answersMeta
// and FusedEnvelope.metadata.providerAnswers both reference this alias.
export interface ProviderAnswer {
  provider: string;
  text: string;
  verified: false;
  citations?: Array<{ url: string; title?: string }>;
}

// per-web-run observational ledger. It is intentionally separate from
// the gated sufficiency signal and may never drive a ship verdict or durable table.
export interface WebProviderLedger {
  providerOverlap: Record<string, number>;
  exclusiveHits: Record<string, number>;
  nativeScoresMissing: Record<string, number>;
  failures: string[];
}

// (r118 impl): common fusion provenance shape — the six registered fields
// instance/labels/lists/weights/fusedIds/scoreKind. Memory-only texts (session-store ArmProvenance)
// and web-only nativeScores (below) are instance extensions on top of this base.
export interface FusionProvenance {
  instance: "memory" | "web";
  labels: string[];      // arm labels or provider ids, parallel to lists/weights
  lists: string[][];     // pre-truncation per-source key lists (memory: rowids; web: normalized urls)
  weights: number[];     // effective per-list weights used for this fusion run
  fusedIds: string[];    // full fused id order (pre-truncation)
  // D3: fused score is a rank_fusion signal only — never confidence/threshold/cross-query comparable.
  scoreKind: "rank_fusion";
}

/** The web envelope's fusion provenance: the shared shape plus the raw
 * provider scores the eval channel snapshots. */
export type WebFusionSnapshot = FusionProvenance & {
  nativeScores: Record<string, Record<string, number>>;
};

// provider-failure error classes — carried by
// FusedEnvelope.metadata.providerErrorClasses so eval artifacts record a
// category next to the flag, never the flag alone.
// 5xx/429/rate limits/network errors → transient; 401/403/bad key and the
// x402 payment challenge → permanent-auth; used-up plan text and a plain 402
// (key valid, retrying will not help) → quota-exhausted; the free quota's
// allowance used up (no key yet, and a key is one way back) →
// free-quota-exhausted; malformed or drifted replies → permanent-protocol;
// HTTP 404 on a session-id request → session-expired (the spec-MUST
// re-initialize retry already fired once).

// Frequency wording shared by the quota wall and the Chinese throttle rules.
const CHINESE_FREQUENCY_TEXT = "(?:频率|频次)";
const CHINESE_FREQUENCY_LIMIT_TEXT = "(?:超限|限制)";
const QUOTA_CONTEXT_TEXT = "请?(?:本月|套餐|升级|额度)";
// Clause gap: a short connector run that never crosses punctuation (either
// width) or a newline, so words from different clauses cannot pair up. Rules
// that need a single comma add [，,]? explicitly at that seam.
const CLAUSE_GAP = "[^，。,.\\n]";

// Quota wording read by the shared classifier. Frequency + 超限/限制 only
// counts as a quota wall when a quota context word is nearby; otherwise
// CHINESE_THROTTLE_TEXT treats it as a transient throttle.
const QUOTA_EXHAUSTED_TEXT = [
  "exceeds your plan|usage limit|quota exceeded|quota exhausted|quota reached|quota limit exceeded|exceeded your quota|insufficient credits|out of credits|pay[- ]as[- ]you[- ]go limit|paygo (?:limit|usage)",
  `(?:余额|额度|配额|次数)${CLAUSE_GAP}{0,10}[，,]?${CLAUSE_GAP}{0,10}(?:用完|用尽|耗尽|不足|上限|超限|超出)`,
  `${QUOTA_CONTEXT_TEXT}[，,]?${CLAUSE_GAP}{0,12}${CHINESE_FREQUENCY_TEXT}${CLAUSE_GAP}{0,4}${CHINESE_FREQUENCY_LIMIT_TEXT}`,
  `${CHINESE_FREQUENCY_TEXT}${CLAUSE_GAP}{0,4}${CHINESE_FREQUENCY_LIMIT_TEXT}${CLAUSE_GAP}{0,12}[，,]?${QUOTA_CONTEXT_TEXT}`,
].join("|");
const QUOTA_EXHAUSTED_RE = new RegExp(QUOTA_EXHAUSTED_TEXT, "i");

// AnySearch ends the free quota with a sign-up/issued-key reply instead of
// results. The phrase has to be about getting the key itself — the
// automatic-generation wording needs an account or key next to it, so "this
// bill was automatically generated" is no wall. Shared with the adapter that
// reads the reply text, so the two matchers cannot drift.
export const PROVISIONING_REPLY_TEXT = "(?:account|api key|api_key)[^.]{0,40}automatically generated|automatically generated[^.]{0,40}(?:account|api key|api_key)|(?:api )?key (?:has been |was |is )?issued|issued (?:an? )?(?:api )?key|sign[ -]?up (?:to|for) (?:get|obtain)[^.]*key";
const PROVISIONING_REPLY_RE = new RegExp(PROVISIONING_REPLY_TEXT, "i");

// Tavily's keyless cap: @tavily/core raises TavilyKeylessLimitError and keeps
// the cap kind on the error object (capType), never in the message body.
// providerErrorText writes any capType string into the text, so match the
// known cap values themselves and never a bare `capType=`.
const KEYLESS_CAP_RE =
  /TavilyKeylessLimitError|(?:hourly|daily|monthly)_cap_reached|api_key_required|abuse_blocked|unsupported_endpoint|service_unavailable/i;

// Class all providers share. The type and the declaration check in
// providerErrorClassOf read the same list, so a declared class can only be one
// of these.
export const ERROR_CLASSES = [
  "transient",
  "permanent-auth",
  "quota-exhausted",
  "free-quota-exhausted",
  "permanent-protocol",
  "session-expired",
  "unknown",
] as const;
export type ProviderErrorClass = (typeof ERROR_CLASSES)[number];

const ERROR_CLASS_MARKER = "provider-error-class:";
const CLASS_SET: ReadonlySet<string> = new Set(ERROR_CLASSES);

// Display only: nothing parses this back into a class, so a reply that happens
// to spell it changes no decision.
export function providerErrorMarker(cls: ProviderErrorClass): string {
  return "[" + ERROR_CLASS_MARKER + cls + "]";
}

// The declared class rides a symbol key, so a parsed upstream payload spread
// onto an error object cannot bring one along. It is same-process only: a
// cloned or serialized error drops it, and the words decide again.
const PROVIDER_ERROR_CLASS = Symbol("anysearch.providerErrorClass");

// Declare the class an adapter settled on, beside its message. The engine reads
// it back with providerErrorClassOf instead of parsing the message again.
export function withProviderErrorClass<T extends Error>(err: T, providerErrorClass: ProviderErrorClass): T {
  return Object.assign(err, { [PROVIDER_ERROR_CLASS]: providerErrorClass });
}

// The class an adapter declared on its error object, if it declared one. The
// value is checked against the class list, so a typo reads as "nothing
// declared" instead of inventing a class.
export function providerErrorClassOf(err: unknown): ProviderErrorClass | undefined {
  const declared = (err as { [PROVIDER_ERROR_CLASS]?: unknown } | null)?.[PROVIDER_ERROR_CLASS];
  return typeof declared === "string" && CLASS_SET.has(declared)
    ? (declared as ProviderErrorClass)
    : undefined;
}

// Classes that name a credential fault outright. An adapter that guessed a
// class from reply wording has to let one of these win: "your API key was
// issued for a different project" is a 403, not a used-up free allowance.
export function isExplicitAuthFault(cls: ProviderErrorClass): boolean {
  return cls === "permanent-auth" || cls === "session-expired";
}

// Design: one static scan collects every `status`/`statusCode` + code in the
// text, instead of a `new RegExp` per lookup — only 3-digit HTTP status codes
// count (providerErrorText writes `status=<n>`, and real statuses are three
// digits). The separator must stay `\s*(?:[:=]\s*)?`: written as
// `\s*[:=]?\s*`, the two whitespace runs backtrack into each other, and the
// scan slows quadratically as the input grows more spaces.
// The module-level /g regex is used through matchAll only. An exec/test
// elsewhere would move its lastIndex, and the next matchAll would start
// mid-string and lose codes — silently.
const STATUS_CODE_RE = /\bstatus(?:Code)?\s*(?:[:=]\s*)?(\d{3})\b/gi;
// @tavily/core 0.7.14 stringifies its own HTTP status as `${status} Error: ...`
// in the message; native Error#toString prepends the error name
// ("Error: 503 Error: ..."). Anchored to the start only: a `503 Error:` inside
// upstream body text is not a status the SDK wrote.
const SDK_STATUS_PREFIX_RE = /^(?:[A-Za-z_$][\w$]*: )?([1-5]\d\d) Error:/i;

// Throttle wording shared by every path that reads a provider message,
// including the AnySearch adapter that classifies a reply body itself.
const ENGLISH_THROTTLE_TEXT = "rate.?limit|too many requests|excessive requests";
// Chinese throttle wording: bare 限流, an action word near 频繁 (up to 4/2
// connector characters such as 过于/太/很/地, never crossing punctuation or a
// newline), or an optional action word with 频率/频次 + 过高/太快/超限/限制.
// Frequency + 超限/限制 with a quota context word is a quota wall; see
// QUOTA_EXHAUSTED_TEXT.
const CHINESE_THROTTLE_ACTION = "(?:请求|访问|操作)";
const CHINESE_THROTTLE_TEXT = [
  "限流",
  `${CHINESE_THROTTLE_ACTION}[，,]?${CLAUSE_GAP}{0,4}频繁`,
  `频繁[，,]?${CLAUSE_GAP}{0,2}${CHINESE_THROTTLE_ACTION}`,
  `${CHINESE_THROTTLE_ACTION}?[，,]?${CHINESE_FREQUENCY_TEXT}[，,]?${CLAUSE_GAP}{0,4}(?:过高|太快|${CHINESE_FREQUENCY_LIMIT_TEXT})`,
].join("|");
export const RATE_LIMIT_TEXT = ENGLISH_THROTTLE_TEXT + "|" + CHINESE_THROTTLE_TEXT;
const ENGLISH_THROTTLE_RE = new RegExp(ENGLISH_THROTTLE_TEXT, "i");
const CHINESE_THROTTLE_RE = new RegExp(CHINESE_THROTTLE_TEXT);

// Network faults share `transient` with 5xx and rate limits.
const NETWORK_FAULT_RE = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|timed? ?out|socket hang up/i;

const HTTP_5XX_RE = /HTTP 5[0-9][0-9]/;

// Classifies the String(err) seam form — Error names ride inside the string
// ("SessionExpiredError: AnySearch MCP tools/call HTTP 404 ..."), so the
// matcher sees name and message at once.
//
// A declared class wins; with none, or a declared "unknown", the words in the
// message decide. Upstream reply text is part of those words, so word matching
// stays a guess rather than a boundary.
//
// `rateLimit` marks a `transient` result that is a throttle (429 or rate-limit
// wording) rather than a 5xx/network fault, so callers can tell the two apart
// without re-reading the text.
export function readProviderError(errText: string, providerErrorClass?: ProviderErrorClass): { cls: ProviderErrorClass; rateLimit: boolean } {
  if (providerErrorClass && providerErrorClass !== "unknown") return { cls: providerErrorClass, rateLimit: false };
  const t = String(errText);
  const http = (code: string) => t.includes("HTTP " + code);
  // An SDK keeps the status on the error object, so providerErrorText writes it
  // into the text as `status=<n>`; read that form too, not just "HTTP 403".
  const codes = new Set<string>();
  for (const m of t.matchAll(STATUS_CODE_RE)) codes.add(m[1]);
  const sdkPrefix = SDK_STATUS_PREFIX_RE.exec(t);
  if (sdkPrefix) codes.add(sdkPrefix[1]);
  const statusOf = (code: string) => http(code) || codes.has(code);
  // The structured status for a whole family (`status=500` is a 5xx).
  const statusFamily = (lead: string) => {
    for (const code of codes) if (code[0] === lead) return true;
    return false;
  };
  const is402 = statusOf("402") || /payment required/i.test(t);
  // A 402 is one of two things: the x402 payment challenge means no key was
  // sent, while the standard envelope means the key is valid but out of
  // credits. Only the structured challenge marks say which.
  const x402Challenge = /X402_PAYMENT_REQUIRED|x402Version|maxTimeoutSeconds/i.test(t);
  if (/SessionExpiredError|session terminated/i.test(t)) return { cls: "session-expired", rateLimit: false };
  // Design: the keyless cap outranks bare 401/403 (the same envelope can carry
  // a status), while an explicit auth fault still outranks AnySearch's
  // provisioning reply. Structured status forms decide what the SDK kept; the
  // anchored `${status} Error:` prefix recovers the status the SDK only
  // stringified at the message start; the word rules below are the fallback
  // when 0.7.14 drops the status entirely.
  if (KEYLESS_CAP_RE.test(t)) return { cls: "free-quota-exhausted", rateLimit: false };
  if (statusOf("401") || statusOf("403") || x402Challenge || /invalid_api_key|invalid api key|unauthorized|forbidden/i.test(t)) return { cls: "permanent-auth", rateLimit: false };
  if (PROVISIONING_REPLY_RE.test(t)) return { cls: "free-quota-exhausted", rateLimit: false };
  // Transport/status shapes stay transient even when the body also says quota.
  if (HTTP_5XX_RE.test(t) || statusFamily("5") || NETWORK_FAULT_RE.test(t)) return { cls: "transient", rateLimit: false };
  // English throttle wording is an explicit throttle signal and outranks quota
  // wording ("too many requests: daily quota reached" stays transient).
  if (statusOf("429") || ENGLISH_THROTTLE_RE.test(t)) return { cls: "transient", rateLimit: true };
  // Flex-tier capacity: upstream is busy, retry shortly — same family as 503.
  if (statusOf("434") || /temporarily unavailable[^.,;\n]{0,60}high demand|flex tier/i.test(t)) return { cls: "transient", rateLimit: false };
  // The key is valid but the plan is used up: rotating the key or retrying
  // does nothing, the owner must top up; a 402 without the x402 marks is the
  // keyed request's quota wall. 432/433 carry the same meaning when the status
  // survived.
  if (is402 || statusOf("432") || statusOf("433") || QUOTA_EXHAUSTED_RE.test(t)) return { cls: "quota-exhausted", rateLimit: false };
  // Chinese throttle wording is checked after quota wording: a quota wall can
  // mention 限流 or 请求频繁 ("本月额度已用完，请求被限流").
  if (CHINESE_THROTTLE_RE.test(t)) return { cls: "transient", rateLimit: true };
  if (/malformed|Search Results|unexpected Content-Type|no result object|reply id mismatch|carried no reply|isError|no text content/i.test(t)) return { cls: "permanent-protocol", rateLimit: false };
  if (/HTTP 4[0-9][0-9]/.test(t) || statusFamily("4")) return { cls: "permanent-protocol", rateLimit: false };
  return { cls: "unknown", rateLimit: false };
}

export function classifyProviderError(errText: string, providerErrorClass?: ProviderErrorClass): ProviderErrorClass {
  return readProviderError(errText, providerErrorClass).cls;
}

// A numeric HTTP status an SDK kept on the error object, if it kept one.
function errorStatus(err: unknown): number | undefined {
  const structured = err as { statusCode?: unknown; status?: unknown } | null;
  if (typeof structured?.statusCode === "number") return structured.statusCode;
  return typeof structured?.status === "number" ? structured.status : undefined;
}

// The text form the classifier sees: an SDK keeps structured bits on the Error
// object and String(err) drops them, so the capture seam writes them back in.
export function providerErrorText(err: unknown): string {
  const text = String(err);
  const structured = err as { capType?: unknown; retryAfter?: unknown } | null;
  const bits: string[] = [];
  const status = errorStatus(err);
  if (status !== undefined) bits.push("status=" + status);
  if (typeof structured?.capType === "string" && structured.capType) bits.push("capType=" + structured.capType);
  if (typeof structured?.retryAfter === "number" && Number.isFinite(structured.retryAfter)) {
    bits.push("retry-after=" + structured.retryAfter);
  }
  return bits.length > 0 ? text + " (" + bits.join(", ") + ")" : text;
}

// Seconds per unit; the unit-less form (the header's own) is seconds. "ms"
// is checked before "m" so milliseconds never read as minutes.
function unitSeconds(unit: string): number {
  if (unit.startsWith("ms") || unit.startsWith("milli")) return 0.001;
  if (unit.startsWith("h")) return 3600;
  if (unit.startsWith("m")) return 60;
  return 1;
}

// Same rules as STATUS_CODE_RE: matchAll only, separator shape (see there).
const RETRY_AFTER_RE =
  /retry[ -]?after\s*(?:[:=]\s*)?(\d+(?:\.\d+)?)\s*(ms|milliseconds?|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)?/gi;

// Seconds until the arm expects another call. The last match wins: the SDK's
// own value is appended by providerErrorText, after anything the body said.
export function retryAfterSeconds(errText: string): number | null {
  const matches = [...String(errText).matchAll(RETRY_AFTER_RE)];
  const last = matches.pop();
  if (!last) return null;
  const seconds = Math.round(Number(last[1]) * unitSeconds((last[2] ?? "s").toLowerCase()));
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/** Where one arm's key came from in a credential generation. */
export type EnvelopeCredentialSourceLabel = "env" | "user" | "none";
// Kernel composition builds a Record from this list, so adding a provider here
// fails that build until the new arm is taught too.
export type EnvelopeCredentialProviderId = "tavily" | "exa" | "anysearch";
export type EnvelopeCredentialSourceMap = Record<EnvelopeCredentialProviderId, EnvelopeCredentialSourceLabel>;
// `unknown` is only for a fault reported through the public seam; the kernel
// maps it into the notice and the envelope may carry it unchanged.
export type EnvelopeCredentialFileFaultKind = "unreadable" | "not-json" | "invalid-structure" | "invalid-record" | "unknown";
/** Errnos the reader can report; keep this a closed set like store's. */
export type EnvelopeCredentialFileFaultErrno =
  | "EACCES" | "EPERM" | "EROFS" | "EISDIR" | "ENOTDIR" | "ENAMETOOLONG"
  | "EMFILE" | "ENFILE" | "EBUSY" | "ETIMEDOUT" | "ENOSPC" | "EIO";
/** The human-readable file fault a resolved generation may carry. */
export interface EnvelopeCredentialFileFault {
  kind: EnvelopeCredentialFileFaultKind;
  notice: string;
  errno?: EnvelopeCredentialFileFaultErrno;
}
/** A completed resolution: every provider id is labelled. */
export interface EnvelopeResolvedCredentialSources extends EnvelopeCredentialSourceMap {
  status: "resolved";
  credentialFileFault?: EnvelopeCredentialFileFault;
}
/** A resolution that threw: this call did not adopt the new generation's keys. */
export interface EnvelopeFailedCredentialSources {
  status: "failed";
  /** Sanitized reason only; never a raw path, key fragment, or exception text. */
  error: string;
}
export type EnvelopeCredentialSources = EnvelopeResolvedCredentialSources | EnvelopeFailedCredentialSources;

/** Why the domain policy left nothing. */
export type AbstainReason = "domain_filter_empty" | "domain_filter_denied" | "domain_filter_blocked";

/** The refusal marker a report and both wire halves carry. Present iff the
 * engine's own rule in outcome.ts decided the search abstained. */
export interface AbstainMarker {
  abstain: true;
  // `domain_filter_empty`: the allowlist left nothing, or no policy list
  // existed; `gate: "pre"` means the providers returned nothing.
  // `domain_filter_denied`: the denylist dropped every arrival — a
  // deny-only policy, or a mixed policy where every drop was a deny match.
  // `domain_filter_blocked`: the gate cannot attribute every removal to one
  // list — the allowlist and denylist each dropped an arrival, or an
  // arrival's URL did not parse. Callers must not blame the allowlist.
  reason: AbstainReason;
  domain?: string;
  preFiltered: number;
  postFiltered: number;
  // which stage left the pool empty — "pre" when providers
  // returned zero arrivals (pre-filter/provider side), "post" when the
  // authoritative kernel gate dropped every arrival.
  gate: "pre" | "post";
}

// Fused envelope: the output of RRF consensus fusion across N providers.
export interface FusedEnvelope {
  results: NormalizedResult[];
  answers: string[];
  metadata: {
    providersQueried: string[];
    providersFailed: string[];
    providersCancelled: string[];
    // per-arm elapsed time in milliseconds, keyed by provider id: the provider's
    // own report when it gives one, else the wall clock measured around the call.
    // Only arms that answered have a number — a cut or failed arm's state rides
    // providersCancelled / providersFailed. Read it arm by arm, not as a ranking.
    providerElapsedMs?: Record<string, number>;
    // parallel error-class channel — provider id → class enum
    // (machine-usable, zero free-text leak). Absent when nothing failed.
    providerErrorClasses?: Record<string, ProviderErrorClass>;
    // per-arm wait seconds, recorded whenever a failing arm gave one; the
    // hint table decides which remedy sentences quote it, so the sentence
    // carries the number the upstream gave instead of "a moment".
    providerErrorRetryAfterSeconds?: Record<string, number>;
    elapsedMs: number;
    // The per-request budget this fanout actually ran with, in milliseconds.
    // Report assembly reads it first; a host-written envelope may omit it and
    // the caller's fallback then applies.
    deadlineMs?: number;
    // sufficiency signal from computeSufficiency.
    sufficiency?: SufficiencySignal;
    // per-provider answer attribution for transparency
    // without restructuring envelope.answers (stays string[]).
    // D2: verified=false locked in at contract layer (single source of truth); consumers must not re-stamp.
    // D3-D4: optional provider citations for transparency (Exa supplies; Tavily grounding is same-batch).
    providerAnswers?: ProviderAnswer[];
    // capability marker, computed from provider.modes (NOT output).
    // False when no queried provider advertises answer mode support
    // (e.g. AnySearch-only future, or runtime stub stripping the capability).
    answersAvailable?: boolean;
    // (r118 impl): pre-truncation WebFusion provenance snapshot. nativeScores are
    // raw provider scores per normalized url (web-only extension); they never enter fusion ranking.
    fusion?: WebFusionSnapshot;
    // observational-only zone. webProviderLedger is the engine-side
    // counterpart to the eval report's Observational zone; no threshold, no gate, no table.
    observational?: {
      webProviderLedger?: WebProviderLedger;
    };
    // The credential generation this fanout used. `credentialSources` is the
    // resolution record; an absent field means this retriever did not report a
    // generation (consumers fall back to the values their host supplies), while an
    // explicit `null` means the engine has no credential seam. `providerBuildErrors`
    // maps a provider id to the safe reason its arm never built. Both are written
    // once per fanout, so a later swap cannot relabel this result.
    credentialSources?: EnvelopeCredentialSources | null;
    providerBuildErrors?: Record<string, string>;
    // five-value search outcome, written by the kernel on every search it
    // assembles; how each value is decided lives in outcome.ts and nowhere else
    // (research_web maps it once at its exit — that is the tool's call verdict,
    // not a second classifier). The audit attribute anysearch.outcome carries
    // the same value.
    outcome: SearchOutcome;
    // abstain marker. The kernel writes it only when the domain policy is the
    // evidence-backed reason — that rule is shouldAbstain in outcome.ts and
    // nowhere else. Present iff outcome === "abstain": an all-failed or
    // all-cancelled search writes none. A successful policy execution, never an
    // error. Consumed by the CLI one-line message (exit 0) and MCP
    // structuredContent.abstain (isError:false). The field shape lives in
    // AbstainMarker so the report and both wire halves share one type.
    abstain?: AbstainMarker;
  };

  // first-class attribution field — claim-level evidence linkage, orthogonal to verified:false.
  attribution?: AttributionReport;
}
