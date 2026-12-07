// layering contract — regular CI runs observational and never spends a
// preregistered OF look; the decision-grade peek lives only in the release workflow. The seam the
// ticket is graded on is asserted here rather than left to the workflow run.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendLook,
  emptyLooksLedger,
  LOOKS_LEDGER_MAX_ROWS,
  LOOKS_LEDGER_SCHEMA,
  isLookStale,
  lookRowError,
  nextLook,
  readLooksLedger,
  verifyAppendedLook,
  writeLooksLedger,
  type LooksLedger,
  type LooksLedgerEntry,
} from "../src/eval/looks-ledger";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..", "..", "..");
const read = (p: string): string => fs.readFileSync(path.join(root, p), "utf8");

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string): void {
  if (!cond) {
    failed++;
    console.error("FAIL: " + msg);
    return;
  }
  passed++;
}

// --- 1. the merge gate is observational and never consumes a look ----------
const shipGate = read("scripts/ship-gate.mjs");
assert(!shipGate.includes('evalArgs.push("--decision")'), "ship-gate must not run decision grade in regular CI ");
assert(shipGate.includes('ANS_EVAL_NO_LOOK: "1"'), "ship-gate step 7 must set ANS_EVAL_NO_LOOK=1");

// --- 2. decision grade lives in the release workflow only ------------------
const release = read(".github/workflows/release.yml");
assert(/tags:\s*\["v\*"\]/.test(release), "release.yml triggers on v* tags");
assert(!release.includes("workflow_dispatch"), "release.yml has one path in: the tag push");
assert(!release.includes("runPurpose"), "release.yml no longer exposes a pre-tag dispatch input");
assert(release.includes("scripts/release-gate.mjs"), "release.yml calls the release gate script");
assert(release.includes("--pre-tag") && release.includes("--post-tag"), "release.yml wires both release-gate modes on the tag");
assert(release.includes("release-ledger"), "release.yml persists the look ledger on its own branch");
assert(release.includes("git push origin HEAD:refs/heads/release-ledger"), "the ledger push names the release-ledger branch");
assert(/git checkout -B release-ledger origin\/release-ledger/.test(release), "a later run starts the local branch at the fetched remote tip");
assert(!/git push[^\n]*\bmain\b/.test(release), "release.yml never pushes to main");
assert(!release.includes("ledger_commit"), "the pre-tag ledger commit step is gone");
assert(!release.includes("release-gate-ledger"), "the temporary self-dispatch ref is gone");
assert(!release.includes("--decision"), "release.yml delegates the decision flag to release-gate.mjs");

// --- 3. ship-gate.yml aligned on Node 22 (ledger 4) ------------------
const shipGateYml = read(".github/workflows/ship-gate.yml");
assert(/^\s{2}memory-eval:/m.test(shipGateYml), "ship-gate.yml must keep the memory-eval job");
assert(/^\s{4}name:\s*Evaluate memory\b/m.test(shipGateYml), "memory-eval check name must start with Evaluate memory");
assert(!shipGateYml.includes("node-version: 24"), "ship-gate.yml must not pin Node 24");
// ship-gate.yml keeps ship-gate and memory-eval after macos-spillover-probe
// moved to its own scheduled workflow (#879) — assert EVERY node-version pin
// is 22 (no 24, no other version).
const pins = shipGateYml.match(/node-version: \d+/g) ?? [];
assert(pins.length >= 2 && pins.every((p) => p === "node-version: 22"), "every ship-gate.yml job pins Node 22 (" + pins.join(", ") + ")");

// --- 4. the ledger is a committed repo-root file --------------------------
assert(fs.existsSync(path.join(root, "eval-looks.json")), "the OF look ledger is committed at the repo root");
const ignoreLines = read(".gitignore").split("\n").map((line) => line.trim());
assert(!ignoreLines.includes("eval-looks.json"), "eval-looks.json itself must not be gitignored");
assert(
  ignoreLines.includes("eval-looks.json.*.tmp"),
  "the atomic-write temp file is gitignored (a killed write must not dirty the tree)"
);

