// Anchors and summaries: the anchor rows, the suspension that hides a stale
// summary, and the operations one rebuild calls (plan, legacy claim/finish,
// write, resolve sources). The rebuild orchestration itself stays in the
// kernel; this module borrows the store's shared Database handle and opens no
// connection of its own.

import type Database from "better-sqlite3";
import { containsSecret } from "./secret.js";
import {
  isSourceCurrent,
  isSummaryAnchorType,
  parseSummarySourceRefs,
  readSummarySourcesForAnchor,
  recordSummarySources,
  resolveSummarySourcesFromReads as resolveSourcesFromReads,
  resolveSummarySourcesFromUrls as resolveSourcesFromUrls,
  suspendedSummaryAnchorIds as readSuspendedAnchorIds,
  suspendSummaries,
  type SummaryAnchorType,
  type SummaryRead,
  type SummarySourceRef,
} from "./summary-sources.js";
import {
  prepareLegacySummary as loadLegacySummary,
  legacySummaryState,
  claimLegacySummary as claimLegacyAttempt,
  finishLegacySummary as finishLegacyAttempt,
  type LegacySummaryState,
} from "./legacy-summary.js";
import {
  planSummaryRebuild as buildRebuildPlan,
  writeRebuiltSummaryAnchor as commitRebuiltSummary,
  type SummaryRebuildPlan,
  type SummaryRebuildPlanRequest,
  type SummaryRebuildWriteRequest,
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

  /**
   * Write one anchor.
   *
   * State anchors (`consolidation_state`) take the atomic UPSERT so a session
   * keeps one row per type; every other type stays append-only. A summary
   * anchor stores its source rows in the same transaction, and is written
   * suspended when a source was already replaced at commit time. Secret
   * payloads are refused.
   */
  async saveAnchor(sessionId: string, anchorType: string, payload: unknown): Promise<void> {
    const json = JSON.stringify(payload);
    // write entry: anchors are searchable surfaces too — refuse secret payloads.
    if (containsSecret(anchorType + " " + json)) return;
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

  /** Write one summary anchor plus its dependency rows, atomically. */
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
        // Checked at commit time, not generation time: a source replaced in
        // between means this summary must not be injected as current.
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
   * A correction that replaced a fact those summaries were built from
   * suspended them. Their text stays readable (`getAnchors`) for anyone
   * investigating what the session once believed; this set only says which of
   * them may no longer be injected.
   */
  suspendedSummaryAnchorIds(sessionId: string): Set<number> {
    return readSuspendedAnchorIds(this.db, sessionId);
  }

  /**
   * What rebuilding one suspended summary would use, without calling a model.
   *
   * Current facts come from the recorded dependencies (resolved forward to the
   * live version), the task text from this session's own stored user turns.
   * `complete` is false whenever either half is short, so a caller can report
   * the gap instead of presenting a partial rebuild as a full recovery.
   */
  planSummaryRebuild(req: SummaryRebuildPlanRequest): SummaryRebuildPlan {
    const legacy = legacySummaryState(this.db, req.sessionId, req.anchorId);
    const legacyInput = legacy
      ? { sources: legacy.sources, reasons: legacy.status === "incomplete" ? legacy.reasons : [] }
      : undefined;
    return buildRebuildPlan(this.db, req, legacyInput);
  }

  prepareLegacySummary(sessionId: string, anchorId: number): LegacySummaryState | null {
    return loadLegacySummary(this.db, sessionId, anchorId);
  }

  claimLegacySummary(sessionId: string, anchorId: number, evidenceKey: string): boolean {
    return claimLegacyAttempt(this.db, sessionId, anchorId, evidenceKey);
  }

  finishLegacySummary(sessionId: string, anchorId: number, evidenceKey: string,
    result: { outcome: string; reasons: string[]; newAnchorId: number | null; usage?: unknown }): void {
    finishLegacyAttempt(this.db, sessionId, anchorId, evidenceKey, result);
  }

  /**
   * Commit a rebuilt summary and clear the suspension it replaces.
   *
   * One transaction. The suspension is cleared only when the new anchor is
   * current — a source that moved on during the model call leaves both versions
   * suspended, which is the honest state (no stale fact injected) and lets a
   * later turn try again.
   */
  writeRebuiltSummaryAnchor(req: SummaryRebuildWriteRequest): SummaryRebuildWriteResult {
    return commitRebuiltSummary(this.db, req);
  }

  /**
   * Turn what a summary READ into the rows that back those reads.
   *
   * The exact form: a read may carry the archive row id the search path
   * recorded, which distinguishes two versions of one URL. Without an id the
   * URL bridge applies (current rows first, else every row). No text matching
   * and no session guessing either way.
   */
  resolveSummarySourcesFromReads(reads: SummaryRead[]): SummarySourceRef[] {
    return resolveSourcesFromReads(this.db, reads);
  }

  /**
   * Turn the URLs a summary read into the rows that currently hold them.
   *
   * The summary gap is distilled from the tool-result JSON the model saw, which
   * carries `url` and not row ids, so this is the exact bridge — no text
   * matching and no session guessing.
   */
  resolveSummarySources(urls: string[]): SummarySourceRef[] {
    return resolveSourcesFromUrls(this.db, urls);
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
    return readSummarySourcesForAnchor(this.db, anchorId);
  }

  async getAnchors(sessionId: string): Promise<ResumeAnchor[]> {
    const rows = this.stmts.getAnchors.all(sessionId) as Array<Omit<ResumeAnchor, "payload"> & { payload: string }>;
    return rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
  }
}
