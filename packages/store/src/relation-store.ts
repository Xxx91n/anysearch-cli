// Relation edge layer over the store's shared Database handle: the read-side
// listing, the report-only telemetry gauge, and the keyset-paginated backfill.
//
// Design: these three are the only functions that run SQL against the edge
// table, and they change together whenever its read shape or the backfill loop
// changes. `relation.ts` stays pure text rules with no database import, so its
// extraction tests keep running without SQLite.
//
// Design: the counter object is passed in by reference and never copied. The
// write path bumps the same counters this module reports, and the backfill
// retry restores a snapshot of them; a copy here would make a rolled-back
// batch look counted.

import type Database from "better-sqlite3";
import { normalizeEntityName } from "./entity.js";
import {
  extractRelations,
  RELATION_RULES_VERSION,
  type ExtractedTriple,
  type LinkedEntityRef,
} from "./relation.js";

/** The live counter object shared by every relation writer and this reader. */
export type RelationCounters = Omit<RelationTelemetry, "pendingEdges">;

// one live edge joined to both endpoint entity display names (relation list).
export interface RelationRow {
  id: number;
  sourceEntityId: number;
  sourceName: string;
  relation: string;
  targetEntityId: number;
  targetName: string;
  confidence: number;
  episodeMemoryId: number | null;
  rulesVersion: number;
  createdAt: string;
}

// dry-run/apply report through the same shape. Dry-run executes the identical
// apply pipeline inside a rolled-back transaction, so every counter is an exact prediction
// never an upper bound. Exit code is a CLI concern (0/1/2).
export interface BackfillRelationsResult {
  apply: boolean;
  scanned: number;
  written: number;
  dedupSkipped: number;
  schemaRejected: number;
  lastId: number;
}

// report-only relation telemetry. pendingEdges is a derived gauge (linked memories
// lacking an edge episode row) — the backfill coverage signal, recomputed at read time.
export interface RelationTelemetry {
  ruleHits: number;
  llmActivations: number;
  llmFailures: number;
  triplesWritten: number;
  dedupSkipped: number;
  // repeat-episode attempts against a live write-once related_to edge — NOT dedup
  relatedToWriteOnce: number;
  // Edges closed because the material supporting them was superseded, so the
  // current material could re-establish the relation (#273 review). Counted
  // apart from dedup: this is a replacement, not a duplicate.
  supersededSupportClosed: number;
  schemaRejected: number;
  pendingEdges: number;
  armQueries: number;
  armHits: number;
}

// relation list CLI backing query — live edges, optional single-entity filter.
export async function listRelations(
  db: Database.Database,
  opts?: { entity?: string; limit?: number },
): Promise<RelationRow[]> {
  const limit = opts?.limit ?? 50;
  const base =
    "SELECT e.id, e.source_entity_id, e.target_entity_id, e.relation, e.confidence, e.episode_memory_id, e.rules_version, e.created_at," +
    " s.name AS source_name, t.name AS target_name FROM edges e" +
    " JOIN entities s ON s.id = e.source_entity_id JOIN entities t ON t.id = e.target_entity_id" +
    " WHERE e.valid_until IS NULL";
  const rows = (opts?.entity
    ? db.prepare(base + " AND (s.name_norm = ? OR t.name_norm = ?) ORDER BY e.created_at DESC LIMIT ?").all(normalizeEntityName(opts.entity), normalizeEntityName(opts.entity), limit)
    : db.prepare(base + " ORDER BY e.created_at DESC LIMIT ?").all(limit)) as Array<{
    id: number; source_entity_id: number; target_entity_id: number; relation: string; confidence: number;
    episode_memory_id: number | null; rules_version: number; created_at: string; source_name: string; target_name: string;
  }>;
  return rows.map((r) => ({
    id: r.id, sourceEntityId: r.source_entity_id, sourceName: r.source_name, relation: r.relation,
    targetEntityId: r.target_entity_id, targetName: r.target_name, confidence: r.confidence,
    episodeMemoryId: r.episode_memory_id, rulesVersion: r.rules_version, createdAt: r.created_at,
  }));
}

// report-only. pendingEdges gauge = linked memories with no live edge episode row.
export function relationTelemetry(
  db: Database.Database,
  relationTel: RelationCounters,
): RelationTelemetry {
  const pending = (db
    .prepare("SELECT COUNT(*) as n FROM memory_entity me WHERE NOT EXISTS (SELECT 1 FROM edges e WHERE e.episode_memory_id = me.memory_id AND e.valid_until IS NULL)")
    .get() as { n: number }).n;
  return { ...relationTel, pendingEdges: pending };
}
