// #778 (step 4): the read seam agrees with the entry points about a malformed
// scope, and the shared archive scope cannot be changed in place.
//
// The entry points refuse an explicitly empty id list; the scan used to answer
// it with "nothing selected", which walks the whole pipeline and reports a run
// that finished. These two assertions pin the refusal and the one scope that
// legitimately names no ids.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db";
import { SqliteSessionStore } from "../src/session-store";
import {
  ConsolidateScopeError,
  FULL_ARCHIVE_SCOPE,
  scanConsolidationMaterials,
  type ConsolidateScope,
} from "../src/consolidate";

const dir = mkdtempSync(join(tmpdir(), "ans-cons-scope-"));
const dbPath = join(dir, "scope.db");
// The store creates the schema; the scan reads it through its own handle.
const store = new SqliteSessionStore(dbPath);
const db = openDatabase(dbPath, { readonly: true });

try {
  const byMemory: ConsolidateScope = { by: "memory", sessionIds: [], memoryIds: [], sessionIdNotApplied: false };
  assert.throws(
    () => scanConsolidationMaterials(db, byMemory),
    (e: unknown) => e instanceof ConsolidateScopeError && /memoryIds/.test(e.message),
    "an empty memoryIds list is a bad scope, not a zero-row read",
  );

  const bySession: ConsolidateScope = { by: "session", sessionIds: [], memoryIds: [], sessionIdNotApplied: false };
  assert.throws(
    () => scanConsolidationMaterials(db, bySession),
    (e: unknown) => e instanceof ConsolidateScopeError && /sessionIds/.test(e.message),
    "an empty sessionIds list is a bad scope, not a zero-row read",
  );

  // The archive scope is the one that names no ids on purpose.
  assert.deepEqual(scanConsolidationMaterials(db, FULL_ARCHIVE_SCOPE), [], "the archive scope reads zero rows from an empty db");

  assert(Object.isFrozen(FULL_ARCHIVE_SCOPE), "the shared archive scope is frozen");
  assert(Object.isFrozen(FULL_ARCHIVE_SCOPE.sessionIds), "its session list is frozen");
  assert(Object.isFrozen(FULL_ARCHIVE_SCOPE.memoryIds), "its memory list is frozen");
} finally {
  db.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
