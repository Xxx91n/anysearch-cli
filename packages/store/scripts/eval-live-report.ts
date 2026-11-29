// `pnpm -C packages/store eval:live-report` — the weekly live run as Markdown,
// for the workflow's step summary and artifact. Reads eval-golden.json and the
// two executors' outputs; never runs a search itself.
//
// Env:
//   ANS_EVAL_SUMMARY_OUT     the docs executor's summary JSON
//   ANS_VERTICAL_DELTA_OUT   the vertical executor's delta JSON
//   GITHUB_SHA / GITHUB_RUN_ID / GITHUB_SERVER_URL / GITHUB_REPOSITORY
//                            run provenance, when it runs in Actions
//
// Design: artifacts are shape-checked before rendering, not cast — a truncated
// file would otherwise render "undefined" where the table promises a number,
// which reads as a measured zero.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GOLDEN_FILE } from "../src/eval/corpus-files";
import { docsGoldenCoverage } from "../src/eval/docs-golden";
import { readGoldenFile } from "../src/eval/golden-file";
import {
  DOCS_OUTCOMES,
  DOCS_SUMMARY_SCHEMA,
  VERTICAL_DELTA_SCHEMA,
  VERTICAL_VERDICTS,
  renderLiveReport,
  type DocsRunSummary,
  type VerticalRunSummary,
} from "../src/eval/live-report";
import { activeIds, readQuarantine } from "../src/eval/quarantine-ledger";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const QUARANTINE_FILE = join(root, "packages", "store", "eval-quarantine.json");

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Design: a missing or malformed run artifact prints as "没有产物" instead of
// failing — the executor's own step already carries that error, and a summary
// step that dies would hide the half that did run. An unreadable corpus still
// fails loudly: that one has no honest partial answer.
function readJson(file: string): unknown {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    console.error("eval-live-report: " + file + " is not JSON: " + (err instanceof Error ? err.message : String(err)));
    return null;
  }
}

function isDocsSummary(doc: unknown): doc is DocsRunSummary {
  if (!isRecord(doc) || doc.schema !== DOCS_SUMMARY_SCHEMA) return false;
  const providers = doc.providers;
  if (
    !isRecord(providers) ||
    !Object.values(providers).every((p) => isRecord(p) && isCount(p.queried) && isCount(p.failed) && isCount(p.cancelled))
  ) return false;
  const assertions = doc.assertions;
  if (!isRecord(assertions) || !isCount(assertions.passed) || !isCount(assertions.failed)) return false;
  if (doc.requestTimeoutMs !== null && !isCount(doc.requestTimeoutMs)) return false;
  if (doc.skipped !== null && typeof doc.skipped !== "string") return false;
  if (!Array.isArray(doc.entries)) return false;
  return doc.entries.every(
    (e) =>
      isRecord(e) &&
      typeof e.id === "string" &&
      DOCS_OUTCOMES.includes(e.outcome as (typeof DOCS_OUTCOMES)[number]) &&
      (e.control === undefined || typeof e.control === "boolean"),
  );
}

// Design: an arm key must be present-and-null for "did not come back"; a
// missing key is a truncated artifact and would read as a measured arm.
function isVerticalDelta(doc: unknown): doc is VerticalRunSummary {
  if (!isRecord(doc) || doc.schema !== VERTICAL_DELTA_SCHEMA) return false;
  if (!isCount(doc.n) || !isCount(doc.controlDegraded) || typeof doc.instrumentFlag !== "boolean") return false;
  if (typeof doc.datasetFingerprint !== "string" || !Array.isArray(doc.rows)) return false;
  return doc.rows.every(
    (r) =>
      isRecord(r) &&
      typeof r.id === "string" &&
      (r.role === "subject" || r.role === "control") &&
      typeof r.hadVerticalSpec === "boolean" &&
      Object.hasOwn(r, "armOn") &&
      Object.hasOwn(r, "armOff") &&
      (r.armOn === null || isRecord(r.armOn)) &&
      (r.armOff === null || isRecord(r.armOff)) &&
      isRecord(r.delta) &&
      VERTICAL_VERDICTS.includes(r.delta.verdict as (typeof VERTICAL_VERDICTS)[number]),
  );
}

function readDocsSummary(file: string | undefined): DocsRunSummary | null {
  if (!file) return null;
  const doc = readJson(file);
  if (doc === null) return null;
  if (!isDocsSummary(doc)) {
    console.error("eval-live-report: " + file + " is not a complete eval-live summary");
    return null;
  }
  return doc;
}

function readVerticalDelta(file: string | undefined): VerticalRunSummary | null {
  if (!file) return null;
  const doc = readJson(file);
  if (doc === null) return null;
  if (!isVerticalDelta(doc)) {
    console.error("eval-live-report: " + file + " is not a complete vertical-delta artifact");
    return null;
  }
  return doc;
}

function runUrl(): string | null {
  const server = process.env.GITHUB_SERVER_URL;
  const repo = process.env.GITHUB_REPOSITORY;
  const id = process.env.GITHUB_RUN_ID;
  return server && repo && id ? server + "/" + repo + "/actions/runs/" + id : null;
}

const golden = readGoldenFile(join(root, GOLDEN_FILE));
// The ledger governs the live lane only; keep its active rows that still exist
// in the corpus, with the reason the quarantine row carries.
const ledger = readQuarantine(QUARANTINE_FILE);
const corpusIds = new Set(golden.entries.map((entry) => entry.id));
const excluded = activeIds(ledger, new Date().toISOString())
  .filter((id) => corpusIds.has(id))
  .map((id) => ({ id, reason: ledger.entries.find((entry) => entry.id === id)?.reason ?? "quarantined" }));
process.stdout.write(
  renderLiveReport({
    coverage: docsGoldenCoverage(golden.entries, golden.scopes, excluded),
    docs: readDocsSummary(process.env.ANS_EVAL_SUMMARY_OUT),
    vertical: readVerticalDelta(process.env.ANS_VERTICAL_DELTA_OUT),
    excluded,
    run: { commit: process.env.GITHUB_SHA ?? null, runUrl: runUrl() },
  }),
);