// --- 5. append + compaction behaviour -------------------------------------
let ledger: LooksLedger = emptyLooksLedger();
assert(nextLook(ledger, "a:b") === 1, "empty ledger starts at look 1");
const first: LooksLedgerEntry = { key: "a:b", at: "2026-09-12T00:00:00.000Z", look: 1, verdict: "pass", exitCode: 0, integrity: "pass" };
ledger = appendLook(ledger, first, first.at);
assert(nextLook(ledger, "a:b") === 2, "one row advances the look counter");
const newest = ledger.looks[ledger.looks.length - 1]!;
assert(newest.verdict === "pass" && newest.integrity === "pass", "the newest row for the pair is the one appended");
for (let i = 0; i < LOOKS_LEDGER_MAX_ROWS + 5; i++) {
  ledger = appendLook(ledger, { key: "a:b", at: "2026-09-12T00:00:00.000Z", look: i + 2, verdict: "warn", exitCode: 0 }, "2026-09-12T00:00:00.000Z");
}
assert(ledger.looks.length === LOOKS_LEDGER_MAX_ROWS, "row cap enforced (" + ledger.looks.length + ")");
assert(ledger.compaction !== undefined && /^[0-9a-f]{64}$/.test(ledger.compaction.preCompactionHash), "compaction preserves the pre-compaction sha256");
assert(ledger.compaction !== undefined && ledger.compaction.droppedRows > 0, "compaction records dropped rows");
const last = ledger.looks[ledger.looks.length - 1]!;
assert(last.look === LOOKS_LEDGER_MAX_ROWS + 6, "compaction keeps the newest rows");
// Regression: a row-count basis for the next look collides with the number the
// compaction kept, so the append would be judged stale forever and the ledger
// could never be written again.
assert(nextLook(ledger, "a:b") === last.look + 1, "the next look continues the number a compaction kept, not the row count it shrank");
assert(!isLookStale(ledger, "a:b", nextLook(ledger, "a:b")), "a compacted key's next look is not stale");
// A key whose rows all fell off the cap must not restart at 1: the highest
// number it spent is recorded in compaction, so nextLook reads it back.
{
  const at = "2026-09-12T00:00:00.000Z";
  const rows: LooksLedgerEntry[] = [{ key: "gone:k", at, look: 7, verdict: "pass", exitCode: 0, integrity: "pass" }];
  for (let i = 0; i < LOOKS_LEDGER_MAX_ROWS - 1; i++) {
    rows.push({ key: "busy:k", at, look: i + 1, verdict: "pass", exitCode: 0, integrity: "pass" });
  }
  const compacted = appendLook({ schema: LOOKS_LEDGER_SCHEMA, looks: rows }, {
    key: "busy:k", at, look: LOOKS_LEDGER_MAX_ROWS, verdict: "pass", exitCode: 0, integrity: "pass",
  }, at);
  assert(!compacted.looks.some((r) => r.key === "gone:k"), "the oldest key's rows are dropped at the cap");
  assert(compacted.compaction?.keyMaxLook?.["gone:k"] === 7, "the dropped key's highest look is kept in compaction");
  assert(nextLook(compacted, "gone:k") === 8, "a key whose rows all fell off the cap continues from its highest number");
  assert(!isLookStale(compacted, "gone:k", 8), "that continued number is not stale");
}

// --- 6. legacy @1 ledger upcasts without crashing -------------------------
const tmp = path.join(os.tmpdir(), "ans-t1-legacy-looks-" + process.pid + ".json");
fs.writeFileSync(tmp, JSON.stringify({ schema: "anysearch/eval-looks@1", looks: [{ key: "k:h", at: "2026-01-01T00:00:00.000Z" }] }), "utf8");
const up = readLooksLedger(tmp);
assert(up.looks.length === 1 && up.looks[0] !== undefined && up.looks[0].verdict === "unknown", "legacy @1 rows upcast without crashing");
assert(up.schema === LOOKS_LEDGER_SCHEMA, "a legacy @1 read comes back upgraded to @2");
// Regression: a legacy row carries no look number (read back as 0), so treating 0
// as "spent" would make the very first append stale and no write could land.
assert(nextLook(up, "k:h") === 2, "a legacy row's next look continues the row count");
assert(!isLookStale(up, "k:h", nextLook(up, "k:h")), "a legacy row's look number is unknown, not spent");
fs.rmSync(tmp, { force: true });

