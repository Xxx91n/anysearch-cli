// Page and block layer: page bodies, their section/block index, block vectors,
// and reading a body back by section. This module borrows the store's shared
// Database handle; it opens no connection of its own.

import type Database from "better-sqlite3";
import { normalizeUrlIdentity, sanitizeText } from "@anysearch-cli/retriever";
import { containsSecret } from "./secret.js";
import { writeStderr } from "./stderr.js";
import { invalidateOldRecords } from "./time-decay.js";
import { HAS_PAGE_BODY_EXPR, hasPageBody } from "./retrieval-content.js";
import {
  ensureChunksForPage,
  chunksMissingVectors,
  pendingChunkVectors,
  pageChunksBuilt,
  chunkVectorBacklog,
  PENDING_BATCH_DEFAULT,
  pagesMissingChunks,
  insertChunkVector,
  type PendingChunkVector,
} from "./retrieval-chunks.js";
import { expandMemoryRow, type MemoryExpandRequest, type MemoryExpandResult } from "./retrieval-expand.js";
import { blockSearchText } from "./chunk-text.js";
import { embedText, embeddingModelId, EMBEDDING_MODEL_UNAVAILABLE } from "./embedding-arm.js";

// What one page-body write did to the archive. `id` names the row holding the
// body when one exists; `empty` (nothing left after sanitizing) and `secret`
// (rejected by the shared secret guard) write no row and return null.
export type PageWriteAction = "inserted" | "filled" | "unchanged" | "empty" | "secret";

export interface SavePageInput {
  url: string;
  title?: string | null;
  /** Full page body. Sanitized with sanitizeText; never truncated. */
  content: string;
  source?: string | null; // provider id
  sourceLabel?: "system" | "user" | "retrieved" | "tool" | "memory";
  traceId?: string | null;
  entity?: string;
}

export interface SavePageResult {
  /**
   * The row that holds this body. It belongs to the caller's session whenever a
   * row was written or filled; "unchanged" may name another session's row when
   * that session already stored the identical body. Null when nothing was
   * written: `empty` (no body after sanitizing) or `secret` (guard rejected).
   */
  id: number | null;
  action: PageWriteAction;
}

/** One live material row, as the write path sees it. */
export interface LiveResultRow {
  id: number;
  session_id: string;
  content: string | null;
}

// The snippet column is the main FTS index for a new page row. Existing
// provider snippets are capped at 4000 chars; a fetched page copies the same
// window from its body, so keyword recall still sees the page's opening.
const PAGE_SNIPPET_CHARS = 4000;

/** What one block-vector repair pass counted. */
export interface ChunkVectorBackfillResult {
  scanned: number;
  embedded: number;
  failed: number;
  rebuiltPages: number;
  rebuildFailed: number;
}

export class PagesAndChunks {
  private liveResultsByUrlStmt?: Database.Statement;
  private livePageBodyIdStmt?: Database.Statement;
  private insertContentResultStmt?: Database.Statement;
  private updateResultContentStmt?: Database.Statement;
  // Block vectors are filled after the page write, never on the search
  // path. The queue is bounded: a burst of fetches drops new page ids rather
  // than growing without limit, and the dropped work stays visible as the
  // durable `pending` count (chunkVectorBacklog / `ans doctor`).
  private readonly chunkVectorQueue: number[] = [];
  private chunkVectorDraining = false;
  private chunkQueueFullLogged = false;
  private closed = false;
  private static readonly CHUNK_VECTOR_QUEUE_MAX = 64;

  constructor(private readonly db: Database.Database) {}

  // Statements are prepared on first use, so `expandMemory` only borrows the
  // handle and does not prepare the write path.
  // Same-URL live rows, store-wide like the archive. Closed, archived,
  // quarantined and correction-superseded rows are history, not versions
  // the write path may extend.
  private get liveResultsByUrl(): Database.Statement {
    return (this.liveResultsByUrlStmt ??= this.db.prepare(
      "SELECT id, session_id, content FROM retrieval_results WHERE url = ? AND valid_until IS NULL AND quarantine IS NULL AND archived = 0 AND superseded_by IS NULL ORDER BY id DESC",
    ));
  }

