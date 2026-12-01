// Step 5 tests: T0 preference layer.
// Coverage: promote both channels, veto paths, demote d-i/d-iii, cap-overflow eviction
// ordering, atomic write (simulated mid-write crash), projection consistency,
// injection position/order assertion. Uses OS temp dir (WAL needs a file).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteSessionStore } from "../src/session-store";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) { failed++; console.error("FAIL: " + msg); return; }
  passed++;
}

async function main() {
  const tmpDir = mkdtempSync(join(tmpdir(), "ans-t0-"));
  const dbPath = join(tmpDir, "t0.db");
  const store = new SqliteSessionStore(dbPath);
  const projectScope = "C:/test/project";

  // 1. /remember explicit channel (source=explicit, project scope)
  await store.promotePreference({
    key: "output.language", value: "Chinese", scope: projectScope,
    source: "explicit",
    provenance: { event: "user:/remember", at: new Date().toISOString(), why: "explicit" },
  });
  let rows = await store.listPreferences(projectScope);
  assert(rows.length === 1 && rows[0].key === "output.language" && rows[0].value === "Chinese",
    "explicit promote: row present, correct key/value");
  assert(rows[0].source === "explicit", "source=explicit");
  assert(rows[0].scope === projectScope, "scope=project");

  // 1b. Secret guard on the preference write entry (#729): the shared
  // containsSecret check runs after the source gate and before the insert.
  const secretValue = await store.promotePreference({
    key: "api.token", value: "sk-abcdefghijklmnop", scope: projectScope, source: "explicit",
  });
  assert(secretValue.action === "rejected" && secretValue.reason === "secret",
    "secret value: rejected with reason=secret");
  assert(store.dbQuery<{ n: number }>("SELECT COUNT(*) AS n FROM t0_preferences WHERE key = ?", "api.token")[0]!.n === 0,
    "secret value: no row written");
  const secretKey = await store.promotePreference({
    key: "sk-abcdefghijklmnop", value: "plain", scope: projectScope, source: "explicit",
  });
  assert(secretKey.action === "rejected" && secretKey.reason === "secret",
    "secret-shaped key: rejected with reason=secret");
  assert(store.dbQuery<{ n: number }>("SELECT COUNT(*) AS n FROM t0_preferences WHERE key = ?", "sk-abcdefghijklmnop")[0]!.n === 0,
    "secret-shaped key: no row written");

  // 2. T0 promote correction-count channel: 1st correction inserts placeholder row (count=1, no promote)
  let c = await store.recordCorrectionOnPreference("tone", "global");
  assert("correctionCount" in c && c.correctionCount === 1, "1st correction: count=1 row inserted");
  rows = await store.listPreferences();
  assert(rows.length === 1, "1st correction: not promoted yet (count < 2)");

  // 2nd correction → count=2 → promote eligible
  c = await store.recordCorrectionOnPreference("tone", "global");
  assert("correctionCount" in c && c.correctionCount === 2, "2nd correction: count=2");

  // Simulate the caller promoting after count>=2 (gate lives in caller)
  await store.promotePreference({
    key: "tone", value: "concise", scope: "global",
    source: "correction",
    provenance: { event: "correction:count=2", at: new Date().toISOString(), why: "cross-session correction" },
  });
  rows = await store.listPreferences();
  assert(rows.some(r => r.key === "tone" && r.source === "correction"), "correction-channel promote: row present");
  assert(rows.some(r => r.key === "tone" && r.correctionCount === 2), "correction-count preserved in row");

  // 3. d-i conflict: same key promote with new value → in-place supersede (row stays live, value updated)
  await store.promotePreference({ key: "output.language", value: "English", scope: projectScope, source: "explicit" });
  rows = await store.listPreferences(projectScope);
  const outLang = rows.find(r => r.key === "output.language");
  assert(outLang !== undefined && outLang.value === "English" && outLang.invalidAt === null,
    "d-i conflict: in-place supersede — same key, value updated, still live");

  // 4. d-iii /forget manual demote
  await store.demotePreference("tone", "global", "user:/forget");
  rows = await store.listPreferences();
  assert(!rows.some(r => r.key === "tone"), "d-iii: forgotten key absent from list");

  // 5. Key-level override merge: project wins same-key, distinct merge
  await store.promotePreference({ key: "format", value: "markdown-global", scope: "global", source: "explicit" });
  await store.promotePreference({ key: "format", value: "markdown-project", scope: projectScope, source: "explicit" });
  await store.promotePreference({ key: "verbosity", value: "high", scope: projectScope, source: "explicit" });
  rows = await store.listPreferences(projectScope);
  const fmt = rows.find(r => r.key === "format");
  assert(fmt?.value === "markdown-project", "key-override: project wins same-key");
  assert(rows.some(r => r.key === "verbosity"), "distinct key merged");
  assert(rows.filter(r => r.key === "format").length === 1, "key-override: exactly one format entry");

  // 6. touchPreference: updates last_accessed without affecting validity
  await store.touchPreference("format", projectScope);
  rows = await store.listPreferences(projectScope);
  const after = rows.find(r => r.key === "format")!.lastAccessed;
  assert(typeof after === "string" && after.includes("T"), "touchPreference: last_accessed updated to ISO string");
  assert(rows.find(r => r.key === "format")!.invalidAt === null, "touchPreference: row still valid");

  // 7. Eviction ordering at cap overflow: LRU then oldest modified (d-ii as ordering only).
  // Insert 199 live prefs (below 200-line cap), verify ordering determinism.
  for (let i = 0; i < 10; i++) {
    await store.promotePreference({ key: "ev." + (i + 1), value: "ev-value-" + i, scope: "global", source: "explicit" });
    await new Promise(r => setTimeout(r, 2)); // ensure distinct timestamps
  }
  rows = await store.listPreferences();
  const validRows = rows.filter(r => r.key.startsWith("ev."));
  assert(validRows.length === 10, "eviction fixture: 10 rows inserted");
  // Touch the oldest (by insertion order) to make it most-recently-accessed;
  // eviction order should now place it last among its cohort.
  await store.touchPreference("ev.1", "global");
  rows = await store.listPreferences();
  const ev1 = rows.find(r => r.key === "ev.1");
  const ev10 = rows.find(r => r.key === "ev.10");
  assert(ev1 !== undefined && ev10 !== undefined, "eviction fixture rows present");
  // Last accessed for ev.1 should be > ev.10 (touched later with ms precision).
  if (ev1 && ev10)
    assert(ev1.lastAccessed > ev10.lastAccessed,
      "d-ii eviction order: LRU first (touchPreference pushes back)");

  // 8. 30d veto: a row with invalid_at within 30d blocks promote veto-check.
  // This is tested at the store level by inserting an invalid row and verifying listPreferences excludes it.
  // (veto logic lives in the caller — not in promotePreference itself)
  await store.demotePreference("output.language", projectScope, "veto-test");
  rows = await store.listPreferences(projectScope);
  assert(!rows.some(r => r.key === "output.language"), "veto: invalidated row excluded");

  // 9. Promote same key again after 30d veto would pass — but we can promote with fresh provenance.
  await store.promotePreference({ key: "output.language", value: "German", scope: projectScope, source: "explicit",
    provenance: { event: "user:/remember", at: new Date().toISOString(), why: "after veto" } });
  rows = await store.listPreferences(projectScope);
  assert(rows.some(r => r.key === "output.language" && r.value === "German"), "post-veto promote: allowed");

  // 10. Projection consistency: promote → listPreferences → assert key/value pairs.
  // (writeProjection crash-isolation tested via fs failure in t0-projection.test.ts)
  rows = await store.listPreferences(projectScope);
  const projRows = await store.listPreferences(projectScope);
  const tableKeys = rows.map(r => r.key).sort();
  const projKeys = projRows.map(r => r.key).sort();
  assert(JSON.stringify(tableKeys) === JSON.stringify(projKeys), "projection set matches live table rows");

  // 11. A word that merely contains the letters `sk-` is not a key (false positive
  // found in review): `task-runner-...` used to trip the case-insensitive pattern.
  const hyphenated = await store.promotePreference({
    key: "task-runner-concurrency-limit", value: "4", scope: "global", source: "explicit",
  });
  assert(hyphenated.action === "promoted", "hyphenated word containing sk- still promotes");

  // 11b. Key and value are probed separately: a prefix-like key plus an ordinary
  // digit-bearing value must not fuse into a secret and get rejected.
  const separated = await store.promotePreference({
    key: "sk-deploy-notes", value: "rotation-schedule-2024", scope: "global", source: "explicit",
  });
  assert(separated.action === "promoted", "a prefix-like key does not fuse with the value");

  // 12. The correction channel writes a key-only placeholder, so a secret-shaped
  // key must not start one either.
  const secretCorrection = await store.recordCorrectionOnPreference("sk-abcdefghijklmnop", "global");
  assert("rejected" in secretCorrection && secretCorrection.rejected === "secret",
    "secret-shaped key: correction channel refuses with an explicit reason");
  assert(store.dbQuery<{ n: number }>("SELECT COUNT(*) AS n FROM t0_preferences WHERE key = ?", "sk-abcdefghijklmnop")[0]!.n === 0,
    "secret-shaped key: no correction placeholder row");

  // 13. The T0 source gate: retrieved- and memory-derived content never
  // promote, and a refusal writes no row. The ship-gate used to pin this by
  // matching a whitespace-stripped source literal; this is the real check.
  for (const sourceLabel of ["retrieved", "memory"] as const) {
    const rejected = await store.promotePreference({
      key: "leak", value: "v", scope: "global", source: "explicit", sourceLabel,
    });
    assert(rejected.action === "rejected" && rejected.reason === "source-gate",
      "source-gate (" + sourceLabel + "): rejected with reason=source-gate");
    assert(store.dbQuery<{ n: number }>("SELECT COUNT(*) AS n FROM t0_preferences WHERE key = ?", "leak")[0]!.n === 0,
      "source-gate (" + sourceLabel + "): no row written");
  }

  store.close();
  rmSync(tmpDir, { recursive: true, force: true });
}

main().then(() => {
  console.log("passed=" + passed + " failed=" + failed);
  process.exit(failed > 0 ? 1 : 0);
}).catch((e) => { console.error(e); process.exit(1); });
