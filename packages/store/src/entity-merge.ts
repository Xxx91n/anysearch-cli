// Destructive entity merge and its review channel: combine, bounded unmerge,
// alias undo, the candidate queue, and the report-only merge metrics.
//
// Design: these belong together because they share one protocol — the merge
// log. `combine` writes the snapshot that `unmerge` reads back, both stamp
// `undo`/`override` rows against re-merging, and `resolveEntityReview` turns a
// queued candidate into the same combine call. Splitting them would duplicate
// the snapshot shape and the override guard in two files.
//
// Design: `combineEntities` and `unmergeEntity` each run in one better-sqlite3
// transaction (the merge snapshot is written in the same transaction as the
// redirect), and no FTS-triggered table is touched inside it. The alias undo
// and the review decisions stay plain autocommit statements, like the write
// paths they mirror; the telemetry getter is report-only and never gated.

import type Database from "better-sqlite3";
import { normalizeEntityName } from "./entity.js";
import {
  ALIAS_KIND_CROSS_SCRIPT,
  ALIAS_KIND_DECLARED,
  appendAlias,
  loadLiveEntities,
  undoAliasRow,
} from "./entity-alias.js";

// one unresolved candidate row in the entity review list.
export interface EntityReviewRow {
  id: number;
  // #277: 'candidate' is the same-type fuzzy pair; 'cross_script' is a
  // model-proposed mapping between a Chinese and a Latin name. The two need
  // different wording in the review UI, so the kind travels.
  kind: "candidate" | "cross_script";
  sourceName: string;
  targetEntityId: number;
  targetName: string | null;
  hitCount: number;
  suggested: boolean; // hitCount >= 2 (escalation threshold; value subject to E4 calibration)
  detail: string | null;
  createdAt: string;
}

// six report-only merge metrics — five counters derived from entity_merge_log
// plus one run-scoped truncation counter; review_pending is a gauge (queue depth).
export interface EntityMergeTelemetry {
  auto_merged: number;
  unmerged: number;
  review_pending: number;
  confirmed: number;
  rejected: number;
  candidates_truncated: number;
}

export class EntityMerge {
  constructor(
    private readonly db: Database.Database,
    // The store's run-scoped counter object; only the truncation gauge is read.
    private readonly entityTel: { truncated: number },
  ) {}

  // reversible merge undo — only alias-appends are undoable (candidate band never mutated anything).
  public undoEntityMerge(logId: number): boolean {
    const log = this.db.prepare("SELECT id, kind, source_name, target_entity_id, undone FROM entity_merge_log WHERE id = ?").get(logId) as { id: number; kind: string; source_name: string; target_entity_id: number; undone: number } | undefined;
    if (!log || log.undone !== 0) return false;
    // #277: the cross-script kinds undo the same way an alias append does —
    // take the alias back out of the entity. Decline, don't silently ignore, an
    // unknown kind: the caller gets false and knows nothing happened.
    if (log.kind !== "alias" && log.kind !== ALIAS_KIND_DECLARED && log.kind !== ALIAS_KIND_CROSS_SCRIPT) return false;
    if (undoAliasRow(this.db, logId)) return true;
    // A declared alias logged before its alias landed (a duplicate pair) has
    // nothing to remove; marking it undone is still the honest state.
    this.db.prepare("UPDATE entity_merge_log SET undone = 1 WHERE id = ?").run(logId);
    return true;
  }