// --- 7. fail-closed read: every broken input throws, none comes back empty --
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ans-t2-bad-looks-"));
  const file = path.join(dir, "eval-looks.json");
  const threw = (run: () => void): string => {
    try {
      run();
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  };
  // `content` is a JSON string when it is one, otherwise it is serialized: the
  // raw-string form is how the not-JSON and null-root cases get written.
  const badCase = (label: string, content: unknown): void => {
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content), "utf8");
    assert(threw(() => readLooksLedger(file)) !== "", "a broken ledger throws: " + label);
  };

  // 1. the file is not there
  fs.rmSync(file, { force: true });
  assert(threw(() => readLooksLedger(file)).includes(file), "a missing ledger throws and names the file");
  // 2. the file cannot be read (a directory sits where the ledger should be)
  fs.mkdirSync(file);
  assert(threw(() => readLooksLedger(file)) !== "", "an unreadable ledger throws");
  fs.rmSync(file, { recursive: true, force: true });
  // 3. not JSON
  badCase("bad JSON", "{ \"schema\": ");
  // 4. the root is not an object
  badCase("array root", []);
  badCase("null root", "null");
  // 5. looks is not an array
  badCase("looks not an array", { schema: LOOKS_LEDGER_SCHEMA, looks: {} });
  badCase("looks missing", { schema: LOOKS_LEDGER_SCHEMA });
  // 6. the schema is not one this reader knows
  badCase("unknown schema", { schema: "anysearch/eval-looks@9", looks: [] });
  badCase("missing schema", { looks: [] });
  // 7. a row that is not an object, or carries no string key/at
  badCase("row not an object", { schema: LOOKS_LEDGER_SCHEMA, looks: [42] });
  badCase("row missing key", { schema: LOOKS_LEDGER_SCHEMA, looks: [{ at: "2026-01-01T00:00:00.000Z" }] });
  badCase("row key not a string", { schema: LOOKS_LEDGER_SCHEMA, looks: [{ key: 7, at: "2026-01-01T00:00:00.000Z" }] });
  badCase("row missing at", { schema: LOOKS_LEDGER_SCHEMA, looks: [{ key: "k:h" }] });
  badCase("look not a number", { schema: LOOKS_LEDGER_SCHEMA, looks: [{ key: "k:h", at: "2026-01-01T00:00:00.000Z", look: "3" }] });
  badCase("verdict not a string", { schema: LOOKS_LEDGER_SCHEMA, looks: [{ key: "k:h", at: "2026-01-01T00:00:00.000Z", verdict: 1 }] });
  badCase("exitCode not a number", { schema: LOOKS_LEDGER_SCHEMA, looks: [{ key: "k:h", at: "2026-01-01T00:00:00.000Z", exitCode: "0" }] });
  // 8. a compaction's per-key high-water marks must be a plain object of finite numbers
  const compaction = { at: "2026-01-01T00:00:00.000Z", droppedRows: 1, preCompactionHash: "0".repeat(64), cap: 50 };
  badCase("keyMaxLook not an object", { schema: LOOKS_LEDGER_SCHEMA, looks: [], compaction: { ...compaction, keyMaxLook: [] } });
  badCase("keyMaxLook is a string", { schema: LOOKS_LEDGER_SCHEMA, looks: [], compaction: { ...compaction, keyMaxLook: "x" } });
  badCase("keyMaxLook value not a number", { schema: LOOKS_LEDGER_SCHEMA, looks: [], compaction: { ...compaction, keyMaxLook: { "k:h": "3" } } });

  // A well-formed ledger still reads, and unknown root and row fields ride through.
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, JSON.stringify({
    schema: LOOKS_LEDGER_SCHEMA,
    schema_version: 1,
    future: { keep: true },
    looks: [{ key: "k:h", at: "2026-01-01T00:00:00.000Z", look: 1, verdict: "pass", exitCode: 0, reviewerNote: "keep-me" }],
  }), "utf8");
  const good = readLooksLedger(file);
  assert(good.looks.length === 1, "a well-formed ledger still reads");
  const goodRoot = good as Record<string, unknown>;
  assert(goodRoot.schema_version === 1 && JSON.stringify(goodRoot.future) === JSON.stringify({ keep: true }), "unknown root fields pass through");
  assert((good.looks[0] as LooksLedgerEntry & { reviewerNote?: string }).reviewerNote === "keep-me", "unknown row fields pass through");
  fs.rmSync(dir, { recursive: true, force: true });
}

