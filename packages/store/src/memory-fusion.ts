// Memory fusion: every arm that recalls one memory row, the RRF that orders
// them, and the page facts that travel with a hit. This module borrows the
// store's shared Database handle; it opens no connection of its own.

import type Database from "better-sqlite3";
import { rrfRankWithPreferred, FUSION_REGISTRY, SCORE_KIND, registryWeight } from "@anysearch-cli/retriever";
import { containsSecret } from "./secret.js";
import { HAS_PAGE_BODY_EXPR } from "./retrieval-content.js";
import { sqliteTimestampToIso } from "./sqlite-time.js";
import { knowledgeFtsSql } from "./knowledge-fts.js";
import { rankKnowledge } from "./knowledge-ranking.js";
import { searchChunkPages, sectionsForPages, type MemorySection } from "./retrieval-chunks.js";
import {
  fts5EscapeQuery,
  fts5RelaxedQuery,
  relaxedTerms,
  coversMajority,
  appendRelaxed,
  searchMemoryMultiQuery,
} from "./fts5.js";
import { extractEntityCandidates, normalizeEntityName } from "./entity.js";
import {
  loadLiveEntities,
  resolveQueryObject,
  formAppearsInText,
  type LiveEntityRow,
} from "./entity-alias.js";
import { embedText, embeddingModelId, cosineSimilarity } from "./embedding-arm.js";

// semantic arm mode. Phase-1 was shadow; landed Phase-2 serve below.
// Phase-2 = "serve" (conditioned activation, weight 0.5 via fts5.ts extra arms).
// Phase-2: arm live at weight 0.5, conditional activation; regression gate fail-closed (runner sem counterfactual).
const SEMANTIC_ARM_MODE: "shadow" | "serve" = "serve";

export interface MemoryHit {
  rowid: number;
  sessionId: string;
  role: string;
  /** Preview. A content-arm hit carries the matched section (length follows the section); without one it carries the page opening, 4000 characters at most. */
  content: string;
  /**
   * The recalling arm's score, lower is better: FTS hands back
   * `freshness_factor(bm25(...))` (bm25 is negative, more negative = better
   * match) and the vector arms hand back `-cosine`. Values are comparable only
   * within one arm, not across arms.
   *
   * A hit carries `rank` only when its arm produced a score. The entity and
   * relation arms have none, and neither do the substring rungs of the
   * knowledge lanes, so those rows come back without the key and are ordered by
   * fusion position. A content-arm hit carries none either. `recall_memory`
   * serializes the absence as `null`.
   */
  rank?: number;
  // arm provenance ("fts" | "content" | "entity" | "vector" | "relation" | "semantic"); absent on legacy paths. A vector-only hit is weak evidence (answer-layer abstain signal).
  arms?: string[];
  /** Internal: which lane selected this content-arm hit (not serialized). */
  contentVia?: "keyword" | "vector" | "both";
  // Page facts, filled for retrieval_results hits only (positive rowid).
  // Knowledge rows (-id) and message hits carry neither a URL nor sections.
  // `url` is the stored identity form (scheme-less), not a provider spelling.
  url?: string;
  /** When the page row was written (`created_at`, not the provider fetch time), ISO-8601 UTC; null for knowledge rows. */
  fetchedAt?: string | null;
  /** True when the row carries a page body; snippet-only rows are false. */
  hasContent?: boolean;
  /** Level-0 sections of the page, in reading order. Empty when there is no body. */
  sections?: MemorySection[];
}

/** Page-level fields carried by a retrieval_results hit. */
interface PageFact {
  url: string;
  createdAt: string;
  hasBody: boolean;
}

// eval-only snapshot of one searchMemory call's RRF inputs, so the runner can
// recompute the relation-arm-off counterfactual without a second retrieval (single-run cost ~1x).
export interface ArmProvenance {
  // common fusion provenance shape fields.
  instance: "memory";
  labels: string[];      // parallel to lists/weights; the arms actually present (fts first)
  lists: string[][];     // rowid strings per arm, rank order
  weights: number[];
  fusedIds: string[];    // full fused id order (pre-limit, pre-secret-filter)
  scoreKind: "rank_fusion"; // fused score is a rank_fusion signal only
  texts: Map<number, string>; // rowid -> role + " " + content for title matching
}

/** What one recall call hands back: ordered hits plus the eval-only RRF snapshot. */
export interface MemorySearchResult {
  hits: MemoryHit[];
  provenance: ArmProvenance;
}

/**
 * Counters owned by the store and mutated here, so the store's telemetry
 * getters keep reporting one view. Extra fields on the passed objects are
 * ignored — the store's own write paths keep updating those.
 */
export interface MemoryFusionCounters {
  semantic: { queries: number; hits: number; served: number };
  entity: {
    queries: number;
    candidates: number;
    activations: number;
    hits: number;
    crossScriptAmbiguousQueries: number;
  };
  embedding: { armQueries: number; armHits: number };
  relation: { armQueries: number; armHits: number };
}

/**
 * Split content-arm hits by the lane that selected them. A block-vector hit is
 * semantic evidence (0.5); a keyword or both hit is full-text evidence (1.0).
 */
function splitContentHits(hits: MemoryHit[]): { lexical: MemoryHit[]; vector: MemoryHit[] } {
  return {
    lexical: hits.filter((h) => h.contentVia !== "vector"),
    vector: hits.filter((h) => h.contentVia === "vector"),
  };
}

export class MemoryFusion {
  private readonly searchAllResults: Database.Statement;

