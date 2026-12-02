// Anchors and summaries: the anchor rows, the suspension that hides a stale
// summary, and the whole rebuild flow (plan -> claim -> write -> resolve
// sources). This module borrows the store's shared Database handle; it opens no
// connection of its own.
//
// The rebuild steps are kept in one place on purpose: "what happens during one
// summary rebuild" should be readable in a single file. The heavy lifting
// (planning, generation bookkeeping, source resolution) stays in its feature
// modules; this module is where the sequence lives.

import type Database from "better-sqlite3";
import { containsSecret } from "./secret.js";
import {
  isSourceCurrent,
  isSummaryAnchorType,
  parseSummarySourceRefs,
  recordSummarySources,
  resolveSummarySourcesFromReads,
  resolveSummarySourcesFromUrls,
  suspendedSummaryAnchorIds,
  suspendSummaries,
  type SummaryAnchorType,
  type SummaryRead,
  type SummarySourceRef,
} from "./summary-sources.js";
import {
  prepareLegacySummary,
  legacySummaryState,
  claimLegacySummary,
  finishLegacySummary,
  type LegacySummaryState,
} from "./legacy-summary.js";
import {
  planSummaryRebuild,
  writeRebuiltSummaryAnchor,
  type SummaryRebuildPlan,
  type SummaryRebuildWriteResult,
} from "./summary-rebuild.js";

/** One row of `resume_anchors`, as the store returns it. */
export interface ResumeAnchor {
  id: number;
  sessionId: string;
  anchorType: string;
  payload: unknown;
  createdAt: string;
}

export class SummaryAnchors {
  private readonly stmts: {
    saveAnchor: Database.Statement;
    getAnchors: Database.Statement;
    saveAnchorUpsert: Database.Statement;
  };

  constructor(private readonly db: Database.Database) {
    this.stmts = {
      saveAnchor: db.prepare("INSERT INTO resume_anchors (session_id, anchor_type, payload) VALUES (?, ?, ?)"),
      getAnchors: db.prepare("SELECT id, session_id as sessionId, anchor_type as anchorType, payload, created_at as createdAt FROM resume_anchors WHERE session_id = ? ORDER BY id"),
      // UPSERT for state-type anchors (consolidation_state).
      saveAnchorUpsert: db.prepare("INSERT INTO resume_anchors (session_id, anchor_type, payload) VALUES (?, ?, ?) ON CONFLICT(session_id, anchor_type) WHERE anchor_type = 'consolidation_state' DO UPDATE SET payload = excluded.payload, created_at = datetime('now')"),
    };
  }

  // saveAnchor with UPSERT semantics for state-type anchors.
  // State-type anchors (consolidation_state) use an atomic INSERT ... ON
  // CONFLICT DO UPDATE against the partial UNIQUE index (see schema.sql),
  // keeping one row per (session_id, anchor_type) without a DELETE or a schema
  // migration. All historical anchor types (query, fetch, sufficiency,
  // rolling_summary, l2_recall) remain append-only INSERT — sufficiency joined
  // them in #106.
  //
  // #263 (D9): a derived summary records the rows it was BUILT FROM, so a later
  // correction can name exactly which summaries went stale instead of guessing
  // by session or wording. The payload may carry `sources: SummarySourceRef[]`;
  // the anchor insert and the dependency rows run in ONE transaction, so a
  // summary never exists without its dependency list — and a concurrent reader
  // never sees "summary live, dependencies missing".
  //
  // The version check happens HERE, inside that transaction: a summary whose
  // source was already superseded (a correction landed between generation and
  // this write) is written SUSPENDED, never marked valid. That is the ticket's
  // "a summary built on an old version must not be re-marked as valid".
  /**
   * #263: summary anchors also carry their dependency list (see below).
   * Returns nothing, like every other anchor write — the anchor id is only
   * needed inside this store, where the insert already reports it.
   */
  async saveAnchor(sessionId: string, anchorType: string, payload: unknown): Promise<void> {
    const json = JSON.stringify(payload);
    // write entry: anchors are searchable surfaces too — refuse secret payloads.
    if (containsSecret(anchorType + " " + json)) return;
    // ponytail: state-type anchors take the atomic UPSERT statement above;
    // non-state anchors (including sufficiency, #106) stay append-only INSERT.
    if (anchorType === "consolidation_state") {
      this.stmts.saveAnchorUpsert.run(sessionId, anchorType, json);
      return;
    }
    if (isSummaryAnchorType(anchorType)) {
      this.saveSummaryAnchor(sessionId, anchorType, json, payload as { sources?: unknown });
      return;
    }
    this.stmts.saveAnchor.run(sessionId, anchorType, json);
  }

