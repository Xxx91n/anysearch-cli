// +: flaky-case quarantine ledger.
//
// A case that is environment-flaky (passes on one runner, fails on another) is quarantined by
// POLICY MARK, never by editing the golden set: the case stays in GOLDEN_CASES, so the dataset
// fingerprint is unchanged and no recalibration is triggered. The gate then excludes
// ACTIVE quarantined cases from the passRate==1 hard assertion while still reporting them.
//
// SLA: 30-day TTL, weekly expiry review, at most 2 renewals. Removing a case and
// putting it back is not new evidence and never resets the statistical budget (symmetry).
// Per-case statistical slack (majority vote / 2-sigma band) is REJECTED: on a
// deterministic assertion that is rerun-until-pass.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const QUARANTINE_SCHEMA = "anysearch/eval-quarantine@1";
// The store package, relative to the repo root. Files below build their own
// path from it, so one file moving does not silently relocate another.
export const STORE_DIR_REL = "packages/store";
// Value and readers: the live executor, the store CLI, the report script and
// the quarantine tests. `scripts/ship-gate.mjs` still spells the ledger out — a
// .mjs smoke script cannot import this module — so moving it means editing that
// one too.
export const QUARANTINE_FILE_REL = STORE_DIR_REL + "/eval-quarantine.json";
// The gate's baseline sits next to the ledger, with its own constant so neither
// file's location decides the other's. `scripts/ship-gate.mjs` and
// `scripts/release-gate.mjs` still spell this path out (a .mjs script cannot
// import this module), so moving it means editing those too.
export const BASELINE_FILE_REL = STORE_DIR_REL + "/eval-baseline.json";
export const QUARANTINE_TTL_DAYS = 30;
export const QUARANTINE_REVIEW_INTERVAL_DAYS = 7;
export const QUARANTINE_MAX_RENEWALS = 2;
// permanent known-issue conversion is a one-time exit — the ratchet
// asserts longterm is used at most once across the ledger (infinite-deferral backdoor guard).
export const QUARANTINE_MAX_LONGTERM = 1;

export interface QuarantineReview {
  at: string;
  decision: "renew" | "promote" | "retire" | "longterm";
  note: string;
}

export interface QuarantineEntry {
  id: string;
  group: string;
  reason: string;
  quarantinedAt: string;
  ttlDays: number;
  // Required on every row, longterm included: isActive and expiredEntries never
  // read a longterm row's date, but the step summary's ratchet reds one it
  // cannot parse, whatever the flag says.
  expiresAt: string;
  renewals: number;
  issueUrl?: string;
  reviews: QuarantineReview[];
  retired?: boolean;
  // longterm = permanently excluded known-issue (never expires, never gates).
  longterm?: boolean;
}

export interface QuarantineLedger {
  schema: string;
  entries: QuarantineEntry[];
}

const DAY_MS = 86_400_000;

export function plusDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * DAY_MS).toISOString();
}

export function emptyQuarantine(): QuarantineLedger {
  return { schema: QUARANTINE_SCHEMA, entries: [] };
}

interface QuarantineParse {
  // The rows a reader can use.
  ledger: QuarantineLedger;
  // What was dropped and why; empty for a clean file.
  problems: string[];
}

// One parser, two readers: readQuarantine takes the ledger and ignores the
// problems, quarantineLedgerProblem reports them and ignores the ledger. A
// second hand-written parse is how the two answers start to differ.
function parseQuarantine(raw: string): QuarantineParse {
  const empty = emptyQuarantine();
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch (err) {
    return { ledger: empty, problems: ["不是完整 JSON（" + (err instanceof Error ? err.message : String(err)) + "）"] };
  }
  if (typeof j !== "object" || j === null || Array.isArray(j)) return { ledger: empty, problems: ["顶层不是对象"] };
  const doc = j as Partial<QuarantineLedger>;
  if (doc.schema !== QUARANTINE_SCHEMA) return { ledger: empty, problems: ["schema 对不上：要 " + QUARANTINE_SCHEMA] };
  if (!Array.isArray(doc.entries)) return { ledger: empty, problems: ["entries 不是数组"] };
  const problems: string[] = [];
  const entries: QuarantineEntry[] = [];
  for (const e of doc.entries) {
    const id = (e as { id?: unknown } | null)?.id;
    if (typeof e !== "object" || e === null || typeof id !== "string") {
      problems.push("有一条条目缺 id 或不是对象");
      continue;
    }
    const row = e as QuarantineEntry;
    // A row whose expiry does not parse is never active, so keeping it would
    // read as "healthy ledger, nothing quarantined" while the row does nothing.
    // longterm gets no exemption: rows are hand-edited, and
    // scripts/quarantine-ratchet.mjs reds an unparseable or missing expiresAt
    // whatever the flag says — accepting one here would give the same ledger
    // two answers.
    if (typeof row.expiresAt !== "string" || !Number.isFinite(Date.parse(row.expiresAt))) {
      problems.push(id + ": expiresAt 不是可解析的日期");
      continue;
    }
    entries.push(row);
  }
  return { ledger: { schema: QUARANTINE_SCHEMA, entries }, problems };
}

