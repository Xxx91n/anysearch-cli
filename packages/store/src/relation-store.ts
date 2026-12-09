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

// idempotent keyset-paginated backfill (rules only — the LLM seam stays on the live
// write path). Covered rows skip unless --reprocess targets older rules_version rows (supersede).
// dry-run executes the IDENTICAL pipeline inside a rolled-back transaction, so
// written / dedupSkipped / schemaRejected are exact predictions (never upper bounds) and the
// edges table + telemetry counters are left untouched. fullRefresh is the dbt full-refresh
// safety net: rebuild the edges table from scratch, atomic with the scan loop.
//
// `insertEdge` is the resolution module's own edge writer, passed as a callback so
// this module never re-implements endpoint resolution or the pattern gate.
export async function backfillRelations(
  db: Database.Database,
  opts: { apply: boolean; batch?: number; fromId?: number; limit?: number; reprocess?: boolean; fullRefresh?: boolean },
  insertEdge: (memoryId: number, t: ExtractedTriple, linked: LinkedEntityRef[]) => void,
  relationTel: RelationCounters,
): Promise<BackfillRelationsResult> {
  // a partial window (--from-id/--limit) contradicts a full rebuild — reject the combination.
  if (opts.fullRefresh && (opts.fromId !== undefined || opts.limit !== undefined)) {
    throw new Error("backfillRelations: fullRefresh cannot be combined with fromId/limit (r88 guard)");
  }
  const batch = opts.batch ?? 200;
  const maxRows = opts.limit ?? 100000;
  const fromId0 = opts.fromId ?? 0;
  const res: BackfillRelationsResult = { apply: opts.apply, scanned: 0, written: 0, dedupSkipped: 0, schemaRejected: 0, lastId: fromId0 };
  const tel0 = { ...relationTel };
  const dryRollback = Symbol("dry-run-rollback");
  // Factored scan/process helpers shared by the dry-run and chunked-apply paths.
  type ScanRow = { id: number; title: string | null; snippet: string | null; rules: number | null };
  const scanBatch = (fromId: number): ScanRow[] =>
    db
      .prepare(
        "SELECT r.id, r.title, r.snippet, MIN(e.rules_version) as rules FROM retrieval_results r" +
        " LEFT JOIN edges e ON e.episode_memory_id = r.id AND e.valid_until IS NULL" +
        " WHERE r.id > ? AND r.archived = 0 AND r.superseded_by IS NULL GROUP BY r.id ORDER BY r.id LIMIT ?"
      )
      .all(fromId, Math.min(batch, maxRows - res.scanned)) as ScanRow[];
  const processRow = (row: ScanRow): void => {
    res.lastId = row.id;
    res.scanned += 1;
    const stale = row.rules !== null && row.rules < RELATION_RULES_VERSION;
    if (row.rules !== null && !(opts.reprocess && stale)) return; // already extracted at current version
    const linked = (db
      .prepare("SELECT e.id, e.name, e.name_norm as nameNorm, e.entity_type as entityType FROM memory_entity me JOIN entities e ON e.id = me.entity_id WHERE me.memory_id = ? AND e.valid_until IS NULL")
      .all(row.id) as LinkedEntityRef[]).map((e) => ({ ...e, preKnown: true }));
    if (linked.length === 0) return;
    const text = (row.title ?? "") + " " + (row.snippet ?? "");
    const triples = extractRelations(text, linked);
    relationTel.ruleHits += triples.length;
    for (const t of triples) insertEdge(row.id, t, linked);
  };
  if (!opts.apply) {
    // Dry-run keeps the r87 single rolled-back transaction: counts are exact predictions.
    const run = () => {
      let fromId = fromId0;
      if (opts.fullRefresh) db.exec("DELETE FROM edges");
      for (;;) {
        if (res.scanned >= maxRows) break;
        const rows = scanBatch(fromId);
        if (rows.length === 0) break;
        for (const row of rows) processRow(row);
        fromId = res.lastId;
      }
      throw dryRollback;
    };
    try {
      db.transaction(run)();
    } catch (e) {
      if (e !== dryRollback) throw e;
    }
  } else {
    // apply mode commits one IMMEDIATE transaction per batch, so concurrent live
    // MCP writes wait within busy_timeout instead of blocking for the whole run. SQLITE_BUSY is
    // retried with exponential backoff (50ms base, 5s cap, <=8 tries); SQLITE_BUSY_SNAPSHOT (the
    // deferred-upgrade class) fails fast because retrying a stale snapshot is meaningless. A
    // passive WAL checkpoint runs after each committed batch to bound WAL growth. Failed batch
    // attempts restore res/telemetry counters before retry so a rolled-back batch never
    // double-counts.
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const isBusyRetryable = (e: unknown): boolean => {
      const code = (e as { code?: string })?.code ?? "";
      return code.startsWith("SQLITE_BUSY") && code !== "SQLITE_BUSY_SNAPSHOT";
    };
    let fromId = fromId0;
    let needsFullRefresh = !!opts.fullRefresh;
    for (;;) {
      if (res.scanned >= maxRows) break;
      const snap = {
        scanned: res.scanned, lastId: res.lastId, ruleHits: relationTel.ruleHits,
        triplesWritten: relationTel.triplesWritten, dedupSkipped: relationTel.dedupSkipped,
        schemaRejected: relationTel.schemaRejected, relatedToWriteOnce: relationTel.relatedToWriteOnce,
        supersededSupportClosed: relationTel.supersededSupportClosed,
      };
      let more = false;
      for (let attempt = 0; ; attempt++) {
        try {
          more = db
            .transaction((fullRf: boolean) => {
              if (fullRf) db.exec("DELETE FROM edges");
              const rows = scanBatch(fromId);
              if (rows.length === 0) return false;
              for (const row of rows) processRow(row);
              return true;
            })
            .immediate(needsFullRefresh);
          break;
        } catch (e) {
          if (isBusyRetryable(e) && attempt < 8) {
            Object.assign(res, { scanned: snap.scanned, lastId: snap.lastId });
            Object.assign(relationTel, { ruleHits: snap.ruleHits, triplesWritten: snap.triplesWritten, dedupSkipped: snap.dedupSkipped, schemaRejected: snap.schemaRejected, relatedToWriteOnce: snap.relatedToWriteOnce, supersededSupportClosed: snap.supersededSupportClosed });
            await sleep(Math.min(50 * 2 ** attempt, 5000));
            continue;
          }
          throw e;
        }
      }
      needsFullRefresh = false;
      if (!more) break;
      fromId = res.lastId;
      db.pragma("wal_checkpoint(PASSIVE)");
    }
  }
  res.dedupSkipped = relationTel.dedupSkipped - tel0.dedupSkipped;
  res.schemaRejected = relationTel.schemaRejected - tel0.schemaRejected;
  res.written = relationTel.triplesWritten - tel0.triplesWritten;
  if (!opts.apply) Object.assign(relationTel, tel0); // dry-run leaves telemetry untouched
  return res;
}