  // A fetched page always starts as a content row with fetched=1; the body
  // itself is never truncated here.
  private get insertContentResult(): Database.Statement {
    return (this.insertContentResultStmt ??= this.db.prepare(
      "INSERT INTO retrieval_results (session_id, url, title, snippet, source, rrf_score, entity, source_label, trace_id, content, fetched) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 1)",
    ));
  }

  // In-place body fill keeps the row id and leaves title/snippet alone, so
  // the main FTS index (title/snippet only) never drifts.
  private get updateResultContent(): Database.Statement {
    return (this.updateResultContentStmt ??= this.db.prepare(
      "UPDATE retrieval_results SET content = ?, fetched = 1 WHERE id = ?",
    ));
  }

  // Live rows for one URL, newest first. The archive is store-wide, so one URL
  // has one version chain across sessions. A pre-identity row keeps the caller's
  // spelling, so the lookup can carry both; ids are deduped.
  private liveRowsFor(url: string, rawUrl?: string): LiveResultRow[] {
    const rows = this.liveResultsByUrl.all(url) as LiveResultRow[];
    if (rawUrl !== undefined) {
      const legacy = this.liveResultsByUrl.all(rawUrl) as LiveResultRow[];
      for (const row of legacy) if (!rows.some((r) => r.id === row.id)) rows.push(row);
    }
    return rows.sort((a, b) => b.id - a.id);
  }

  // The live row that already holds a page body for this URL, if any. Both
  // attach sites use this lookup so the tier rule cannot drift.
  livePageBody(url: string, rawUrl?: string): LiveResultRow | undefined {
    return this.liveRowsFor(url, rawUrl).find(hasPageBody);
  }

  // Attachment sites only need the row id; reading a body (up to a full page)
  // to answer that would cost the whole body per result. One query covers both
  // spellings and keeps the newest row.
  livePageBodyId(url: string, rawUrl?: string): number | undefined {
    const stmt = (this.livePageBodyIdStmt ??= this.db.prepare(
      "SELECT r.id FROM retrieval_results r WHERE r.url IN (?, ?) AND r.valid_until IS NULL AND r.quarantine IS NULL AND r.archived = 0 AND r.superseded_by IS NULL AND " +
        HAS_PAGE_BODY_EXPR + " ORDER BY r.id DESC LIMIT 1",
    ));
    const row = stmt.get(url, rawUrl ?? url) as { id: number } | undefined;
    return row?.id;
  }

  /**
   * Write a fetched page body for one URL and report which row holds it.
   *
   * The body is never truncated, never writes superseded_by, and gets no TTL.
   * A new row copies the opening into snippet for the main FTS index, which
   * still covers title/snippet only. Returns `empty` when sanitizing leaves no
   * body and `secret` when the shared secret guard rejects the page; neither
   * writes a row.
   */
  async savePage(sessionId: string, input: SavePageInput): Promise<SavePageResult> {
    // Provider text is untrusted. url/title/entity keep the field caps the
    // read path already enforces; the body is deliberately not truncated.
    const rawUrl = sanitizeText(input.url).slice(0, 2048);
    const url = normalizeUrlIdentity(rawUrl);
    const content = sanitizeText(input.content);
    if (content.length === 0) return { id: null, action: "empty" };
    // Design: sanitize the title too — it feeds the main FTS index.
    const title = input.title === undefined || input.title === null ? null : sanitizeText(input.title).slice(0, 500);
    // The secret guard covers every write entry. A page is where a pasted
    // token/private key shows up, and the read filter only sees title/snippet,
    // so the body is checked before it lands or enters an archive snapshot.
    if (containsSecret(rawUrl + " " + (title ?? "") + " " + content)) return { id: null, action: "secret" };
    const entityKey = input.entity === undefined ? url : sanitizeText(input.entity).slice(0, 2048);
    const sourceLabel = input.sourceLabel ?? "retrieved";
    let result: SavePageResult = { id: null, action: "empty" };

    const insertPageRow = (): number => {
      const info = this.insertContentResult.run(
        sessionId, url, title, content.slice(0, PAGE_SNIPPET_CHARS),
        input.source ?? null, entityKey, sourceLabel, input.traceId ?? null, content,
      );
      const insertedId = Number(info.lastInsertRowid);
      try {
        invalidateOldRecords(this.db, url, insertedId);
        if (rawUrl !== url) invalidateOldRecords(this.db, rawUrl, insertedId);
      } catch {}
      return insertedId;
    };

    const write = this.db.transaction(() => {
      const live = this.liveRowsFor(url, rawUrl !== url ? rawUrl : undefined);
      // Design: tier is content, not provider or length — identical body is a
      // no-op, a different body opens a new version, a snippet row is filled in
      // place. No LLM decides this.
      const contentRow = live.find(hasPageBody);
      if (contentRow) {
        if (contentRow.content === content) {
          result = { id: contentRow.id, action: "unchanged" };
          return;
        }
        // Stronger content replaces the old version; history keeps both.
        result = { id: insertPageRow(), action: "inserted" };
        return;
      }
      const snippetRow = live.find((r) => r.session_id === sessionId);
      if (snippetRow) {
        // Same row becomes the page row. Only content/fetched move, so the
        // main FTS index (title/snippet) cannot drift.
        this.updateResultContent.run(content, snippetRow.id);
        try {
          invalidateOldRecords(this.db, url, snippetRow.id);
          if (rawUrl !== url) invalidateOldRecords(this.db, rawUrl, snippetRow.id);
        } catch {}
        result = { id: snippetRow.id, action: "filled" };
        return;
      }
      result = { id: insertPageRow(), action: "inserted" };
    });
    write.immediate();
    // Blocks follow the body. A failed chunk write only logs a warning; the page
    // is still saved and the missing work stays for `backfillChunkVectors`.
    // An unchanged body still needs blocks when this page was written before
    // the block index existed; the marker makes the check cheap and idempotent.
    if (result.id !== null && (result.action !== "unchanged" || !pageChunksBuilt(this.db, result.id))) {
      try {
        ensureChunksForPage(this.db, result.id);
        this.enqueueChunkVectors(result.id);
      } catch (e) {
        writeStderr("[warn] chunk index write failed for row " + result.id + ": " +
          (e instanceof Error ? e.message : String(e)) + "\n");
      }
    }
    return result;
  }