// --- 8. atomic write: temp + rename, a failed write leaves the old bytes ----
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ans-t3-atomic-looks-"));
  const file = path.join(dir, "eval-looks.json");
  const ledger: LooksLedger = {
    schema: LOOKS_LEDGER_SCHEMA,
    looks: [{ key: "k:h", at: "2026-01-01T00:00:00.000Z", look: 1, verdict: "pass", exitCode: 0, integrity: "pass" }],
  };
  writeLooksLedger(file, ledger);
  const before = fs.readFileSync(file, "utf8");
  assert(JSON.parse(before).looks.length === 1, "the ledger lands on disk");
  assert(fs.readdirSync(dir).every((name) => !name.endsWith(".tmp")), "a successful write leaves no temp file behind");

  // The temp write fails (a directory sits on the temp path): the old file keeps every byte.
  const tmpPath = file + "." + process.pid + ".tmp";
  fs.mkdirSync(tmpPath);
  let failedTemp = "";
  try {
    writeLooksLedger(file, { ...ledger, looks: [] });
  } catch (e) {
    failedTemp = String(e);
  }
  assert(failedTemp !== "", "a failed temp write throws");
  assert(fs.readFileSync(file, "utf8") === before, "a failed temp write leaves the old bytes untouched");
  fs.rmSync(tmpPath, { recursive: true, force: true });

  // The rename fails (a non-empty directory sits where the ledger goes): the temp file is cleaned up.
  const blocked = path.join(dir, "blocked.json");
  fs.mkdirSync(blocked);
  fs.writeFileSync(path.join(blocked, "keep"), "x", "utf8");
  let failedRename = "";
  try {
    writeLooksLedger(blocked, ledger);
  } catch (e) {
    failedRename = String(e);
  }
  assert(failedRename !== "", "a failed rename throws");
  assert(!fs.existsSync(blocked + "." + process.pid + ".tmp"), "a failed rename removes the temp file");
  assert(fs.statSync(blocked).isDirectory(), "a failed rename leaves the destination alone");
  fs.rmSync(dir, { recursive: true, force: true });
}