export function readQuarantine(file: string): QuarantineLedger {
  if (!existsSync(file)) return emptyQuarantine();
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return emptyQuarantine();
  }
  return parseQuarantine(raw).ledger;
}

// Why a ledger that EXISTS could not be read; null when it is absent (absent
// means empty) or fully valid. readQuarantine treats "absent" and "unreadable"
// the same, which a search run can live with; a report cannot, because the rows
// it drops then read as rows nobody quarantined.
export function quarantineLedgerProblem(file: string): string | null {
  if (!existsSync(file)) return null;
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    return "读不出来（" + (err instanceof Error ? err.message : String(err)) + "）";
  }
  const { problems } = parseQuarantine(raw);
  if (problems.length === 0) return null;
  // A ledger that lost every row would otherwise print one clause per row on a
  // single report line.
  const head = problems.slice(0, 3).join("；");
  return problems.length > 3 ? head + "；等 " + problems.length + " 条问题" : head;
}

export function writeQuarantine(file: string, q: QuarantineLedger): void {
  writeFileSync(file, JSON.stringify(q, null, 2) + "\n", "utf8");
}

// Active = quarantined, not retired, and not past its TTL.
export function isActive(q: QuarantineLedger, id: string, now: string): boolean {
  const e = q.entries.find((x) => x.id === id);
  return !!e && !e.retired && (e.longterm === true || Date.parse(e.expiresAt) > Date.parse(now));
}

export function activeIds(q: QuarantineLedger, now: string): string[] {
  return q.entries.filter((e) => !e.retired && (e.longterm === true || Date.parse(e.expiresAt) > Date.parse(now))).map((e) => e.id);
}

export function expiredEntries(q: QuarantineLedger, now: string): QuarantineEntry[] {
  return q.entries.filter((e) => !e.retired && !e.longterm && Date.parse(e.expiresAt) <= Date.parse(now));
}

// Weekly review clock: due when the last review is older than the interval (or never reviewed).
export function reviewDue(q: QuarantineLedger, now: string): QuarantineEntry[] {
  return q.entries.filter((e) => {
    if (e.retired || e.longterm) return false;
    const last = e.reviews.length ? e.reviews[e.reviews.length - 1]!.at : e.quarantinedAt;
    return Date.parse(now) - Date.parse(last) >= QUARANTINE_REVIEW_INTERVAL_DAYS * DAY_MS;
  });
}

// renew: extend the TTL by another window; refuses past the renewal cap (graveyard/landfill guard).
export function renewEntry(q: QuarantineLedger, id: string, at: string, note: string): QuarantineLedger {
  const e = q.entries.find((x) => x.id === id);
  if (!e) throw new Error("renew: unknown quarantined case " + id);
  if (e.renewals >= QUARANTINE_MAX_RENEWALS) {
    throw new Error("renew: " + id + " already renewed " + e.renewals + "x (cap " + QUARANTINE_MAX_RENEWALS + ") — promote or retire");
  }
  e.renewals += 1;
  e.expiresAt = plusDays(at, e.ttlDays);
  e.reviews.push({ at, decision: "renew", note });
  return q;
}

// promote: the flake was fixed and evidence shows the case passing — it leaves quarantine.
export function promoteEntry(q: QuarantineLedger, id: string, at: string, note: string): QuarantineLedger {
  const e = q.entries.find((x) => x.id === id);
  if (!e) throw new Error("promote: unknown quarantined case " + id);
  e.reviews.push({ at, decision: "promote", note });
  q.entries = q.entries.filter((x) => x.id !== id);
  return q;
}

// retire: the case is formally retired (never fixed) — kept in the ledger for the audit trail.
export function retireEntry(q: QuarantineLedger, id: string, at: string, note: string): QuarantineLedger {
  const e = q.entries.find((x) => x.id === id);
  if (!e) throw new Error("retire: unknown quarantined case " + id);
  e.reviews.push({ at, decision: "retire", note });
  e.retired = true;
  return q;
}

// longterm: convert to a permanent known-issue — stays excluded forever,
// capped at QUARANTINE_MAX_LONGTERM across the whole ledger. The exit exists so an expired
// entry has a legal third ruling beyond promote/retire; the cap keeps it from becoming an
// infinite-deferral backdoor.
export function longtermEntry(q: QuarantineLedger, id: string, at: string, note: string): QuarantineLedger {
  const e = q.entries.find((x) => x.id === id);
  if (!e) throw new Error("longterm: unknown quarantined case " + id);
  const used = q.entries.filter((x) => x.longterm === true).length;
  if (used >= QUARANTINE_MAX_LONGTERM) {
    throw new Error("longterm: cap " + QUARANTINE_MAX_LONGTERM + " already used — promote or retire instead");
  }
  e.reviews.push({ at, decision: "longterm", note });
  e.longterm = true;
  return q;
}