  // Read one page body back by rowid + section, for recall_memory's expand.
  // Pure local read: no provider call, no budget row.
  expandMemory(req: MemoryExpandRequest): MemoryExpandResult {
    return expandMemoryRow(this.db, req);
  }

  /**
   * Repair the block index: rebuild pages that have a body but no chunks (a
   * failed write), then fill vectors in batches. Without the rebuild, work the
   * queue dropped or a killed process lost would stay unreachable forever.
   * `ans memory backfill-vectors` is the CLI entry point.
   */
  async backfillChunkVectors(dryRun = false, limit?: number): Promise<ChunkVectorBackfillResult> {
    const batch = limit ?? PENDING_BATCH_DEFAULT;
    const model = await embeddingModelId();
    if (!dryRun && model === EMBEDDING_MODEL_UNAVAILABLE) {
      // The pages are still rebuilt, but every pending block is a failed item:
      // the CLI must say so and exit non-zero instead of reporting 0/0 success.
      const pending = chunkVectorBacklog(this.db).pending;
      return { scanned: pending, embedded: 0, failed: pending, ...this.rebuildMissingChunks(batch, limit) };
    }
    if (dryRun) {
      // Same model the run will use; without the package, count every model so
      // the number reflects real vectors instead of 0.
      const backlog = chunkVectorBacklog(
        this.db,
        model === EMBEDDING_MODEL_UNAVAILABLE ? undefined : model,
      );
      return { scanned: backlog.pending, embedded: 0, failed: 0, rebuiltPages: backlog.pagesWithoutChunks, rebuildFailed: 0 };
    }
    const { rebuiltPages, rebuildFailed } = this.rebuildMissingChunks(batch, limit);
    let scanned = 0;
    let embedded = 0;
    let failed = 0;
    let afterChunkId = 0;
    for (;;) {
      // Walk by chunk id, so a batch of failures does not re-read the same
      // bodies and the normal blocks behind them are still reached.
      const rows = pendingChunkVectors(this.db, batch, model, afterChunkId);
      if (rows.length === 0) break;
      afterChunkId = rows[rows.length - 1]!.chunkId;
      scanned += rows.length;
      const result = await this.embedChunkRows(rows, model);
      embedded += result.embedded;
      failed += result.failed.length;
      // The window grows by the known failures, so a batch with none embedded
      // still advances; only --limit stops it early.
      if (limit !== undefined) break;
    }
    return { scanned, embedded, failed, rebuiltPages, rebuildFailed };
  }

