// Entity resolution: how one surface name becomes an entity id, how aliases
// get queued, and how a stated triple becomes an edge. This module borrows the
// store's shared Database handle and opens no connection of its own.

import type Database from "better-sqlite3";
import {
  normalizeEntityName,
  trigramSimilarity,
  ENTITY_ALIAS_THRESHOLD,
  ENTITY_REVIEW_THRESHOLD,
  type EntityCandidate,
  type EntityType,
} from "./entity.js";
import {
  applyStatedPairAsAlias,
  findEntityForForm,
  loadLiveEntities,
  queueProposedAlias,
  type AliasJudgeVerdict,
  type AliasPairRequest,
  type LiveEntityRow,
} from "./entity-alias.js";
import {
  patternAllows,
  RELATION_RULES_VERSION,
  type ExtractedTriple,
  type LinkedEntityRef,
} from "./relation.js";

// The counters live on the store and are reported through its telemetry
// methods; the write path here only bumps them.
export interface EntityResolutionCounters {
  crossScriptDeclared: number;
  crossScriptNeedsMerge: number;
  crossScriptProposed: number;
}

export interface RelationEdgeCounters {
  schemaRejected: number;
  dedupSkipped: number;
  relatedToWriteOnce: number;
  supersededSupportClosed: number;
  triplesWritten: number;
}

export class EntityResolution {
  constructor(
    private readonly db: Database.Database,
    private readonly entityCounters: EntityResolutionCounters,
    private readonly relationCounters: RelationEdgeCounters,
  ) {}

  liveEntities(): LiveEntityRow[] {
    return loadLiveEntities(this.db);
  }

  // A pair the material wrote down (`Acme（甲公司）`). Both sides end up as ONE
  // entity: the one this material is already linked to when there is such a row,
  // so a record's object does not hop; otherwise the Latin side wins.
  //
  // When the two names already belong to different live entities this writes
  // nothing and counts it as "needs merge": appending an alias there would leave
  // both objects live and make every later query about them ambiguous.
  applyStatedPair(pair: { latin: string; han: string; latinSuffixes?: string[] }, memoryId: number): string | null {
    const live = this.liveEntities();
    const linkedIds = new Set(
      (this.db.prepare("SELECT entity_id FROM memory_entity WHERE memory_id = ?").all(memoryId) as Array<{ entity_id: number }>)
        .map((r) => r.entity_id),
    );
    const preferred = [pair.latin, ...(pair.latinSuffixes ?? []), pair.han]
      .map((n) => findEntityForForm(live, normalizeEntityName(n)))
      .find((e) => e !== undefined && linkedIds.has(e.id))?.id;
    const res = applyStatedPairAsAlias(this.db, live, pair, "declared-parentheses", { memoryId }, preferred);
    if (res.applied) this.entityCounters.crossScriptDeclared += 1;
    else if (res.needsMerge) this.entityCounters.crossScriptNeedsMerge += 1;
    // The chosen Latin name when the pair is stated but NOT settled, so the
    // caller can record exactly that name as undetermined. Null means settled.
    return res.needsMerge ? res.needsMerge.latinName : null;
  }

  // A model said these two names are one object. Record it for review; do NOT
  // touch `entities.aliases` — a human has to confirm first.
  queueModelAlias(pair: AliasPairRequest, verdict: AliasJudgeVerdict): void {
    if (queueProposedAlias(this.db, this.liveEntities(), pair, verdict)) {
      this.entityCounters.crossScriptProposed += 1;
    }
  }

  // Closest live entity allowed through the caller's type gate. The highest
  // similarity wins; a tie keeps the earlier row, so the caller's ordering
  // decides.
  private bestMatch(
    live: readonly LiveEntityRow[],
    norm: string,
    allow: (e: LiveEntityRow) => boolean,
  ): { id: number; sim: number } | null {
    let best: { id: number; sim: number } | null = null;
    for (const e of live) {
      if (!allow(e)) continue;
      const sims = [e.nameNorm, ...e.aliases].map((v) => trigramSimilarity(norm, v));
      const sim = Math.max(...sims);
      if (!best || sim > best.sim) best = { id: e.id, sim };
    }
    return best;
  }

