// Turn episode records into semantic memories (D2/D4) + reversible active forgetting (D5).
// Deterministic core; LLM only behind injected seams (summarize / classify). Fail-open:
// summarize null or absent -> cluster skipped (llmUnavailable); classify absent -> semantic row
// written at LOW_CONFIDENCE (0.2), never blocks the write.
// atomcode research (r93): dry-run = BEGIN IMMEDIATE + ROLLBACK exact prediction (r87
// pattern); no RETURNING inside a transaction touching FTS5 content tables (better-sqlite3 #654)
// -> inserts use lastInsertRowid.

import type Database from "better-sqlite3";
import { isPositiveWholeInt } from "@anysearch-cli/retriever/num";
import { embedText, cosineSimilarity } from "./embedding-arm.js";
import { classifyTier, TAU_TIER } from "./time-decay.js";
import { suspendSummariesForCorrection, liveHeadOf } from "./summary-sources.js";
import { sectionsForPages, type MemorySection } from "./retrieval-chunks.js";
import { hasPageBody, HAS_PAGE_BODY_EXPR } from "./retrieval-content.js";
import { applyStatedPairAsAlias, crossScriptPairsInText, loadLiveEntities, queueProposedAlias, resolveQueryObject, type AliasJudgeFn, type AliasJudgeVerdict } from "./entity-alias.js";
import { parseSqliteUtc } from "./sqlite-time.js";

export const THETA_DUP = 0.90;           // D4/D7: NOOP boundary; golden boundary case pins <, =, >
// NOOP boundary for the jaccard-only degraded path (embedding absent).
// Calibrated on the golden dataset 2026-09-15: distinct stub summaries jac=0.000, identical
// rerun=1.000, contradiction-pair ceiling=0.714 (update path must stay reachable). 0.80 sits
// inside the conservative band 0.7-0.85 with margin over the 0.714 ceiling.
// NOT the 0.4 update gate: update = bestJac>0.4 AND contradiction; noop-jac = bestJac>0.80
// alone (near-verbatim dup). Lossy by construction — catches lexical dups, misses paraphrase;
// the embedding path remains the dedup authority when present.
export const THETA_JAC = 0.80;

// #261: the "same topic" floor. Above this token overlap a candidate is talking
// about the SAME thing as a live row even if the polarity matches, so the
// relationship check — not the keyword rule — decides whether it is a
// correction. Deliberately the same 0.4 the update rule has always used: this
// widens which candidates reach the checker, it does not change what counts as
// a duplicate.
export const SAME_TOPIC_JACCARD = 0.4;
export const LOW_CONFIDENCE = 0.2;       // fidelity-gate absent or uncertain claims
export const CLUSTER_MIN = 3;            // D2: minimum episodes per entity cluster
// One cluster's material block is capped at 24,000 estimated tokens. Feeding
// whole pages is cheap per page and not cheap per cluster, and the cap is a
// planning budget, not a model context limit. The estimate is language-aware
// (see estimatePromptTokens in the kernel).
export const CONSOLIDATION_CLUSTER_TOKEN_BUDGET = 24_000;
// Design: #262 — ONE salience formula, shared by the plan-time clusters and
// the collision resolution's one-material fallback, so the two cannot drift.
function clusterSalience(liveCount: number): number {
  return Math.min(1, 0.4 + 0.1 * liveCount);
}
export const ARCHIVE_AGE_FACTOR = 3;     // D5: age > 3 * tier tau AND access_count = 0 AND stale last_accessed

// Local mirror of kernel attribution.ts CONTRADICTION_RE. Store must not import kernel
// (kernel -> store one-way dependency); keep in sync manually.
const CONTRADICTION_RE = /\b(?:not|never|no longer)\b|(?:\u5E76\u975E|\u6BEB\u65E0|\u5168\u65E0|\u4E0D\u662F|\u4E0D\u542B|\u6CA1[\u6709\u5728]?|\u672A|\u65E0|\u975E(?!\u5E38))/i;

export interface EpisodeRow {
  id: number;
  entity: string | null;
  title: string | null;
  snippet: string | null;
  // the full page body. Filled only for the rows a cluster actually feeds (see
  // loadEpisodeContent); the scan leaves it `null` so archive scope never pulls
  // the whole library into memory.
  content: string | null;
  // Cheap "has a body" flag from the scan, so URL dedupe can prefer a body
  // version before any body is read.
  hasBody?: boolean;
  url: string;
  created_at: string;
  last_accessed: string | null;
  access_count: number | null;
  // #261: the knowledge row that replaced this material's fact, if any. The
  // scan still reads superseded rows (the update chain needs the history), so
  // this column is what lets a cluster know it is talking about the past.
  superseded_by: number | null;
  // bi-temporal close written by a re-fetch. A row with this set is
  // history, not a live material for the summary feed.
  valid_until: string | null;
}

/** A scanned cluster row: body columns come from the query, `content` is loaded later. */
type ClusterScanRow = Omit<EpisodeRow, "content" | "hasBody"> & { hasBody: number };

/** Columns the archive scan reads. No body, no `valid_until` — do not widen this. */
type ArchiveScanRow = Pick<
  EpisodeRow,
  "id" | "entity" | "title" | "snippet" | "url" | "created_at" | "last_accessed" | "access_count"
>;

export interface SemanticRow {
  id: number;
  content: string;
  source_episode_ids: string;
  embedding: Buffer | null;
}

/** One section of a page body, as the summarizer may select it. Offsets are code points. */
export interface ConsolidateEvidenceSection {
  sectionId: number;
  /** Page title as root, then the heading stack, joined with " > ". */
  headingPath: string;
  /** Code-point offset of the section body inside the page content. */
  startOffset: number;
  /** Code points. */
  chars: number;
}

export interface ConsolidateEvidence {
  title: string;
  snippet: string;
  url: string;
  /**
   * full page body. When present the summarizer reads this instead of
   * the opening `snippet`. Absent means the row only ever carried a snippet.
   */
  content?: string;
  /**
   * section map for `content`, used to pick the parts that fit the
   * 24k-token cluster budget. Selection reads headings and offsets only.
   */
  sections?: ConsolidateEvidenceSection[];
  /** retrieval_results.id, echoed into the per-material feed report. */
  materialId?: number;
  /**
   * The existing distilled claim on the UPDATE path. It is not a retrieval
   * material: the planner always feeds it whole (reserved from the budget), so
   * an over-budget cluster cannot silently drop the facts the merge must keep.
   */
  pinned?: boolean;
}

/** What one material actually received in the prompt, for the run report. */
export interface ConsolidateMaterialFeed {
  /** 1-based cluster order in this run. */
  cluster: number;
  materialId: number | null;
  url: string;
  title: string;
  /** Code points of the source text (body when present, else snippet). */
  originalChars: number;
  /** Code points actually placed in the prompt. */
  fedChars: number;
  /** Language-aware estimate, not a tokenizer count. */
  estimatedTokens: number;
  /** Sections selected in place of the whole body; empty means the whole body. */
  sections: Array<{ sectionId: number; headingPath: string; chars: number }>;
  /** The cluster exceeded the token budget, so this material was planned by section. */
  overBudget: boolean;
  /** A selected block ran past the budget and was cut at a code-point boundary. */
  truncated: boolean;
  /** Prefix-cache hit reported for the call this material travelled in. */
  cacheHit: boolean;
  /** Which source field the text came from. */
  source: "content" | "snippet";
}

/**
 * A summarizer may return the shaped reply plus what it fed.
 *
 * A plain string stays accepted so an injected seam or a test can answer
 * without the planner. It still has to follow the <quotes> + <conclusion>
 * shape, or its whole text is kept as the conclusion and the judges read one
 * line per material instead of quotes — that path is reported, not silent.
 */
export interface ConsolidateSummaryResult {
  text: string | null;
  materials?: ConsolidateMaterialFeed[];
  /** True when the evidence block had to be planned under the budget. */
  overBudget?: boolean;
  /** Prefix-cache hit for this call, copied onto every feed entry. */
  cacheHit?: boolean;
}

export type ConsolidateSummarizeFn = (
  episodes: ConsolidateEvidence[],
) => Promise<string | ConsolidateSummaryResult | null>;

/** one cluster's <quotes> block, kept for the run report and the judges. */
export interface ConsolidateQuoteReport {
  /** 1-based cluster order in this run. */
  cluster: number;
  quotes: string;
}

/** One readable line for a material feed, shared by the CLI and MCP hosts. */
export function formatConsolidateMaterialFeed(m: ConsolidateMaterialFeed): string {
  return "material (cluster " + m.cluster + ", #" + (m.materialId ?? "?") + " " + m.url + ")" +
    "\n  fed " + m.fedChars + "/" + m.originalChars + " chars, ~" + m.estimatedTokens + " tokens" +
    ", source " + m.source +
    (m.overBudget ? ", over budget" : "") +
    (m.truncated ? ", truncated" : "") +
    (m.cacheHit ? ", cache hit" : "") +
    (m.sections.length > 0
      ? "\n  sections: " + m.sections.map((s) => s.headingPath + " (" + s.chars + " chars)").join("; ")
      : "");
}

/**
 * The materials that need a line in a report's text half: fed nothing, cut
 * short, or planned by section. `overBudget` is a cluster flag, so it cannot be
 * the per-material test — an over-budget cluster would print every row.
 */
export function notableMaterialFeeds(
  feeds: readonly ConsolidateMaterialFeed[],
): ConsolidateMaterialFeed[] {
  return feeds.filter((m) => m.fedChars === 0 || m.truncated || m.sections.length > 0);
}

/** The verbatim quote block; report-only, never persisted in semantic memory. */
export function formatConsolidateQuotes(q: ConsolidateQuoteReport): string {
  return "quotes (cluster " + q.cluster + ")\n" +
    q.quotes.split("\n").map((line) => "  " + line).join("\n");
}

/** A conclusion after removing the model's <quotes> block. */
export interface ConsolidateSummaryText {
  conclusion: string;
  quotes: string | null;
  /**
   * No usable quotes came back at all: the block was empty, missing, or
   * unreadable (an opening tag with no closing one counts as unreadable).
   */
  quotesMissing: boolean;
  /**
   * Nothing worth persisting: the reply stated no conclusion, so the caller must
   * drop the cluster instead of writing the quoted page text as the distilled
   * fact.
   */
  conclusionMissing: boolean;
  /**
   * The reply was not shaped as <quotes> + <conclusion>. Its own prose is still
   * kept as the conclusion, with the tag names stripped and the quote block
   * dropped, because a model that ignored the format may still have stated a
   * fact; what must not happen is a stored conclusion that carries `<quotes>` or
   * repeats the quoted page. False when only the `<quotes>` block came back
   * empty.
   */
  quotesMalformed: boolean;
}

/** Remove the reply's markup so a stored conclusion never carries the tags. */
function stripSummaryTags(text: string): string {
  // A closing tag ends a block, so it becomes a line break; an opening tag adds
  // nothing. Without that, two blocks written on one line would run together.
  const withoutTags = text
    .replace(/<\/(?:quotes|conclusion)>/gi, "\n")
    .replace(/<(?:quotes|conclusion)>/gi, "");
  return withoutTags
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n")
    .trim();
}

/**
 * The reply with any <quotes> block removed, tags and text alike. Used where the
 * shape was not understood: quoted page text must never become the conclusion.
 *
 * An opening tag with no closing tag still starts a quote block — a model that
 * forgets `</quotes>` is common — so everything from that tag on is dropped.
 */
function withoutQuotesBlock(text: string): string {
  // Design: pair the tags by hand in one linear pass — the lazy regex this
  // replaces rescanned to the end of the string for every unclosed opening, so
  // K orphans cost O(K * length).
  let kept = "";
  let pendingStart = 0;
  let inBlock = false;
  for (const match of text.matchAll(/<quotes>|<\/quotes>/gi)) {
    const at = match.index!;
    const closing = match[0].startsWith("</");
    if (inBlock) {
      if (!closing) continue;
      kept += "\n";
      inBlock = false;
      pendingStart = at + match[0].length;
    } else if (closing) {
      kept += text.slice(pendingStart, at) + "\n";
      pendingStart = at + match[0].length;
    } else {
      kept += text.slice(pendingStart, at);
      inBlock = true;
    }
  }
  return inBlock ? kept : kept + text.slice(pendingStart);
}

/**
 * Split a shaped summarizer reply into <quotes> and <conclusion>.
 *
 * Only <conclusion> is persisted; <quotes> goes to the judges and the report.
 * A malformed reply is not thrown away — an older or sloppy model may still
 * have said something true — but it is never persisted with its markup: the
 * known tags are stripped and the <quotes> block dropped, and `quotesMalformed`
 * records that the reply ignored the format. The quoted page text is never used
 * as a conclusion: a reply that only quoted has no conclusion to store, and
 * `conclusionMissing` says so.
 */
export function splitConsolidateSummary(text: string): ConsolidateSummaryText {
  const raw = text.trim();
  // Tags are matched case-insensitively: a model that writes <QUOTES> or
  // <Quotes> means the same block, and reading it as prose would store the
  // quoted page as the conclusion. A regex gives the offset in the original
  // string, which lower-casing the reply first would not (some scripts change
  // length when folded).
  // A per-call regexp: the search starts at `from` and stays
  // case-insensitive without shared `lastIndex` state to manage.
  const findTag = (name: "quotes" | "conclusion", closing: boolean, from = 0): { start: number; end: number } | null => {
    const re = new RegExp("<" + (closing ? "/" : "") + name + ">", "gi");
    re.lastIndex = from;
    const m = re.exec(raw);
    return m ? { start: m.index, end: m.index + m[0].length } : null;
  };
  const quotesOpen = findTag("quotes", false);
  const quotesClose = quotesOpen ? findTag("quotes", true, quotesOpen.end) : null;
  const conclusionOpen = findTag("conclusion", false);
  const conclusionClose = conclusionOpen ? findTag("conclusion", true, conclusionOpen.end) : null;
  const quotesEnd = quotesOpen?.end ?? -1;
  const quotesCloseEnd = quotesClose?.end ?? -1;
  const conclusionStart = conclusionOpen?.start ?? -1;
  const conclusionEnd = conclusionOpen?.end ?? -1;
  const conclusionCloseEnd = conclusionClose?.end ?? -1;
  // One slice for both branches: the reply's quote block, when it has one.
  const quotesText = quotesOpen && quotesClose ? raw.slice(quotesEnd, quotesClose.start).trim() : "";
  // The contract is exact: <quotes> first, then <conclusion>, with nothing
  // outside the two blocks. A preamble, a reversed order, or a missing tag is
  // a malformed shape: the reply is kept as the conclusion without its tags, so
  // no stated fact is lost and no markup reaches stored knowledge.
  const wellFormed =
    quotesOpen?.start === 0 &&
    quotesClose !== null &&
    conclusionStart >= quotesCloseEnd &&
    // Whitespace/newlines between the blocks are fine; prose is not.
    raw.slice(quotesCloseEnd, conclusionStart).trim() === "" &&
    conclusionClose !== null &&
    raw.slice(conclusionCloseEnd).trim() === "";
  if (!wellFormed) {
    // An intact <conclusion> block still says what the model concluded, even
    // when the shape around it was wrong. Only when it sits AFTER a closed
    // quote block: with <quotes> left open, everything that follows it is page
    // text as far as we can tell, and trusting a <conclusion> tag found there
    // would let a page write its own fact into long-term knowledge.
    const afterClosedQuotes = quotesClose !== null && conclusionStart >= quotesCloseEnd;
    const declared = conclusionOpen && conclusionClose && afterClosedQuotes
      ? raw.slice(conclusionEnd, conclusionClose.start).trim()
      : "";
    const kept = declared || stripSummaryTags(withoutQuotesBlock(raw));
    return {
      // Never persist markup as knowledge: a reply that ignored the shape still
      // has a chance of holding a fact, so its own prose is kept. A reply that
      // was nothing but a quote block yields "" and the caller drops it.
      conclusion: kept,
      quotes: quotesText.length > 0 ? quotesText : null,
      quotesMissing: quotesText.length === 0,
      quotesMalformed: true,
      conclusionMissing: kept.length === 0,
    };
  }
  const conclusion = raw.slice(conclusionEnd, conclusionClose!.start).trim();
  if (!conclusion) {
    // A shaped reply that states no conclusion produces nothing to persist. The
    // quotes still go to the report and the judges; leaving the text empty is
    // what stops the quoted page from being stored as the distilled fact.
    return {
      conclusion: "",
      quotes: quotesText.length > 0 ? quotesText : null,
      quotesMissing: quotesText.length === 0,
      quotesMalformed: false,
      conclusionMissing: true,
    };
  }
  return {
    conclusion,
    quotes: quotesText.length > 0 ? quotesText : null,
    // A shape with an empty <quotes> block is still a missing-evidence report:
    // the judges would otherwise receive an empty string and no alarm. It is
    // not malformed, though — the conclusion was read as written.
    quotesMissing: quotesText.length === 0,
    quotesMalformed: false,
    conclusionMissing: false,
  };
}

