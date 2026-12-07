// The preregistered OF look ledger is an append-only file at the repo root
// (`eval-looks.json`). The real ledger is on the `release-ledger` branch; main's copy
// stopped at the switch and is no longer updated. The release workflow restores
// the branch copy here and commits the appended row back. Calibration and reset
// only change this local file. It records one row per release-grade peek so the OF
// alpha-spending sequence survives across runs without depending on local
// `.ship-gate/` state.
//
// Write policy (why ordinary runs never write it):
// - merge-gate / CI runs set ANS_EVAL_NO_LOOK=1 -> read-only, never spend a look;
// - only a release-grade peek sets ANS_EVAL_LOOKS_WRITE=1 -> appends exactly one row.
// Reading always happens, so the caller computes the next look number from committed state.
// Reading also opens the corpus beside it (eval-golden.json) to drop a `golden`
// block a pre-split checkout left behind, and writes one stderr line when it does.
//
// Design: reads are fail-closed — a missing or unreadable file, bad JSON, a root
// that is not a plain object (an array or null included), a `looks` that is not
// an array, an unknown `schema`, or a row that is not an object or lacks string
// `key`/`at` throws, because the next append would otherwise erase committed rows.
// Design: writes are atomic — the bytes go to `<file>.<pid>.tmp` beside the
// ledger and are renamed over it, so a failed write leaves the old file as it
// was; no .bak and no fsync, because git is the backup and the release workflow's
// commit to `release-ledger` is the commit point.
//
// Compaction: a hard row cap keeps the row list bounded; when exceeded the oldest
// rows are dropped and the SHA-256 of the pre-compaction row set is preserved in `compaction`.
import { createHash } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeStderr } from "../stderr";
import { canonicalize } from "@anysearch-cli/retriever";
import { GOLDEN_FILE } from "./corpus-files";
import { readGoldenFile } from "./golden-file";

export const LOOKS_LEDGER_SCHEMA = "anysearch/eval-looks@2";
export const LOOKS_LEDGER_LEGACY_SCHEMA = "anysearch/eval-looks@1";
export const LOOKS_LEDGER_MAX_ROWS = 50;

export interface LooksLedgerEntry {
  key: string; // datasetFingerprint + ":" + holdoutFingerprint
  at: string; // ISO timestamp of the peek
  look: number; // the OF look number this row spent
  verdict: string; // gate verdict at that look; which one pairs with which exitCode is in LOOK_PAIRINGS
  exitCode: number; // gate exit code (0 pass/warn, 1 publish-red, 2 unverifiable, 12 mismatch)
  integrity?: string; // pass | failed when written (lookRowError enforces it); a row from an older ledger may have none
  commit?: string; // the CI commit this peek ran on, not the commit that lands the row
  runUrl?: string; // the Actions run that produced the verdict
  kMax?: number; // the OF k_max in force when the look was spent
}

// Which verdict may sit beside which exit code. A row that does not pair would
// record a state the gate cannot produce, so the writer refuses it outright:
// exit 0 is pass or warn, 1 and 2 are fail, 12 is fail or fingerprint_mismatch.
// This table is the one copy of the rule; the row comments point here.
const LOOK_PAIRINGS: Readonly<Record<number, readonly string[]>> = {
  0: ["pass", "warn"],
  1: ["fail"],
  2: ["fail"],
  12: ["fail", "fingerprint_mismatch"],
};

// null when the pair is one the gate can actually return, else the reason it is not.
function pairingError(exitCode: number, verdict: string): string | null {
  const allowed = LOOK_PAIRINGS[exitCode];
  if (!allowed) {
    return "eval-looks: exit code " + exitCode + " has no pairing (expected 0, 1, 2 or 12)";
  }
  if (!allowed.includes(verdict)) {
    return "eval-looks: verdict " + JSON.stringify(verdict) + " does not pair with exit code " + exitCode
      + " (allowed: " + allowed.join(" | ") + ")";
  }
  return null;
}

// Why a new row may not be written: it has no integrity verdict, or its verdict
// does not pair with its exit code. null means the row is writable. Reads stay
// tolerant (a legacy @1 row never had the field); this check guards the writer.
export function lookRowError(row: Pick<LooksLedgerEntry, "exitCode" | "verdict" | "integrity">): string | null {
  if (row.integrity !== "pass" && row.integrity !== "failed") {
    return "eval-looks: a row needs integrity \"pass\" or \"failed\", got " + JSON.stringify(row.integrity ?? null);
  }
  return pairingError(row.exitCode, row.verdict);
}

