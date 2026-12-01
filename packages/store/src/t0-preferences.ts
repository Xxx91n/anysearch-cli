// T0 durable preference layer.
//
// #732: moved out of session-store.ts with no behavior change. Every method
// borrows the store's single Database handle; this module opens no connection
// of its own, the same rule BudgetLedger and TaskRegistry follow.

import type Database from "better-sqlite3";
import { containsSecret } from "./secret.js";

export interface T0PreferenceInput {
  key: string;
  value: string;
  scope?: string; // "global" or project root path; default "global"
  source: "explicit" | "correction"; // T0 promote channels
  provenance?: { event: string; at: string; why: string };
  sourceLabel?: "system" | "user" | "retrieved" | "tool" | "memory";
  traceId?: string;
}

export interface T0PreferenceRow {
  key: string;
  value: string;
  scope: string;
  modified: string;
  lastAccessed: string;
  source: string;
  invalidAt: string | null;
  demoteReason: string | null;
  correctionCount: number;
  provenance: string | null;
}

// The SELECT aliases every column to its snake_case name; map them once here
// instead of leaving the read untyped.
interface T0PreferenceDbRow {
  key: string;
  value: string;
  scope: string;
  modified: string;
  last_accessed: string;
  source: string;
  invalid_at: string | null;
  demote_reason: string | null;
  correction_count: number;
  provenance: string | null;
}

export class T0Preferences {
  constructor(private db: Database.Database) {}

  // This layer writes directly: it does not judge the source or the threshold.
  // promotePreference gates source and secret; recordCorrectionOnPreference
  // gates only a secret-shaped key.

  async promotePreference(input: T0PreferenceInput): Promise<{ action: "promoted" | "rejected"; reason?: string }> {
    const sourceLabel = input.sourceLabel ?? "user";
    // A: retrieved-derived and memory-derived content never promote T0.
    if (sourceLabel === "retrieved" || sourceLabel === "memory") {
      return { action: "rejected", reason: "source-gate" };
    }
    // Source first, then secret: the reasons stay distinct. Key and value are
    // probed separately: joining them would let a prefix-like key fuse with a
    // digit-bearing value into a false key.
    if (containsSecret(input.key) || containsSecret(input.value)) {
      return { action: "rejected", reason: "secret" };
    }
    const scope = input.scope ?? "global";
    const now = new Date().toISOString();
    const prov = input.provenance ? JSON.stringify(input.provenance) : null;
    // d-i conflict: same key+scope already live → in-place supersede (Zep temporal).
    // modified + provenance updated; old value dereferenced (recoverable via WAL). correction_count preserved.
    this.db
      .prepare(
        `INSERT INTO t0_preferences (key, value, scope, modified, last_accessed, source, invalid_at, demote_reason, correction_count, provenance, source_label, trace_id)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?, ?, ?)
         ON CONFLICT (key, scope) DO UPDATE SET
           value = excluded.value,
           modified = excluded.modified,
           last_accessed = excluded.last_accessed,
           source = excluded.source,
           invalid_at = NULL,
           demote_reason = NULL,
           provenance = excluded.provenance,
           source_label = excluded.source_label,
           trace_id = excluded.trace_id`
      )
      .run(input.key, input.value, scope, now, now, input.source, prov, sourceLabel, input.traceId ?? null);
    return { action: "promoted" };
  }

  async demotePreference(key: string, scope: string, reason: string): Promise<void> {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE t0_preferences SET invalid_at = ?, demote_reason = ? WHERE key = ? AND scope = ? AND invalid_at IS NULL")
      .run(now, reason, key, scope);
  }

  async touchPreference(key: string, scope: string): Promise<void> {
    this.db
      .prepare("UPDATE t0_preferences SET last_accessed = ? WHERE key = ? AND scope = ? AND invalid_at IS NULL")
      .run(new Date().toISOString(), key, scope);
  }

  // listPreferences: key-level override merge (project wins same-key, distinct keys merge).
  // Deterministic: order by key asc after merge.
  async listPreferences(projectScope?: string): Promise<T0PreferenceRow[]> {
    const sql = `
      SELECT key, value, scope, modified as modified, last_accessed as last_accessed,
             source, invalid_at as invalid_at, demote_reason as demote_reason,
             correction_count as correction_count, provenance
      FROM t0_preferences
      WHERE invalid_at IS NULL AND (scope = 'global' OR scope = ?)
      ORDER BY CASE WHEN scope = 'global' THEN 0 ELSE 1 END, key ASC
    `;
    const rows = this.db.prepare(sql).all(projectScope ?? "global") as T0PreferenceDbRow[];
    // Key-level override: later row (higher scope precedence) wins.
    const merged = new Map<string, T0PreferenceRow>();
    for (const r of rows) {
      merged.set(r.key, {
        key: r.key,
        value: r.value,
        scope: r.scope,
        modified: r.modified,
        lastAccessed: r.last_accessed,
        source: r.source,
        invalidAt: r.invalid_at,
        demoteReason: r.demote_reason,
        correctionCount: r.correction_count,
        provenance: r.provenance,
      });
    }
    return Array.from(merged.values());
  }

  // T0 promote correction-count channel.
  // Increment correction_count only; promoting at the threshold is the caller's call.
  // Returns the current count, or `{ rejected: "secret" }` without writing a row.
  async recordCorrectionOnPreference(key: string, scope: string): Promise<{ correctionCount: number } | { rejected: "secret" }> {
    // Only a key-only placeholder (value is empty) is written here, so checking
    // the key is enough; a refusal leaves no live row.
    if (containsSecret(key)) return { rejected: "secret" };
    const row = this.db
      .prepare("SELECT correction_count FROM t0_preferences WHERE key = ? AND scope = ? AND invalid_at IS NULL LIMIT 1")
      .get(key, scope) as { correction_count: number } | undefined;
    if (!row) {
      // First correction: not enough to promote; just track (count=1).
      this.db
        .prepare("INSERT INTO t0_preferences (key, value, scope, modified, last_accessed, source, invalid_at, demote_reason, correction_count, provenance) VALUES (?, ?, ?, datetime('now'), datetime('now'), 'correction', NULL, NULL, 1, NULL)")
        .run(key, "", scope);
      return { correctionCount: 1 };
    }
    const next = row.correction_count + 1;
    this.db
      .prepare("UPDATE t0_preferences SET correction_count = ?, modified = datetime('now') WHERE key = ? AND scope = ? AND invalid_at IS NULL")
      .run(next, key, scope);
    return { correctionCount: next };
  }
}