  // Overflow candidates only enter the review list when they pass the review
  // threshold against a live entity; sub-threshold noise is dropped by the cap.
  logOverflowCandidate(c: EntityCandidate): void {
    const norm = normalizeEntityName(c.name);
    const best = this.bestMatch(this.liveEntities(), norm,
      (e) => e.type === c.type || c.type === "declared" || e.type === "declared");
    if (best && best.sim >= ENTITY_REVIEW_THRESHOLD) {
      this.logEntityCandidate(c.name, best.id, { sim: best.sim, tier: "truncated" });
    }
  }

  // three-tier match (exact -> trigram) with two thresholds and a type gate.
  // Fuzzy tiers stay within one type: merging across types turns two different
  // objects into one. The exact tier also reuses a declared row (declared is
  // authoritative).
  resolveEntity(name: string, type: EntityType): number {
    const norm = normalizeEntityName(name);
    const live = this.liveEntities();
    const normHit = live.find((e) => e.nameNorm === norm || e.aliases.includes(norm));
    if (normHit && (normHit.type === type || type === "declared" || normHit.type === "declared")) return normHit.id;
    const best = this.bestMatch(live, norm, (e) => e.type === type);
    if (best && best.sim >= ENTITY_ALIAS_THRESHOLD) {
      const { id: bestId, sim: bestSim } = best;
      // unmerge wrote kind="override" records for the split pair, so an
      // automatic alias-merge of that pair stays blocked until a human merges
      // the two objects by hand.
      const blocked = this.db
        .prepare("SELECT id FROM entity_merge_log WHERE kind = 'override' AND source_name = ? AND target_entity_id = ? LIMIT 1")
        .get(norm, bestId) as { id: number } | undefined;
      if (!blocked) {
        // high-confidence variant: append as alias, reversible via entity_merge_log kind="alias".
        const row = live.find((e) => e.id === bestId);
        if (row && !row.aliases.includes(norm)) {
          const next = JSON.stringify([...row.aliases, norm]);
          this.db.prepare("UPDATE entities SET aliases = ? WHERE id = ?").run(next, row.id);
          this.db.prepare("INSERT INTO entity_merge_log (kind, source_name, target_entity_id, detail) VALUES (?, ?, ?, ?)")
          .run("alias", name, row.id, JSON.stringify({ sim: bestSim, tier: "alias" }));
        }
        return bestId;
      }
      // override-blocked: fall through and keep the pair separate (flag-don't-silently-merge).
    }
    // new entity row (unique-index race tolerated: on conflict re-read)
    let newId: number;
    try {
      const info = this.db.prepare("INSERT INTO entities (name, name_norm, entity_type) VALUES (?, ?, ?)").run(name, norm, type);
      newId = Number(info.lastInsertRowid);
    } catch (e) {
      const again = this.db.prepare("SELECT id FROM entities WHERE name_norm = ? AND entity_type = ? AND valid_until IS NULL").get(norm, type) as { id: number } | undefined;
      if (!again) throw new Error("entity insert race for " + norm, { cause: e });
      newId = again.id;
    }
    if (best && best.sim >= ENTITY_REVIEW_THRESHOLD) {
      // Review band: keep the rows separate, but log a merge candidate for a
      // human to look at (deduplicated on repeated hits).
      this.logEntityCandidate(name, best.id, { sim: best.sim, tier: "review", newEntityId: newId });
    }
    return newId;
  }