export interface LooksLedgerCompaction {
  at: string;
  droppedRows: number;
  preCompactionHash: string; // sha256 of the pre-compaction rows (canonical JSON)
  cap: number;
  // The largest look each key had spent before its rows were dropped. Without
  // this, a key whose rows all fall off the cap would start again at look 1 and
  // reuse numbers the history already spent. One entry per key, so it grows only
  // when a fingerprint changes; the row cap does not trim it. Optional: ledgers
  // compacted before it existed carry no map, and their keys fall back to the
  // rows still present.
  keyMaxLook?: Record<string, number>;
}

export interface LooksLedger {
  schema: string;
  looks: LooksLedgerEntry[];
  compaction?: LooksLedgerCompaction;
  // Tolerant Reader — unknown root fields ride on the object
  // verbatim so a read->modify->write cycle never strips fields the writer does
  // not model (the schema_version:1 sentinel was lost exactly this way).
  [key: string]: unknown;
}

export function emptyLooksLedger(): LooksLedger {
  return { schema: LOOKS_LEDGER_SCHEMA, looks: [] };
}

type CorpusCheck =
  | { ok: true; rows: Map<string, unknown> }
  | { ok: false; reason: string };

// The corpus's rows by id when readGoldenFile accepts the file, else its reason.
function checkCorpus(file: string): CorpusCheck {
  try {
    return { ok: true, rows: new Map(readGoldenFile(file).entries.map((e) => [e.id, e])) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

// The row ids a ledger's `golden` block still claims. Anything the corpus beside
// the ledger lacks would be lost when that block is dropped.
function goldenBlockIds(value: unknown): string[] {
  const entries = (value as { entries?: unknown } | undefined)?.entries;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry) => {
    const id = (entry as { id?: unknown } | undefined)?.id;
    return typeof id === "string" ? [id] : [];
  });
}

// The rows a ledger's `golden` block and the corpus both claim but describe
// differently — every field compared, so a changed tombstone or provenance
// counts as a disagreement too.
function goldenBlockDrift(value: unknown, rows: Map<string, unknown>): string[] {
  const entries = (value as { entries?: unknown } | undefined)?.entries;
  if (!Array.isArray(entries)) return [];
  const drifted: string[] = [];
  for (const entry of entries) {
    const id = (entry as { id?: unknown } | undefined)?.id;
    if (typeof id !== "string" || !rows.has(id)) continue;
    if (canonicalize(entry) !== canonicalize(rows.get(id))) drifted.push(id);
  }
  return drifted;
}

function hashRows(rows: LooksLedgerEntry[]): string {
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

// Accepts the legacy @1 shape ({key, at}) and upgrades it to @2. `quiet` skips
// the transitional golden-block line, for a second read of the same file.
export function readLooksLedger(file: string, options: { quiet?: boolean } = {}): LooksLedger {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    throw new Error("eval-looks: cannot read " + file + ": " + (e.code ?? e.message));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error("eval-looks: invalid JSON in " + file + ": " + (err as Error).message);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("eval-looks: root must be an object in " + file);
  }
  const parsedRoot = parsed as Record<string, unknown>;
  const schema = parsedRoot.schema;
  if (schema !== LOOKS_LEDGER_SCHEMA && schema !== LOOKS_LEDGER_LEGACY_SCHEMA) {
    throw new Error("eval-looks: unknown schema " + JSON.stringify(schema) + " in " + file
      + " (expected " + LOOKS_LEDGER_SCHEMA + " or " + LOOKS_LEDGER_LEGACY_SCHEMA + ")");
  }
  if (!Array.isArray(parsedRoot.looks)) {
    throw new Error("eval-looks: looks must be an array in " + file);
  }
  // Transitional: no writer produces a `golden` block any more, so this only
  // cleans a checkout made before the split — delete it once none can exist. The
  // corpus wins: drop the block, naming the rows that disagree on stderr. The
  // parsed object is copied, never mutated.
  let j = parsedRoot;
  const note = options.quiet ? () => {} : writeStderr;
  if (parsedRoot.golden !== undefined) {
    const corpus = join(dirname(file), GOLDEN_FILE);
    const check = checkCorpus(corpus);
    if (!check.ok) {
      note("[eval] keeping the golden block in " + file + " — " + corpus + ": " + check.reason + "\n");
    } else {
      const known = check.rows;
      const lost = goldenBlockIds(parsedRoot.golden).filter((id) => !known.has(id));
      if (lost.length > 0) {
        note("[eval] keeping the golden block in " + file + " — " + corpus + " has no row for " + lost.join(", ") + "; add them to the corpus or drop them from the ledger\n");
      } else {
        const drifted = goldenBlockDrift(parsedRoot.golden, known);
        const { golden: _stale, ...rest } = parsedRoot;
        j = rest;
        note("[eval] dropping the golden block in " + file + " — the corpus lives in " + corpus
          + (drifted.length > 0 ? "; rows that disagree: " + drifted.join(", ") : "") + "\n");
      }
    }
  }
  const rows = j.looks as unknown[];
  const looks: LooksLedgerEntry[] = [];
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("eval-looks: row " + (i + 1) + " must be an object in " + file);
    }
    const row = raw as Record<string, unknown>;
    if (typeof row.key !== "string" || typeof row.at !== "string") {
      throw new Error("eval-looks: row " + (i + 1) + " needs string key and at in " + file);
    }
    // A field that is there but of the wrong type is corrupt, not absent: the
    // defaults below are only for the legacy @1 row that never carried them.
    if (row.look !== undefined && typeof row.look !== "number") {
      throw new Error("eval-looks: row " + (i + 1) + " look must be a number in " + file);
    }
    if (row.verdict !== undefined && typeof row.verdict !== "string") {
      throw new Error("eval-looks: row " + (i + 1) + " verdict must be a string in " + file);
    }
    if (row.exitCode !== undefined && typeof row.exitCode !== "number") {
      throw new Error("eval-looks: row " + (i + 1) + " exitCode must be a number in " + file);
    }
    // Row-level Tolerant Reader: fields the normalizer does not model ride
    // through the spread instead of being rebuilt away.
    looks.push({
      ...row,
      key: row.key,
      at: row.at,
      look: typeof row.look === "number" ? row.look : 0,
      verdict: typeof row.verdict === "string" ? row.verdict : "unknown",
      exitCode: typeof row.exitCode === "number" ? row.exitCode : -1,
    } as LooksLedgerEntry);
  }
  // A compaction's per-key high-water marks, validated. A non-object map or a
  // value that is not a finite number is corrupt: used unchecked, it makes
  // Math.max return NaN, the key falls back to its row count (zero once its rows
  // were dropped) and the next append reuses a spent look number.
  function checkKeyMaxLook(value: unknown): Record<string, number> | undefined {
    if (value === undefined) return undefined;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("eval-looks: compaction.keyMaxLook must be an object in " + file);
    }
    const map: Record<string, number> = {};
    for (const [key, look] of Object.entries(value)) {
      if (typeof look !== "number" || !Number.isFinite(look)) {
        throw new Error("eval-looks: compaction.keyMaxLook[" + JSON.stringify(key) + "] must be a finite number in " + file);
      }
      map[key] = look;
    }
    return map;
  }

  // Spread the parsed object first so every unknown root field keeps its
  // original position, then override the managed keys with normalized values.
  // A legacy @1 read comes back as @2, so the next write persists the upgrade.
  const compaction = j.compaction && typeof j.compaction === "object" ? j.compaction as LooksLedgerCompaction : undefined;
  const keyMaxLook = compaction ? checkKeyMaxLook(compaction.keyMaxLook) : undefined;
  return {
    ...j,
    schema: LOOKS_LEDGER_SCHEMA,
    looks,
    ...(compaction ? { compaction: { ...compaction, ...(keyMaxLook ? { keyMaxLook } : {}) } } : {}),
  } as LooksLedger;
}