  constructor(
    private readonly db: Database.Database,
    private readonly tel: MemoryFusionCounters,
    // The knowledge keyword lane, when the store exposes one that a test can
    // replace. Recall must go through the store's method, not a copy, so an
    // interposed write still lands between the keyword read and the vector read.
    private readonly keywordLane?: (query: string, limit: number, objectForms?: readonly string[]) => MemoryHit[],
  ) {
    this.searchAllResults = db.prepare(
      "SELECT r.id as rowid, r.session_id as sessionId, r.title as role, r.snippet as content, " +
      "freshness_factor(bm25(retrieval_results_fts), r.created_at, r.last_accessed, r.access_count, r.title, r.url, ?, r.pinned) as rank " +
      "FROM retrieval_results_fts JOIN retrieval_results r ON r.id = retrieval_results_fts.rowid " +
      "WHERE retrieval_results_fts MATCH ? AND (r.valid_until IS NULL) AND (r.quarantine IS NULL) AND (r.archived = 0) AND (r.superseded_by IS NULL) " +
      "ORDER BY rank LIMIT ?",
    );
  }

  // structural-typing seam for the multi-query fusion: it takes a dbQuery
  // function, not a store, because nominal-private fields do not type-check
  // structurally.
  dbQuery<Row = unknown>(sql: string, ...params: unknown[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }

  // Design: research archive reads are store-scoped, not session- or domain-scoped —
  // session_id is per-call (MCP search_web mints a fresh session each call) and no
  // row records a domain origin; the store is the isolation unit.
  // See docs/rag-adapters.md §作用范围 for the evidence and rejected alternatives.
  async search(query: string, limit = 20): Promise<MemorySearchResult> {
    const safeQuery = fts5EscapeQuery(query);
    // Spare rows per arm (#273 review). The liveness filter below can drop a
    // candidate (a correction closed it between the SQL reads), and every arm
    // used to cap its fetch at `limit` — so the dropped row's slot had nothing
    // left to refill it with and the answer came back short. Reading a small
    // margin past `limit` gives the filter something to promote.
    const fetchLimit = limit + Math.max(4, Math.ceil(limit / 4));
    // Params: (query_for_decay, fts_match_query, limit) — same string passed twice for both ? slots.
    let rawHits = this.searchAllResults.all(safeQuery, safeQuery, fetchLimit) as MemoryHit[];
    // strict rung under-fills → append the relaxed rung (decay keyed on the strict string).
    if (rawHits.length < fetchLimit) {
      const relaxed = fts5RelaxedQuery(query);
      if (relaxed) {
        const terms = relaxedTerms(query);
        const wide = (this.searchAllResults.all(safeQuery, relaxed, fetchLimit * 4) as MemoryHit[])
          .filter((h) => coversMajority(terms, `${h.role ?? ""} ${h.content ?? ""}`));
        rawHits = appendRelaxed(rawHits, wide, fetchLimit);
      }
    }
    // entity arm — conditional activation (absent when query has no entity match), weight 0.5 vs FTS 1.0.
    const armHits = this.entityArmRows(query, fetchLimit);
    // One query embedding feeds the memory vector lane, the content arm and the
    // semantic arm.
    const queryVector = await embedText(query, "query");
    const chunkModel = queryVector ? await embeddingModelId() : null;
    const vecHits = await this.vectorArmRows(fetchLimit, queryVector, chunkModel);
    // Page bodies through sections + blocks; absent when no page has chunks.
    const contentHits = this.contentArmRows(query, fetchLimit, queryVector, chunkModel);
    // A page selected only by block vectors is semantic evidence (weight 0.5);
    // only a keyword/both hit carries the full-text content weight.
    const { lexical: contentLexical, vector: contentVector } = splitContentHits(contentHits);
    // relation arm (fifth, weight 0.5) — 1-hop neighbor memories via active edges.
    const relHits = this.relationArmRows(query, fetchLimit);
    // #277: which object this query names, resolved BEFORE the knowledge lane
    // reads. The ambiguity bites there — a Han-named knowledge row and a Latin
    // query share no characters, so the keyword slices match BOTH companies' rows
    // and whichever ranks first answers. One object means only its own names may
    // answer; an unresolved collision means no knowledge row is offered at all.
    //
    // Resolved here and pushed DOWN into the lane on purpose: filtering the
    // finished `limit` rows would drop the answering row whenever the head of the
    // list belongs to another object, returning empty while the right row sat one
    // position past the cut.
    const objectResolution = resolveQueryObject(this.liveEntities(), query);
    if (objectResolution.kind === "ambiguous") this.tel.entity.crossScriptAmbiguousQueries += 1;
    const objectForms = objectResolution.kind === "resolved" ? objectResolution.forms : undefined;
    // Phase-2: semantic arm (sixth, weight 0.5, conditional activation).
    // Each knowledge lane reads up to `limit`, then relevance decides their
    // combined order. The Chinese keyword lane stays active without vectors.
    const semHitsRaw = await this.semanticArmRows(query, limit, objectForms, queryVector);
    // An undetermined object offers no knowledge row: "cannot tell which object"
    // is the answer, not a guess. Materials stay (they carry their own URL).
    const semHits = objectResolution.kind === "ambiguous" ? [] : semHitsRaw;
    const semHitsGated = semHits;
    const byId = new Map<number, MemoryHit>();
    for (const h of rawHits) byId.set(h.rowid, h);
    // A page hit by the title/snippet lane keeps its rank, but the content arm's
    // matched-section text replaces the page-opening snippet; a content-only
    // page enters with the content hit.
    for (const h of contentHits) {
      const prev = byId.get(h.rowid);
      if (prev) prev.content = h.content;
      else byId.set(h.rowid, h);
    }
    // Side arms only fill gaps: they carry a snippet, not the matched passage.
    for (const h of armHits) if (!byId.has(h.rowid)) byId.set(h.rowid, h);
    for (const h of vecHits) if (!byId.has(h.rowid)) byId.set(h.rowid, h);
    for (const h of relHits) if (!byId.has(h.rowid)) byId.set(h.rowid, h);
    for (const h of semHitsGated) byId.set(h.rowid, h); // semantic ids must resolve on the single-query path (was silent drop, atomcode Spec-1)
    // RRF arms, in push order: FTS (1.0), content (1.0), vector (0.5), entity
    // (0.5), relation (0.5), semantic (0.5); an absent arm adds no list.
    // MemoryFusion consumes the registry — k_fusion.memory + weights.memory.
    // The content arm carries the same weight as FTS: a body hit is a full-text
    // hit on the page, not a side signal like an entity edge. A page matched by
    // both the opening and a body section sits in two 1.0 lists and outranks a
    // body-only page (about 2.0 vs 1.0) — two independent matches beat one.
    // `content` here is the fusion arm's label, not a text field.
    const lists = [rawHits.map((h) => String(h.rowid))];
    const weights: number[] = [registryWeight("memory", "fts")];
    if (contentLexical.length > 0) { lists.push(contentLexical.map((h) => String(h.rowid))); weights.push(registryWeight("memory", "content")); }
    // Two vector lists that share the label: each keeps its own similarity order
    // (block distance vs page cosine); the provenance drop-arm removes both by label.
    if (contentVector.length > 0) { lists.push(contentVector.map((h) => String(h.rowid))); weights.push(registryWeight("memory", "vector")); }
    if (vecHits.length > 0) { lists.push(vecHits.map((h) => String(h.rowid))); weights.push(registryWeight("memory", "vector")); }
    if (armHits.length > 0) { lists.push(armHits.map((h) => String(h.rowid))); weights.push(registryWeight("memory", "entity")); }
    if (relHits.length > 0) { lists.push(relHits.map((h) => String(h.rowid))); weights.push(registryWeight("memory", "relation")); }
    if (SEMANTIC_ARM_MODE === "serve" && semHitsGated.length > 0) { lists.push(semHitsGated.map((h) => String(h.rowid))); weights.push(registryWeight("memory", "semantic")); }
    // Material candidates from the episode arms were read BEFORE the awaits that
    // fetch vectors and knowledge. A correction committed in that window leaves
    // them holding rows that are now closed, while the knowledge lane already
    // sees the successor — one answer would then carry both versions (#273
    // review). The semantic lane rechecks its own rows; this covers the rest.
    //
    // Read over every candidate id (not just the first `limit`) because the
    // filter now runs DURING the collection below: a stale row must not take a
    // slot and then be dropped, which would return fewer than `limit` hits
    // while a live successor sat further down the fusion order (#273 review).
    // That read also answers the body tie-break and the recall payload.
    const materialIds = Array.from(byId.values()).filter((h) => h.rowid > 0).map((h) => h.rowid);
    const { live: liveMaterials, body: bodyMaterials, facts: materialFacts } = this.materialState(materialIds);
    const fusedIds = lists.length === 1
      ? lists[0]!
      : rrfRankWithPreferred(lists, FUSION_REGISTRY.k_fusion.memory, new Set([...bodyMaterials].map(String)), weights);
    const fusedHits: MemoryHit[] = [];
    // read-side exit: rows written before the write guard (or via seed/test seams)
    // must never surface back to the caller either. Applied while collecting so
    // each dropped row frees its slot instead of shortening the answer.
    for (const id of fusedIds) {
      const h = byId.get(Number(id));
      if (!h) continue;
      if (h.rowid > 0 && !liveMaterials.has(h.rowid)) continue;
      if (containsSecret(h.role + " " + h.content)) continue;
      fusedHits.push(h);
      if (fusedHits.length >= limit) break;
    }
    // arm provenance — a hit recalled ONLY by the vector arm is weak evidence.
    const ftsIds = new Set(rawHits.map((h) => h.rowid));
    const contentIds = new Set(contentLexical.map((h) => h.rowid));
    const entIds = new Set(armHits.map((h) => h.rowid));
    const vecIds = new Set([...vecHits.map((h) => h.rowid), ...contentVector.map((h) => h.rowid)]);
    const relIds = new Set(relHits.map((h) => h.rowid));
    const semIds = new Set(semHitsGated.map((h) => h.rowid));
    // provenance snapshot taken BEFORE the read-side secret filter (the filter can
    // only remove rows; golden fixtures carry no secrets, so on/off deltas are unaffected).
    const armLabels: string[] = ["fts"];
    if (contentLexical.length > 0) armLabels.push("content");
    if (contentVector.length > 0 || vecHits.length > 0) armLabels.push("vector");
    if (armHits.length > 0) armLabels.push("entity");
    if (relHits.length > 0) armLabels.push("relation");
    if (SEMANTIC_ARM_MODE === "serve" && semHitsGated.length > 0) armLabels.push("semantic");
    const provTexts = new Map<number, string>();
    for (const h of byId.values()) provTexts.set(h.rowid, h.role + " " + h.content);
    const provenance: ArmProvenance = { instance: "memory", labels: armLabels, lists: lists.map((l) => [...l]), weights: [...weights], fusedIds: [...fusedIds], scoreKind: SCORE_KIND, texts: provTexts };
    for (const h of fusedHits) { const al: string[] = []; if (ftsIds.has(h.rowid)) al.push("fts"); if (contentIds.has(h.rowid)) al.push("content"); if (entIds.has(h.rowid)) al.push("entity"); if (vecIds.has(h.rowid)) al.push("vector"); if (relIds.has(h.rowid)) al.push("relation"); if (SEMANTIC_ARM_MODE === "serve" && semIds.has(h.rowid)) al.push("semantic"); h.arms = al; }
    // URL / fetch time / body flag / section list, one batch for every hit.
    this.attachPageFacts(fusedHits, materialFacts);
    return { hits: fusedHits, provenance };
  }

  // (Q2=B): multi-query + RRF k=60 fusion. queries[0] must be the raw user query.
  async searchMulti(queries: string[], limit = 20): Promise<MemoryHit[]> {
    // entity arm on the raw user query (queries[0]); ids passed as extra RRF list (weight 0.5 in fts5.ts).
    const armHits = this.entityArmRows(queries[0] ?? "", limit);
    // One embedding for the vector lane, the content arm and the semantic arm.
    const queryVector = await embedText(queries[0] ?? "", "query");
    const chunkModel = queryVector ? await embeddingModelId() : null;
    const vecHits = await this.vectorArmRows(limit, queryVector, chunkModel);
    const contentHits = this.contentArmRows(queries[0] ?? "", limit, queryVector, chunkModel);
    // content + entity + vector arms; weights come from the registry. Labeled
    // arms so searchMemoryMultiQuery can annotate hit.arms provenance.
    const { lexical: contentLexical, vector: contentVector } = splitContentHits(contentHits);
    const arms: { label: string; ids: string[] }[] = [];
    if (contentLexical.length > 0) arms.push({ label: "content", ids: contentLexical.map((h) => String(h.rowid)) });
    if (armHits.length > 0) arms.push({ label: "entity", ids: armHits.map((h) => String(h.rowid)) });
    if (contentVector.length > 0) arms.push({ label: "vector", ids: contentVector.map((h) => String(h.rowid)) });
    if (vecHits.length > 0) arms.push({ label: "vector", ids: vecHits.map((h) => String(h.rowid)) });
    // relation arm on the raw query (weight 0.5 in fts5.ts like the other side arms).
    // the relation arm attaches to queries[0] only — the multi-query lane keeps the
    // conditional-activation contract on the primary query (documented to avoid
    // misreading as all-queries activation).
    const relHitsM = this.relationArmRows(queries[0] ?? "", limit);
    if (relHitsM.length > 0) arms.push({ label: "relation", ids: relHitsM.map((h) => String(h.rowid)) });
    // Phase-2: semantic arm fused into RRF in serve mode (negative ids resolved
    // from semantic_memories in fts5.ts); telemetry still runs in both modes.
    // #277: the same object gate the single-query path applies — both recall
    // lanes must answer for the object the query names, or the multi-query path
    // would still serve another company's row.
    const multiObject = resolveQueryObject(this.liveEntities(), queries[0] ?? "");
    if (multiObject.kind === "ambiguous") this.tel.entity.crossScriptAmbiguousQueries += 1;
    const semHits = multiObject.kind === "ambiguous"
      ? []
      : await this.semanticArmRows(queries[0] ?? "", limit, multiObject.kind === "resolved" ? multiObject.forms : undefined, queryVector);
    if (SEMANTIC_ARM_MODE === "serve" && semHits.length > 0) arms.push({ label: "semantic", ids: semHits.map((h) => String(h.rowid)) });
    let multiFacts: Map<number, PageFact> | undefined;
    const hits = await searchMemoryMultiQuery<MemoryHit>(
      this, queries, limit, arms, (ids) => {
        const state = this.materialState(ids);
        multiFacts = state.facts;
        return state.body;
      },
    );
    // The content arm's matched passage replaces the page-opening snippet
    // BEFORE the secret filter, so the filter sees the text that will be served.
    const contentText = new Map(contentHits.map((h) => [h.rowid, h.content]));
    for (const h of hits) {
      const text = contentText.get(h.rowid);
      if (text !== undefined) h.content = text;
    }
    // read-side exit: same guard as searchMemory.
    const kept = hits.filter((h) => !containsSecret(h.role + " " + h.content));
    // Page facts and the section list travel with every recall hit.
    this.attachPageFacts(kept, multiFacts);
    return kept;
  }

  /**
   * Content-arm hits: blocks are searched, sections are returned, and pages are
   * the unit the memory fusion speaks — one entry per page, at its best section.
   */
  private contentArmRows(query: string, limit: number, queryVector: Float32Array | null, model: string | null): MemoryHit[] {
    if (query.trim().length === 0) return [];
    return searchChunkPages(this.db, query, limit, queryVector, model).map((h) => ({
      rowid: h.pageId,
      sessionId: h.sessionId,
      role: h.title ?? "",
      content: h.matchText ?? h.snippet ?? "",
      contentVia: h.via,
    }));
  }

  /** Live page rows by id: url, write time, body flag. The body text is never read. */
  private pageFacts(ids: number[]): Map<number, PageFact> {
    const facts = new Map<number, PageFact>();
    if (ids.length === 0) return facts;
    const rows = this.db.prepare(
      "SELECT r.id, r.url, r.created_at AS createdAt, " + HAS_PAGE_BODY_EXPR + " AS hasBody FROM retrieval_results r WHERE r.id IN (" +
      ids.map(() => "?").join(", ") + ") AND valid_until IS NULL AND quarantine IS NULL " +
      "AND archived = 0 AND superseded_by IS NULL",
    ).all(...ids) as Array<{ id: number; url: string; createdAt: string; hasBody: number }>;
    for (const row of rows) facts.set(row.id, { url: row.url, createdAt: row.createdAt, hasBody: row.hasBody === 1 });
    return facts;
  }

  private materialState(ids: number[]): {
    live: Set<number>;
    body: Set<number>;
    facts: Map<number, PageFact>;
  } {
    const live = new Set<number>();
    const body = new Set<number>();
    const facts = new Map<number, PageFact>();
    const positives = ids.filter((id) => id > 0);
    if (positives.length === 0) return { live, body, facts };
    for (const [id, fact] of this.pageFacts(positives)) {
      live.add(id);
      if (fact.hasBody) body.add(id);
      facts.set(id, fact);
    }
    return { live, body, facts };
  }

  /**
   * Fill url / fetchedAt / hasContent / sections for retrieval_results hits.
   * The page facts already came from `materialState`; only rows it did not see
   * are read again. The section table belongs to retrieval-chunks.
   */
  private attachPageFacts(hits: MemoryHit[], known?: Map<number, PageFact>): void {
    const byId = new Map<number, MemoryHit>();
    for (const hit of hits) {
      hit.fetchedAt = null;
      hit.hasContent = false;
      hit.sections = [];
      // Only retrieval_results ids are positive. Knowledge rows keep their
      // negative id on every recall path (the multi-query lane re-reads
      // semantic_memories as `-id`), so they keep the empty defaults above.
      if (hit.rowid > 0 && hit.sessionId.length > 0) byId.set(hit.rowid, hit);
    }
    if (byId.size === 0) return;
    const ids = [...byId.keys()];
    const facts = known ?? new Map<number, PageFact>();
    const missing = ids.filter((id) => !facts.has(id));
    if (missing.length > 0) {
      for (const [id, fact] of this.pageFacts(missing)) facts.set(id, fact);
    }
    for (const id of ids) {
      const fact = facts.get(id);
      const hit = byId.get(id)!;
      if (!fact) continue;
      hit.url = fact.url;
      hit.fetchedAt = sqliteTimestampToIso(fact.createdAt);
      hit.hasContent = fact.hasBody;
    }
    for (const [pageId, sections] of sectionsForPages(this.db, ids)) {
      const hit = byId.get(pageId);
      if (hit) hit.sections = sections;
    }
  }

  // vector arm — full-scan JS cosine over live, non-quarantined rows. Absent on CB-open.
  private async vectorArmRows(limit: number, queryVector: Float32Array | null, model: string | null): Promise<MemoryHit[]> {
    this.tel.embedding.armQueries++;
    if (!queryVector || !model) return [];
    // Memory vectors are claimed by model identity: a weights change re-embeds
    // under a new id@revision, so stale vectors never cosine against the new
    // query. The semantic arm below has no model column yet and is not filtered
    // here; see its comment.
    const rows = this.db.prepare(
      "SELECT r.id as rowid, r.session_id as sessionId, r.title as role, r.snippet as content, me.embedding as emb " +
      "FROM memory_embeddings me JOIN retrieval_results r ON r.id = me.memory_id " +
      "WHERE r.valid_until IS NULL AND r.quarantine IS NULL AND r.archived = 0 AND r.superseded_by IS NULL AND me.model = ?"
    ).all(model) as Array<{ rowid: number; sessionId: string; role: string | null; content: string | null; emb: Buffer }>;
    const scored: Array<{ h: MemoryHit; s: number }> = [];
    for (const r of rows) {
      const v = new Float32Array(r.emb.buffer, r.emb.byteOffset, r.emb.byteLength / 4);
      const s = cosineSimilarity(queryVector, v);
      scored.push({ h: { rowid: r.rowid, sessionId: r.sessionId, role: r.role ?? "", content: r.content ?? "", rank: -s } as MemoryHit, s });
    }
    scored.sort((a, b) => b.s - a.s);
    const out = scored.slice(0, limit).map((x) => x.h);
    this.tel.embedding.armHits += out.length;
    return out;
  }

  // semantic arm scoring (served in Phase-2). Full-table JS cosine over live semantic
  // rows, same pattern as vectorArmRows. Synthetic negative rowids (-semantic_memories.id) keep
  // the RRF id-space collision-free vs retrieval_results.
  private async semanticArmRows(query: string, limit: number, objectForms: readonly string[] | undefined, queryVector: Float32Array | null): Promise<MemoryHit[]> {
    this.tel.semantic.queries++;
    // Both lanes read one view of the knowledge table; the vector comes from
    // the caller (computed once per search).

    const keyword = this.keywordRows(query, limit, objectForms);
    let vector: MemoryHit[] = [];
    if (queryVector) {
      // Known gap: semantic_memories has no model column, so vectors written
      // under an older revision still score here after a pin change. Unlike
      // memory_embeddings there is no backfill for them, so filtering on a
      // missing column would silently disable the arm instead of repairing it.
      // The fix needs the column plus a re-embed path; until then this lane
      // mixes identities and the memory-vector lane does not.
      const rows = this.db
        .prepare("SELECT id, content, embedding FROM semantic_memories WHERE valid_until IS NULL AND embedding IS NOT NULL")
        .all() as Array<{ id: number; content: string; embedding: Buffer }>;
      const scored: Array<{ h: MemoryHit; s: number }> = [];
      for (const r of rows) {
        // #277: the same object rule the keyword lane applies, applied before the
        // cut for the same reason. Filtering only the keyword lane left the
        // vector lane free to answer with another object's row — the exact
        // failure this ticket exists to remove, just arriving through the other
        // lane.
        if (objectForms && objectForms.length > 0 && !objectForms.some((f) => formAppearsInText(r.content, f))) continue;
        const v = new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.byteLength / 4);
        const sv = cosineSimilarity(queryVector, v);
        scored.push({ h: { rowid: -r.id, sessionId: "", role: "(semantic)", content: r.content, rank: -sv } as MemoryHit, s: sv });
      }
      scored.sort((a, b) => b.s - a.s);
      vector = scored.slice(0, limit).map((x) => x.h);
    }
    // A concurrent correction (or a test seam) can close a row between the
    // keyword read and the vector read. Drop ids that are no longer live
    // before merging, so one answer never carries both a replaced row and its
    // successor.
    if (keyword.length > 0 || vector.length > 0) {
      const ids = [...keyword, ...vector].map((h) => Math.abs(h.rowid));
      const ph = ids.map(() => "?").join(", ");
      const liveRows = new Set(
        (this.db.prepare("SELECT id FROM semantic_memories WHERE id IN (" + ph + ") AND valid_until IS NULL")
          .all(...ids) as Array<{ id: number }>).map((r) => r.id),
      );
      const live = (h: MemoryHit): boolean => liveRows.has(Math.abs(h.rowid));
      keyword.splice(0, keyword.length, ...keyword.filter(live));
      vector.splice(0, vector.length, ...vector.filter(live));
    }
    const out = rankKnowledge(query, [keyword, vector]).slice(0, limit);
    this.tel.semantic.hits += out.length;
    if (SEMANTIC_ARM_MODE === "serve") this.tel.semantic.served += out.length;
    return out.slice(0, limit);
  }