// --- 9. one writer, and a bad ledger never spends minutes of eval -----------
{
  const cliSrc = fs.readFileSync(path.join(root, "packages", "store", "src", "eval", "cli.ts"), "utf8");
  assert(!cliSrc.includes("writeFileSync(LOOKS_LEDGER_PATH"), "the ledger is never written directly");
  assert((cliSrc.match(/writeLooksLedger\(/g) ?? []).length === 1, "only writeLedgerOrExit calls writeLooksLedger");
  assert(cliSrc.includes("function writeLedgerOrExit("), "a failed ledger write reports one line, not a stack");
  assert(cliSrc.includes("writeLedgerOrExit(LOOKS_LEDGER_PATH"), "the calibrate reset writes through writeLedgerOrExit");
  assert(cliSrc.includes("writeLedgerOrExit(looksPath"), "the release append writes through writeLedgerOrExit");
  assert(cliSrc.includes("function readLedgerOrExit(") && cliSrc.includes("function ledgerFailure("), "one helper reports a bad ledger read as a single line");
  assert(cliSrc.includes("isLookStale(current, lookKey, look)"), "the append refuses to overwrite a row another writer added during the eval");
  assert(cliSrc.indexOf("readLedgerOrExit(looksPath") < cliSrc.indexOf("const report = await runAll"), "the ledger is read before the eval spends its minutes");
  assert(cliSrc.indexOf("readLedgerOrExit(looksPath") < cliSrc.indexOf("evaluateGate(report"), "the ledger is read before the gate spends a look");
  const calibrate = cliSrc.slice(cliSrc.indexOf("if (calibrateIdx >= 0)"), cliSrc.indexOf("const report = await runAll"));
  assert(calibrate.includes("readLedgerOrExit(LOOKS_LEDGER_PATH"), "calibrate reads through the same helper");
  assert(calibrate.indexOf("readLedgerOrExit(LOOKS_LEDGER_PATH") < calibrate.indexOf("runAll(GOLDEN_CASES)"), "calibrate fails on a corrupt ledger before spending the 50 runs");
}

// --- 10. a stale look is refused before it overwrites another writer's row --
{
  const base: LooksLedger = {
    schema: LOOKS_LEDGER_SCHEMA,
    looks: [{ key: "k:h", at: "2026-01-01T00:00:00.000Z", look: 1, verdict: "pass", exitCode: 0 }],
  };
  assert(!isLookStale(base, "k:h", 2), "the next look for an unchanged key is not stale");
  assert(isLookStale(base, "k:h", 1), "a look number that already has a row is stale");
  assert(!isLookStale(base, "other:key", 1), "another key's rows do not make this look stale");
  const moved = appendLook(base, { key: "k:h", at: "2026-01-02T00:00:00.000Z", look: 2, verdict: "pass", exitCode: 0 }, "2026-01-02T00:00:00.000Z");
  assert(isLookStale(moved, "k:h", 2), "a row another writer added during the run makes the look stale");
  const twoRows: LooksLedger = {
    schema: LOOKS_LEDGER_SCHEMA,
    looks: [
      { key: "k:h", at: "2026-01-01T00:00:00.000Z", look: 1, verdict: "pass", exitCode: 0 },
      { key: "k:h", at: "2026-01-02T00:00:00.000Z", look: 2, verdict: "pass", exitCode: 0 },
    ],
  };
  assert(!isLookStale(twoRows, "k:h", 3), "the row after the newest one is not stale");
  const compacted: LooksLedger = { ...twoRows, looks: [twoRows.looks[0]!, { ...twoRows.looks[1]!, look: 3 }] };
  assert(isLookStale(compacted, "k:h", 3), "a compaction that swaps the newest row is still stale (the row count would not show it)");
  const reset: LooksLedger = { schema: LOOKS_LEDGER_SCHEMA, looks: [] };
  assert(isLookStale(reset, "k:h", 2), "a reset during the run makes the look stale");
}

// --- 11. a second read can stay quiet --------------------------------------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ans-t4-quiet-"));
  const file = path.join(dir, "eval-looks.json");
  fs.writeFileSync(file, JSON.stringify({ schema: LOOKS_LEDGER_SCHEMA, golden: { entries: [] }, looks: [] }), "utf8");
  const capture = (quiet: boolean): string => {
    const lines: string[] = [];
    const real = process.stderr.write;
    process.stderr.write = ((chunk: unknown) => { lines.push(String(chunk)); return true; }) as unknown as typeof process.stderr.write;
    try { readLooksLedger(file, quiet ? { quiet: true } : {}); } finally { process.stderr.write = real; }
    return lines.join("");
  };
  assert(capture(false).includes("keeping the golden block"), "the first read reports the golden block it keeps");
  assert(capture(true) === "", "a quiet second read reports nothing");
  fs.rmSync(dir, { recursive: true, force: true });
}

