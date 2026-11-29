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
// A missing or malformed run artifact prints as "没有产物" instead of failing:
// the executor's own step already carries that error, and a summary step that
// dies would hide the half that did run. An unreadable corpus still fails
// loudly — that one has no honest partial answer.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GOLDEN_FILE } from "../src/eval/corpus-files";
import { docsGoldenCoverage } from "../src/eval/docs-golden";
import { readGoldenFile } from "../src/eval/golden-file";
import { renderLiveReport, type DocsRunSummary, type VerticalRunSummary } from "../src/eval/live-report";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function readJson(file: string): unknown {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    console.error("eval-live-report: " + file + " is not JSON: " + (err instanceof Error ? err.message : String(err)));
    return null;
  }
}

function readDocsSummary(file: string | undefined): DocsRunSummary | null {
  if (!file) return null;
  const doc = readJson(file) as Partial<DocsRunSummary> | null;
  if (doc === null) return null;
  if (doc.schema !== "anysearch/eval-live-summary@1" || typeof doc.counts !== "object" || doc.counts === null || !Array.isArray(doc.entries)) {
    console.error("eval-live-report: " + file + " is not an eval-live summary");
    return null;
  }
  return doc as DocsRunSummary;
}

function readVerticalDelta(file: string | undefined): VerticalRunSummary | null {
  if (!file) return null;
  const doc = readJson(file) as Partial<VerticalRunSummary> | null;
  if (doc === null) return null;
  if (doc.schema !== "anysearch/vertical-delta@1" || !Array.isArray(doc.rows) || typeof doc.n !== "number") {
    console.error("eval-live-report: " + file + " is not a vertical-delta artifact");
    return null;
  }
  return doc as VerticalRunSummary;
}

function runUrl(): string | null {
  const server = process.env.GITHUB_SERVER_URL;
  const repo = process.env.GITHUB_REPOSITORY;
  const id = process.env.GITHUB_RUN_ID;
  return server && repo && id ? server + "/" + repo + "/actions/runs/" + id : null;
}

const golden = readGoldenFile(join(root, GOLDEN_FILE));
process.stdout.write(
  renderLiveReport({
    coverage: docsGoldenCoverage(golden.entries, golden.scopes),
    docs: readDocsSummary(process.env.ANS_EVAL_SUMMARY_OUT),
    vertical: readVerticalDelta(process.env.ANS_VERTICAL_DELTA_OUT),
    run: { commit: process.env.GITHUB_SHA ?? null, runUrl: runUrl() },
  }),
);