  /**
   * Borrowed-handle lifecycle: stop the background queue and drop pending page
   * ids. The caller still closes the Database itself.
   */
  close(): void {
    this.closed = true;
    this.chunkVectorQueue.length = 0;
  }

  // Background fill of block vectors, one page at a time. The queue bounds how
  // many PAGES wait, not how many blocks one page embeds; a full queue drops the
  // page id and leaves its work in the durable pending count.
  private enqueueChunkVectors(pageId: number): void {
    if (this.chunkVectorQueue.includes(pageId)) return;
    if (this.chunkVectorQueue.length >= PagesAndChunks.CHUNK_VECTOR_QUEUE_MAX) {
      if (!this.chunkQueueFullLogged) {
        this.chunkQueueFullLogged = true;
        // The page is written; only its vectors wait for the durable backlog.
        writeStderr("[warn] chunk-vector queue full; further rows are left for ans memory backfill-vectors\n");
      }
      return;
    }
    this.chunkVectorQueue.push(pageId);
    void this.drainChunkVectors();
  }

  /**
   * Drain the page queue. Work the bounded queue cannot hold — or a killed
   * process loses — stays in the durable pending count and is repaired by
   * `backfillChunkVectors`.
   */
  private async drainChunkVectors(): Promise<void> {
    if (this.chunkVectorDraining) return;
    this.chunkVectorDraining = true;
    try {
      while (this.chunkVectorQueue.length > 0) {
        const pageId = this.chunkVectorQueue.shift()!;
        if (this.closed) { this.chunkVectorQueue.length = 0; break; }
        try {
          await this.embedChunksForPage(pageId);
        } catch { /* fail-open: stays pending */ }
      }
      // Let the next full queue warn again instead of staying silent forever.
      if (this.chunkVectorQueue.length === 0) this.chunkQueueFullLogged = false;
    } finally {
      this.chunkVectorDraining = false;
    }
  }

  /** Embed one batch of blocks; a failed block never drops the rest. */
  private async embedChunkRows(rows: PendingChunkVector[], model: string): Promise<{ embedded: number; failed: number[] }> {
    let embedded = 0;
    const failed: number[] = [];
    const queue = rows.slice();
    // Embed 4 at a time: blocks are independent, but unbounded fan-out would
    // swamp the local model. A failed block never stops the rest.
    const worker = async (): Promise<void> => {
      for (;;) {
        const chunk = queue.shift();
        if (!chunk) return;
        const vector = await embedText(blockSearchText(chunk.headingPath, chunk.text).trim(), "passage");
        if (!vector) { failed.push(chunk.chunkId); continue; }
        try {
          insertChunkVector(this.db, chunk.chunkId, vector, model);
          embedded += 1;
        } catch {
          // A page rebuilt by another process can invalidate this chunk id; keep
          // the rest of the batch going and count it as failed.
          failed.push(chunk.chunkId);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, rows.length) }, () => worker()));
    return { embedded, failed };
  }

  private async embedChunksForPage(pageId: number): Promise<void> {
    const model = await embeddingModelId();
    await this.embedChunkRows(chunksMissingVectors(this.db, pageId, model), model);
  }

  /** Rebuild pages whose sections or blocks are missing, in id order. */
  private rebuildMissingChunks(batch: number, limit?: number): { rebuiltPages: number; rebuildFailed: number } {
    let rebuiltPages = 0;
    let rebuildFailed = 0;
    let afterId = 0;
    for (;;) {
      const pageIds = pagesMissingChunks(this.db, batch, afterId);
      if (pageIds.length === 0) break;
      afterId = pageIds[pageIds.length - 1]!;
      for (const pageId of pageIds) {
        // One bad page (SQLITE_BUSY, a broken row) must not abort the rest.
        try {
          ensureChunksForPage(this.db, pageId);
          rebuiltPages += 1;
        } catch (e) {
          rebuildFailed += 1;
          writeStderr("[warn] chunk rebuild failed for row " + pageId + ": " +
            (e instanceof Error ? e.message : String(e)) + "\n");
        }
      }
      if (limit !== undefined) break;
    }
    return { rebuiltPages, rebuildFailed };
  }
}
