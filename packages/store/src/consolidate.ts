// Turn episode records into semantic memories (D2/D4) + reversible active forgetting (D5).
// Deterministic core; LLM only behind injected seams (summarize / classify). Fail-open:
// summarize null or absent -> cluster skipped (llmUnavailable); classify absent -> semantic row
// written at LOW_CONFIDENCE (0.2), never blocks the write.
// The write pipeline — the transaction, the dry-run prediction and the FTS5
// insert rule — lives in consolidate-run.ts, next to the code it governs.

import type Database from "better-sqlite3";
import { isPositiveWholeInt } from "@anysearch-cli/retriever/num";
import { cosineSimilarity } from "./embedding-arm.js";
import { classifyTier, TAU_TIER } from "./time-decay.js";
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
export function clusterSalience(liveCount: number): number {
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
export interface PendingCollision {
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
export interface ChainRow {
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
export function isBudgetRejection(e: unknown): boolean {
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
export function loadEpisodeContent(db: Database.Database, rows: readonly EpisodeRow[]): void {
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
export function reportEvidence(rows: readonly ConsolidateEvidence[]): ConsolidateEvidence[] {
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
export function evidenceForCluster(db: Database.Database, rows: readonly EpisodeRow[]): ConsolidateEvidence[] {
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
  // "omit it, read the whole archive" now spell that scope out in full:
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
  readonly sessionIds: readonly string[];
  readonly memoryIds: readonly number[];
  sessionIdNotApplied: boolean;
}

/**
 * The library-wide scope, written out once. Eval runners and store-level tests
 * that mean "read everything" use this constant instead of repeating the four
 * fields; a caller at a product entry point never reaches it.
 */
export const FULL_ARCHIVE_SCOPE: ConsolidateScope = Object.freeze({
  by: "archive" as const,
  // Frozen too: eval runners and tests share this one object, and a stray push
  // into it would silently change what every later case reads.
  sessionIds: Object.freeze([]) as readonly string[],
  memoryIds: Object.freeze([]) as readonly number[],
  sessionIdNotApplied: false,
});

// ---------------------------------------------------------------------------
// Design (#778 step 4): scan and cluster are reads.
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
  // An explicitly empty list is a malformed scope, not "read nothing": the
  // resolver refuses it at the entry points, so the read seam refuses it too
  // instead of answering "finished, nothing read". (A session that simply has
  // no materials still names one id and reads zero rows.)
  if (scope.by === "memory") {
    if (scope.memoryIds.length === 0) {
      throw new ConsolidateScopeError("memoryIds must be a non-empty list of positive integer ids; got []");
    }
    where.push("id IN (" + scope.memoryIds.map(() => "?").join(", ") + ")");
    params.push(...scope.memoryIds);
  } else if (scope.by === "session") {
    if (scope.sessionIds.length === 0) {
      throw new ConsolidateScopeError("sessionIds must be a non-empty list; got []");
    }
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
// Design (#778 step 3): the judgment calls, as pure functions.
//
// Each function takes what the scan read and returns a decision, so a test can
// feed numbers and rows instead of standing up sqlite. Nothing here touches the
// database or the report: the caller does the accounting (which counter moved,
// which refusal detail was recorded), which is why the rejection arms return a
// description rather than incrementing anything.
// ---------------------------------------------------------------------------

/**
 * What the cluster gate decided for one cluster of materials.
 *
 * The three skip arms and the trigger are different facts and stay apart: "all
 * superseded" is history, "below threshold" is too little independent evidence,
 * "not due" is the deterministic trigger saying wait, and only `trigger` spends
 * a model call.
 */
export type ClusterGate =
  | { kind: "superseded"; duplicateSkipped: number }
  | { kind: "below-threshold"; duplicateSkipped: number }
  | { kind: "not-due"; duplicateSkipped: number }
  | {
    kind: "trigger";
    duplicateSkipped: number;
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
  // The caller passes no classifier to mean "this gate does not run": no
  // classifier configured, or a verifier-backed single correction whose check
  // is the gate instead. One input, so the two cannot disagree.
  classify?: ConsolidateClassifyFn;
  evidence: ConsolidateEvidence[];
}): ClaimGate {
  if (!args.classify) return { kind: "skipped", confidence: LOW_CONFIDENCE };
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
