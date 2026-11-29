// `pnpm -C packages/store eval:live-report` — the weekly live run as Markdown,
// for the workflow's step summary and artifact. Reads eval-golden.json, the
// quarantine ledger and the two executors' outputs; runs no search itself.
//
// Env: ANS_EVAL_SUMMARY_OUT, ANS_VERTICAL_DELTA_OUT (the artifacts),
// GITHUB_SHA / GITHUB_RUN_ID / GITHUB_SERVER_URL / GITHUB_REPOSITORY (provenance,
// set by Actions only).
//
// A missing or malformed artifact prints as 没有产物 with the reason next to it
// and exits 0 — the executor's own step already failed, and a summary step that
// dies hides the half that did run. An unreadable corpus still throws: that one
// has no honest partial answer.
import { join } from "node:path";
import { GOLDEN_FILE, isLiveScope } from "../src/eval/corpus-files";
import { docsGoldenCoverage } from "../src/eval/docs-golden";
import { readGoldenFile } from "../src/eval/golden-file";
import { githubRunRef } from "../src/eval/github-run";
import { readDocsSummary, readVerticalDelta, renderLiveReport } from "../src/eval/live-report";
import { activeIds, quarantineLedgerProblem, readQuarantine, QUARANTINE_FILE_REL } from "../src/eval/quarantine-ledger";
import { repoRoot } from "../src/eval/repo-root";

const root = repoRoot();
const golden = readGoldenFile(join(root, GOLDEN_FILE));
const ledgerPath = join(root, QUARANTINE_FILE_REL);
// A tolerant read is right for a run that must not stop, wrong for a number
// that claims how many rows the weekly lane carries.
const ledgerProblem = quarantineLedgerProblem(ledgerPath);
const ledger = readQuarantine(ledgerPath);
// The ledger governs the live lane only: keep its active rows that exist in the
// corpus AND ride that lane. A quarantined stub row is not "skipped this week" —
// it never ran on a week — and naming it as such would be a false statement in
// the report even though the four columns stay right.
const corpusIds = new Set(golden.entries.map((entry) => entry.id));
const excluded = activeIds(ledger, new Date().toISOString())
  .filter((id) => corpusIds.has(id) && isLiveScope(golden.scopes[id]))
  .map((id) => ({ id, reason: ledger.entries.find((entry) => entry.id === id)?.reason ?? "quarantined" }));

const docs = readDocsSummary(process.env.ANS_EVAL_SUMMARY_OUT ?? null);
const vertical = readVerticalDelta(process.env.ANS_VERTICAL_DELTA_OUT ?? null);
process.stdout.write(
  renderLiveReport({
    coverage: docsGoldenCoverage(golden.entries, golden.scopes, excluded),
    docs: docs.doc,
    vertical: vertical.doc,
    excluded,
    run: (() => {
      const ref = githubRunRef(process.env);
      return { commit: ref.commit ?? null, runUrl: ref.runUrl ?? null };
    })(),
    docsProblem: docs.problem,
    verticalProblem: vertical.problem,
    quarantineProblem: ledgerProblem,
  }),
);