  /**
   * Write one summary anchor plus its dependency rows, atomically.
   *
   * A source that is no longer current when this write commits means the
   * summary describes a version another writer already replaced. The text is
   * still stored (it is an honest record of what was generated), but the
   * summary is inserted SUSPENDED so it can never be injected as the current
   * conclusion. Nothing is invented to "fix" it — the rebuild ticket owns
   * producing a fresh version.
   */
  private saveSummaryAnchor(
    sessionId: string,
    anchorType: SummaryAnchorType,
    json: string,
    payload: { sources?: unknown },
  ): number {
    const refs = parseSummarySourceRefs(payload?.sources);
    const write = this.db.transaction((): number => {
      const info = this.stmts.saveAnchor.run(sessionId, anchorType, json);
      const anchorId = Number(info.lastInsertRowid);
      if (refs.length > 0) {
        // Checked against the CURRENT state at commit time, not at generation
        // time: that is the whole point of doing it here.
        const stale = refs.filter((ref) => !isSourceCurrent(this.db, ref));
        recordSummarySources(this.db, { sessionId, anchorId, anchorType, sources: refs });
        if (stale.length > 0) {
          suspendSummaries(
            this.db,
            [{ sessionId, anchorId }],
            {
              kind: stale[0]!.kind,
              id: stale[0]!.id,
              reason: "the summary was built from " + stale.map((r) => r.kind + " " + r.id).join(", ") +
                ", which had already been replaced when the summary was written",
            },
          );
        }
      }
      return anchorId;
    });
    return write.immediate();
  }

  /**
   * Summary anchors that must not be injected as the current conclusion.
   *
   * #263: a correction that replaced a fact those summaries were built from
   * suspended them. Their text stays readable (`getAnchors`) for anyone
   * investigating what the session once believed; this set only says which of
   * them may no longer be injected.
   */
  suspendedSummaryAnchorIds(sessionId: string): Set<number> {
    return suspendedSummaryAnchorIds(this.db, sessionId);
  }

  /**
   * #264 (D9): what rebuilding one suspended summary would use, without calling
   * a model.
   *
   * Current facts come from the recorded dependencies (resolved forward to the
   * live version), the task text from this session's own stored user turns.
   * `complete` is false whenever either half is short, so a caller can report
   * the gap instead of presenting a partial rebuild as a full recovery.
   */
  planSummaryRebuild(req: {
    sessionId: string;
    anchorId: number;
    factBudgetChars?: number;
    taskBudgetChars?: number;
    currentUserTurn?: string;
  }): SummaryRebuildPlan {
    const legacy = legacySummaryState(this.db, req.sessionId, req.anchorId);
    return planSummaryRebuild(this.db, req, legacy ? { sources: legacy.sources,
      reasons: legacy.status === "incomplete" ? legacy.reasons : [],
    } : undefined);
  }

  prepareLegacySummary(sessionId: string, anchorId: number): LegacySummaryState | null {
    return prepareLegacySummary(this.db, sessionId, anchorId);
  }

  claimLegacySummary(sessionId: string, anchorId: number, evidenceKey: string): boolean {
    return claimLegacySummary(this.db, sessionId, anchorId, evidenceKey);
  }

  finishLegacySummary(sessionId: string, anchorId: number, evidenceKey: string,
    result: { outcome: string; reasons: string[]; newAnchorId: number | null; usage?: unknown }): void {
    finishLegacySummary(this.db, sessionId, anchorId, evidenceKey, result);
  }

  /**
   * #264 (D9): commit a rebuilt summary and clear the suspension it replaces.
   *
   * One transaction. The suspension is cleared only when the new anchor is
   * current — a source that moved on during the model call leaves both versions
   * suspended, which is the honest state (no stale fact injected) and lets a
   * later turn try again.
   */
  writeRebuiltSummaryAnchor(req: Parameters<typeof writeRebuiltSummaryAnchor>[1]): SummaryRebuildWriteResult {
    return writeRebuiltSummaryAnchor(this.db, req);
  }

  /**
   * Turn what a summary READ into the rows that back those reads.
   *
   * The exact form: a read may carry the archive row id the search path
   * recorded, which distinguishes two versions of one URL. Without an id the
   * URL bridge applies (current rows first, else every row). No text matching
   * and no session guessing either way. See resolveSummarySourcesFromReads.
   */
  resolveSummarySourcesFromReads(reads: SummaryRead[]): SummarySourceRef[] {
    return resolveSummarySourcesFromReads(this.db, reads);
  }

  /**
   * Turn the URLs a summary read into the rows that currently hold them.
   *
   * The summary gap is distilled from the tool-result JSON the model saw, which
   * carries `url` and not row ids, so this is the exact bridge — no text
   * matching and no session guessing. See resolveSummarySourcesFromUrls.
   */
  resolveSummarySources(urls: string[]): SummarySourceRef[] {
    return resolveSummarySourcesFromUrls(this.db, urls);
  }

  /**
   * The dependencies already recorded for one anchor.
   *
   * Needed because a summary is generated from the previous summary PLUS the
   * new gap: its dependencies are the previous version's plus the new
   * material. Without inheriting them, a correction to an old fact would
   * suspend the earlier summary but leave the newest one — which still states
   * the replaced fact — happily injected.
   */
  summarySourcesForAnchor(anchorId: number): SummarySourceRef[] {
    const rows = this.db
      .prepare("SELECT source_kind AS kind, source_id AS id FROM summary_sources WHERE anchor_id = ? ORDER BY id")
      .all(anchorId) as SummarySourceRef[];
    return rows;
  }

  async getAnchors(sessionId: string): Promise<ResumeAnchor[]> {
    const rows = this.stmts.getAnchors.all(sessionId) as Array<Omit<ResumeAnchor, "payload"> & { payload: string }>;
    return rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
  }
}
