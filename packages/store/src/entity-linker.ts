// The knowledge write path's entity pass: declared keys and rule-extracted
// names become `memory_entity` rows, triples become edges, and cross-script
// names get exactly one of the three answers the evidence supports.
//
// Design: `link` and its private `linkRelations` stay together because they are
// one extraction pass over the same text — running relations without the entity
// links they resolve against would have nothing to join. `crossScript` is a
// separate public method because it must run AFTER the caller's write verdict;
// fusing it in would let the "object undetermined" mark be overwritten by the
// quarantine/supersede decision (and close the last recallable version of a
// fact).
//
// Design: counters are borrowed by reference from the store, never copied; the
// store reports them through its telemetry and a copy would silently stop
// counting. The `EntityResolution` instance is injected because it owns the
// name-to-id ladder and the merge-review queue.

import type Database from "better-sqlite3";
import { extractEntityCandidates, normalizeEntityName, MAX_ENTITY_CANDIDATES as MAX_CANDIDATES, type EntityCandidate } from "./entity.js";
import {
  crossScriptPairsInText,
  findEntityForForm,
  markMemoryUnresolved,
  type AliasJudgeFn,
  type AliasJudgeVerdict,
} from "./entity-alias.js";
import type { EntityResolution, EntityResolutionCounters } from "./entity-resolution.js";
import { extractRelations, dedupeTriples, parseLlmTriples, type ExtractedTriple, type LinkedEntityRef } from "./relation.js";
import type { RelationCounters } from "./relation-store.js";

/** The key-memory fields this pass reads; local so the leaf never imports the facade. */
export interface LinkMemoryInput {
  title: string;
  snippet: string;
  entity?: string;
}

/** The store's entity counters this pass is allowed to bump. */
export interface EntityLinkCounters extends EntityResolutionCounters {
  truncated: number;
  crossScriptJudged: number;
  crossScriptJudgeFailures: number;
  unresolvedMarked: number;
}

export class EntityLinker {
  constructor(
    private readonly db: Database.Database,
    private readonly entityResolution: EntityResolution,
    private readonly entityTel: EntityLinkCounters,
    private readonly relationTel: RelationCounters,
    private readonly entityLlmFallback?: (text: string) => Promise<EntityCandidate[] | null>,
    private readonly entityAliasJudge?: AliasJudgeFn,
    private readonly relationLlmFallback?: (text: string) => Promise<string | null>,
  ) {}

  // Write-path linking: declared entity key (non-URL) + rule extraction; LLM backfill only on empty rules (fail-open).
  async link(memoryId: number, km: LinkMemoryInput): Promise<void> {
    const text = (km.title ?? "") + " " + (km.snippet ?? "");
    // known set includes aliases — alias pass-through on the write path (Neo4j Keep Aliases).
    const known = new Set(this.entityResolution.liveEntities().flatMap((e) => [e.nameNorm, ...e.aliases]));
    const candidates: EntityCandidate[] = [];
    if (km.entity && !km.entity.includes("://")) candidates.push({ name: km.entity, type: "declared" });
    for (const c of extractEntityCandidates(text, known, MAX_CANDIDATES * 2)) candidates.push(c); // 2x cap — overflow tail feeds the review list
    if (candidates.length === 0 && this.entityLlmFallback) {
      // LLM backfill (fail-open) — offline/no-key keeps rule output (here: empty).
      try { const extra = await this.entityLlmFallback(text); if (extra) candidates.push(...extra); } catch {}
    }
    // relation extraction piggybacks this pass; preKnown marks entities that
    // existed before this write (co-occurrence related_to edges only fire between two preKnown refs).
    const linkedRefs: LinkedEntityRef[] = [];
    for (const c of candidates.slice(0, MAX_CANDIDATES + 1)) { // 1 declared + MAX_CANDIDATES rule/LLM
      const entityId = this.entityResolution.resolveEntity(c.name, c.type);
      this.db.prepare("INSERT OR IGNORE INTO memory_entity (memory_id, entity_id) VALUES (?, ?)").run(memoryId, entityId);
      const refNorm = normalizeEntityName(c.name);
      linkedRefs.push({ id: entityId, name: c.name, nameNorm: refNorm, entityType: c.type, preKnown: known.has(refNorm) });
    }
    try { await this.linkRelations(memoryId, km, linkedRefs); } catch {} // fail-open, same discipline as link
    // #277: the cross-script pass is NOT called here. It writes the
    // "object undetermined" mark, and adjudicateMemory still has to decide this
    // write's quarantine/supersede verdict — a mark written now would be
    // overwritten, or would close the old version of a row nobody can recall.
    // Both write paths call it after their verdict instead.
    // extraction overflow (capped out) enters the candidate review list — never silent loss.
    const overflow = candidates.slice(MAX_CANDIDATES + 1);
    this.entityTel.truncated += overflow.length;
    for (const c of overflow) this.entityResolution.logOverflowCandidate(c);
  }