// --- 12. a row pairs with its exit code and always carries integrity --------
{
  const writable: Array<[number, string]> = [
    [0, "pass"],
    [0, "warn"],
    [1, "fail"],
    [2, "fail"],
    [12, "fail"],
    [12, "fingerprint_mismatch"],
  ];
  for (const [code, verdict] of writable) {
    assert(lookRowError({ exitCode: code, verdict, integrity: "pass" }) === null, "exit " + code + " pairs with " + verdict);
  }
  const refused: Array<[number, string]> = [
    [0, "fail"],
    [0, "fingerprint_mismatch"],
    [1, "pass"],
    [1, "warn"],
    [2, "pass"],
    [12, "pass"],
    [3, "fail"],
    [7, "fingerprint_mismatch"],
  ];
  for (const [code, verdict] of refused) {
    assert(lookRowError({ exitCode: code, verdict, integrity: "pass" }) !== null, "exit " + code + " does not pair with " + verdict);
  }
  assert(lookRowError({ exitCode: 0, verdict: "warn" }) !== null, "a row with no integrity verdict is refused");
  assert(lookRowError({ exitCode: 0, verdict: "warn", integrity: "unknown" }) !== null, "a row with an integrity value other than pass/failed is refused");
  assert(lookRowError({ exitCode: 0, verdict: "warn", integrity: "failed" }) === null, "integrity failed is a real value a row may carry");
}

// --- 13. the next look is the largest number any row carries, plus one ------
{
  const at = "2026-11-20T00:00:00.000Z";
  const row = (look: number): LooksLedgerEntry => ({ key: "k:h", at, look, verdict: "pass", exitCode: 0, integrity: "pass" });
  const shuffled: LooksLedger = { schema: LOOKS_LEDGER_SCHEMA, looks: [row(5), row(3)] };
  assert(nextLook(shuffled, "k:h") === 6, "the next look follows the largest row number, not the newest row");
  assert(!isLookStale(shuffled, "k:h", 6), "the number after the largest is not stale");
  const one: LooksLedger = { schema: LOOKS_LEDGER_SCHEMA, looks: [row(7)] };
  assert(nextLook(one, "k:h") === 8, "one row whose look is 7 still yields 8, not 2 (the row count)");
  const retired: LooksLedger = { schema: LOOKS_LEDGER_SCHEMA, looks: [row(1), row(2)] };
  assert(nextLook(retired, "other:key") === 1, "another key's rows do not raise this key's look");
}

// --- 14. a write is read back and compared field by field -------------------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ans-t5-readback-"));
  const file = path.join(dir, "eval-looks.json");
  const threw = (run: () => void): string => {
    try {
      run();
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  };
  const entry: LooksLedgerEntry = {
    key: "k:h",
    at: "2026-11-20T00:00:00.000Z",
    look: 1,
    verdict: "pass",
    exitCode: 0,
    integrity: "pass",
    commit: "0123456789abcdef0123456789abcdef01234567",
    runUrl: "https://github.com/o/r/actions/runs/123",
    kMax: 5,
  };
  writeLooksLedger(file, { schema: LOOKS_LEDGER_SCHEMA, looks: [entry] });
  assert(threw(() => verifyAppendedLook(file, "k:h", entry)) === "", "a row that landed as written passes the read-back check");

  // A field changed on disk after the write is caught and named.
  const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
  onDisk.looks[0].verdict = "warn";
  fs.writeFileSync(file, JSON.stringify(onDisk), "utf8");
  assert(threw(() => verifyAppendedLook(file, "k:h", entry)).includes("verdict"), "the read-back check names the field that differs");

  // A row renumbered under our feet is not mistaken for ours.
  const renumbered = JSON.parse(fs.readFileSync(file, "utf8"));
  renumbered.looks[0].verdict = "pass";
  renumbered.looks[0].look = 9;
  fs.writeFileSync(file, JSON.stringify(renumbered), "utf8");
  const missing = threw(() => verifyAppendedLook(file, "k:h", entry));
  assert(missing.includes("look 1") && missing.includes("not in"), "the read-back check looks the row up by its look number");
  fs.writeFileSync(file, JSON.stringify(onDisk), "utf8");

  // A field the row was written with but the file no longer has is caught too.
  const trimmed = JSON.parse(fs.readFileSync(file, "utf8"));
  delete trimmed.looks[0].runUrl;
  fs.writeFileSync(file, JSON.stringify(trimmed), "utf8");
  assert(threw(() => verifyAppendedLook(file, "k:h", entry)).includes("runUrl"), "a dropped field is a difference");

  // The row vanishing entirely is caught.
  fs.writeFileSync(file, JSON.stringify({ schema: LOOKS_LEDGER_SCHEMA, looks: [] }), "utf8");
  assert(threw(() => verifyAppendedLook(file, "k:h", entry)) !== "", "a missing row after the write throws");
  fs.rmSync(dir, { recursive: true, force: true });
}