  // Triple to edge row. Pattern check against edge_patterns; same-episode re-write is a dedup
  // skip; a live row for the same triple from another episode is superseded (close old, insert new).
  insertEdge(memoryId: number, t: ExtractedTriple, linked: LinkedEntityRef[]): void {
    const s = this.resolveTripleEnd(t.subject, linked);
    const o = this.resolveTripleEnd(t.object, linked);
    if (!s || !o || s.id === o.id) return;
    if (!patternAllows(s.entityType, t.relation, o.entityType)) { this.relationCounters.schemaRejected += 1; return; }
    const dup = this.db
      .prepare("SELECT id FROM edges WHERE episode_memory_id = ? AND source_entity_id = ? AND relation = ? AND target_entity_id = ? AND valid_until IS NULL")
      .get(memoryId, s.id, t.relation, o.id) as { id: number } | undefined;
    if (dup) { this.relationCounters.dedupSkipped += 1; return; }
    const live = this.db
      .prepare("SELECT id, episode_memory_id FROM edges WHERE source_entity_id = ? AND relation = ? AND target_entity_id = ? AND valid_until IS NULL")
      .get(s.id, t.relation, o.id) as { id: number; episode_memory_id: number | null } | undefined;
    // An edge whose supporting material was superseded already describes the
    // past and is hidden from the relation arm. Counting it as a live
    // `related_to` duplicate here would block the current material from
    // re-establishing the same relation, so the relation would stay unusable
    // forever. Close the dead edge first, then let this write proceed — the
    // unique index is on live rows, so the old row has to go before the insert.
    if (live) {
      const supportDead = live.episode_memory_id !== null && this.db
        .prepare("SELECT 1 AS dead FROM retrieval_results WHERE id = ? AND superseded_by IS NOT NULL")
        .get(live.episode_memory_id) as { dead: number } | undefined;
      if (supportDead) {
        this.db.prepare("UPDATE edges SET valid_until = datetime('now') WHERE id = ?").run(live.id);
        this.relationCounters.supersededSupportClosed += 1;
      } else {
        if (t.relation === "related_to") { this.relationCounters.relatedToWriteOnce += 1; return; } // write-once = first co-occurrence materializes the edge; repeat-episode attempts skip (noise control), counted separately from dedup
        this.db.prepare("UPDATE edges SET valid_until = datetime('now') WHERE id = ?").run(live.id);
      }
    }
    this.db
      .prepare("INSERT INTO edges (source_entity_id, target_entity_id, relation, description, confidence, episode_memory_id, rules_version) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(s.id, o.id, t.relation, null, t.confidence, memoryId, RELATION_RULES_VERSION);
    this.relationCounters.triplesWritten += 1;
  }

  // Candidate write, deduplicated: a re-hit of the same unresolved
  // (source, target) pair increments hit_count instead of adding a second row.
  private logEntityCandidate(sourceName: string, targetId: number, detail: Record<string, unknown>): void {
    const existing = this.db
      .prepare("SELECT id FROM entity_merge_log WHERE kind = 'candidate' AND source_name = ? AND target_entity_id = ? AND resolved IS NULL AND undone = 0")
      .get(sourceName, targetId) as { id: number } | undefined;
    if (existing) {
      this.db.prepare("UPDATE entity_merge_log SET hit_count = hit_count + 1 WHERE id = ?").run(existing.id);
      return;
    }
    this.db.prepare("INSERT INTO entity_merge_log (kind, source_name, target_entity_id, detail) VALUES (?, ?, ?, ?)")
      .run("candidate", sourceName, targetId, JSON.stringify(detail));
  }

  // A rule-side span can cover a clause ("CraneLib for batch scheduling"), not
  // just an entity name. Resolve by prefix containment against any of the
  // entity's surface forms (name + aliases).
  private resolveTripleEnd(surface: string, linked: LinkedEntityRef[]): LinkedEntityRef | undefined {
    const norm = normalizeEntityName(surface);
    if (!norm) return undefined;
    const cands = linked.filter((e) => {
      const forms = [e.nameNorm, ...this.aliasNorms(e.id)];
      return forms.some((f) => norm === f || norm.startsWith(f + " "));
    });
    if (cands.length === 0) return undefined;
    // Longest surface form wins, so "acme cloud" beats "acme".
    cands.sort((a, b) => b.nameNorm.length - a.nameNorm.length);
    return cands[0];
  }

  private aliasNorms(entityId: number): string[] {
    const row = this.db.prepare("SELECT aliases FROM entities WHERE id = ?").get(entityId) as { aliases: string } | undefined;
    if (!row) return [];
    try { return JSON.parse(row.aliases || "[]") as string[]; } catch { return []; }
  }
}