  // #277: relate the names in one material that the trigram tiers cannot.
  //
  // Two sources of evidence, in the order the ticket fixes:
  //   1. the material states it (`Acme（甲公司）`) — applied at once;
  //   2. the model proposes it — queued for review, NOT applied.
  //
  // A material whose names cannot be tied to any single object is recorded as
  // "object undetermined" instead of being linked to a guess: leaving a fact out
  // is recoverable, attaching it to the wrong company is not.
  async crossScript(memoryId: number, text: string): Promise<void> {
    const live = this.entityResolution.liveEntities();
    if (live.length === 0) return;
    const { stated, candidates } = crossScriptPairsInText(text, live);

    // 1) stated pairs: the material itself says these two names are one object.
    //
    // A pair that needs a merge is NOT settled — the two names belong to
    // different live objects, so this material's object is still undetermined.
    // Collect those and feed them into step 3; counting them only in telemetry
    // would leave the material in default recall while its stated pair says the
    // object cannot be resolved yet.
    const unresolvedStated: Array<{ left: string; right: string }> = [];
    for (const pair of stated) {
      const chosen = this.entityResolution.applyStatedPair(pair, memoryId);
      // Store the name the call actually chose, not the full match: a ladder
      // suffix is what the entity table matched, and re-checking with the full
      // match would fail to see it as settled.
      if (chosen) unresolvedStated.push({ left: chosen, right: pair.han });
    }

    // 2) model proposals, only when something is actually unresolved.
    if (candidates.length > 0 && this.entityAliasJudge) {
      this.entityTel.crossScriptJudged += candidates.length;
      let verdicts: AliasJudgeVerdict[] = [];
      try {
        verdicts = await this.entityAliasJudge(candidates);
      } catch {
        // Fail-open on the PROPOSAL, not on the outcome: an unreachable model
        // must not block the write, and it must not turn "I could not ask" into
        // "this material is fine either way". Passing no verdicts leaves every
        // pair unestablished, so step 3 below treats them exactly like a null
        // answer — otherwise the same material would be excluded when the model
        // says "cannot tell" and stay in recall when the model is offline.
        this.entityTel.crossScriptJudgeFailures += 1;
        verdicts = [];
      }
      for (let i = 0; i < candidates.length; i++) {
        const pair = candidates[i]!;
        const verdict = verdicts[i];
        // `same` must be an explicit true. A missing answer, a null answer or a
        // thrown call all mean "not established" — never a silent yes.
        if (verdict?.same !== true) continue;
        this.entityResolution.queueModelAlias(pair, verdict);
      }
    }

    // 3) an object that stays undetermined after all of the above is marked, not
    //    guessed. Decided PER PAIR, not per material: a text that states one
    //    mapping (`Acme（甲公司）`) and also mentions an unresolved second name
    //    (`Globex/乙公司`) must still be marked for the second one — skipping the
    //    whole material because one pair was stated is how an unresolved object
    //    slips back into recall.
    //
    //    The entity table is re-read here: the judge is an await, and a
    //    declaration landing meanwhile may already have settled one of these
    //    pairs. Judging them against the snapshot taken before the call would
    //    mark a material unresolved that is no longer ambiguous.
    //
    //    No `linked.length > 0` gate: a material that names an object but got no
    //    entity link is exactly the case where nothing says which object it
    //    belongs to — requiring a link would exempt the worst case of all.
    if (candidates.length > 0 || unresolvedStated.length > 0) {
      const fresh = this.entityResolution.liveEntities();
      const stillInCandidates = candidates.filter((p) => {
        const left = findEntityForForm(fresh, normalizeEntityName(p.left));
        const right = findEntityForForm(fresh, normalizeEntityName(p.right));
        return !(left && right && left.id === right.id);
      });
      // A stated pair that needed a merge is unresolved by definition: the two
      // names still belong to different objects, so nothing says which one this
      // material is about. Re-check against the fresh table so a declaration that
      // landed during the judge call counts.
      const stillStated = unresolvedStated.filter((p) => {
        const left = findEntityForForm(fresh, normalizeEntityName(p.left));
        const right = findEntityForForm(fresh, normalizeEntityName(p.right));
        return !(left && right && left.id === right.id);
      });
      const still = [...stillStated, ...stillInCandidates];
      if (still.length > 0) {
        markMemoryUnresolved(
          this.db,
          memoryId,
          "cross-script object not established: " + still.slice(0, 3).map((p) => p.left + " / " + p.right).join("; "),
        );
        this.entityTel.unresolvedMarked += 1;
      }
    }
  }

  // Write-path extraction: rules first; LLM seam only when rules found nothing (fail-open).
  private async linkRelations(memoryId: number, km: LinkMemoryInput, linked: LinkedEntityRef[]): Promise<void> {
    if (linked.length === 0) return;
    // ". " keeper: the rule pass splits on sentence boundaries, so title and snippet must join
    // with a period — a bare space merge lets a clause span backtrack across both fields.
    const text = (km.title ?? "") + ". " + (km.snippet ?? "");
    let triples = extractRelations(text, linked);
    this.relationTel.ruleHits += triples.filter((t) => t.sourceKind !== "llm").length;
    if (triples.length === 0 && this.relationLlmFallback) {
      this.relationTel.llmActivations += 1;
      try {
        const raw = await this.relationLlmFallback(text);
        const parsed = raw ? parseLlmTriples(raw) : null;
        if (parsed && parsed.length > 0) triples = dedupeTriples(parsed);
        else this.relationTel.llmFailures += 1;
      } catch {
        this.relationTel.llmFailures += 1;
      }
    }
    // contract: live-path inserts are single-statement autocommit ops (no explicit
    // tx here) — safe under WAL single-writer + busy_timeout. Backfill paths wrap their own tx.
    for (const t of triples) this.entityResolution.insertEdge(memoryId, t, linked);
  }
}