/** Normalize either accepted summarize return shape. */
export function normalizeConsolidateSummary(
  result: string | ConsolidateSummaryResult | null,
): { text: string; materials: ConsolidateMaterialFeed[]; overBudget: boolean; cacheHit: boolean } {
  if (typeof result === "string") {
    return { text: result, materials: [], overBudget: false, cacheHit: false };
  }
  if (!result) return { text: "", materials: [], overBudget: false, cacheHit: false };
  return {
    text: result.text ?? "",
    materials: result.materials ?? [],
    overBudget: result.overBudget === true,
    cacheHit: result.cacheHit === true,
  };
}
export interface ConsolidateClaimVerdict { label: "supported" | "uncertain" | "unsupported"; confidence: number; }
export type ConsolidateClassifyFn = (claim: string, evidence: ConsolidateEvidence[]) => ConsolidateClaimVerdict;

/** How a new material relates to the knowledge it is compared with (D6). */
export type CorrectionRelation = "same" | "correction" | "different" | "unclear";

/**
 * D6: the correction-relationship check. Before one material may replace an
 * existing knowledge row, the caller-supplied checker must confirm the
 * material is about the SAME fact (object, matter, scope, time) and is itself
 * reliable. A negation keyword, a newer date, overall similarity or a
 * self-declared "official" source is not sufficient on its own — that call
 * belongs to this seam, not to a regex.
 */
export interface ConsolidateVerifyInput {
  oldContent: string;
  /** Candidate distilled from the new material. */
  summary: string;
  /**
   * verbatim quotes the summarizer selected from the new material. This
   * is what the judge reads; `evidence` stays for report/back-compat callers.
   */
  quotes?: string;
  evidence: ConsolidateEvidence[];
}
export interface ConsolidateVerifyVerdict {
  /** The material restates what the live knowledge already says: no write. */
  alreadyCurrent?: boolean;
  sameFact: boolean;
  reliable: boolean;
  relation?: CorrectionRelation;
  reason?: string;
}
export type ConsolidateVerifyFn = (input: ConsolidateVerifyInput) => Promise<ConsolidateVerifyVerdict>;

/**
 * D7: the final-content check. Passing the correction-relationship check does
 * not skip this one. It runs on the MERGED text before anything is committed:
 * every statement must have a basis, and every fact of the old knowledge the
 * correction did not replace must survive in the new text.
 */
export interface ConsolidateFinalCheckInput {
  oldContent: string;
  finalContent: string;
  /** the same verbatim quotes the relationship check saw. */
  quotes?: string;
  evidence: ConsolidateEvidence[];
  /**
   * The candidate the relationship check accepted. The checker needs it to
   * answer two questions that the raw material cannot: does the replacement
   * actually STATE this correction (otherwise the accepted fact is lost), and
   * does it add anything that is neither old knowledge nor this correction
   * (otherwise a lone material smuggles a new long-term conclusion in through
   * the merge). See #273 review.
   */
  correctedContent: string;
}
export interface ConsolidateFinalCheckVerdict {
  supported: boolean;
  preserved: boolean;
  /** The replacement states the accepted correction. Absent = not checked. */
  corrected?: boolean;
  /** The replacement adds nothing beyond old knowledge + the correction. */
  noExtras?: boolean;
  reason?: string;
}
export type ConsolidateFinalCheckFn = (input: ConsolidateFinalCheckInput) => Promise<ConsolidateFinalCheckVerdict>;

/** What a refused correction hands back to the caller (D6): old content, the
 * candidate, its sources, the check's verdict and reason, and what to look
 * into next. The materials stay; only the replacement is refused. */
export interface ConsolidateVerifyDetail {
  oldId: number;
  oldContent: string;
  candidate: string;
  /** the verbatim quotes the summarizer selected. */
  quotes?: string;
  evidence: ConsolidateEvidence[];
  sameFact: boolean;
  reliable: boolean;
  relation?: CorrectionRelation;
  reason?: string;
  followUp: string;
}

/** An accepted correction keeps the check's verdict, so "this was a correction
 * of the same fact by reliable evidence" is visible, not a keyword hit. */
export interface ConsolidateVerifiedCorrection {
  oldId: number;
  oldContent: string;
  candidate: string;
  /** the quotes the judges read. */
  quotes?: string;
  evidence: ConsolidateEvidence[];
  sameFact: boolean;
  reliable: boolean;
  relation?: CorrectionRelation;
  reason?: string;
}

/** A correction that was NOT committed (D7/AC): the merge failed or came back
 * empty, or the final-content check failed. The old knowledge stays live; the
 * replacement is withheld rather than falling back to a summary that would
 * drop the old row's other facts. */
export interface ConsolidateIncompleteDetail {
  oldId: number;
  oldContent: string;
  candidate: string;
  /** quotes selected from the new material. */
  quotes?: string;
  evidence: ConsolidateEvidence[];
  stage: "merge-failed" | "merge-empty" | "final-check" | "rejudge-budget" | "rejudge-failed";
  reason?: string;
}

/**
 * #262 (D11): how a cross-run collision was resolved once the write phase
 * found the planned target already replaced by another session. `retries`
 * counts the re-read + re-judge rounds spent; it is at most 1 by design.
 */
export interface ConsolidateResolvedCollision {
  /** The dead row this run's plan was built against. */
  plannedTargetId: number;
  /** The live row the collision was resolved against. */
  targetId: number;
  targetContent: string;
  /** "duplicate": the re-judge found the correction already applied, so no
   * new version was created and this run's materials joined the live row's
   * sources. "re-merged": the correction was regenerated against the latest
   * content and landed as a new row. */
  resolution: "duplicate" | "re-merged";
  newId?: number;
  sameFact: boolean;
  reliable: boolean;
  relation?: CorrectionRelation;
  reason?: string;
  retries: number;
}

/**
 * #262 (D11): a collision that could NOT be resolved — the later correction's
 * plan was built against a version another session replaced, and either the
 * re-judge refused the correction against the live version, or that live
 * version moved again before the re-judged attempt could commit. Nothing was
 * deleted and neither side was picked by write order: the caller gets both
 * sides' materials, the current live content, the reason and what to check
 * next, and goes on investigating.
 */
export interface ConsolidateConflictDetail {
  plannedTargetId: number;
  plannedContent: string;
  candidate: string;
  /** quotes selected from the new material. */
  quotes?: string;
  evidence: ConsolidateEvidence[];
  currentTargetId: number | null;
  currentContent: string;
  currentEvidence: ConsolidateEvidence[];
  sameFact?: boolean;
  reliable?: boolean;
  relation?: CorrectionRelation;
  reason: string;
  followUp: string;
  /** Re-read + re-judge rounds spent before giving up: 0 or 1, never more. */
  retries: number;
}

/**
 * A planned correction whose write found its target already replaced by a
 * concurrent writer (#262). Same-run replacements (two clusters of THIS run
 * fighting over one row) are reported at once inside the write transaction;
 * everything else lands here for the post-commit resolution phase.
 */
interface PendingCollision {
  planned: SemanticRow;
  candidate: string;
  evidence: ConsolidateEvidence[];
  /** quotes from the summarizer call that produced the candidate. */
  quotes?: string;
  /** 1-based cluster ordinal, so a re-merge can add its quotes to the report. */
  cluster: number;
  epsIds: number[];
  /** Design: #262 (D11) — the update-kind insert parameters from plan time
   * travel with the pending op; the merged TEXT the first attempt produced
   * deliberately does not: the re-merge must regenerate it against the
   * latest version, because a summary built for the dead target is exactly
   * what D11 forbids reusing. */
  confidence?: number;
  salience?: number;
}

/** The live head of a supersede chain: every field the resolution reads
 * (#262). No embedding — the re-merge embeds the text it merges, not the
 * row it replaces. */
interface ChainRow {
  id: number;
  content: string;
  source_episode_ids: string;
  valid_until: string | null;
  superseded_by: number | null;
}

/**
 * Which materials a run was allowed to read.
 *
 * Design: `by` names the rule that actually selected them — the selector that
 * wins is always the narrower one, so `memoryIds` beats `sessionId` and a
 * caller cannot accidentally widen an explicit list by repeating a session
 * handle. `archive` exists only for the eval runner and the existing
 * regression tests; the caller-facing resolver never produces it.
 */
export type ConsolidateScopeBy = "memory" | "session" | "archive";

export interface ConsolidateScopeReport {
  by: ConsolidateScopeBy;
  sessionIds: string[];
  memoryIds: number[];
  // A sessionId given alongside memoryIds. It is reported, not applied: the
  // explicit list is the scope.
  sessionIdNotApplied: boolean;
  // Materials the caller asked for vs. rows the run actually read after the
  // archived / quarantined / no-entity filters.
  requestedMaterials: number;
  materialsRead: number;
}

export interface ConsolidateReport {
  dryRun: boolean;
  clustersScanned: number;
  clustersTriggered: number;
  // every material the summarizer actually received, in prompt order.
  // Empty when the injected summarize seam returned a plain string (it fed
  // nothing through the planner), so an empty list is "not reported", not
  // "no material was read".
  materialsFed: ConsolidateMaterialFeed[];
  // the <quotes> block each cluster returned, verbatim. Only the
  // conclusion is persisted; quotes exist for the judges and this audit trail.
  quotes: ConsolidateQuoteReport[];
  // Clusters whose reply carried no usable <quotes> at all — the block was
  // empty, missing, or unreadable. Independent of quotesMalformed: a reply can
  // come back in the wrong shape and still carry a readable quote block, so one
  // cluster may be counted in both.
  quotesMissing: number;
  // Clusters whose reply ignored the `<quotes>` + `<conclusion>` shape. Their
  // conclusion was taken from the reply's own prose (or from a complete
  // `<conclusion>` block), and a closed `<quotes>` block is still reported.
  quotesMalformed: number;
  // token cap for one cluster's material block (24,000).
  clusterTokenBudget: number;
  // Clusters whose material block exceeded the cap and was planned by section
  // instead of fed whole.
  clustersOverBudget: number;
  // Live rows dropped because an exact-URL version of the same page was kept.
  // Counted so "three fetches became one material" is visible, not silent.
  duplicateMaterialSkipped: number;
  llmUnavailable: number;
  // The model answered but produced no conclusion (empty <conclusion>, or a
  // reply that was only a quote block). Nothing was written; the call worked.
  noConclusion: number;
  gateRejected: number;
  add: number;
  noop: number;
  update: number;
  // dedup decisions made on the jaccard-only degraded path (no cosine
  // computable — arm absent or no live row carries an embedding). Never silent.
  embeddingAbsent: number;
  // The scope this run really used, echoed back so a caller can see it rather
  // than infer it from the flags it thinks it passed.
  scope: ConsolidateScopeReport;
  // Clusters whose model call was refused by this run's budget. The run stops
  // spending at the first rejection; nothing is written for those clusters.
  budgetRejected: number;
  // D6: single-evidence episodes that could not correct existing knowledge. A
  // lone material may correct, never create, so with no live row to correct
  // (and no polarity disagreement) it is skipped, not added.
  singleEvidenceSkipped: number;
  // #261: clusters whose materials were all superseded by an earlier
  // correction. They are kept in the scan (the update chain reads them) but
  // may not produce a new live row: that would resurrect the replaced facts.
  supersededClusterSkipped: number;
  // D6: corrections the relationship check refused — different fact, unreliable
  // evidence, or an unclear relation. The old knowledge stays live.
  verifyRejected: number;
  // What each refusal hands back to the caller: old content, candidate,
  // sources, verdict, reason and what to check next.
  verifyDetails: ConsolidateVerifyDetail[];
  // D7: accepted corrections with the checker's verdict attached.
  verifiedCorrections: ConsolidateVerifiedCorrection[];
  // D7/AC: corrections withheld because the merge failed, came back empty, or
  // the final-content check failed. Not committed; the old row stays live.
  correctionsIncomplete: number;
  incompleteDetails: ConsolidateIncompleteDetail[];
  // #262 (D11): concurrent-correction collisions that stayed UNRESOLVED —
  // the re-judge refused the correction against the latest version, or that
  // version moved again before the re-judged attempt could commit. This
  // run did NOT replace the current knowledge; both sides' evidence is
  // reported so the caller can keep investigating.
  conflicts: number;
  conflictDetails: ConsolidateConflictDetail[];
  // #262 (D11): collisions a re-read + one re-judge resolved: the correction
  // turned out to be already applied (no new version, "duplicate") or it was
  // re-merged onto the latest version and landed ("re-merged").
  resolvedCollisions: ConsolidateResolvedCollision[];
  semanticIds: number[];
  // Design: dedup compares against every live semantic memory, not only those
  // built from this scope — shared knowledge is corrected by reliable new
  // material (D5/D6), so an update may target a row the scope never read. That
  // is allowed, but it must be visible: each entry names the knowledge row this
  // run closed and whether that row's own materials were inside the scope.
  // `false` means knowledge outside the selected materials was replaced.
  updates: Array<{
    oldId: number;
    newId: number;
    // True when every occurrence this row was built from came from the scope.
    withinScope: boolean;
    // Materials of the closed row that the scope did not read.
    outsideScopeMaterialIds: number[];
    // D8: the episodes whose superseded_by now points at the new row — the
    // materials that carried the corrected fact. The rows stay (provenance);
    // they leave current-fact recall.
    supersededEpisodeIds: number[];
  }>;
  // #263 (D9): summaries that stopped being injected because this run replaced
  // a fact they were built from. Named per anchor so a caller can see which
  // session's summary went stale, not just a count. A summary that read
  // neither the closed knowledge row nor one of its retired materials is not
  // listed — similarity and shared session are not dependencies.
  summariesSuspended: number;
  suspendedSummaries: ConsolidateSuspendedSummary[];
  // #277: what the cross-script pass did with the materials this run read.
  // `declared` mappings were applied (the material stated them); `proposed`
  // went to the review queue; `undetermined` is the honest third outcome — the
  // object could not be established and no guess was made.
  crossScriptDeclared: number;
  crossScriptProposed: number;
  crossScriptUndetermined: number;
  // Pairs the material stated but that cannot be applied by adding an alias:
  // both names already belong to different live entities, so the fix is an
  // explicit merge with its snapshot, not a silent rewrite.
  crossScriptNeedsMerge: Array<{ keepId: number; dropId: number; memoryId: number; pair: { latin: string; han: string } }>;
}

