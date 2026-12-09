// Equal-conflict review channel over `retrieval_results.quarantine`.
//
// Design: this file owns the pending marker that is not about entities. A
// quarantined write is a value conflict a human has to settle, and the ledger
// is the existing `quarantine` column — no new table. Keeping the listing and
// its keep/drop resolution together means the "kept value wins, dropped value
// leaves no graph residue" rule has one home; entity linking and merges live
// elsewhere because they answer a different question.

import type Database from "better-sqlite3";
import { hasPageBody, NO_PAGE_BODY_SQL } from "./retrieval-content.js";

// equal-conflict review channel row (flag, don't silently pick).
export interface QuarantinedMemory {
  id: number;
  sessionId: string;
  entity: string | null;
  url: string;
  title: string | null;
  snippet: string | null;
  source: string | null;
  createdAt: string;
  evidence: number | null;
  counterpartTitle: string | null; // live counterpart for the same entity, shown for judgment
  counterpartSnippet: string | null;
}

export async function listQuarantinedMemories(db: Database.Database): Promise<QuarantinedMemory[]> {
  // Left-join the live counterpart of the same entity so the reviewer sees both sides (atomcode: counterpart display is mandatory).
  const rows = db
    .prepare(
      "SELECT q.id, q.session_id, q.entity, q.url, q.title, q.snippet, q.source, q.created_at, q.evidence," +
        " c.title AS counterpart_title, c.snippet AS counterpart_snippet" +
        " FROM retrieval_results q" +
        " LEFT JOIN retrieval_results c ON c.session_id = q.session_id AND c.entity = q.entity AND c.id != q.id AND c.valid_until IS NULL AND c.quarantine IS NULL AND c.archived = 0" +
        " WHERE q.quarantine = 'equal_conflict' ORDER BY q.created_at DESC"
    )
    .all() as Array<{ id: number; session_id: string; entity: string | null; url: string; title: string | null; snippet: string | null; source: string | null; created_at: string; evidence: number | null; counterpart_title: string | null; counterpart_snippet: string | null }>;
  return rows.map((r) => ({ id: r.id, sessionId: r.session_id, entity: r.entity, url: r.url, title: r.title, snippet: r.snippet, source: r.source, createdAt: r.created_at, evidence: r.evidence, counterpartTitle: r.counterpart_title, counterpartSnippet: r.counterpart_snippet }));
}

export async function resolveQuarantinedMemory(db: Database.Database, id: number, action: "keep" | "drop"): Promise<{ ok: boolean }> {
  const row = db
    .prepare("SELECT id, session_id, entity, content FROM retrieval_results WHERE id = ? AND quarantine = 'equal_conflict'")
    .get(id) as { id: number; session_id: string; entity: string | null; content: string | null } | undefined;
  if (!row) return { ok: false };
  if (action === "keep") {
    db.prepare("UPDATE retrieval_results SET quarantine = NULL WHERE id = ?").run(id);
    // Kept value wins: close the live counterpart for the same entity (bi-temporal pattern).
    //
    // The same tier rule applies here. A kept snippet-only row must not
    // close a page-body counterpart; the reviewer's "keep" gets rid of the
    // quarantine flag, not of the stronger row's body. A kept content row
    // still closes content or snippet counterparts.
    const protect = hasPageBody(row) ? "" : NO_PAGE_BODY_SQL;
    db
      .prepare("UPDATE retrieval_results AS r SET valid_until = datetime('now') WHERE r.session_id = ? AND r.entity = ? AND r.id != ? AND r.valid_until IS NULL AND r.quarantine IS NULL AND r.archived = 0" + protect)
      .run(row.session_id, row.entity, id);
  } else {
    db.prepare("UPDATE retrieval_results SET quarantine = 'resolved_drop' WHERE id = ?").run(id);
    // dropped memories leave no entity-graph residue.
    db.prepare("DELETE FROM memory_entity WHERE memory_id = ?").run(id);
  }
  return { ok: true };
}