// The look number already spent for this key: the largest one any row for it
// still in the file carries, or the largest one `compaction.keyMaxLook` kept
// after that key's rows were dropped, whichever is higher. A key with no
// positive number anywhere falls back to its row count (a legacy @1 row, or a
// hand-edited 0). nextLook and isLookStale both read this, so the number a run
// computes and the number it later checks against share one basis.
function spentLook(ledger: LooksLedger, key: string): number {
  const rows = ledger.looks.filter((l) => l.key === key);
  const inFile = rows.reduce((max, row) => Math.max(max, row.look), 0);
  const known = Math.max(inFile, ledger.compaction?.keyMaxLook?.[key] ?? 0);
  if (known > 0) return known;
  return rows.length;
}

export function nextLook(ledger: LooksLedger, key: string): number {
  return spentLook(ledger, key) + 1;
}

// True when the ledger moved while the run was evaluating, so the look number
// computed before the run is stale. Writing it would overwrite another writer's
// row and spend the same look number twice. The basis is spentLook's number —
// the largest this key spent, kept across compaction — not the row count: a
// compaction drops a row and another writer adds one, so the count stays the
// same while the look number changes. An appended row and a calibrate reset
// change the number too. A compaction that drops only older rows of this key
// leaves its highest number alone, and that is not stale — the run computed from
// that same number.
export function isLookStale(ledger: LooksLedger, key: string, look: number): boolean {
  return spentLook(ledger, key) !== look - 1;
}