/** #263: one summary the run suspended, with the knowledge row that triggered it. */
export interface ConsolidateSuspendedSummary {
  sessionId: string;
  anchorId: number;
  triggerKnowledgeId: number;
}

/**
 * A scope the caller did not supply, or supplied in a form this run refuses.
 *
 * Consolidation must never fall back to the whole archive: "I forgot the
 * flag" and "consolidate everything" are indistinguishable at the store, so
 * the missing-scope case is an error here.
 */
export class ConsolidateScopeError extends Error {
  readonly code = "consolidate-scope-error";
  constructor(message: string) {
    super(message);
    this.name = "ConsolidateScopeError";
  }
}

export const CONSOLIDATE_SESSION_ID_MAX_CHARS = 128;
const CONSOLIDATE_SESSION_ID_PATTERN = /^[\x21-\x7E]+$/;

/**
 * Decide what a consolidation run may read, from raw caller input.
 *
 * Shared by `ans consolidate` and the MCP tool so the two entries cannot
 * disagree on what counts as a usable scope. Rules:
 * - `memoryIds` supplied -> validate every id, select by that list. A
 *   `sessionId` may also be supplied; it is echoed but never widens the list.
 * - otherwise `sessionId`/`sessionIds` -> validate every id, select by session.
 * - neither -> error. No implicit full-archive run.
 *
 * An empty `memoryIds` list counts as supplied and malformed: a caller that
 * said "these materials" and named none gets a refusal, not a different scope.
 *
 * The archive mode is deliberately not reachable from here. It exists for the
 * eval runner and the existing regression tests, which call the store directly.
 */
export function resolveConsolidateScope(raw: {
  sessionId?: unknown;
  sessionIds?: unknown;
  memoryIds?: unknown;
}): ConsolidateScope {
  const asArray = (value: unknown): unknown[] => {
    if (Array.isArray(value)) return value;
    if (value === undefined || value === null) return [];
    return [value];
  };

  const rawSessions = asArray(raw.sessionIds ?? raw.sessionId);
  const rawMemories = asArray(raw.memoryIds);
  // An explicitly supplied memoryIds list is the caller's statement of scope.
  // Supplying it empty (or with a bad id) is a malformed request, not "no
  // memory scope": falling through to the session would silently read a
  // different set of materials than the caller said.
  const memoriesSupplied = Array.isArray(raw.memoryIds)
    ? true
    : raw.memoryIds !== undefined && raw.memoryIds !== null;

  if (memoriesSupplied) {
    const bad = rawMemories.filter((id) => !isPositiveWholeInt(id));
    if (bad.length > 0 || rawMemories.length === 0) {
      throw new ConsolidateScopeError(
        "memoryIds must be a non-empty list of positive integer ids; got " + JSON.stringify(rawMemories),
      );
    }
    const sessionIds: string[] = [];
    for (const raw of rawSessions) {
      if (!isValidConsolidateSessionId(raw)) {
        throw new ConsolidateScopeError(
          "sessionId must be 1.." + CONSOLIDATE_SESSION_ID_MAX_CHARS + " visible ASCII characters; got " + JSON.stringify(raw),
        );
      }
      if (!sessionIds.includes(raw)) sessionIds.push(raw);
    }
    return {
      by: "memory",
      sessionIds,
      memoryIds: rawMemories as number[],
      sessionIdNotApplied: sessionIds.length > 0,
    };
  }

  if (rawSessions.length > 0) {
    const out: string[] = [];
    for (const id of rawSessions) {
      if (!isValidConsolidateSessionId(id)) {
        throw new ConsolidateScopeError(
          "sessionId must be 1.." + CONSOLIDATE_SESSION_ID_MAX_CHARS + " visible ASCII characters; got " + JSON.stringify(id),
        );
      }
      if (!out.includes(id)) out.push(id);
    }
    return { by: "session", sessionIds: out, memoryIds: [], sessionIdNotApplied: false };
  }

  throw new ConsolidateScopeError(
    "an explicit scope is required: pass sessionId or a non-empty memoryIds list. Refusing to consolidate the full archive.",
  );
}

/**
 * Scope-id rule for consolidation. Same visible-ASCII 1..128 shape as the
 * ans_chat session handle, but the failure contract is the opposite: a
 * malformed chat handle fails open (single-shot), a malformed consolidation
 * scope fails closed.
 */
export function isValidConsolidateSessionId(value: unknown): value is string {
  return (
    typeof value === "string"
    && value.length > 0
    && value.length <= CONSOLIDATE_SESSION_ID_MAX_CHARS
    && CONSOLIDATE_SESSION_ID_PATTERN.test(value)
  );
}

/**
 * One readable line describing the scope a run actually used.
 *
 * Design: both entry points print this, so it lives here — two copies drifted
 * before (one said "of N requested" for a session scope, the other did not),
 * one function makes the CLI and the MCP result describe the same run the same
 * way.
 */
export function formatConsolidateScope(scope: ConsolidateScopeReport): string {
  const target = scope.by === "session"
    ? "session " + scope.sessionIds.join(", ")
    : scope.by === "memory"
      ? "memory " + scope.memoryIds.join(", ")
      : "archive";
  const counts = scope.by === "memory"
    ? "materials read " + scope.materialsRead + " of " + scope.requestedMaterials + " requested"
    : "materials read " + scope.materialsRead;
  return target + " (" + counts + ")"
    + (scope.sessionIdNotApplied ? "; sessionId not applied: the memory list is the scope" : "");
}

/**
 * A summarize seam refused the call because a budget cap rejected it.
 *
 * The seam raises a typed error; the store must not import kernel (kernel ->
 * store is the only direction), so it recognises the shape instead of the
 * class: the provider-side error carries `code: "consolidate-budget-rejected"`.
 */
function isBudgetRejection(e: unknown): boolean {
  return typeof e === "object" && e !== null
    && (e as { code?: unknown }).code === "consolidate-budget-rejected";
}

export interface ArchiveCandidate {
  id: number;
  entity: string | null;
  title: string | null;
  url: string;
  createdAt: string;
  lastAccessed: string | null;
  accessCount: number;
  ageDays: number;
  reason: string;
}

export interface ArchiveApplyReport {
  dryRun: boolean;
  requested: number;
  archived: number;
  skipped: number;
  logIds: number[];
  undoableTotal: number;
}

const DAY_MS = 86400000;