  // destructive redirect merge. Single better-sqlite3 transaction (deferred);
  // snapshot is written in the SAME transaction as the redirect (acceptance requires it).
  // No RETURNING and no FTS-triggered tables touched inside the transaction (better-sqlite3 #654).
  public async combineEntities(fromId: number, toId: number): Promise<{ ok: boolean; logId?: number; error?: string }> {
    const now = (this.db.prepare("SELECT datetime('now') as t").get() as { t: string }).t;
    const tx = this.db.transaction((from: number, toIdArg: number): { ok: boolean; logId?: number; error?: string } => {
      if (from === toIdArg) return { ok: false, error: "same entity id" };
      const a = this.db.prepare("SELECT id, name, name_norm, entity_type, aliases, valid_until FROM entities WHERE id = ?").get(from) as
        { id: number; name: string; name_norm: string; entity_type: string; aliases: string; valid_until: string | null } | undefined;
      const b = this.db.prepare("SELECT id, name, name_norm, entity_type, aliases, valid_until FROM entities WHERE id = ?").get(toIdArg) as
        { id: number; name: string; name_norm: string; entity_type: string; aliases: string; valid_until: string | null } | undefined;
      if (!a || !b) return { ok: false, error: "entity not found" };
      if (a.valid_until || b.valid_until) return { ok: false, error: "one side is already closed (tombstoned)" };
      if (a.entity_type !== b.entity_type && a.entity_type !== "declared" && b.entity_type !== "declared")
        return { ok: false, error: "type gate: cross-type merge rejected " };
      const fromAliases = JSON.parse(a.aliases || "[]") as string[];
      const toAliasesBefore = JSON.parse(b.aliases || "[]") as string[];
      const redirected = (this.db.prepare("SELECT memory_id FROM memory_entity WHERE entity_id = ?").all(from) as Array<{ memory_id: number }>)
        .map((r) => r.memory_id);
      // Redirect, tolerating (memory_id, toId) pairs that already exist (UNIQUE(memory_id, entity_id)).
      // memories linked to BOTH entities pre-merge are recorded in bothLinked —
      // unmerge must restore the from-link WITHOUT dropping the target link.
      const bothLinked: number[] = [];
      for (const mid of redirected) {
        const dup = this.db.prepare("SELECT 1 as x FROM memory_entity WHERE memory_id = ? AND entity_id = ?").get(mid, toIdArg) as { x: number } | undefined;
        if (dup) {
          bothLinked.push(mid);
          this.db.prepare("DELETE FROM memory_entity WHERE memory_id = ? AND entity_id = ?").run(mid, from);
        } else this.db.prepare("UPDATE memory_entity SET entity_id = ? WHERE memory_id = ? AND entity_id = ?").run(toIdArg, mid, from);
      }
      // Keep Aliases (Neo4j): the merged-away name_norm becomes an alias of the survivor.
      const union = Array.from(new Set([...toAliasesBefore, ...fromAliases, a.name_norm]));
      this.db.prepare("UPDATE entities SET aliases = ? WHERE id = ?").run(JSON.stringify(union), toIdArg);
      this.db.prepare("UPDATE entities SET valid_until = ? WHERE id = ?").run(now, from);
      // edges move with the merge. Self-loops and live-triple conflicts are
      // closed, not redirected; pre-merge endpoints land in the snapshot for bounded unmerge.
      const edgeRows = this.db
        .prepare("SELECT id, source_entity_id, target_entity_id, relation FROM edges WHERE valid_until IS NULL AND (source_entity_id = ? OR target_entity_id = ?)")
        .all(from, from) as Array<{ id: number; source_entity_id: number; target_entity_id: number; relation: string }>;
      const redirectedEdges: Array<{ id: number; sourceWas: number; targetWas: number }> = [];
      const closedDupEdgeIds: number[] = [];
      for (const e of edgeRows) {
        const ns = e.source_entity_id === from ? toIdArg : e.source_entity_id;
        const nt = e.target_entity_id === from ? toIdArg : e.target_entity_id;
        if (ns === nt) { closedDupEdgeIds.push(e.id); continue; }
        const conflict = this.db
          .prepare("SELECT id FROM edges WHERE source_entity_id = ? AND relation = ? AND target_entity_id = ? AND valid_until IS NULL AND id != ?")
          .get(ns, e.relation, nt, e.id) as { id: number } | undefined;
        if (conflict) { closedDupEdgeIds.push(e.id); continue; }
        this.db.prepare("UPDATE edges SET source_entity_id = ?, target_entity_id = ? WHERE id = ?").run(ns, nt, e.id);
        redirectedEdges.push({ id: e.id, sourceWas: e.source_entity_id, targetWas: e.target_entity_id });
      }
      for (const edgeId of closedDupEdgeIds) this.db.prepare("UPDATE edges SET valid_until = ? WHERE id = ?").run(now, edgeId);
      const detail = JSON.stringify({
        fromEntityId: from, fromName: a.name, fromNorm: a.name_norm, fromAliases,
        toAliasesBefore, redirectedMemoryIds: redirected, bothLinkedIds: bothLinked, mergedAt: now,
        redirectedEdges, closedDupEdgeIds,
      });
      const info = this.db.prepare("INSERT INTO entity_merge_log (kind, source_name, target_entity_id, detail) VALUES (?, ?, ?, ?)")
        .run("merge", a.name_norm, toIdArg, detail);
      return { ok: true, logId: Number(info.lastInsertRowid) };
    });
    try {
      return tx(fromId, toId);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  // bounded unmerge — snapshot-driven redirect-back + revive + alias restore + override.
  // Compensation semantics: writes that landed on the target AFTER the merge stay on it.
  public async unmergeEntity(logId: number): Promise<{ ok: boolean; error?: string }> {
    const tx = this.db.transaction((id: number): { ok: boolean; error?: string } => {
      const logRow = this.db.prepare("SELECT id, kind, source_name, target_entity_id, detail, undone FROM entity_merge_log WHERE id = ?").get(id) as
        { id: number; kind: string; source_name: string; target_entity_id: number; detail: string | null; undone: number } | undefined;
      if (!logRow || logRow.kind !== "merge" || logRow.undone !== 0) return { ok: false, error: "merge log not found (or already undone)" };
      const snap = JSON.parse(logRow.detail ?? "{}") as {
        fromEntityId?: number; fromNorm?: string; fromAliases?: string[]; toAliasesBefore?: string[]; redirectedMemoryIds?: number[]; bothLinkedIds?: number[];
        redirectedEdges?: Array<{ id: number; sourceWas: number; targetWas: number }>; closedDupEdgeIds?: number[];
      };
      if (typeof snap.fromEntityId !== "number" || !snap.fromNorm || !snap.fromAliases || !snap.toAliasesBefore || !snap.redirectedMemoryIds)
        return { ok: false, error: "snapshot incomplete — refusing unmerge (D2: snapshot is the only basis)" };
      // Bounded: only memory rows from the snapshot are redirected back; post-merge rows stay.
      const bothSet = new Set(snap.bothLinkedIds ?? []);
      for (const mid of snap.redirectedMemoryIds) {
        const curTarget = this.db.prepare("SELECT 1 as x FROM memory_entity WHERE memory_id = ? AND entity_id = ?").get(mid, logRow.target_entity_id) as { x: number } | undefined;
        if (bothSet.has(mid)) {
          // pre-merge this memory was linked to BOTH entities. Merge deleted the
          // from-row and kept the target-row. Undo restores the from-link and keeps the target link.
          const mem = this.db.prepare("SELECT id FROM retrieval_results WHERE id = ?").get(mid) as { id: number } | undefined;
          if (mem) this.db.prepare("INSERT OR IGNORE INTO memory_entity (memory_id, entity_id) VALUES (?, ?)").run(mid, snap.fromEntityId);
          continue;
        }
        if (curTarget) {
          this.db.prepare("UPDATE memory_entity SET entity_id = ? WHERE memory_id = ? AND entity_id = ?").run(snap.fromEntityId, mid, logRow.target_entity_id);
        } else if (!curTarget) {
          // Row vanished (dedup'd away at merge time, or memory deleted) — restore if memory still exists.
          const mem = this.db.prepare("SELECT id FROM retrieval_results WHERE id = ?").get(mid) as { id: number } | undefined;
          if (mem) this.db.prepare("INSERT OR IGNORE INTO memory_entity (memory_id, entity_id) VALUES (?, ?)").run(mid, snap.fromEntityId);
        }
      }
      // bounded edge restore — redirected edges return to the snapshot endpoints;
      // closed duplicates revive only when no live row covers the same triple (conflict guard).
      for (const e of snap.redirectedEdges ?? []) {
        this.db.prepare("UPDATE edges SET source_entity_id = ?, target_entity_id = ? WHERE id = ?").run(e.sourceWas, e.targetWas, e.id);
      }
      for (const edgeId of snap.closedDupEdgeIds ?? []) {
        const row = this.db.prepare("SELECT source_entity_id, relation, target_entity_id, valid_until FROM edges WHERE id = ?").get(edgeId) as
          { source_entity_id: number; relation: string; target_entity_id: number; valid_until: string | null } | undefined;
        if (!row || row.valid_until === null) continue;
        const live = this.db
          .prepare("SELECT id FROM edges WHERE source_entity_id = ? AND relation = ? AND target_entity_id = ? AND valid_until IS NULL")
          .get(row.source_entity_id, row.relation, row.target_entity_id) as { id: number } | undefined;
        if (!live) this.db.prepare("UPDATE edges SET valid_until = NULL WHERE id = ?").run(edgeId);
      }
      // Revive + restore aliases by whole-value overwrite (overlap-safe: no set subtraction).
      this.db.prepare("UPDATE entities SET valid_until = NULL, aliases = ? WHERE id = ? AND valid_until IS NOT NULL").run(JSON.stringify(snap.fromAliases), snap.fromEntityId);
      const target = this.db.prepare("SELECT valid_until, name_norm FROM entities WHERE id = ?").get(logRow.target_entity_id) as
        { valid_until: string | null; name_norm: string } | undefined;
      if (target && target.valid_until === null)
        this.db.prepare("UPDATE entities SET aliases = ? WHERE id = ?").run(JSON.stringify(snap.toAliasesBefore), logRow.target_entity_id);
      this.db.prepare("UPDATE entity_merge_log SET undone = 1 WHERE id = ?").run(id);
      // Override guard (both directions): the pair must not auto-merge again.
      this.db.prepare("INSERT INTO entity_merge_log (kind, source_name, target_entity_id, detail) VALUES (?, ?, ?, ?)")
        .run("override", snap.fromNorm, logRow.target_entity_id, JSON.stringify({ unmergedLogId: id }));
      this.db.prepare("INSERT INTO entity_merge_log (kind, source_name, target_entity_id, detail) VALUES (?, ?, ?, ?)")
        .run("override", target ? target.name_norm : "", snap.fromEntityId, JSON.stringify({ unmergedLogId: id }));
      return { ok: true };
    });
    try {
      return tx(logId);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  // candidate review list — unresolved candidates, hit_count desc (Senzing escalation).
  public async listEntityReview(): Promise<EntityReviewRow[]> {
    const rows = this.db
      .prepare(
        "SELECT l.id, l.kind, l.source_name, l.target_entity_id, l.hit_count, l.detail, l.created_at, e.name AS target_name" +
        " FROM entity_merge_log l LEFT JOIN entities e ON e.id = l.target_entity_id" +
        " WHERE l.kind IN ('candidate', ?) AND l.resolved IS NULL AND l.undone = 0" +
        " ORDER BY l.hit_count DESC, l.created_at DESC"
      )
      .all(ALIAS_KIND_CROSS_SCRIPT) as Array<{ id: number; kind: string; source_name: string; target_entity_id: number; hit_count: number; detail: string | null; created_at: string; target_name: string | null }>;
    return rows.map((r) => ({
      id: r.id, kind: r.kind === ALIAS_KIND_CROSS_SCRIPT ? "cross_script" : "candidate",
      sourceName: r.source_name, targetEntityId: r.target_entity_id, targetName: r.target_name,
      hitCount: r.hit_count, suggested: r.hit_count >= 2, detail: r.detail, createdAt: r.created_at,
    }));
  }

  // keep = execute the merge (writes resolved='confirmed'); drop = keep separate
  // ('rejected'). Outcomes are written back to the log (report-only telemetry source).
  public async resolveEntityReview(id: number, action: "keep" | "drop"): Promise<{ ok: boolean; error?: string }> {
    const row = this.db
      .prepare("SELECT id, kind, source_name, target_entity_id, detail FROM entity_merge_log WHERE id = ? AND kind IN ('candidate', ?) AND resolved IS NULL AND undone = 0")
      .get(id, ALIAS_KIND_CROSS_SCRIPT) as { id: number; kind: string; source_name: string; target_entity_id: number; detail: string | null } | undefined;
    if (!row) return { ok: false, error: "candidate not found (or already resolved)" };
    if (action === "drop") {
      this.db.prepare("UPDATE entity_merge_log SET resolved = 'rejected' WHERE id = ?").run(id);
      return { ok: true };
    }
    // #277: a model-proposed cross-script alias is applied by adding the alias,
    // not by destroying a row. The entity pair here is "the variant" and "the
    // object it belongs to", so a redirect merge would be both wrong and
    // irreversible in the way the ticket warns about.
    if (row.kind === ALIAS_KIND_CROSS_SCRIPT) {
      // The target may have been merged away between the proposal and this
      // confirmation. `appendAlias` matches by id alone, so it would happily
      // write the alias onto a closed entity — where no read path looks — and
      // this would report success. Check liveness first.
      const target = this.db
        .prepare("SELECT name_norm, aliases FROM entities WHERE id = ? AND valid_until IS NULL")
        .get(row.target_entity_id) as { name_norm: string; aliases: string } | undefined;
      if (!target) {
        return { ok: false, error: "the target entity is no longer live (merged away) — re-run the consolidation or declare the alias with ans entity alias" };
      }
      const aliasNorm = normalizeEntityName(row.source_name);
      // The proposed name may have been claimed by ANOTHER live object while the
      // proposal waited (a human declaring it elsewhere). Appending it here would
      // make one name belong to two live entities, and every later query about it
      // would come back ambiguous. Refuse and let a human merge them.
      const live = loadLiveEntities(this.db);
      const claimedBy = live.find((e) => e.id !== row.target_entity_id && (e.nameNorm === aliasNorm || e.aliases.includes(aliasNorm)));
      if (claimedBy) {
        return {
          ok: false,
          error: "the name is already bound to entity #" + claimedBy.id + " (" + claimedBy.name + "); merge the two objects first with ans entity merge",
        };
      }
      if (!appendAlias(this.db, row.target_entity_id, aliasNorm)) {
        // `appendAlias` returns false for two different situations, and they need
        // different answers: the alias is already in place (a human declared the
        // same mapping first — confirming is then a no-op, and reporting a fault
        // would leave the proposal stuck in the queue forever), or it genuinely
        // could not be written. Check which one this is instead of assuming the
        // worse.
        let present: string[] = [];
        try { present = JSON.parse(target.aliases || "[]") as string[]; } catch { present = []; }
        const alreadyThere = aliasNorm === target.name_norm || present.includes(aliasNorm);
        if (!alreadyThere) {
          return { ok: false, error: "alias could not be applied — resolve manually" };
        }
      }
      this.db.prepare("UPDATE entity_merge_log SET resolved = 'confirmed' WHERE id = ?").run(id);
      return { ok: true };
    }
    const detail = JSON.parse(row.detail ?? "{}") as { newEntityId?: number };
    if (typeof detail.newEntityId !== "number")
      return { ok: false, error: "no newEntityId in detail (truncated-tier candidate) — merge manually: ans entity merge <fromId> <toId>" };
    const merged = await this.combineEntities(detail.newEntityId, row.target_entity_id);
    if (!merged.ok) return { ok: false, error: merged.error };
    this.db.prepare("UPDATE entity_merge_log SET resolved = 'confirmed' WHERE id = ?").run(id);
    return { ok: true };
  }

  // six report-only merge metrics. Five counters are derived from the persistent merge
  // log (survive restarts); review_pending is a gauge (queue depth); candidates_truncated is run-scoped
  // in-memory (resets on restart — truncation is a transient signal, not ledger state).
  // NEVER gated (Goodhart clause; n is far below statistical power).
  public entityMergeTelemetry(): EntityMergeTelemetry {
    const count = (where: string): number => (this.db.prepare("SELECT COUNT(*) as n FROM entity_merge_log WHERE " + where).get() as { n: number }).n;
    return {
      auto_merged: count("kind = 'merge'"),
      unmerged: count("kind = 'merge' AND undone = 1"),
      review_pending: count("kind = 'candidate' AND resolved IS NULL AND undone = 0"),
      confirmed: count("kind = 'candidate' AND resolved = 'confirmed'"),
      rejected: count("kind = 'candidate' AND resolved = 'rejected'"),
      candidates_truncated: this.entityTel.truncated,
    };
  }
}