// Append one peek row; compact when the cap is exceeded, preserving the pre-compaction hash.
export function appendLook(ledger: LooksLedger, entry: LooksLedgerEntry, now: string): LooksLedger {
  const rows = [...ledger.looks, entry];
  // The spread carries every unknown root field through the write —
  // rebuilding the object field-by-field is how the schema_version:1 sentinel
  // got stripped.
  if (rows.length <= LOOKS_LEDGER_MAX_ROWS) {
    return { ...ledger, schema: LOOKS_LEDGER_SCHEMA, looks: rows };
  }
  const preCompactionHash = hashRows(rows);
  const droppedRows = rows.slice(0, rows.length - LOOKS_LEDGER_MAX_ROWS);
  // Keep each dropped key's highest look so it cannot be spent twice after its
  // rows are gone; an earlier compaction's map rides along.
  const keyMaxLook: Record<string, number> = { ...(ledger.compaction?.keyMaxLook ?? {}) };
  for (const row of droppedRows) {
    keyMaxLook[row.key] = Math.max(keyMaxLook[row.key] ?? 0, row.look);
  }
  return {
    ...ledger,
    schema: LOOKS_LEDGER_SCHEMA,
    looks: rows.slice(-LOOKS_LEDGER_MAX_ROWS),
    compaction: { at: now, droppedRows: droppedRows.length, preCompactionHash, cap: LOOKS_LEDGER_MAX_ROWS, keyMaxLook },
  };
}

// Atomic: write the whole document to a temp file beside the ledger, then
// rename it over. A failure at either step removes the temp file and throws
// with the old file untouched.
export function writeLooksLedger(file: string, ledger: LooksLedger): void {
  const tmp = file + "." + process.pid + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify(ledger, null, 2) + "\n", "utf8");
    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // could not remove it (a directory sits there, permissions, already gone);
      // the write failure is what matters
    }
    throw err;
  }
}

// Every field the row was written with, compared one by one against the row that
// reads back. `absent` stands in for a missing or undefined value: canonicalize
// refuses undefined, and a key JSON.stringify dropped is a difference.
function rowDrift(expected: LooksLedgerEntry, actual: LooksLedgerEntry): string[] {
  const e = expected as unknown as Record<string, unknown>;
  const a = actual as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(e), ...Object.keys(a)]);
  const form = (obj: Record<string, unknown>, key: string): string =>
    Object.hasOwn(obj, key) && obj[key] !== undefined ? canonicalize(obj[key]) : "absent";
  return [...keys].filter((key) => form(e, key) !== form(a, key));
}

// Read the file back and compare the row just appended, field by field. A
// write that reports success but lands something else (a truncated document, a
// concurrent writer, a wrong serializer) would otherwise sit in the ledger as
// evidence nobody checks. The row is found by this key and this look number, so
// a row another writer slipped in between the write and the read is never
// mistaken for ours. Throwing leaves the file exactly as written, for a human to
// look at.
export function verifyAppendedLook(file: string, key: string, entry: LooksLedgerEntry): void {
  const readBack = readLooksLedger(file, { quiet: true });
  const row = readBack.looks.filter((l) => l.key === key && l.look === entry.look).pop();
  if (!row) {
    throw new Error("eval-looks: the row for " + key + " at look " + entry.look + " is not in " + file + " after the write"
      + "; the file is left as it is for a human to inspect");
  }
  const drift = rowDrift(entry, row);
  if (drift.length > 0) {
    throw new Error("eval-looks: the row for " + key + " did not read back as written (" + drift.join(", ")
      + " differ) in " + file + "; the file is left as it is for a human to inspect");
  }
}