function tokenize(text: string): Set<string> {
  const m = text.toLowerCase().match(/[a-z0-9]+|[\u4E00-\u9FFF]/g);
  return new Set(m ?? []);
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

// Claim splitter: sentence boundaries for latin + CJK punctuation; trivial fragments dropped.
export function splitClaims(summary: string): string[] {
  return summary
    .split(/(?<=[.!?\u3002\uFF01\uFF1F])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6);
}

export type ConsolidateOp = "add" | "noop" | "update";

/**
 * D7 polarity rule: only a polarity DISAGREEMENT between the candidate and the
 * live row counts as a contradiction. A correction that restates the same
 * negation as the existing claim contradicts nothing, and a negation word in
 * the candidate alone was never sufficient grounds to replace knowledge.
 */
export function polarityContradiction(candidate: string, liveContent: string): boolean {
  return CONTRADICTION_RE.test(candidate) !== CONTRADICTION_RE.test(liveContent);
}

// #277: the cross-script pass over a consolidation run's materials.
//
// One material at a time, so a mapping one page states helps the rest of the
// run (the entity table is re-read for each batch). Returns counts for the
// report; every number here is an outcome, and `undetermined` is a real one —
// it means no guess was made.
export async function linkCrossScriptForConsolidation(
  db: Database.Database,
  rows: ReadonlyArray<{ id: number; title: string | null; snippet: string | null }>,
  judge?: AliasJudgeFn,
): Promise<{
  declared: number;
  proposed: number;
  undetermined: number;
  /** Pairs whose two names already belong to different live entities. */
  needsMerge: Array<{ keepId: number; dropId: number; memoryId: number; pair: { latin: string; han: string } }>;
}> {
  let declared = 0;
  let proposed = 0;
  let undetermined = 0;
  const mergeNeeded: Array<{ keepId: number; dropId: number; memoryId: number; pair: { latin: string; han: string } }> = [];
  if (rows.length === 0) return { declared, proposed, undetermined, needsMerge: mergeNeeded };

  // Group the material text by the object it was already linked to, so a run
  // over many pages makes one judge call per material rather than one per pair.
  for (const row of rows) {
    const text = (row.title ?? "") + " " + (row.snippet ?? "");
    if (!text.trim()) continue;
    const live = loadLiveEntities(db);
    if (live.length === 0) continue;
    const { stated, candidates } = crossScriptPairsInText(text, live);

    // 1) stated in the text itself — applied at once.
    for (const pair of stated) {
      const res = applyStatedPairAsAlias(db, live, pair, "declared-parentheses", { memoryId: row.id });
      if (res.applied) declared += 1;
      else if (res.needsMerge) {
        // The two names already belong to different live objects. Merging is a
        // destructive redirect that needs a snapshot, so it stays an explicit
        // `ans entity merge`; the pair is reported instead of half-fixed.
        mergeNeeded.push({ ...res.needsMerge, memoryId: row.id, pair });
      }
    }
    if (candidates.length === 0) continue;

    // 2) the model proposes — queued, never applied.
    if (!judge) { undetermined += candidates.length; continue; }
    let verdicts: AliasJudgeVerdict[] = [];
    try {
      verdicts = await judge(candidates);
    } catch (e) {
      // A budget refusal is not a judgement fault: the caller's cap was reached,
      // so this run must stop spending instead of reporting every remaining pair
      // as "undetermined" and looping on. Rethrown for the caller's own
      // budget-rejection handling, exactly like the summarize seam.
      if (isBudgetRejection(e)) throw e;
      // Any other fault is fail-open, but honestly: the pairs stay undetermined.
      undetermined += candidates.length;
      continue;
    }
    for (let i = 0; i < candidates.length; i++) {
      const pair = candidates[i]!;
      const verdict = verdicts[i];
      if (verdict?.same !== true) { undetermined += 1; continue; }
      // Reload: an alias applied earlier in this loop changes who the pair's
      // two names resolve to, and a stale snapshot would queue a proposal for a
      // pair that is already settled.
      if (queueProposedAlias(db, loadLiveEntities(db), pair, verdict, { memoryId: row.id })) proposed += 1;
      else undetermined += 1;
    }
  }
  return { declared, proposed, undetermined, needsMerge: mergeNeeded };
}

// #277: the object key a material belongs to.
//
// Design: cluster by resolved object, not by the `entity` key string — rejected
// grouping by URL or by declared key, because two pages about one company then
// never meet and a Chinese page could never correct an English fact.
// A material is clustered by the entity it is linked to, so a Chinese page and
// an English page about one company share a cluster even though their `entity`
// (the source URL) differs. Two sources of that answer, in order:
//   1. the memory_entity link, when the material has exactly one;
//   2. the material's own text, matched against the live entity table's surface
//      forms. This is what makes the fix reach real archives: material written
//      through the search path carries no entity link, so relying on (1) alone
//      would leave every material in its own URL cluster and the cross-language
//      case would never meet the batch threshold.
//
// A material naming several objects is deliberately left on its own `entity`
// key: joining one object's cluster would attribute its text to the other,
// which is the error this ticket exists to prevent.
//
// `e:` prefix keeps these keys from colliding with a raw URL key.
export function canonicalEntityKeys(
  db: Database.Database,
  rows: ReadonlyArray<{ id: number; title: string | null; snippet: string | null }>,
): Map<number, string> {
  const out = new Map<number, string>();
  if (rows.length === 0) return out;
  const memoryIds = rows.map((r) => r.id);
  const ph = memoryIds.map(() => "?").join(", ");
  const linked = db
    .prepare(
      "SELECT me.memory_id AS memoryId, e.id AS entityId" +
      " FROM memory_entity me JOIN entities e ON e.id = me.entity_id" +
      " WHERE me.memory_id IN (" + ph + ") AND e.valid_until IS NULL",
    )
    .all(...memoryIds) as Array<{ memoryId: number; entityId: number }>;
  const grouped = new Map<number, Set<number>>();
  for (const r of linked) {
    const set = grouped.get(r.memoryId) ?? new Set<number>();
    set.add(r.entityId);
    grouped.set(r.memoryId, set);
  }
  const live = loadLiveEntities(db);
  for (const row of rows) {
    const ids = grouped.get(row.id);
    if (ids && ids.size === 1) { out.set(row.id, "e:" + [...ids][0]); continue; }
    if (ids && ids.size > 1) continue; // several objects: keep its own cluster
    // No link: read the object out of the text. Exactly one object may answer —
    // two candidates means the material talks about more than one thing, and
    // guessing which one it "mainly" concerns is the mistake to avoid.
    const text = (row.title ?? "") + " " + (row.snippet ?? "");
    if (!text.trim()) continue;
    const resolution = resolveQueryObject(live, text);
    if (resolution.kind === "resolved") out.set(row.id, "e:" + resolution.entityId);
  }
  return out;
}

// Live material: not replaced by a correction, and not closed by a re-fetch.
// The scan still reads closed rows — the update chain needs the history.
function isLiveMaterial(e: EpisodeRow): boolean {
  return e.superseded_by === null && e.valid_until === null;
}

// One live row per exact URL: a body beats a snippet, otherwise the newer wins.
function preferMaterialVersion(a: EpisodeRow, b: EpisodeRow): EpisodeRow {
  const aBody = a.hasBody === true || hasPageBody(a);
  const bBody = b.hasBody === true || hasPageBody(b);
  if (aBody !== bBody) return bBody ? b : a;
  if (a.created_at !== b.created_at) return b.created_at > a.created_at ? b : a;
  return b.id > a.id ? b : a;
}

/**
 * Load page bodies only for the live rows that may feed this cluster. The scan
 * deliberately leaves content out: in archive scope it walks closed history
 * too, and reading every body there would pull the whole library into memory
 * for rows the summarizer never sees.
 */
function loadEpisodeContent(db: Database.Database, rows: readonly EpisodeRow[]): void {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const ids = rows.map((r) => r.id);
  for (let at = 0; at < ids.length; at += 500) {
    const chunk = ids.slice(at, at + 500);
    const found = db
      .prepare("SELECT id, content FROM retrieval_results WHERE id IN (" + chunk.map(() => "?").join(", ") + ")")
      .all(...chunk) as Array<{ id: number; content: string | null }>;
    for (const row of found) {
      const target = byId.get(row.id);
      if (target) target.content = row.content;
    }
  }
}

/** Deduplicate live materials by exact URL, ordered by row id for a stable prompt and report. */
function dedupeLiveMaterials(rows: readonly EpisodeRow[]): EpisodeRow[] {
  const byUrl = new Map<string, EpisodeRow>();
  for (const row of rows) {
    const prev = byUrl.get(row.url);
    byUrl.set(row.url, prev ? preferMaterialVersion(prev, row) : row);
  }
  return [...byUrl.values()].sort((a, b) => a.id - b.id);
}

/**
 * Report rows carry only the retrievable text. A page body can be hundreds of
 * kilobytes and the same evidence is copied into every refusal/conflict detail;
 * the report names the source by url and snippet instead of repeating the body.
 */
function reportEvidence(rows: readonly ConsolidateEvidence[]): ConsolidateEvidence[] {
  return rows.map((e) => ({
    title: e.title,
    snippet: e.snippet,
    url: e.url,
    ...(e.materialId !== undefined ? { materialId: e.materialId } : {}),
  }));
}

/**
 * Build the summary feed for a cluster. The body replaces the snippet when the
 * row has one, and the section map comes from the retrieval chunk table, so the
 * planner can select by heading and offset without reading block text first.
 */
function evidenceForCluster(db: Database.Database, rows: readonly EpisodeRow[]): ConsolidateEvidence[] {
  const pageIds = rows
    .filter((r) => hasPageBody(r))
    .map((r) => r.id);
  // `content` above is only set by loadEpisodeContent, which runs for the
  // deduped rows of a triggered cluster — never for the whole scan.
  const byPage = pageIds.length > 0 ? sectionsForPages(db, pageIds) : new Map<number, MemorySection[]>();
  return rows.map((r) => {
    const hasBody = hasPageBody(r);
    const sections = hasBody ? byPage.get(r.id) ?? [] : [];
    return {
      title: r.title ?? "",
      snippet: r.snippet ?? "",
      url: r.url,
      ...(hasBody ? { content: r.content as string } : {}),
      ...(sections.length > 0
        ? {
          sections: sections.map((s) => ({
            sectionId: s.sectionId,
            headingPath: s.headingPath,
            startOffset: s.startOffset,
            chars: s.chars,
          })),
        }
        : {}),
      materialId: r.id,
    };
  });
}

// D4/D7 ops-quadruple decision as a pure function so the 0.90 boundary is unit-testable without
// float32 cosine noise (integration covers the real cosine end-to-end).
// bestCos === null marks the degraded path — no cosine was computable (embedding
// arm absent, or no live row carries an embedding). Jaccard becomes the sole dedup signal and
// bestJac > thetaJac decides noop. Ordering mirrors the cosine path: noop before update, so a
// near-verbatim contradiction is still a noop (the 0.714 ceiling is why thetaJac > 0.72).
export function decideOp(bestCos: number | null, bestJac: number, contradiction: boolean, theta = THETA_DUP, thetaJac = THETA_JAC): ConsolidateOp {
  if (bestCos === null ? bestJac > thetaJac : bestCos > theta) return "noop";
  if (bestJac > 0.4 && contradiction) return "update";
  return "add";
}

function blobToFloat32(b: Buffer): Float32Array {
  return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
}

export type ConsolidateRunOptions = {
  // Which materials to read — and the only way to name any. Both product entry
  // points resolve caller input through resolveConsolidateScope, so a scope that
  // reaches here is already validated. The two eval runners that used to rely on
  // "omit it, read the whole archive" now pass `{ by: "archive" }` explicitly:
  // a forgotten scope is a compile error, never a library-wide consolidation.
  // Why judgment is in kernel and writing is here: see the Design note at the
  // top of packages/kernel/src/consolidation.ts.
  scope: ConsolidateScope;
} & {
  dryRun?: boolean;
  thetaDup?: number;
  limit?: number;
  // D6: let one reliable material correct an existing knowledge row even
  // though it cannot pass the batch threshold (CLUSTER_MIN). Opt-in: the batch
  // gate stays the default, and a lone material may only UPDATE existing
  // knowledge, never ADD a new long-term conclusion.
  allowSingleEvidence?: boolean;
};

/** A validated scope. The store derives every count it reports from this. */
export interface ConsolidateScope {
  by: ConsolidateScopeBy;
  sessionIds: string[];
  memoryIds: number[];
  sessionIdNotApplied: boolean;
}

// ---------------------------------------------------------------------------
// #778 (step 4): scan and cluster are reads.
//
// The scan used to fold its WHERE construction, the query, the report counters
// and the read set into one block inside `plan`. It is now one function that
// reads and returns rows; the caller keeps the counters because they describe
// the run. Clustering is data in, groups out — the cross-script alias pass,
// which WRITES, stays with the caller for a reason it has held since #277: an
// alias is a saved change like any other, so it must stay outside the main
// transaction and be skipped under --dry-run.
// ---------------------------------------------------------------------------

/**
 * Read the materials a scope selects. Cluster scan INCLUDES superseded rows
 * (`valid_until NOT NULL`): same-entity writes soft-close the prior version
 * immediately, so episodic history *is* the closed-row set.
 *
 * Scope selection: memoryIds wins over sessionIds (the explicit list is the
 * scope; a sessionId alongside it never widens it). Every filter that already
 * applies to a full-archive scan still applies inside the scope.
 */
export function scanConsolidationMaterials(
  db: Database.Database,
  scope: ConsolidateScope,
): EpisodeRow[] {
  const where: string[] = ["entity IS NOT NULL", "quarantine IS NULL", "archived = 0"];
  const params: Array<string | number> = [];
  if (scope.by === "memory") {
    where.push("id IN (" + scope.memoryIds.map(() => "?").join(", ") + ")");
    params.push(...scope.memoryIds);
  } else if (scope.by === "session") {
    where.push("session_id IN (" + scope.sessionIds.map(() => "?").join(", ") + ")");
    params.push(...scope.sessionIds);
  }
  return (db
    .prepare(
      "SELECT r.id, r.entity, r.title, r.snippet, r.url, r.created_at, r.last_accessed, r.access_count, " +
        "r.superseded_by, r.valid_until, " +
        "CASE WHEN " + HAS_PAGE_BODY_EXPR + " THEN 1 ELSE 0 END AS hasBody " +
        "FROM retrieval_results r WHERE " + where.join(" AND ") + " ORDER BY entity, id",
    )
    .all(...params) as ClusterScanRow[])
    .map((r) => ({ ...r, content: null, hasBody: r.hasBody === 1 }));
}

/**
 * #277: cluster by the OBJECT, not by the entity key string.
 *
 * `entity` is the URL (or a declared key) the material was written under, so
 * two materials about one company land in two clusters whenever they came from
 * different pages — and a Chinese page and an English page could never be
 * summarized onto one knowledge row, which is exactly the case #277 fixes.
 *
 * Pure on purpose: the caller reads the canonical keys (a db read) and hands
 * them in, so a grouping test needs rows and a map, nothing else. A row with no
 * object at all is dropped: it cannot be summarized onto knowledge.
 */
export function clusterMaterialsByEntity(
  rows: readonly EpisodeRow[],
  canonicalByMemory: ReadonlyMap<number, string>,
): Map<string, EpisodeRow[]> {
  const byEntity = new Map<string, EpisodeRow[]>();
  for (const r of rows) {
    const key = canonicalByMemory.get(r.id) ?? r.entity ?? "";
    if (!key) continue;
    const arr = byEntity.get(key) ?? [];
    arr.push(r);
    byEntity.set(key, arr);
  }
  return byEntity;
}

// ---------------------------------------------------------------------------
// #778 (step 3): the five judgment calls, as pure functions.
//
// These used to be inline in `consolidateMemoryRun`, interleaved with writes to
// `report` and with `continue`. Nothing here touches the database or the report:
// each function takes what the scan read and returns a decision, so a test can
// feed numbers and rows instead of standing up sqlite. The caller does the
// accounting (which counter moved, which refusal detail was recorded), which is
// why the rejection arms return a description rather than incrementing anything.
// ---------------------------------------------------------------------------

/**
 * What the cluster gate decided for one cluster of materials.
 *
 * The four skip arms are different facts and stay apart: "all superseded" is
 * history, "below threshold" is too little independent evidence, "not due" is
 * the deterministic trigger saying wait, and only `trigger` spends a model call.
 */
export type ClusterGate =
  | { kind: "superseded"; duplicateSkipped: number }
  | { kind: "below-threshold"; duplicateSkipped: number }
  | { kind: "not-due"; duplicateSkipped: number }
  | {
    kind: "trigger";
    duplicateSkipped: number;
    /** Live materials before URL dedupe: the update chain and `epsIds` need them. */
    liveRows: EpisodeRow[];
    /** One live material per URL: exactly what the summarizer is fed. */
    liveEps: EpisodeRow[];
    /**
     * Every live material's id, pre-dedupe, returned explicitly because the
     * noop path merges them into the row's source set: recomputing it from
     * `liveEps` would silently drop the versions dedupe folded away.
     */
    epsIds: number[];
    singleEvidence: boolean;
    salience: number;
  };

/**
 * #273 review: the batch gate counts LIVE materials only. Superseded ones stay
 * in the cluster for the update chain, but they are already history — letting
 * three replaced episodes carry a fourth new material past CLUSTER_MIN turns
 * one lone material into "batch evidence" and lets it write a brand-new
 * long-term conclusion. That breaks the D6 rule that a single material may only
 * correct, never create.
 *
 * Dedupe runs before CLUSTER_MIN: three versions of one URL are one material,
 * not three independent sources.
 */
export function gateCluster(
  eps: readonly EpisodeRow[],
  opts: { nowMs: number; allowSingleEvidence: boolean },
): ClusterGate {
  // #261: a cluster made only of already-superseded materials describes the
  // past. It still joins the scan (the update chain needs the history), but it
  // may not become a NEW live knowledge row — that would resurrect the facts a
  // later correction replaced.
  const liveRows = eps.filter((e) => isLiveMaterial(e));
  if (liveRows.length === 0) return { kind: "superseded", duplicateSkipped: 0 };

  const liveEps = dedupeLiveMaterials(liveRows);
  const duplicateSkipped = liveRows.length - liveEps.length;
  // D6: single-evidence correction is an opt-in exception to the batch
  // threshold (CLUSTER_MIN stays the default gate).
  const singleEvidence = liveEps.length === 1 && opts.allowSingleEvidence;
  if (liveEps.length < CLUSTER_MIN && !singleEvidence) return { kind: "below-threshold", duplicateSkipped };

  // D2 deterministic trigger: oldest episode past its tier half-life OR low
  // access signal. No LLM scoring at trigger time.
  const oldest = liveEps[0]!;
  const tau = TAU_TIER[classifyTier(oldest.title ?? "", oldest.url ?? "")];
  const ageDays = (opts.nowMs - parseSqliteUtc(oldest.created_at)) / DAY_MS;
  const avgAccess = liveEps.reduce((a, e) => a + (e.access_count ?? 0), 0) / liveEps.length;
  if (!(ageDays > tau || avgAccess <= 1)) return { kind: "not-due", duplicateSkipped };

  return {
    kind: "trigger",
    duplicateSkipped,
    liveRows,
    liveEps,
    epsIds: liveRows.map((e) => e.id),
    singleEvidence,
    salience: clusterSalience(liveEps.length),
  };
}

/** The fidelity gate's verdict for one cluster's summary. */
export type ClaimGate =
  | { kind: "skipped"; confidence: number }
  | { kind: "rejected" }
  | { kind: "accepted"; confidence: number };

/**
 * D4 fidelity gate: the WORST claim decides the row. Any unsupported claim
 * rejects the whole consolidation; any uncertain claim caps the row at
 * LOW_CONFIDENCE; otherwise the lowest claim confidence wins.
 *
 * Skipped means "no classifier" or "a verifier-backed single-evidence
 * correction, where the claim gate is circular" — see the caller. A skipped
 * gate keeps LOW_CONFIDENCE rather than inventing confidence.
 */
export function decideClaimGate(args: {
  claims: readonly string[];
  classify?: ConsolidateClassifyFn;
  evidence: ConsolidateEvidence[];
  skipped: boolean;
}): ClaimGate {
  if (args.skipped || !args.classify) return { kind: "skipped", confidence: LOW_CONFIDENCE };
  const classify = args.classify;
  let uncertain = false;
  let minConf = 1;
  for (const claim of args.claims) {
    const v = classify(claim, args.evidence);
    if (v.label === "unsupported") return { kind: "rejected" };
    if (v.label === "uncertain") uncertain = true;
    minConf = Math.min(minConf, v.confidence);
  }
  return { kind: "accepted", confidence: uncertain ? LOW_CONFIDENCE : minConf };
}

/** Which live row this cluster relates to most, and how strongly. */
export interface DedupScore {
  best: SemanticRow | null;
  bestCos: number;
  bestJac: number;
  sawCos: boolean;
  embeddingAbsent: boolean;
  contradiction: boolean;
}

/**
 * Selection vs decision: `best` names the live row this cluster relates to most
 * (any cosine sign — the correction check, not the similarity score, decides
 * whether it may be replaced; A2-style different-object rows must still reach
 * the checker instead of silently reading as "nothing to correct"). `bestCos`
 * keeps the historical 0 floor, so decideOp's thresholds are unchanged.
 *
 * `best` is the row as the scan read it, on purpose: the write phase re-reads
 * liveness and sources, but re-reading the CONTENT here would score against a
 * version this plan never saw.
 */
export function scoreDedup(args: {
  summary: string;
  embedding: Float32Array | null;
  lives: readonly SemanticRow[];
}): DedupScore {
  const sumTokens = tokenize(args.summary);
  let best: SemanticRow | null = null;
  let bestScoreCos = -Infinity;
  let bestCos = 0;
  let bestJac = 0;
  let sawCos = false; // at least one cosine actually computed this scan
  for (const l of args.lives) {
    const jac = jaccard(sumTokens, tokenize(l.content));
    let cos = 0;
    if (args.embedding && l.embedding) {
      cos = cosineSimilarity(args.embedding, blobToFloat32(l.embedding));
      sawCos = true;
    }
    if (cos > bestScoreCos || (cos === bestScoreCos && jac > bestJac)) {
      best = l;
      bestScoreCos = cos;
      bestCos = Math.max(0, cos);
      bestJac = jac;
    }
  }
  return {
    best,
    bestCos,
    bestJac,
    sawCos,
    // Degraded-path accounting: a dedup decision ran without any cosine signal.
    embeddingAbsent: !sawCos && args.lives.length > 0,
    // D7 polarity fix (see polarityContradiction): a negation word in the
    // candidate alone never selects the update op.
    contradiction: best ? polarityContradiction(args.summary, best.content) : false,
  };
}

/** What to do about a live row this cluster may be about. */
export type RelationshipRoute =
  | { kind: "skip-single-evidence"; reason: "no-live-row" | "no-checker" }
  | { kind: "refuse-without-checker" }
  | { kind: "check" }
  | { kind: "none" };

/**
 * D6/D7: every automatic replacement passes the same correction-relationship
 * check, so the single-evidence path and the batch path cannot drift apart.
 *
 * A lone material may only CORRECT: with no live row there is nothing to
 * correct, and with no checker similarity alone cannot authorise a
 * replacement. That is why the single-evidence arm never reaches `add` — its
 * only outcomes are noop, update, or skip.
 *
 * #261 review: polarity alone cannot decide whether a candidate is a
 * correction. A same-polarity edit ("does not support REST, deploys run
 * weekly" -> "... monthly") disagrees with nothing by keyword, yet it changes a
 * fact. So anything above the same-topic floor is handed to the checker, and so
 * is `op === "noop"`: decideOp calls a high cosine a duplicate, but only an
 * EXACT restatement is certain, so a paraphrase must be judged rather than
 * assumed away (#273 review).
 */
export function decideRelationshipRoute(args: {
  singleEvidence: boolean;
  hasLiveRow: boolean;
  hasChecker: boolean;
  bestJac: number;
  op: ConsolidateOp;
}): RelationshipRoute {
  if (args.singleEvidence) {
    if (!args.hasLiveRow) return { kind: "skip-single-evidence", reason: "no-live-row" };
    if (!args.hasChecker) return { kind: "skip-single-evidence", reason: "no-checker" };
    return { kind: "check" };
  }
  if (!args.hasLiveRow) return { kind: "none" };
  if (!(args.bestJac > SAME_TOPIC_JACCARD || args.op === "noop")) return { kind: "none" };
  return args.hasChecker ? { kind: "check" } : { kind: "refuse-without-checker" };
}

/** What a correction-relationship verdict authorises. */
export type CorrectionVerdictDecision =
  | { kind: "noop" }
  | { kind: "update" }
  | { kind: "refused" };

/**
 * Accept ONLY an explicit correction. A missing or unparseable `relation` is a
 * refusal, not a pass: treating its absence as "close enough" would let an
 * incomplete reply replace live knowledge — the same defect as trusting a
 * keyword.
 */
export function decideCorrectionVerdict(verdict: ConsolidateVerifyVerdict): CorrectionVerdictDecision {
  if (verdict.alreadyCurrent === true || verdict.relation === "same") return { kind: "noop" };
  if (verdict.relation !== "correction" || !verdict.sameFact || !verdict.reliable) return { kind: "refused" };
  return { kind: "update" };
}

/** Whether the planned op may reach the write phase. */
export type OpAcceptance =
  | { kind: "gate-rejected" }
  | { kind: "refuse-update-without-verdict" }
  | { kind: "write" };

/**
 * The last two gates before a write. An accepted correction may bypass the
 * generic negation heuristic, but unsupported additions must still fail the
 * original fidelity gate; and similarity alone is never an authorisation to
 * replace live knowledge — an `update` needs an accepted verdict, or it is
 * refused like any other unproven correction.
 */
export function decideOpAcceptance(args: {
  claimGateRejected: boolean;
  op: ConsolidateOp;
  hasAcceptedVerdict: boolean;
}): OpAcceptance {
  if (args.claimGateRejected && args.op !== "update") return { kind: "gate-rejected" };
  if (args.op === "update" && !args.hasAcceptedVerdict) return { kind: "refuse-update-without-verdict" };
  return { kind: "write" };
}

/**
 * #273 review: `noop` must mean "certainly the same text", not "very similar".
 * A one-value edit ("opens at 09:00" -> "opens at 10:00") scores 0.867 and
 * would otherwise be skipped as a duplicate, leaving the old time current
 * forever. Only an exact restatement is short-circuited; everything else above
 * the same-topic floor goes to the relationship check.
 */
export function isExactRestatement(candidate: string, liveContent: string | null): boolean {
  return liveContent !== null && candidate.trim() === liveContent.trim();
}

// D2/D4 main pipeline: signal-gated cluster scan -> summarize seam -> fidelity gate ->
// deterministic ops quadruple. dryRun runs the identical write path inside a rolled-back
// BEGIN IMMEDIATE transaction, so its counters are an exact prediction of apply
// *of the state it read* — a later concurrent write can still change what apply
// would do, and the report says so rather than promising the same result.
//
// #262 (D11): a write that finds its target replaced by a concurrent writer is
// withheld whole and re-read + re-judged at most once after the transaction
// (see resolveCollisions); a replacement closed by THIS run keeps the
// same-run conflict report it always had.
//
// Scope (D5/Q18): the scan reads only the resolved scope, and `opts.scope` is
// required. The archive mode is a value a caller writes down (`{ by: "archive" }`),
// never a default a forgotten argument can produce: both product entry points
// refuse to build it from a missing or malformed caller scope.
export async function consolidateMemoryRun(
  db: Database.Database,
  deps: {
    summarize?: ConsolidateSummarizeFn;
    classify?: ConsolidateClassifyFn;
    verify?: ConsolidateVerifyFn;
    verifyFinal?: ConsolidateFinalCheckFn;
    // #277: cross-script entity judge. Proposals only — see entity-alias.ts.
    judgeEntityAlias?: AliasJudgeFn;
  },
  opts: ConsolidateRunOptions,
): Promise<ConsolidateReport> {
  const dryRun = opts.dryRun === true;
  const theta = opts.thetaDup ?? THETA_DUP;
  const scope = opts.scope;
  const report: ConsolidateReport = {
    dryRun, clustersScanned: 0, clustersTriggered: 0,
    materialsFed: [], quotes: [], quotesMissing: 0, quotesMalformed: 0,
    clusterTokenBudget: CONSOLIDATION_CLUSTER_TOKEN_BUDGET, clustersOverBudget: 0,
    duplicateMaterialSkipped: 0,
    llmUnavailable: 0,
    noConclusion: 0,
    gateRejected: 0, add: 0, noop: 0, update: 0, embeddingAbsent: 0,
    scope: {
      by: scope.by,
      sessionIds: [...scope.sessionIds],
      memoryIds: [...scope.memoryIds],
      sessionIdNotApplied: scope.sessionIdNotApplied,
      // The caller named these materials; counting them is what lets a reader
      // tell "asked for 5, read 3" from "asked for 0, read 0".
      requestedMaterials: scope.memoryIds.length,
      materialsRead: 0,
    },
    budgetRejected: 0,
    singleEvidenceSkipped: 0,
    supersededClusterSkipped: 0,
    verifyRejected: 0,
    verifyDetails: [],
    verifiedCorrections: [],
    correctionsIncomplete: 0,
    incompleteDetails: [],
    conflicts: 0,
    conflictDetails: [],
    resolvedCollisions: [],
    semanticIds: [],
    updates: [],
    summariesSuspended: 0,
    suspendedSummaries: [],
    crossScriptDeclared: 0,
    crossScriptProposed: 0,
    crossScriptUndetermined: 0,
    crossScriptNeedsMerge: [],
  };

  // The materials this run read, kept at run scope (#262): the collision
  // resolution reports `withinScope` for updates it writes after the main
  // transaction, and that verdict is about the whole run's read set.
  const readIds = new Set<number>();

  // #262 (D11): rows THIS run replaced inside its write transaction. A dead
  // target found in this set is the same-run fight `reportRunCollision` has
  // always described; anything else was closed by a concurrent writer and
  // goes to the post-commit resolution instead.
  const replacedRowIds = new Set<number>();
  // Cross-run collisions collected by the write closures. Resolution needs
  // model calls, and those must not run inside BEGIN IMMEDIATE: the budget
  // ledger reserves through the same connection and would deadlock on it.
  const collisions: PendingCollision[] = [];
  // Design: #262 — the plan loop's budget stop is a RUN-level state: the
  // resolution phase must not spend again after the cap already refused a
  // call (CodeRabbit #282). Declared here so both phases read one flag.
  let planBudgetStopped = false;

  // The live row's current source set, read inside the write transaction.
  // Returns null when the row is no longer live — the caller reports the
  // collision instead of writing to a closed row (#273 review). Only the id
  // is read, so both the planner's row and the resolution's chain head fit.
  //
  // Reading it here (rather than trusting the planner's snapshot) is what
  // keeps two clusters that touch ONE row from overwriting each other's
  // materials: each write sees what the previous write already merged in.
  const currentSources = (row: { id: number }): number[] | null => {
    const live = db
      .prepare("SELECT source_episode_ids FROM semantic_memories WHERE id = ? AND valid_until IS NULL")
      .get(row.id) as { source_episode_ids: string } | undefined;
    if (!live) return null;
    try { return JSON.parse(live.source_episode_ids) as number[]; } catch { return []; }
  };

  // Two clusters in one run planned against the same live row and both passed
  // their checks. The first write wins; the second is reported as an
  // unresolved conflict instead of silently forking or editing dead knowledge.
  const reportRunCollision = (row: SemanticRow, candidate: string, sources: ConsolidateEvidence[], quotes?: string): void => {
    report.verifyRejected++;
    report.verifyDetails.push({
      oldId: row.id, oldContent: row.content, candidate,
      ...(quotes ? { quotes } : {}),
      evidence: reportEvidence(sources),
      sameFact: true, reliable: true,
      relation: "unclear",
      reason: "this run already replaced the same knowledge row",
      followUp: "同一次整理里另一个簇已经替换了这行知识；请先查看那次替换的结果，再单独处理这次的新材料。",
    });
  };

  // Route a dead-row encounter in a write closure (#262): a same-run
  // replacement keeps the historical report; a cross-run replacement queues
  // the op for the resolution phase instead of reporting it with the
  // same-run wording (which mislabels a concurrent writer and silently
  // drops the later correction).
  const noteRowCollision = (
    row: SemanticRow,
    info: {
      candidate: string;
      evidence: ConsolidateEvidence[];
      quotes?: string;
      epsIds: number[];
      confidence?: number;
      salience?: number;
      cluster: number;
    },
  ): void => {
    if (replacedRowIds.has(row.id)) {
      reportRunCollision(row, info.candidate, info.evidence, info.quotes);
      return;
    }
    collisions.push({
      planned: row,
      candidate: info.candidate,
      // Full evidence on purpose: the resolution phase re-merges with it, and a
      // merge that only sees snippets cannot keep the facts in the page body.
      evidence: info.evidence,
      ...(info.quotes ? { quotes: info.quotes } : {}),
      epsIds: info.epsIds,
      ...(info.confidence !== undefined ? { confidence: info.confidence } : {}),
      ...(info.salience !== undefined ? { salience: info.salience } : {}),
      cluster: info.cluster,
    });
  };

  // Walk a supersede chain to its live head (#262). The walk itself lives in
  // summary-sources.ts: the rebuild must reach the same verdict for the same
  // chain, and two copies of the loop is how they would drift. Calm guard:
  // chains longer than the hop limit (or ending in a closed row with no
  // successor) mean the line has no current version left; the collision is then
  // reported unresolved instead of guessed at.
  const liveHead = (fromId: number): ChainRow | null => liveHeadOf(db, fromId);

  // The materials behind a knowledge row — snippets ARE the row's evidence
  // text; a conflict must hand the caller both sides' materials, not just
  // their urls (#262 / B2).
  const materialsOf = (row: { source_episode_ids: string }): ConsolidateEvidence[] => {
    let ids: number[];
    try { ids = JSON.parse(row.source_episode_ids) as number[]; } catch { return []; }
    if (!Array.isArray(ids) || ids.length === 0) return [];
    const rows = db
      .prepare("SELECT title, snippet, url FROM retrieval_results WHERE id IN (" + ids.map(() => "?").join(", ") + ")")
      .all(...ids) as Array<{ title: string | null; snippet: string | null; url: string }>;
    return rows.map((r) => ({ title: r.title ?? "", snippet: r.snippet ?? "", url: r.url }));
  };

  // Design: #262 (D11) — an unresolved collision is reported with both sides
  // and the current live content. Never deletes, never picks a side by write
  // order.
  const pushConflict = (
    pending: PendingCollision,
    o: {
      current: ChainRow | null;
      reason: string;
      followUp: string;
      retries: number;
      verdict?: ConsolidateVerifyVerdict;
    },
  ): void => {
    report.conflicts++;
    report.conflictDetails.push({
      plannedTargetId: pending.planned.id,
      plannedContent: pending.planned.content,
      candidate: pending.candidate,
      ...(pending.quotes ? { quotes: pending.quotes } : {}),
      evidence: reportEvidence(pending.evidence),
      currentTargetId: o.current?.id ?? null,
      currentContent: o.current?.content ?? "(no live version left on this knowledge line)",
      currentEvidence: o.current ? materialsOf(o.current) : [],
      ...(o.verdict ? { sameFact: o.verdict.sameFact, reliable: o.verdict.reliable } : {}),
      ...(o.verdict?.relation ? { relation: o.verdict.relation } : {}),
      reason: o.verdict?.reason ? o.reason + " — " + o.verdict.reason : o.reason,
      followUp: o.followUp,
      retries: o.retries,
    });
  };

  // Design: #262 — one short write transaction per resolution step. The fn
  // returns null when the target moved again — nothing was written to the
  // dead row, so committing the empty transaction is safe and the caller
  // reports the conflict with the freshly re-read head.
  const resolutionTxn = <T>(fn: () => T | null): T | null => {
    if (db.inTransaction) throw new Error("collision resolution must not run inside an open transaction");
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw err;
    }
  };

  // Design: #262 — the physical UPDATE write lives in one place, shared by
  // the plan-phase closure and the post-collision re-merge. Two copies of
  // the same SQL in one function is exactly how one path drifts from the
  // other (a retire rule fixed here would silently miss there).
  // `retireIds` are the target's own still-live sources — the materials of
  // the replaced row; the row's whole history stays untouched.
  const writeUpdateRow = (
    targetId: number,
    content: string,
    buffer: Buffer | null,
    opts: { sources: number[]; retireIds: number[]; salience: number; confidence: number },
  ): { newId: number; retiredNow: number[] } => {
    const info = db
      .prepare("INSERT INTO semantic_memories (content, source_episode_ids, salience, confidence, embedding) VALUES (?, ?, ?, ?, ?)")
      .run(content, JSON.stringify(opts.sources), opts.salience, opts.confidence, buffer);
    const newId = Number(info.lastInsertRowid);
    report.semanticIds.push(newId);
    db.prepare("UPDATE semantic_memories SET valid_until = datetime('now'), superseded_by = ? WHERE id = ?").run(newId, targetId);
    // #273 review: only the materials this statement actually re-pointed.
    // `retireIds` holds every source the target row ever had, including ones
    // an earlier correction already retired to an older successor; reporting
    // all of them would claim this run superseded materials it never touched.
    let retiredNow: number[] = [];
    if (opts.retireIds.length > 0) {
      const upd = db.prepare(
        "UPDATE retrieval_results SET superseded_by = ? WHERE id IN (" + opts.retireIds.map(() => "?").join(", ") + ") AND superseded_by IS NULL",
      ).run(newId, ...opts.retireIds);
      if (Number(upd.changes) > 0) {
        retiredNow = (db
          .prepare("SELECT id FROM retrieval_results WHERE id IN (" + opts.retireIds.map(() => "?").join(", ") + ") AND superseded_by = ?")
          .all(...opts.retireIds, newId) as Array<{ id: number }>).map((r) => r.id);
      }
    }
    // #263 (D9): summaries built on what this correction replaced must stop
    // being injected. It lives here, in the ONE function that both the plan
    // phase and the post-collision re-merge call, and inside the transaction
    // that closed the old row — so no window exists where the new version is
    // current and an old summary still injects the replaced fact.
    //
    // Putting it in the caller instead would leave the re-merge path uncovered:
    // that path writes through this function and never runs the caller's
    // suspension code.
    //
    // The dependency is exact ids only: the closed knowledge row and the
    // materials this statement actually retired. A summary that read neither is
    // left alone — "same session" and "similar wording" are not dependencies.
    const { suspended: suspendedNow } = suspendSummariesForCorrection(
      db,
      [
        { kind: "knowledge" as const, id: targetId },
        ...retiredNow.map((id) => ({ kind: "material" as const, id })),
      ],
      {
        kind: "knowledge",
        id: targetId,
        reason: "knowledge " + targetId + " was replaced by knowledge " + newId,
      },
    );
    for (const s of suspendedNow) {
      report.summariesSuspended++;
      report.suspendedSummaries.push({ sessionId: s.sessionId, anchorId: s.anchorId, triggerKnowledgeId: targetId });
    }
    return { newId, retiredNow };
  };

  // plan phase (scan + LLM summarize + classify + dedup) runs WITHOUT the
  // write lock; only the collected ops run inside BEGIN IMMEDIATE. Same op order and counters,
  // so the dry-run exact-prediction contract is unchanged (Bacon P2).
  const writes: Array<() => void> = [];
  // One cluster can hit the merge fallback more than once (the main UPDATE path,
  // then a collision re-merge). Keep one quote entry per cluster: the primary
  // summarizer's quotes win, and a later fallback must not duplicate. Declared
  // outside `plan` because the collision resolution phase records a re-merge's
  // quotes too.
  const quotedClusters = new Set<number>();
  const recordQuotes = (cluster: number, quotes: string | null | undefined): void => {
    if (!quotes || quotedClusters.has(cluster)) return;
    quotedClusters.add(cluster);
    report.quotes.push({ cluster, quotes });
  };

  const plan = async (): Promise<void> => {
    const rows = scanConsolidationMaterials(db, scope);
    report.scope.materialsRead = rows.length;
    // "In scope" means "this run read it", not "it belongs to the cluster being
    // processed": dedup compares against every live knowledge row, so a matched
    // row may have been built from materials of another entity that this run
    // also read. Using the whole read set is what makes the scope verdict
    // honest in both directions.
    for (const r of rows) readIds.add(r.id);

    // #277: relate the names these materials write in different scripts BEFORE
    // clustering, so a mapping the material states takes effect inside this same
    // run — a Chinese page and an English page about one company then land in
    // one cluster and can be corrected as one fact.
    //
    // Writes are skipped under --dry-run: the run promises "nothing saved", and
    // an alias is a saved change like any other.
    if (!dryRun) {
      const cs = await linkCrossScriptForConsolidation(db, rows, deps.judgeEntityAlias);
      report.crossScriptDeclared = cs.declared;
      report.crossScriptProposed = cs.proposed;
      report.crossScriptUndetermined = cs.undetermined;
      report.crossScriptNeedsMerge = cs.needsMerge;
    }

    // #277: group by the object; the alias write above already ran, outside
    // the transaction, so the mapping a page stated applies to this same run.
    const byEntity = clusterMaterialsByEntity(rows, canonicalEntityKeys(db, rows));

    const nowMs = Date.now();
    let processed = 0;
    // 1-based order of clusters that actually reached the summarize seam. The
    // feed and quote reports use it so a per-material line can be matched to
    // the prompt it travelled in.
    let clusterOrdinal = 0;

    // D6: one place builds the refusal the caller gets back, so the
    // single-evidence and batch paths cannot drift in shape. What is missing is
    // named (the relation verdict), never guessed: the old knowledge, the
    // candidate, its sources, the check's verdict and reason travel together.
    const refuseCorrection = (
      row: SemanticRow,
      candidate: string,
      evidence: ConsolidateEvidence[],
      verdict: ConsolidateVerifyVerdict | undefined,
      quotes?: string,
    ): void => {
      report.verifyRejected++;
      const relation = verdict?.relation;
      const followUp = relation === "different"
        ? "与旧结论可能不是同一对象/事项/范围/时间，不能当成纠正；旧结论保留，请补查对应关系后再试。"
        : relation === "unclear"
          ? "新资料与旧结论是否同一事实无法确定；旧结论保留，请补查后再试。"
          : "新资料未被判定为同一事实且足够可靠；旧结论保留，请补查更可靠的来源后再试。";
      report.verifyDetails.push({
        oldId: row.id,
        oldContent: row.content,
        candidate,
        ...(quotes ? { quotes } : {}),
        evidence: reportEvidence(evidence),
        sameFact: verdict?.sameFact ?? false,
        reliable: verdict?.reliable ?? false,
        ...(relation ? { relation } : {}),
        ...(verdict?.reason ? { reason: verdict.reason } : {}),
        followUp,
      });
    };

    for (const [, eps] of byEntity) {
      if (planBudgetStopped) break;
      if (opts.limit && processed >= opts.limit) break;
      report.clustersScanned++;
      // #778: the gate is one pure decision (gateCluster); the counters stay
      // here because they describe this run, not the judgment.
      const gate = gateCluster(eps, {
        nowMs,
        allowSingleEvidence: opts.allowSingleEvidence === true,
      });
      if (gate.kind === "superseded") { report.supersededClusterSkipped++; continue; }
      report.duplicateMaterialSkipped += gate.duplicateSkipped;
      if (gate.kind !== "trigger") continue;
      report.clustersTriggered++;
      processed++;
      const { liveEps, singleEvidence, salience, epsIds } = gate;

      // Summarize seam (fail-open): absent seam or null result -> skip cluster entirely.
      // A budget refusal is different from a summary fault: the caller's cap was
      // reached, so the run stops spending and reports it instead of looping
      // through the remaining clusters only to be refused again.
      if (!deps.summarize) { report.llmUnavailable++; continue; }
      // Bodies are read here, not at scan time: only a cluster that passed the
      // gates and is about to call the model needs them, and only for the rows
      // dedupe kept. Everything before this decides without the body.
      loadEpisodeContent(db, liveEps.filter((r) => r.hasBody === true));
      const evidence = evidenceForCluster(db, liveEps);
      let summarized: ReturnType<typeof normalizeConsolidateSummary>;
      try {
        summarized = normalizeConsolidateSummary(await deps.summarize(evidence));
      } catch (e) {
        if (isBudgetRejection(e)) {
          report.budgetRejected++;
          planBudgetStopped = true;
          break;
        }
        throw e;
      }
      if (!summarized.text || summarized.text.trim().length === 0) { report.llmUnavailable++; continue; }
      const shaped = splitConsolidateSummary(summarized.text);
      const summary: string = shaped.conclusion;
      const quotes: string | null = shaped.quotes;
      clusterOrdinal++;
      if (shaped.quotesMissing) report.quotesMissing++;
      if (shaped.quotesMalformed) report.quotesMalformed++;
      recordQuotes(clusterOrdinal, quotes);
      if (summarized.materials.length > 0) {
        for (const m of summarized.materials) {
          report.materialsFed.push({
            ...m,
            cluster: clusterOrdinal,
            overBudget: m.overBudget || summarized.overBudget,
            cacheHit: m.cacheHit || summarized.cacheHit,
          });
        }
      }
      if (summarized.overBudget) report.clustersOverBudget++;
      // A reply that states no conclusion has nothing to persist. That is not a
      // model fault: count it separately, so llmUnavailable keeps meaning "the
      // model was not called or did not work".
      if (shaped.conclusionMissing) { report.noConclusion++; continue; }

      // D4 fidelity gate (kernel classifyClaim shape, injected). Row verdict = worst claim:
      // any unsupported -> reject the whole consolidation; any uncertain -> LOW_CONFIDENCE row.
      //
      // D7: for a verifier-backed single-evidence correction the gate is
      // circular — the candidate states the correction and the same evidence
      // carries the negation that describes the change, which the claim-level
      // contradiction rule reads as counter-evidence. The correction check
      // (same fact + reliable) is the gate for that path. Its confidence is not
      // invented: with the claim gate skipped the row keeps LOW_CONFIDENCE and
      // the check's verdict + reason are recorded in verifiedCorrections.
      const verifierBackedSingle = singleEvidence && deps.verify !== undefined;
      const claimGate = decideClaimGate({
        claims: splitClaims(summary),
        classify: deps.classify,
        evidence,
        skipped: !deps.classify || verifierBackedSingle,
      });
      const claimGateRejected = claimGate.kind === "rejected";
      const confidence = claimGate.kind === "rejected" ? LOW_CONFIDENCE : claimGate.confidence;

      // Embedding seam (fail-open): NULL embedding still inserts; dedup falls back to jaccard
      // (: that fallback now decides noop via THETA_JAC — see decideOp).
      const emb = await embedText(summary, "passage");
      const embBuf = emb ? Buffer.from(emb.buffer, emb.byteOffset, emb.byteLength) : null;

      const lives = db
        .prepare("SELECT id, content, source_episode_ids, embedding FROM semantic_memories WHERE valid_until IS NULL")
        .all() as SemanticRow[];
      // #778: which live row this relates to, and how strongly — one pure
      // scoring pass. `best` stays the scan-time row (see scoreDedup).
      const score = scoreDedup({ summary, embedding: emb, lives });
      if (score.embeddingAbsent) report.embeddingAbsent++;
      const { best, bestCos, bestJac, sawCos, contradiction } = score;

      // #778: only an exact restatement short-circuits (see isExactRestatement).
      // `epsIds` comes from the gate: it is every live material before URL
      // dedupe, so a later replacement retires the versions dedupe folded away.
      const exactRestatement = isExactRestatement(summary, best?.content ?? null);
      if (exactRestatement) {
        // A summarizer may echo old knowledge even when the current material
        // does not support it. Never attach rejected evidence to a live row.
        if (claimGateRejected) { report.gateRejected++; continue; }
        const row = best!;
        writes.push(() => {
          // Liveness + current sources recheck: see `currentSources`. A
          // correction planned earlier in this run may already have closed this
          // row, and writing to it would land the materials on dead knowledge
          // while reporting a successful noop (#273 review).
          const current = currentSources(row);
          // #262: a same-run closure routes to reportRunCollision; a cross-run
          // one queues for the resolution phase with this op's plan context.
          if (!current) { noteRowCollision(row, { candidate: summary, evidence, quotes: quotes ?? undefined, epsIds, cluster: clusterOrdinal }); return; }
          // #273 review: the materials that produced this restatement must join
          // the row's source set. Otherwise a later correction only retires the
          // OLD sources, and these stay live with the stale text still in them —
          // so the fact this noop confirmed could come back after a correction.
          const merged = Array.from(new Set([...current, ...epsIds])).sort((a, b) => a - b);
          db.prepare("UPDATE semantic_memories SET access_count = access_count + 1, last_accessed = datetime('now'), source_episode_ids = ? WHERE id = ?")
            .run(JSON.stringify(merged), row.id);
          report.noop++;
        });
        continue;
      }

      // D6/D7: every automatic replacement passes the same correction-relationship
      // check, so the single-evidence path and the batch path cannot drift apart.
      // A budget refusal is thrown back to the caller's loop, which stops the run.
      //
      // Design: the verdict is returned, not recorded here. `verifiedCorrections`
      // means "this correction landed", so it is filled only after the merge and
      // the final-content check both pass; recording it at check time made a
      // withheld correction read as verified on the CLI.
      type CorrectionCheck =
        | { kind: "noop" }
        | { kind: "refused" }
        | { kind: "update"; verdict: ConsolidateVerifyVerdict };
      const runCorrectionCheck = async (row: SemanticRow): Promise<CorrectionCheck> => {
        const verdict = await deps.verify!({
          oldContent: row.content,
          summary: summary,
          // The judge reads the selected quotes when there are any. With none,
          // the seam supplies one line per material: passing an empty string
          // used to make every such correction an automatic refusal.
          quotes: quotes ?? undefined,
          evidence,
        });
        const decision = decideCorrectionVerdict(verdict);
        if (decision.kind === "noop") return { kind: "noop" };
        if (decision.kind === "refused") {
          refuseCorrection(row, summary, evidence, verdict, quotes ?? undefined);
          return { kind: "refused" };
        }
        return { kind: "update", verdict };
      };

      // #261 note: the all-superseded case was already handled above, before the
      // trigger counters and the summarize call. The cluster reaching this point
      // has at least one live material.

      let op: ConsolidateOp = best ? decideOp(sawCos ? bestCos : null, bestJac, contradiction, theta) : "add";
      let acceptedVerdict: ConsolidateVerifyVerdict | undefined;
      // #778: which relationship this is, as one decision. The check itself
      // stays here because it is an async seam; the rule about WHEN to ask it
      // lives in decideRelationshipRoute.
      const route = decideRelationshipRoute({
        singleEvidence,
        hasLiveRow: best !== null,
        hasChecker: deps.verify !== undefined,
        bestJac,
        op,
      });
      if (route.kind === "skip-single-evidence") { report.singleEvidenceSkipped++; continue; }
      if (route.kind === "refuse-without-checker") {
        refuseCorrection(best!, summary, evidence, undefined, quotes ?? undefined);
        continue;
      }
      if (route.kind === "check") {
        let checked: CorrectionCheck;
        try {
          checked = await runCorrectionCheck(best!);
        } catch (e) {
          if (isBudgetRejection(e)) { report.budgetRejected++; planBudgetStopped = true; break; }
          throw e;
        }
        if (checked.kind === "refused") continue;
        op = checked.kind;
        if (checked.kind === "update") acceptedVerdict = checked.verdict;
      }

      // An accepted correction may bypass the generic negation heuristic.
      // Unsupported additions must still fail the original fidelity gate.
      const acceptance = decideOpAcceptance({
        claimGateRejected,
        op,
        hasAcceptedVerdict: acceptedVerdict !== undefined,
      });
      if (acceptance.kind === "gate-rejected") { report.gateRejected++; continue; }
      if (acceptance.kind === "refuse-update-without-verdict") {
        if (best) refuseCorrection(best, summary, evidence, undefined, quotes ?? undefined);
        else report.gateRejected++;
        continue;
      }
      const insert = (extraSources: number[] = [], content: string | null = summary, buffer: Buffer | null = embBuf): number => {
        const src = Array.from(new Set([...epsIds, ...extraSources])).sort((a, b) => a - b);
        const info = db
          .prepare("INSERT INTO semantic_memories (content, source_episode_ids, salience, confidence, embedding) VALUES (?, ?, ?, ?, ?)")
          .run(content, JSON.stringify(src), salience, confidence, buffer);
        const id = Number(info.lastInsertRowid);
        report.semanticIds.push(id);
        return id;
      };

      if (op === "noop") {
        // D4 NOOP: touch only; the row is a stable anchor for idempotent reruns.
        //
        // `noop` reaches here from two places and both mean "same fact, nothing
        // to write": an exact restatement (decided above, by text equality) or
        // a checker verdict of `alreadyCurrent` / `relation: "same"` — the
        // latter is a paraphrase, so text equality would miss it. Gating on
        // `exactRestatement` alone let a verified same-fact candidate fall
        // through to `insert()` and become a second copy (#273 review).
        const row = best!;
        writes.push(() => {
          // Liveness recheck (#273 review): a correction cluster that was
          // planned earlier can close this row before this write runs. Touching
          // it then would land the materials on a closed row and report `noop`
          // success, leaving the successor without those sources and the facts
          // still recallable. Report the conflict instead of writing.
          //
          // The source set is read HERE for the same reason: the planner's copy
          // is a snapshot, so two clusters touching one row would each write a
          // set missing the other's materials — and a later correction would
          // never retire the lost ones (#273 review).
          const current = currentSources(row);
          // #262: same-run replacement keeps this run's conflict report; a
          // cross-run replacement goes to the resolution phase.
          if (!current) { noteRowCollision(row, { candidate: summary, evidence, quotes: quotes ?? undefined, epsIds, cluster: clusterOrdinal, confidence, salience }); return; }
          // #273 review: the materials that produced this restatement must join
          // the row's source set. Otherwise a later correction only retires the
          // OLD sources, and these stay live with the stale text still in them —
          // so the fact this noop confirmed could come back after a correction.
          const merged = Array.from(new Set([...current, ...epsIds])).sort((a, b) => a - b);
          db.prepare("UPDATE semantic_memories SET access_count = access_count + 1, last_accessed = datetime('now'), source_episode_ids = ? WHERE id = ?")
            .run(JSON.stringify(merged), row.id);
          report.noop++;
        });
      } else if (op === "update" && best) {
        // D8: the replacement must carry the old knowledge's uncorrected facts.
        // Regenerate the text with the current knowledge in the evidence, then
        // run the D7 final-content check. A failed or empty merge withholds the
        // replacement entirely — falling back to the candidate summary would
        // silently drop every old fact the correction did not touch.
        const row = best;
        const currentKnowledge: ConsolidateEvidence = {
          title: "CURRENT KNOWLEDGE",
          snippet: row.content,
          url: "knowledge://semantic/" + row.id,
          // Never a budget competitor: the merge must see the facts it has to keep.
          pinned: true,
        };
        const mergeEvidence = [...evidence, currentKnowledge];
        let merged: ReturnType<typeof normalizeConsolidateSummary> | null = null;
        let mergeFailed = false;
        let mergeError: unknown;
        try {
          merged = normalizeConsolidateSummary(await deps.summarize(mergeEvidence));
        } catch (e) {
          if (isBudgetRejection(e)) { report.budgetRejected++; planBudgetStopped = true; break; }
          mergeFailed = true;
          mergeError = e;
        }
        const mergedShape = merged && !mergeFailed ? splitConsolidateSummary(merged.text) : null;
        if (mergeFailed || !mergedShape || !mergedShape.conclusion.trim()) {
          report.correctionsIncomplete++;
          report.incompleteDetails.push({
            oldId: row.id, oldContent: row.content, candidate: summary,
            ...(quotes ? { quotes } : {}),
            evidence: reportEvidence(evidence),
            stage: mergeFailed ? "merge-failed" : "merge-empty",
            ...(mergeFailed ? { reason: mergeError instanceof Error ? mergeError.message : String(mergeError) } : {}),
          });
          continue;
        }
        const finalSummary = mergedShape.conclusion.trim();
        // the final-content judge sees the same verbatim quotes as the
        // relationship judge; the merge call's own quotes are a fallback for a
        // model that only quoted during the merge.
        const finalQuotes = quotes ?? mergedShape.quotes ?? undefined;
        recordQuotes(clusterOrdinal, mergedShape.quotes);
        const mergedEmb = await embedText(finalSummary, "passage");
        const finalEmbBuf = mergedEmb ? Buffer.from(mergedEmb.buffer, mergedEmb.byteOffset, mergedEmb.byteLength) : null;
        // D7 second check: the final content's basis and fact retention.
        // Passing the correction-relationship check never skips this one.
        if (deps.verifyFinal) {
          let verdict: ConsolidateFinalCheckVerdict;
          try {
            verdict = await deps.verifyFinal({
              oldContent: row.content,
              finalContent: finalSummary,
              quotes: finalQuotes,
              evidence,
              // The bare candidate, not the merged text: the checker has to say
              // whether the ACCEPTED correction is what got written.
              correctedContent: summary,
            });
          } catch (e) {
            if (isBudgetRejection(e)) { report.budgetRejected++; planBudgetStopped = true; break; }
            throw e;
          }
          // All four criteria gate the write. `corrected` closes the hole where
          // the merge keeps the old facts but drops the very change that was
          // accepted; `noExtras` closes the hole where a lone material smuggles
          // a new long-term fact in through the merge (#273 review). An
          // undefined field means the checker did not answer that question,
          // which is a refusal, not a pass.
          if (!verdict.supported || !verdict.preserved || verdict.corrected !== true || verdict.noExtras !== true) {
            report.correctionsIncomplete++;
            report.incompleteDetails.push({
              oldId: row.id, oldContent: row.content, candidate: summary,
              ...(quotes ? { quotes } : {}),
              evidence: reportEvidence(evidence),
              stage: "final-check",
              ...(verdict.reason ? { reason: verdict.reason } : {}),
            });
            continue;
          }
        } else {
          // No final-content seam: the replacement is withheld. The claim gate
          // below (when present) only rejects unsupported statements; it cannot
          // tell whether an uncorrected fact survived, and a wrong "yes" here
          // drops exactly the facts D8 says must stay. So "no checker" means
          // "no replacement", reported as incomplete rather than written.
          report.correctionsIncomplete++;
          report.incompleteDetails.push({
            oldId: row.id, oldContent: row.content, candidate: summary,
            ...(quotes ? { quotes } : {}),
            evidence: reportEvidence(evidence),
            stage: "final-check",
            reason: "no final-content checker was supplied, so fact retention could not be verified",
          });
          continue;
        }
        writes.push(() => {
          // D4/D8 UPDATE: write the merged row with the union of sources,
          // soft-close the old row with an explicit successor, and mark the
          // closed row's materials superseded by the new knowledge (the rows
          // stay for provenance; they leave current-fact recall).
          //
          // The closed row may have been built from materials outside the scope.
          // That is allowed (shared knowledge is correctable by reliable new
          // material), but the report must show it instead of leaving a caller to
          // assume only the selected materials moved.
          //
          // Same-run collision guard (#273 review): two clusters in ONE run can
          // plan against the same live row (both read it before any write ran),
          // and both plans can pass their checks. Closing it twice would leave
          // two live successors for one old row. The first write wins; a later
          // cluster targeting the same row is reported as an unresolved
          // compatibility conflict instead of silently forking the knowledge.
          // Design: #262 (D11) — a CONCURRENT writer closing this row is a
          // different situation from the same-run fight above: that op is
          // withheld whole (its merged text is not reused) and queued for a
          // re-read + one re-judge after the commit.
          //
          // The source set is read in the transaction, not from the planner's
          // snapshot: a noop on the same row may already have merged its own
          // materials into it, and writing the snapshot would drop them — those
          // materials would then never be retired by a later correction (#273
          // review). `currentSources` also carries the liveness check.
          const prev = currentSources(row);
          if (!prev) {
            noteRowCollision(row, { candidate: summary, evidence, quotes: quotes ?? undefined, epsIds, cluster: clusterOrdinal, confidence, salience });
            return;
          }
          const { newId, retiredNow } = writeUpdateRow(row.id, finalSummary, finalEmbBuf, {
            sources: Array.from(new Set([...epsIds, ...prev])).sort((a, b) => a - b),
            retireIds: prev,
            salience,
            confidence,
          });
          // #262: this row is now THIS run's replacement, so a later closure in
          // the same transaction reads it as the same-run fight it is, never as
          // a concurrent writer.
          replacedRowIds.add(row.id);
          // The correction actually landed: this is where "verified" becomes true.
          if (acceptedVerdict) {
            report.verifiedCorrections.push({
              oldId: row.id, oldContent: row.content, candidate: summary,
              ...(quotes ? { quotes } : {}),
              evidence: reportEvidence(evidence),
              sameFact: acceptedVerdict.sameFact, reliable: acceptedVerdict.reliable,
              ...(acceptedVerdict.relation ? { relation: acceptedVerdict.relation } : {}),
              ...(acceptedVerdict.reason ? { reason: acceptedVerdict.reason } : {}),
            });
          }
          // #263 (D9): the suspension happens inside writeUpdateRow, so the
          // post-collision re-merge path is covered by the same rule without a
          // second copy of the logic here.
          const outside = prev.filter((id) => !readIds.has(id));
          report.updates.push({
            oldId: row.id, newId,
            withinScope: outside.length === 0,
            outsideScopeMaterialIds: outside,
            supersededEpisodeIds: retiredNow,
          });
          report.update++;
        });
      } else {
        writes.push(() => {
          insert();
          report.add++;
        });
      }
    }
  };

  // Design: #262 (D11) — concurrent-collision resolution runs AFTER the main
  // transaction (model calls must not sit inside BEGIN IMMEDIATE: the budget
  // ledger reserves through the same connection and would deadlock), and each
  // withheld op gets AT MOST ONE re-read + re-judge:
  //  - re-judge says the latest version already carries the correction -> no
  //    new version; this run's materials join the live row's sources
  //    ("duplicate").
  //  - re-judge still accepts the correction -> ONE re-merge against the
  //    latest content — never the first attempt's final summary, which was
  //    built for the dead target — then the same final-content check, then a
  //    write whose target must STILL be the row that was re-judged. If it
  //    moved again the collision is reported unresolved; no third judgment.
  //  - re-judge refuses -> unresolved conflict: both sides' materials, the
  //    current live content and the reason go back to the caller. Nothing is
  //    deleted and neither side is picked by write order.
  // dryRun spends no model call here: the ROLLBACK already happened, so the
  // collision is reported as a preview fact only.
  const resolveCollisions = async (): Promise<void> => {
    if (collisions.length === 0) return;
    const verify = deps.verify;
    const summarize = deps.summarize;
    const verifyFinal = deps.verifyFinal;
    // Design: #262 — the plan phase's budget stop carries over: once the cap
    // refused a call, the resolution must not spend again (CodeRabbit #282).
    let resolutionStopped = planBudgetStopped;
    // Design: #262 — one incomplete shape for every way the resolution can
    // stop short: a budget refusal (stage rejudge-budget), a model fault
    // (rejudge-failed), or a withheld final check (final-check). The landed
    // work and spend of the main transaction keep their own report fields.
    const pushIncompleteRejudge = (
      row: { id: number; content: string },
      pending: PendingCollision,
      stage: "rejudge-budget" | "rejudge-failed" | "final-check",
      reason: string,
    ): void => {
      report.correctionsIncomplete++;
      report.incompleteDetails.push({
        oldId: row.id,
        oldContent: row.content,
        candidate: pending.candidate,
        ...(pending.quotes ? { quotes: pending.quotes } : {}),
        evidence: reportEvidence(pending.evidence),
        stage,
        reason,
      });
    };
    for (const pending of collisions) {
      // Design: #262 — the budget refused a resolution call earlier in this
      // phase, so what is left stays unresolved BY NAME: counted as
      // incomplete, never silently dropped.
      if (resolutionStopped) {
        pushIncompleteRejudge(pending.planned, pending, "rejudge-budget", "this run's budget was already exhausted before this collision could be re-judged");
        continue;
      }
      const head = liveHead(pending.planned.id);
      if (!head) {
        pushConflict(pending, {
          current: null, retries: 0,
          reason: "the knowledge this correction planned to replace no longer has a live version",
          followUp: "这条知识链现在没有生效版本；材料已保留，请先弄清当前该以哪条为准，再重新发起更正。",
        });
        continue;
      }
      if (dryRun) {
        pushConflict(pending, {
          current: head, retries: 0,
          reason: "dry-run preview: a concurrent write replaced the planned target while this preview ran",
          followUp: "这是 dry-run 预览；真实运行会重读当前版本并最多重新判断一次，预览不保证之后仍得到同样结果。",
        });
        continue;
      }
      if (!verify || !summarize) {
        pushConflict(pending, {
          current: head, retries: 0,
          reason: "no correction checker (or summarizer) was supplied, so the collision could not be re-judged",
          followUp: "缺少判定或摘要检查器，无法重判这次并发冲突；材料已保留，请配置检查器后重试。",
        });
        continue;
      }
      // The ONE re-judge, against the live head's content (D11: at most one).
      let verdict: ConsolidateVerifyVerdict;
      try {
        verdict = await verify({
          oldContent: head.content,
          summary: pending.candidate,
          // Same rule as the plan-time check: quotes when there are any, and
          // a per-material fallback inside the seam when there are none.
          quotes: pending.quotes ?? undefined,
          evidence: pending.evidence,
        });
      } catch (e) {
        if (isBudgetRejection(e)) {
          report.budgetRejected++;
          resolutionStopped = true;
          pushIncompleteRejudge(head, pending, "rejudge-budget", "the re-judge model call was refused by this run's budget");
          continue;
        }
        // Design: #262 — a model fault here must not hide the work the main
        // transaction already committed. It is reported as an incomplete
        // correction (the collision stays unresolved by name), not thrown:
        // a thrown error would take the landed updates and spent calls down
        // with it.
        pushIncompleteRejudge(head, pending, "rejudge-failed",
          "the re-judge model call failed: " + (e instanceof Error ? e.message : String(e)));
        continue;
      }
      if (verdict.alreadyCurrent === true || verdict.relation === "same") {
        // 关键事实已经相同：不新建版本，本方材料并入当前行来源集。
        const wrote = resolutionTxn((): boolean | null => {
          const current = currentSources(head);
          if (!current) return null;
          const merged = Array.from(new Set([...current, ...pending.epsIds])).sort((a, b) => a - b);
          db.prepare("UPDATE semantic_memories SET access_count = access_count + 1, last_accessed = datetime('now'), source_episode_ids = ? WHERE id = ?")
            .run(JSON.stringify(merged), head.id);
          report.noop++;
          report.resolvedCollisions.push({
            plannedTargetId: pending.planned.id,
            targetId: head.id,
            targetContent: head.content,
            resolution: "duplicate",
            sameFact: verdict.sameFact,
            reliable: verdict.reliable,
            ...(verdict.relation ? { relation: verdict.relation } : {}),
            ...(verdict.reason ? { reason: verdict.reason } : {}),
            retries: 1,
          });
          return true;
        });
        if (wrote === null) {
          pushConflict(pending, {
            current: liveHead(pending.planned.id), verdict, retries: 1,
            reason: "the current version was replaced again while the collision was being resolved; no third judgment runs",
            followUp: "重读后的版本在落地前又被别的会话更新，本次到此为止；请查看当前生效内容后重新决定。",
          });
        }
        continue;
      }
      if (verdict.relation !== "correction" || !verdict.sameFact || !verdict.reliable) {
        // B2 (Q21): the re-judge refused against the CURRENT version. The
        // first accepted plan is now a collision the caller must see in full.
        //
        // CodeRabbit #282: `head` was read BEFORE the re-judge call, and a
        // concurrent writer can replace it during that wait. The conflict
        // names the version that is live when the report is built; when it
        // moved, the reason says so instead of presenting a closed row as
        // "current".
        const relation = verdict.relation;
        const reportedHead = liveHead(pending.planned.id) ?? head;
        const movedNote = reportedHead.id === head.id
          ? ""
          : " (the live version was replaced again while the re-judge ran; the current content shown is the newest version)";
        pushConflict(pending, {
          current: reportedHead, verdict, retries: 1,
          reason: (relation === "different"
            ? "the re-judge found the new material is not about the same object, matter, scope or time as the current version"
            : relation === "unclear"
              ? "the re-judge could not reconcile this correction with the current version: conflicting claims, no basis to prefer either side"
              : "the re-judge did not accept this correction against the current version") + movedNote,
          followUp: relation === "different"
            ? "并发冲突：本次更正与当前生效结论可能不是同一对象/事项/范围/时间；两边材料都在上面，请补查对应关系后再试。"
            : relation === "unclear"
              ? "并发冲突：两边各执一词、判不出哪边更可靠；两边材料与差异都在上面，请先查证再决定，先写入的一方不代表更正确。"
              : "并发冲突没有通过针对当前生效结论的判定；两边材料都在上面，请补查更可靠的来源后再试。",
        });
        continue;
      }
      // D11: the re-judge still accepts the correction — regenerate the merge
      // against the LATEST content. The first attempt's final summary was
      // built for the dead version and is never reused.
      const mergeEvidence: ConsolidateEvidence[] = [
        ...pending.evidence,
        { title: "CURRENT KNOWLEDGE", snippet: head.content, url: "knowledge://semantic/" + head.id, pinned: true },
      ];
      let merged: ReturnType<typeof normalizeConsolidateSummary> | null = null;
      let mergeFailed = false;
      let mergeError: unknown;
      try {
        merged = normalizeConsolidateSummary(await summarize(mergeEvidence));
      } catch (e) {
        if (isBudgetRejection(e)) {
          report.budgetRejected++;
          resolutionStopped = true;
          pushIncompleteRejudge(head, pending, "rejudge-budget", "the re-merge model call was refused by this run's budget");
          continue;
        }
        mergeFailed = true;
        mergeError = e;
      }
      const mergedShape = merged && !mergeFailed ? splitConsolidateSummary(merged.text) : null;
      if (mergeFailed || !mergedShape || !mergedShape.conclusion.trim()) {
        // 不提交替换；材料保留，明确报未完成（与计划阶段同一口径）。
        report.correctionsIncomplete++;
        report.incompleteDetails.push({
          oldId: head.id, oldContent: head.content, candidate: pending.candidate,
          ...(pending.quotes ? { quotes: pending.quotes } : {}),
          evidence: reportEvidence(pending.evidence),
          stage: mergeFailed ? "merge-failed" : "merge-empty",
          ...(mergeFailed ? { reason: mergeError instanceof Error ? mergeError.message : String(mergeError) } : {}),
        });
        continue;
      }
      const finalSummary = mergedShape.conclusion.trim();
      const finalQuotes = pending.quotes ?? mergedShape.quotes ?? undefined;
      // The re-merge's quotes belong to the cluster the plan phase counted; the
      // primary summarizer's quotes win if it already supplied any.
      recordQuotes(pending.cluster, finalQuotes);
      const mergedEmb = await embedText(finalSummary, "passage");
      const finalEmbBuf = mergedEmb ? Buffer.from(mergedEmb.buffer, mergedEmb.byteOffset, mergedEmb.byteLength) : null;
      // Design: #262 — insert parameters: update-kind pendings carry the
      // cluster's plan-time values. A noop-kind pending that the re-judge
      // turns into an accepted correction gets the same fallback the plan
      // would use for a one-material cluster: LOW_CONFIDENCE and
      // clusterSalience(1) — an accepted correction never silently gets
      // better numbers than its evidence supports.
      const insertConfidence = pending.confidence ?? LOW_CONFIDENCE;
      const insertSalience = pending.salience ?? clusterSalience(1);
      if (!verifyFinal) {
        // Same rule as plan time: no final-content checker means no
        // replacement. Withheld, reported, materials kept.
        report.correctionsIncomplete++;
        report.incompleteDetails.push({
          oldId: head.id, oldContent: head.content, candidate: pending.candidate,
          ...(pending.quotes ? { quotes: pending.quotes } : {}),
          evidence: reportEvidence(pending.evidence),
          stage: "final-check",
          reason: "no final-content checker was supplied, so fact retention could not be verified",
        });
        continue;
      }
      let finalVerdict: ConsolidateFinalCheckVerdict;
      try {
        finalVerdict = await verifyFinal({
          oldContent: head.content,
          finalContent: finalSummary,
          quotes: finalQuotes,
          evidence: pending.evidence,
          // The bare candidate, not the merged text: the checker has to say
          // whether the ACCEPTED correction is what got written.
          correctedContent: pending.candidate,
        });
      } catch (e) {
        if (isBudgetRejection(e)) {
          report.budgetRejected++;
          resolutionStopped = true;
          pushIncompleteRejudge(head, pending, "rejudge-budget", "the final-content re-check model call was refused by this run's budget");
          continue;
        }
        // Design: #262 — same rule as the re-judge: a model fault after the
        // main transaction committed becomes a named incomplete correction,
        // never a throw that takes the landed work and spend down with it.
        pushIncompleteRejudge(head, pending, "final-check",
          "the final-content re-check call failed: " + (e instanceof Error ? e.message : String(e)));
        continue;
      }
      if (!finalVerdict.supported || !finalVerdict.preserved || finalVerdict.corrected !== true || finalVerdict.noExtras !== true) {
        // Failed final check on the re-merge: no replacement, incomplete.
        report.correctionsIncomplete++;
        report.incompleteDetails.push({
          oldId: head.id, oldContent: head.content, candidate: pending.candidate,
          ...(pending.quotes ? { quotes: pending.quotes } : {}),
          evidence: reportEvidence(pending.evidence),
          stage: "final-check",
          ...(finalVerdict.reason ? { reason: finalVerdict.reason } : {}),
        });
        continue;
      }
      // Second submit: the target must STILL be the row that was re-judged.
      // If it moved again the collision is unresolved and NO third re-judge
      // runs — the ticket's hard limit.
      const wrote = resolutionTxn((): number | null => {
        const prev = currentSources(head);
        if (!prev) return null;
        const { newId, retiredNow } = writeUpdateRow(head.id, finalSummary, finalEmbBuf, {
          sources: Array.from(new Set([...pending.epsIds, ...prev])).sort((a, b) => a - b),
          retireIds: prev,
          salience: insertSalience,
          confidence: insertConfidence,
        });
        // The re-merged correction actually landed — "verified" starts here.
        report.verifiedCorrections.push({
          oldId: head.id, oldContent: head.content, candidate: pending.candidate,
          ...(pending.quotes ? { quotes: pending.quotes } : {}),
          evidence: reportEvidence(pending.evidence),
          sameFact: verdict.sameFact, reliable: verdict.reliable,
          ...(verdict.relation ? { relation: verdict.relation } : {}),
          ...(verdict.reason ? { reason: verdict.reason } : {}),
        });
        const outside = prev.filter((id) => !readIds.has(id));
        report.updates.push({
          oldId: head.id, newId,
          withinScope: outside.length === 0,
          outsideScopeMaterialIds: outside,
          supersededEpisodeIds: retiredNow,
        });
        report.update++;
        report.resolvedCollisions.push({
          plannedTargetId: pending.planned.id,
          targetId: head.id,
          targetContent: head.content,
          resolution: "re-merged",
          newId,
          sameFact: verdict.sameFact,
          reliable: verdict.reliable,
          ...(verdict.relation ? { relation: verdict.relation } : {}),
          ...(verdict.reason ? { reason: verdict.reason } : {}),
          retries: 1,
        });
        return newId;
      });
      if (wrote === null) {
        pushConflict(pending, {
          current: liveHead(pending.planned.id), verdict, retries: 1,
          reason: "the current version was replaced again before the re-judged correction could commit; no third judgment runs",
          followUp: "重判后的版本在提交前又被别的会话更新，不做第三次重判；请查看当前生效内容后重新决定。",
        });
      }
    }
  };

  if (db.inTransaction) throw new Error("consolidateMemoryRun must not run inside an open transaction");
  await plan();
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const w of writes) w();
    db.exec(dryRun ? "ROLLBACK" : "COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw err;
  }
  await resolveCollisions();
  return report;
}

