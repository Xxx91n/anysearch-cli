// The weekly live report: four coverage columns from the corpus labels, and a
// separate run section stamped with the budget the engine reported. The point of
// this test is the separation — a run's numbers (including a widened budget)
// must never move the coverage columns.
import { docsGoldenCoverage, type DocsGoldenEntry } from "../src/eval/docs-golden";
import { renderLiveReport, type DocsRunSummary, type VerticalRunSummary } from "../src/eval/live-report";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string): void {
  if (!cond) { failed++; console.error("FAIL: " + msg); return; }
  passed++;
}

const entry = (id: string, domain: string, dimensions: string[]): DocsGoldenEntry =>
  ({ id, domain, dimensions }) as unknown as DocsGoldenEntry;

// Two docs rows (one every-commit scope, one weekly) plus a vertical row. The
// vertical row is outside the docs suite, so it shows in the corpus totals only.
const coverage = docsGoldenCoverage(
  [
    entry("docs-g0001", "docs", ["intent:factoid"]),
    entry("docs-g0002", "docs", ["intent:howto"]),
    entry("vert-a1201", "default", ["vdomain:finance"]),
  ],
  { "docs-g0001": "stub", "docs-g0002": "live", "vert-a1201": "live" },
);

const docs: DocsRunSummary = {
  schema: "anysearch/eval-live-summary@1",
  generatedAt: "2026-11-29T00:00:00.000Z",
  runRef: null,
  commit: "0123456789abcdef0123456789abcdef01234567",
  // A widened clock must not leak into the columns.
  requestTimeoutMs: 15000,
  skipped: null,
  counts: { total: 2, pass: 1, fail: 1, unmeasured: 0, quarantined: 0 },
  controlDegraded: 0,
  assertions: { passed: 3, failed: 2 },
  entries: [
    { id: "docs-g0001", outcome: "pass", assertions: { passed: 3, failed: 0 } },
    { id: "docs-g0002", outcome: "fail", assertions: { passed: 0, failed: 2 } },
  ],
};

const vertical: VerticalRunSummary = {
  schema: "anysearch/vertical-delta@1",
  generatedAt: "2026-11-29T00:00:00.000Z",
  datasetFingerprint: "0123456789abcdef",
  n: 3,
  controlDegraded: 1,
  instrumentFlag: false,
  rows: [
    { id: "vert-a1201", role: "subject", hadVerticalSpec: true, armOn: {}, armOff: {}, delta: { verdict: "better" } },
    { id: "vert-a1202", role: "subject", hadVerticalSpec: true, armOn: null, armOff: {}, delta: { verdict: "unknown" } },
    { id: "ctrl-0001", role: "control", hadVerticalSpec: false, armOn: null, armOff: {}, delta: { verdict: "unknown" } },
  ],
};

const report = renderLiveReport({ coverage, docs, vertical, run: { commit: docs.commit, runUrl: "https://example.test/actions/runs/1" } });

// 1. The four columns come from the labels, not from the run. The run says
// "2 entries, budget 15000"; the corpus says three entries across its scopes.
assert(report.includes("一共 3 题（墓碑不算）：每次提交跑 1，每周跑 2，只本机或没跑过 0"), "coverage totals come from the corpus labels");
assert(report.includes("| intent | 2 | 1 | 1 | 0 |"), "a dimension row splits total into per-commit and weekly");
assert(report.includes("| 合计（题数，不是标签数） | 3 | 1 | 2 | 0 |"), "the totals row counts entries, not tags");
assert(!report.includes("| intent | 2 | 1 | 2 |"), "the run's entry count does not enter the coverage table");

// 2. The run section carries the counts and names the two failure classes.
assert(report.includes("| 检索语料（live） | 2 | 1 | 1 | 0 | 0 |"), "run counts are rendered as their own table");
assert(report.includes("真坏了（FAIL）：docs-g0002"), "FAIL ids are named");
assert(report.includes("15000 ms"), "the budget is stamped with the value the engine reported");
assert(report.includes("这一轮跑出来的任何数都不进那四栏"), "the report states the separation it relies on");

// 3. Vertical rows are paired honestly: a missing arm is unmeasured, not a tie.
assert(report.includes("成对 2，缺臂 1"), "vertical pairing counts a missing arm as unmeasured");
assert(report.includes("better 1 / worse 0 / tied 0 / unknown 0"), "vertical verdicts count paired subjects only");

// 4. Missing artifacts print as missing instead of throwing.
const bare = renderLiveReport({ coverage, docs: null, vertical: null, run: { commit: null, runUrl: null } });
assert(bare.includes("检索语料：没有产物"), "a missing docs summary reads as no artifact");
assert(bare.includes("垂直专线"), "the vertical section is still printed");
assert(bare.includes("没有产物（垂直执行器没跑完"), "a missing vertical artifact reads as no artifact");
assert(bare.includes("提交：未知"), "a local run has no commit to show");

// 5. A skipped docs run names its reason (dist missing / no key), not a pass.
const skipped = renderLiveReport({ coverage, docs: { ...docs, skipped: "apps/cli/dist/index.js missing (the CLI was not built)" }, vertical: null, run: { commit: null, runUrl: null } });
assert(skipped.includes("检索语料：没跑（apps/cli/dist/index.js missing"), "a skipped run names why it did not run");

console.log("eval-live-report: " + passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