  private keywordRows(query: string, limit: number, objectForms: readonly string[] | undefined): MemoryHit[] {
    return this.keywordLane ? this.keywordLane(query, limit, objectForms) : this.semanticKeywordRows(query, limit, objectForms);
  }

  // Keyword recall over live knowledge rows (semantic_memories_fts). Independent
  // of the embedding arm on purpose: a correction's kept facts must stay
  // retrievable even when no embedding can be computed for the query or the row.
  //
  // Two fallbacks behind the strict FTS rung, both mirroring the episode lane:
  // - a relaxed OR rung, so a question with extra words ("what is the Acme
  //   support email") still reaches a row that states the plain fact;
  // - a LIKE rung for CJK, because `fts5EscapeQuery` strips non-ASCII (a pure
  //   Chinese query becomes `""`), and the default unicode61 tokenizer glues a
  //   whole Chinese run into one token, so `"客服邮箱"` could never MATCH it.
  //   The LIKE rung is the only path that finds a Chinese fact without vectors.
  semanticKeywordRows(query: string, limit: number, objectForms?: readonly string[]): MemoryHit[] {
    // #277/#283: reject the wrong object before counting accepted rows.
    // SQL LIKE is a coarse pre-filter: '%acme%' also admits AcmeCloud. Each
    // cursor therefore applies formAppearsInText before admitting a row, and
    // keeps reading until enough rows survive or the candidates run out.
    // Where a relevance scan budget applies, only object-eligible rows count.
    // `objectForms` contains normalized canonical names and accepted aliases.
    const objectActive = !!objectForms && objectForms.length > 0;
    const objectWhere = objectActive ? " AND (" + objectForms!.map(() => "s.content LIKE ?").join(" OR ") + ")" : "";
    const objectParams = objectActive ? objectForms!.map((f) => "%" + f + "%") : [];
    const matchesObject = (content: string): boolean =>
      !objectActive || objectForms!.some((f) => formAppearsInText(content, f));
    // `rank` is present only on rows that came with a real score; the LIKE and
    // prefix rungs below have none and leave the key out rather than pass 0.
    const latin: Array<{ id: number; content: string; rank?: number }> = [];
    const cjk: Array<{ id: number; content: string; rank?: number }> = [];
    const otherScript: Array<{ id: number; content: string; rank?: number }> = [];
    // Independent indexed lane for rows matching both query scripts.
    // Each lane deduplicates independently so shared hits retain both signals.
    const crossScript: Array<{ id: number; content: string; rank?: number }> = [];
    const mark = (list: Array<{ id: number; content: string; rank?: number }>) => {
      const seen = new Set<number>();
      return (r: { id: number; content: string; rank?: number }): void => {
        if (seen.has(r.id)) return;
        seen.add(r.id);
        list.push(r);
      };
    };
    const pushLatin = mark(latin);
    const pushCjk = mark(cjk);
    const pushOtherScript = mark(otherScript);

    // 1) Strict FTS rung (latin words). Its rows are already known to match the
    //    whole query, so no extra relevance filter applies.
    const strict = fts5EscapeQuery(query);
    if (strict !== '""') {
      const stmt = this.db.prepare(knowledgeFtsSql(objectWhere));
      // SQL narrows to rows mentioning the object; the JS check applies the
      // exact rule (word boundaries for Latin names), so `LIKE '%acme%'` letting
      // `AcmeCloud` through cannot reach the caller.
      for (const r of stmt.iterate(strict, ...objectParams) as Iterable<{ id: number; content: string; rank: number }>) {
        if (latin.length >= limit) break;
        if (matchesObject(r.content)) pushLatin(r);
      }
      // 2) Relaxed rung (OR over content words) only when the strict rung
      //    under-fills, and only for rows covering a strict majority of those
      //    words — same rule as the episode lane. Without it an OR query for
      //    "acme support email" would drag in anything containing "support".
      if (latin.length < limit) {
        const relaxed = fts5RelaxedQuery(query);
        if (relaxed) {
          const terms = relaxedTerms(query);
          // A single ranked cursor avoids repeatedly reading the same
          // prefix. Keep the existing budget for broad OR queries, but do not
          // spend it on SQL prefix collisions rejected by the object check.
          const BOUND = Math.max(limit * 20, 200);
          let scanned = 0;
          // Exact object checks precede the relevance scan budget.
          for (const r of stmt.iterate(relaxed, ...objectParams) as Iterable<{ id: number; content: string; rank: number }>) {
            if (latin.length >= limit) break;
            if (!matchesObject(r.content)) continue;
            if (++scanned > BOUND) break;
            if (coversMajority(terms, r.content)) pushLatin(r);
          }
        }
      }
    }

    // 3) CJK rung. Runs whenever the query carries Han characters, even if the
    //    ASCII part already filled `limit`: a mixed query like "Acme 客服邮箱"
    //    is only half-served by FTS, and the half it misses is the one that
    //    holds the kept Chinese fact.
    //
    //    Chinese has no spaces, so a question arrives as one long run
    //    ("请问客服邮箱是什么") that never appears verbatim in a row stating
    //    "客服邮箱为 help@example.com". Each run is therefore split into
    //    overlapping slices. SQL applies the slice relevance floor; the cursor
    //    checks exact object eligibility before counting accepted results.
    if (/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/.test(query)) {
      const runs = query
        .split(/[\s\p{P}\p{S}]+/u)
        .filter((t) => /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/.test(t));
      const strong = new Set<string>();
      for (const run of runs) {
        const hanOnly = run.replace(/[^\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/g, "");
        if (hanOnly.length < 2) continue;
        // Slices of 4..6 characters. Three is excluded on purpose: a 3-character
        // piece ("客服") sits in almost every support-related row, so matching
        // it is not evidence for one particular question — with LIMIT applied,
        // those weak rows would take the slot and the strong row would never be
        // seen (#273 round 5).
        //
        // A SHORT run is taken whole instead: "邮箱" or "负责人" is a complete
        // word, and a 4-character floor would leave such a query with no slice
        // at all, making it unreachable without embeddings (#273 review).
        if (hanOnly.length < 4) {
          strong.add(hanOnly);
          continue;
        }
        const maxLen = Math.min(6, hanOnly.length);
        for (let len = maxLen; len >= 4; len--) {
          for (let i = 0; i + len <= hanOnly.length; i++) strong.add(hanOnly.slice(i, i + len));
        }
      }
      // Slice budget. A long question ("请帮我确认一下甲公司客服邮箱", 14 chars)
      // yields ~19 six/five-char slices before the four-char ones, so a plain
      // "keep the first 24" drops the SHORT slice at the tail ("客服邮箱") —
      // exactly the fact word a caller asks about. Keep a few of every length,
      // and spread the picks across the whole run so both the head ("甲公司")
      // and the tail ("邮箱") stay represented (#273 review).
      const SPAN = 24;
      const byLen = new Map<number, string[]>();
      for (const t of strong) {
        const arr = byLen.get(t.length) ?? [];
        arr.push(t);
        byLen.set(t.length, arr);
      }
      const lengths = [...byLen.keys()].sort((a, b) => b - a); // longest first
      const grams: string[] = [];
      // Round-robin over lengths, taking the outermost positions of each length
      // first: index 0, last, 1, last-1, … — that keeps head and tail words.
      const picks = new Map<number, string[]>();
      for (const len of lengths) {
        const all = byLen.get(len)!;
        const ordered: string[] = [];
        for (let i = 0, j = all.length - 1; i <= j; i++, j--) {
          ordered.push(all[i]!);
          if (i !== j) ordered.push(all[j]!);
        }
        picks.set(len, ordered);
      }
      for (let round = 0; grams.length < SPAN; round++) {
        let took = false;
        for (const len of lengths) {
          const arr = picks.get(len)!;
          if (round < arr.length) {
            grams.push(arr[round]!);
            took = true;
            if (grams.length >= SPAN) break;
          }
        }
        if (!took) break;
      }
      // Two rounds, strong facts first. A query like "甲公司 客服邮箱是什么"
      // yields both the object name (甲公司, 3 chars) and the fact word
      // (客服邮箱, 4 chars). OR-ing them together lets any row mentioning the
      // OBJECT fill the LIMIT before the row holding the FACT is reached —
      // "甲公司每周一发布新版。" would win over "客服邮箱为 help@jia.example"
      // (#273 review). So the 4+ character slices run alone first; the short
      // object names only widen the search when that rung under-fills, which is
      // what keeps a bare "邮箱" / "负责人" query working.
      if (grams.length > 0) {
        const runGran = (list: string[]): void => {
          if (list.length === 0 || cjk.length >= limit) return;
          const where = list.map(() => "s.content LIKE ?").join(" OR ");
          // SQL provides the coarse object check; the cursor keeps reading
          // until exact word-boundary checks admit enough rows. Prefix
          // collisions must not exhaust a fixed pre-filter window.
          // Design: full mixed-query coverage wins BEFORE LIMIT (#283).
          // Otherwise the Han lane can take a weaker Chinese row while the
          // Latin lane takes a short English row, cutting the bilingual answer
          // out of BOTH inputs before RRF has a chance to rank it.
          const pairedOrder = strict !== '""'
            ? " ORDER BY (s.id IN (SELECT rowid FROM semantic_memories_fts WHERE semantic_memories_fts MATCH ?)) DESC, s.id"
            : " ORDER BY s.id";
          const pairedParams = strict !== '""' ? [strict] : [];
          const rows = this.db
            .prepare(
              "SELECT s.id as id, s.content as content FROM semantic_memories s WHERE s.valid_until IS NULL" +
              " AND (" + where + ")" + objectWhere + pairedOrder,
            )
            .iterate(...list.map((t) => "%" + t + "%"), ...objectParams, ...pairedParams) as Iterable<{ id: number; content: string }>;
          for (const r of rows) {
            if (cjk.length >= limit) break;
            if (matchesObject(r.content)) pushCjk({ id: r.id, content: r.content });
          }
        };
        const factGrams = grams.filter((t) => t.length >= 4);
        const objectGrams = grams.filter((t) => t.length < 4);
        runGran(factGrams);
        runGran(objectGrams);
      }
    }
    // Keyword fallback for scripts excluded by the ASCII query sanitizer.
    // FTS5's unicode61 tokenizer handles case folding (e.g. почта / Почта)
    // without scanning the whole table. LIKE reads substring candidates until
    // enough object-eligible rows survive or the cursor is exhausted.
    const otherWords = [...new Set(
      (query.match(/[\p{L}\p{N}]+/gu) ?? [])
        .filter((w) => /[^\x00-\x7F]/u.test(w) &&
          !/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u.test(w)),
    )].slice(0, 8);
    if (otherWords.length > 0) {
      const asciiTerms = relaxedTerms(query);
      if (asciiTerms.length > 0) {
        // The intersection itself admits rows that match just ONE ASCII word.
        // Scan bounded indexed candidates BEFORE trimming to 'limit', then use
        // the same strict-majority filter as the relaxed Latin rung. Favor
        // higher ASCII coverage before BM25, so a short two-word distractor
        // cannot displace a row matching the entire mixed-script question.
        const asciiMatch = asciiTerms.map((w) => '"' + w + '"*').join(" OR ");
        const unicodeMatch = otherWords.map((w) => '"' + w + '"*').join(" OR ");
        const scanBound = Math.max(limit * 20, 200);
        const paired = this.db.prepare(knowledgeFtsSql(objectWhere));
        const qualified: Array<{ row: { id: number; content: string; rank: number }; coverage: number }> = [];
        const candidates = paired.iterate(
          "(" + asciiMatch + ") AND (" + unicodeMatch + ")", ...objectParams,
        ) as Iterable<{ id: number; content: string; rank: number }>;
        let objectCandidates = 0;
        for (const row of candidates) {
          if (!matchesObject(row.content)) continue;
          if (++objectCandidates > scanBound) break;
          if (!coversMajority(asciiTerms, row.content)) continue;
          const tokens = row.content.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
          const coverage = asciiTerms.filter((term) => tokens.some((token) => token.startsWith(term))).length;
          qualified.push({ row, coverage });
        }
        qualified.sort((a, b) => b.coverage - a.coverage || a.row.rank - b.row.rank);
        crossScript.push(...qualified.slice(0, limit).map((candidate) => candidate.row));
      }
      // Design: exact object checks count accepted rows, not a fixed window of
      // SQL LIKE candidates (#283). Prefix collisions (AcmeCloud) can exhaust
      // any fixed window, so read one cursor until enough rows survive or EOF.
      const queryFts = otherWords.map((w) => '"' + w + '"*').join(" OR ");
      const indexed = this.db.prepare(knowledgeFtsSql(objectWhere))
        .iterate(queryFts, ...objectParams) as Iterable<{ id: number; content: string; rank: number }>;
      for (const r of indexed) {
        if (otherScript.length >= limit) break;
        if (matchesObject(r.content)) pushOtherScript(r);
      }
      // Keep a substring rung for languages where an indexed word differs
      // from a useful query fragment; avoid the scan if FTS already filled.
      if (otherScript.length < limit) {
        const where = otherWords.map(() => "s.content LIKE ?").join(" OR ");
        const rows = this.db.prepare(
          "SELECT s.id as id, s.content as content FROM semantic_memories s WHERE s.valid_until IS NULL" +
          " AND (" + where + ")" + objectWhere,
        ).iterate(...otherWords.map((w) => "%" + w + "%"), ...objectParams) as Iterable<{ id: number; content: string }>;
        for (const r of rows) {
          if (otherScript.length >= limit) break;
          if (matchesObject(r.content)) pushOtherScript({ id: r.id, content: r.content });
        }
      }
    }
    // Keep each recall lane independent: a row found through both scripts has
    // more evidence than a row matching only one. Raw BM25 and LIKE scores are
    // not comparable across languages; fuse their ranks instead (#283).
    const lanes = [cjk, crossScript, otherScript, latin].map((rows) => rows.map((r) => ({
      rowid: -r.id, sessionId: "", role: "(semantic)", content: r.content,
      ...(r.rank === undefined ? {} : { rank: r.rank }),
    }) as MemoryHit));
    return rankKnowledge(query, lanes).slice(0, limit);
  }

  private liveEntities(): LiveEntityRow[] {
    return loadLiveEntities(this.db);
  }

  private entityArmRows(query: string, limit: number): MemoryHit[] {
    this.tel.entity.queries += 1;
    const known = new Set(this.liveEntities().flatMap((e) => [e.nameNorm, ...e.aliases])); // aliases recognized read-side too
    const candidates = extractEntityCandidates(query, known);
    if (candidates.length === 0) return [];
    this.tel.entity.candidates += 1;
    const norms = candidates.map((c) => normalizeEntityName(c.name));
    const matched = this.liveEntities().filter((e) => norms.some((nm) => e.nameNorm === nm || e.nameNorm.startsWith(nm + "-") || nm.startsWith(e.nameNorm + "-") || e.aliases.includes(nm)));
    if (matched.length === 0) return [];
    this.tel.entity.activations += 1;
    const ids = matched.map((e) => e.id);
    const sql = "SELECT DISTINCT r.id as rowid, r.session_id as sessionId, r.title as role, r.snippet as content FROM retrieval_results r " +
      "JOIN memory_entity me ON me.memory_id = r.id WHERE me.entity_id IN (" + ids.map(() => "?").join(", ") + ") " +
      "AND (r.valid_until IS NULL) AND (r.quarantine IS NULL) AND (r.archived = 0) AND (r.superseded_by IS NULL) ORDER BY r.created_at DESC LIMIT ?";
    const rows = this.db.prepare(sql).all(...ids, limit) as MemoryHit[];
    this.tel.entity.hits += rows.length;
    return rows;
  }

  // fifth arm — query-matched entities plus their 1-hop edge neighbors feed a
  // DISTINCT memory pull through memory_entity (live, non-quarantined rows), capped at 100.
  relationArmRows(query: string, limit = 100): MemoryHit[] {
    this.tel.relation.armQueries += 1;
    const known = new Set(this.liveEntities().flatMap((e) => [e.nameNorm, ...e.aliases]));
    const candidates = extractEntityCandidates(query, known);
    if (candidates.length === 0) return [];
    const norms = candidates.map((c) => normalizeEntityName(c.name));
    const matched = this.liveEntities().filter((e) => norms.some((nm) => e.nameNorm === nm || e.nameNorm.startsWith(nm + "-") || nm.startsWith(e.nameNorm + "-") || e.aliases.includes(nm)));
    if (matched.length === 0) return [];
    const ids = matched.map((e) => e.id);
    const ph = ids.map(() => "?").join(", ");
    const neighbors = this.db
      .prepare(
        "SELECT DISTINCT CASE WHEN e.source_entity_id IN (" + ph + ") THEN e.target_entity_id ELSE e.source_entity_id END as nid" +
        // An edge whose supporting material was superseded describes the past;
        // following it would pull the neighbour's CURRENT materials in and
        // present them as related to a fact that no longer holds (#273 review).
        " FROM edges e WHERE e.valid_until IS NULL AND (e.source_entity_id IN (" + ph + ") OR e.target_entity_id IN (" + ph + "))" +
        " AND NOT EXISTS (SELECT 1 FROM retrieval_results r WHERE r.id = e.episode_memory_id AND r.superseded_by IS NOT NULL)"
      )
      .all(...ids, ...ids, ...ids) as Array<{ nid: number }>;
    const allIds = Array.from(new Set([...ids, ...neighbors.map((n) => n.nid)]));
    const ph2 = allIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        "SELECT DISTINCT r.id as rowid, r.session_id as sessionId, r.title as role, r.snippet as content" +
        " FROM retrieval_results r JOIN memory_entity me ON me.memory_id = r.id" +
        " WHERE me.entity_id IN (" + ph2 + ") AND r.valid_until IS NULL AND (r.quarantine IS NULL) AND r.archived = 0 AND r.superseded_by IS NULL" +
        " ORDER BY r.created_at DESC LIMIT ?"
      )
      .all(...allIds, Math.min(limit, 100)) as MemoryHit[];
    this.tel.relation.armHits += rows.length;
    return rows;
  }
}