// D5 deterministic candidate scan: live, non-pinned, non-quarantined rows whose age exceeds
// factor * tier tau, with zero accesses and last_accessed stale (or never accessed).
export function scanArchiveCandidates(
  db: Database.Database,
  opts: { ageFactor?: number; now?: number; limit?: number } = {},
): ArchiveCandidate[] {
  const factor = opts.ageFactor ?? ARCHIVE_AGE_FACTOR;
  const nowMs = opts.now ?? Date.now();
  const rows = db
    .prepare(
      "SELECT id, entity, title, snippet, url, created_at, last_accessed, access_count " +
        "FROM retrieval_results WHERE archived = 0 AND valid_until IS NULL AND quarantine IS NULL " +
        "AND COALESCE(pinned, 0) = 0 ORDER BY id",
    )
    .all() as ArchiveScanRow[];
  const out: ArchiveCandidate[] = [];
  for (const r of rows) {
    const tier = classifyTier(r.title ?? "", r.url ?? "");
    const tau = TAU_TIER[tier];
    const ageDays = (nowMs - parseSqliteUtc(r.created_at)) / DAY_MS;
    const access = r.access_count ?? 0;
    if (!(ageDays > factor * tau)) continue;
    if (access > 0) continue;
    const laMs = r.last_accessed ? parseSqliteUtc(r.last_accessed) : null;
    if (laMs !== null && (nowMs - laMs) / DAY_MS <= tau) continue;
    out.push({
      id: r.id, entity: r.entity, title: r.title, url: r.url,
      createdAt: r.created_at, lastAccessed: r.last_accessed, accessCount: access,
      ageDays: Math.round(ageDays * 10) / 10,
      reason: "tier=" + tier + " tau=" + String(tau) + " age=" + (Math.round(ageDays * 10) / 10) + "d access=0 lastAccessed=" + (r.last_accessed ?? "never"),
    });
    if (opts.limit && out.length >= opts.limit) break;
  }
  return out;
}