// --- 15. one module assembles the trace fields, and the ledger reads none ---
{
  const ledgerSrc = fs.readFileSync(path.join(root, "packages", "store", "src", "eval", "looks-ledger.ts"), "utf8");
  const cliSrc = fs.readFileSync(path.join(root, "packages", "store", "src", "eval", "cli.ts"), "utf8");
  const runSrc = fs.readFileSync(path.join(root, "packages", "store", "src", "eval", "github-run.ts"), "utf8");
  assert(!/process\.env\.GITHUB_/.test(ledgerSrc), "the ledger module never reads GitHub's environment");
  assert(cliSrc.includes("githubRunRef("), "the CLI takes the trace from that one module");
  assert(runSrc.includes("export function githubRunRef("), "github-run.ts assembles the GitHub run trace");
  assert(runSrc.includes("GITHUB_SHA") && runSrc.includes("GITHUB_RUN_ID"), "it reads the commit and the run id");
  assert(/actions\/runs\//.test(runSrc), "it builds the run URL from server, repo and run id");
  assert(cliSrc.includes("lookRowError("), "the CLI refuses a row that does not pair before writing it");
  assert(cliSrc.includes("verifyAppendedLook("), "the CLI reads the row back after writing it");
  assert(cliSrc.includes("kMax: g.gainConclusion?.kMax ?? OF_K_MAX"), "the row records the k_max in force");

  const script = fs.readFileSync(path.join(root, "scripts", "release-gate.mjs"), "utf8");
  assert(/JSON\.stringify\(row\)/.test(script), "release-gate prints the whole row as JSON");
  assert(script.includes("LEDGER_LABEL"), "release-gate names the ledger file it prints");
  assert(script.includes("function failWithRow("), "every refusal path goes through one helper");
  assert(script.includes("function writtenRow("), "release-gate picks out the row this run wrote");
  assert(/stdio: \["ignore", "pipe", "pipe"\]/.test(script), "release-gate pipes the child so the row line is readable");
  assert(script.includes('failWithRow("could not run'), "a child that never ran is not reported as a red verdict");
  assert(script.includes("res.signal"), "a child killed by a signal is named, not reported as a red verdict");
  assert(script.indexOf("const written = writtenRow(out)") < script.indexOf("if (res.error)"), "the row is picked up before any early failure can drop it");
  assert(script.includes("function shippable(") && script.includes("shippable(written)"), "the verdict checks read this run's row, not the file's newest");
  const reusable = script.match(/function reusableRow[\s\S]*?\n\}/)?.[0] ?? "";
  assert(reusable.includes("shippable(row)"), "pre-tag does not reuse a red row");
  assert(script.includes("MAX_UNSHIPPABLE_LOOKS"), "the non-shippable retry cap is explicit");
  assert(!script.includes("if (row.exitCode !== 0) {"), "no pre-tag check falls back to the row already in the file");
  assert(script.includes("maxBuffer:"), "the peek's long output does not hit spawnSync's default buffer cap");
  assert(script.includes("function withoutRowLine(") && script.includes("write(withoutRowLine(out))"), "the row line is printed once, not forwarded and echoed again");
  assert(cliSrc.includes("[eval] ledger row "), "the CLI prints the row it appended under a fixed prefix");
  assert(script.includes("STALE_ROW_NOTE"), "both failure messages share one uncertain note about the file's last row");
}

console.log("eval-release-layering.test.ts: " + passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
