// T0 durable preference layer: the five preference methods over the store's
// shared Database handle. This module opens no connection of its own.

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

export class T0Preferences {
  private readonly promoteStmt: Database.Statement;
  private readonly demoteStmt: Database.Statement;
  private readonly touchStmt: Database.Statement;
  private readonly listStmt: Database.Statement;
  private readonly correctionSelectStmt: Database.Statement;
  private readonly correctionInsertStmt: Database.Statement;
  private readonly correctionUpdateStmt: Database.Statement;

  constructor(db: Database.Database) {
    this.promoteStmt = db.prepare(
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
    );
    this.demoteStmt = db.prepare(
      "UPDATE t0_preferences SET invalid_at = ?, demote_reason = ? WHERE key = ? AND scope = ? AND invalid_at IS NULL"
    );
    this.touchStmt = db.prepare(
      "UPDATE t0_preferences SET last_accessed = ? WHERE key = ? AND scope = ? AND invalid_at IS NULL"
    );
    this.listStmt = db.prepare(
      `SELECT key, value, scope, modified, last_accessed AS lastAccessed,
              source, invalid_at AS invalidAt, demote_reason AS demoteReason,
              correction_count AS correctionCount, provenance
       FROM t0_preferences
       WHERE invalid_at IS NULL AND (scope = 'global' OR scope = ?)
       ORDER BY CASE WHEN scope = 'global' THEN 0 ELSE 1 END, key ASC`
    );
    this.correctionSelectStmt = db.prepare(
      "SELECT correction_count FROM t0_preferences WHERE key = ? AND scope = ? AND invalid_at IS NULL LIMIT 1"
    );
    this.correctionInsertStmt = db.prepare(
      "INSERT INTO t0_preferences (key, value, scope, modified, last_accessed, source, invalid_at, demote_reason, correction_count, provenance) VALUES (?, ?, ?, datetime('now'), datetime('now'), 'correction', NULL, NULL, 1, NULL)"
    );
    this.correctionUpdateStmt = db.prepare(
      "UPDATE t0_preferences SET correction_count = ?, modified = datetime('now') WHERE key = ? AND scope = ? AND invalid_at IS NULL"
    );
  }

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
    // 同 key+scope 已存在时就地覆盖，旧值不留（correction_count 保留）。
    this.promoteStmt.run(input.key, input.value, scope, now, now, input.source, prov, sourceLabel, input.traceId ?? null);
    return { action: "promoted" };
  }

  async demotePreference(key: string, scope: string, reason: string): Promise<void> {
    const now = new Date().toISOString();
    this.demoteStmt.run(now, reason, key, scope);
  }

  async touchPreference(key: string, scope: string): Promise<void> {
    this.touchStmt.run(new Date().toISOString(), key, scope);
  }

  // listPreferences: key-level override merge (project wins same-key, distinct keys merge).
  // SQL returns global rows first, then project rows; an overridden key keeps
  // its first slot, so project-only keys follow the global keys. This order is
  // visible to `ans pref list`, so it is part of the contract.
  async listPreferences(projectScope?: string): Promise<T0PreferenceRow[]> {
    const rows = this.listStmt.all(projectScope ?? "global") as T0PreferenceRow[];
    const merged = new Map<string, T0PreferenceRow>();
    for (const r of rows) merged.set(r.key, r);
    return Array.from(merged.values());
  }

  // T0 promote correction-count channel.
  // Increment correction_count only; promoting at the threshold is the caller's call.
  // Returns the current count, or `{ rejected: "secret" }` without writing a row.
  async recordCorrectionOnPreference(key: string, scope: string): Promise<{ correctionCount: number } | { rejected: "secret" }> {
    // Only a key-only placeholder (value is empty) is written here, so checking
    // the key is enough; a refusal leaves no live row.
    if (containsSecret(key)) return { rejected: "secret" };
    const row = this.correctionSelectStmt.get(key, scope) as { correction_count: number } | undefined;
    if (!row) {
      // First correction: not enough to promote; just track (count=1).
      this.correctionInsertStmt.run(key, "", scope);
      return { correctionCount: 1 };
    }
    const next = row.correction_count + 1;
    this.correctionUpdateStmt.run(next, key, scope);
    return { correctionCount: next };
  }
}