// D5 apply: snapshot + archived=1 per row. dryRun runs identical writes in a rolled-back
// transaction (same exact-prediction contract as consolidate); report.logIds are then advisory.
export function applyArchive(
  db: Database.Database,
  ids?: number[],
  opts: { dryRun?: boolean } = {},
): ArchiveApplyReport {
  const dryRun = opts.dryRun === true;
  const targets = ids ?? scanArchiveCandidates(db).map((c) => c.id);
  const report: ArchiveApplyReport = { dryRun, requested: targets.length, archived: 0, skipped: 0, logIds: [], undoableTotal: 0 };
  const sel = db.prepare("SELECT * FROM retrieval_results WHERE id = ?");
  const upd = db.prepare("UPDATE retrieval_results SET archived = 1 WHERE id = ? AND archived = 0");
  const ins = db.prepare("INSERT INTO archive_log (memory_id, snapshot, reason) VALUES (?, ?, ?)");
  if (db.inTransaction) throw new Error("applyArchive must not run inside an open transaction");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const id of targets) {
      const row = sel.get(id) as Record<string, unknown> | undefined;
      if (!row || row.archived === 1) { report.skipped++; continue; }
      // explicit ids bypass scanArchiveCandidates — enforce pinned / closed / quarantined
      // exclusions at the force point too (Bacon P2). Scan path never reaches this (already excluded).
      if (row.pinned === 1 || row.valid_until !== null || row.quarantine !== null) { report.skipped++; continue; }
      upd.run(id);
      const info = ins.run(id, JSON.stringify(row), "auto-scan");
      report.logIds.push(Number(info.lastInsertRowid));
      report.archived++;
    }
    const c = db.prepare("SELECT COUNT(*) AS n FROM archive_log WHERE undone_at IS NULL").get() as { n: number };
    report.undoableTotal = c.n;
    db.exec(dryRun ? "ROLLBACK" : "COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw err;
  }
  return report;
}

// D5 undo: restore archived=0 from an active archive_log row and stamp undone_at. Idempotent by
// construction - an already-undone (or missing) log row returns ok:false without touching state.
export function undoArchive(db: Database.Database, logId: number): { ok: boolean; memoryId?: number } {
  const row = db
    .prepare("SELECT id, memory_id FROM archive_log WHERE id = ? AND undone_at IS NULL")
    .get(logId) as { id: number; memory_id: number } | undefined;
  if (!row) return { ok: false };
  const tx = db.transaction(() => {
    db.prepare("UPDATE retrieval_results SET archived = 0 WHERE id = ?").run(row.memory_id);
    db.prepare("UPDATE archive_log SET undone_at = datetime('now') WHERE id = ?").run(row.id);
  });
  tx();
  return { ok: true, memoryId: row.memory_id };
}
