// The weekly live report: four coverage columns from the corpus labels (and the
// quarantine ledger), and a separate run section stamped with the budget the
// engine reported. The point of this test is the separation — a run's numbers
// (including a widened budget) must never move the coverage columns.
import { docsGoldenCoverage, type DocsGoldenEntry, type GoldenScope } from "../src/eval/docs-golden";
import { DOCS_SUMMARY_SCHEMA, VERTICAL_DELTA_SCHEMA, renderLiveReport, type DocsRunSummary, type VerticalRunSummary } from "../src/eval/live-report";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string): void {
  if (!cond) { failed++; console.error("FAIL: " + msg); return; }
  passed++;
}

const entry = (id: string, domain: string, dimensions: string[]): DocsGoldenEntry =>
  ({ id, domain, dimensions }) as unknown as DocsGoldenEntry;

// Three docs rows (stub, live, both) plus a vertical row. The vertical row is
// outside the docs suite, so it shows in the corpus totals only; the "both" row
// sits in two runs, which is what the overlap note has to explain.
const entries = [
  entry("docs-g0001", "docs", ["intent:factoid"]),
  entry("docs-g0002", "docs", ["intent:howto"]),
  entry("docs-g0003", "docs", ["intent:reference"]),
  entry("vert-a1201", "default", ["vdomain:finance"]),
];
const scopes: Record<string, GoldenScope> = { "docs-g0001": "stub", "docs-g0002": "live", "docs-g0003": "both", "vert-a1201": "live" };
const coverage = docsGoldenCoverage(entries, scopes);

const docs: DocsRunSummary = {
  schema: DOCS_SUMMARY_SCHEMA,
  generatedAt: "2026-11-29T00:00:00.000Z",
  runRef: null,
  commit: "0123456789abcdef0123456789abcdef01234567",
  // A widened clock must not leak into the columns.
  requestTimeoutMs: 15000,
  skipped: null,
  providers: {
    anysearch: { queried: 3, failed: 0, cancelled: 0 },
    tavily: { queried: 3, failed: 1, cancelled: 0 },
  },
  assertions: { passed: 3, failed: 2 },
  entries: [
    { id: "docs-g0001", outcome: "pass", assertions: { passed: 3, failed: 0 } },
    { id: "docs-g0002", outcome: "fail", assertions: { passed: 0, failed: 2 } },
    // A control-arm failure walks the degraded list; it is not "真坏了".
    { id: "ctrl-0001", outcome: "fail", control: true, assertions: { passed: 0, failed: 1 } },
  ],
};

const vertical: VerticalRunSummary = {
  schema: VERTICAL_DELTA_SCHEMA,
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

const report = renderLiveReport({
  coverage,
  docs,
  vertical,
  excluded: [],
  run: { commit: docs.commit, runUrl: "https://example.test/actions/runs/1" },
});

// 1. The four columns come from the labels, not from the run. The run says
// "2 entries, budget 15000"; the corpus says four entries across its scopes.
assert(
  report.includes("一共 4 题（墓碑不算）：每次提交跑 2，每周跑 3，只本机或没跑过 0（有 1 题两档都跑，所以 2 + 3 比 4 多）。"),
  "coverage totals come from the corpus labels, and the both overlap is stated",
);
assert(report.includes("| intent | 3 | 2 | 2 | 0 |"), "a dimension row splits total into per-commit and weekly");
assert(!report.includes("| intent | 3 | 2 | 3 |"), "the run's entry count does not enter the coverage table");

// 2. The run section carries the counts and names the two failure classes.
assert(report.includes("| 检索语料（live） | 3 | 1 | 1 | 1 | 0 | 0 |"), "run counts are rendered as their own table");
assert(report.includes("真坏了（FAIL）：docs-g0002"), "FAIL ids are named");
assert(!report.includes("真坏了（FAIL）：ctrl-0001"), "a control-arm failure is not called 真坏了");
assert(report.includes("控制组失败（进降级名单，不进红门）：ctrl-0001"), "control-arm failures get their own line");
assert(report.includes("tavily 问 3 / 失败 1 / 掐断 0"), "a dead provider arm stays visible next to the answering one");
assert(report.includes("15000 ms"), "the budget is stamped with the value the engine reported");
assert(report.includes("这一轮跑出来的任何数都不进那四栏"), "the report states the separation it relies on");

// 3. Vertical rows are paired honestly: a missing arm is unmeasured, not a tie.
assert(report.includes("成对 2，缺臂 1"), "vertical pairing counts a missing arm as unmeasured");
assert(report.includes("better 1 / worse 0 / tied 0 / unknown 0"), "vertical verdicts count paired subjects only");

// 4. A quarantined live row is 有题 but not 跑过: it leaves the weekly column,
// lands in the fourth one, and its reason is printed.
const quarantinedCoverage = docsGoldenCoverage([entry("docs-g9998", "docs", ["intent:howto"])], { "docs-g9998": "live" }, [{ id: "docs-g9998", reason: "flaky runner" }]);
const quarantined = renderLiveReport({
  coverage: quarantinedCoverage,
  docs: { ...docs, skipped: "apps/cli/dist/index.js missing (the CLI was not built)" },
  vertical: null,
  excluded: [{ id: "docs-g9998", reason: "flaky runner" }],
  run: { commit: null, runUrl: null },
});
assert(
  quarantined.includes("每次提交跑 0，每周跑 0，只本机或没跑过 1"),
  "a quarantined row leaves the weekly column and lands in local-only",
);
assert(quarantined.includes("隔离（quarantine，每周那趟跳过）：docs-g9998（flaky runner）"), "the quarantine reason is printed");

// 5. Missing artifacts print as missing instead of throwing.
const bare = renderLiveReport({ coverage, docs: null, vertical: null, excluded: [], run: { commit: null, runUrl: null } });
assert(bare.includes("检索语料：没有产物"), "a missing docs summary reads as no artifact");
assert(bare.includes("没有产物（垂直执行器没跑完"), "a missing vertical artifact reads as no artifact");
assert(bare.includes("提交：未知"), "a local run has no commit to show");

// 6. A skipped docs run names its reason (dist missing / no key), not a pass.
const skipped = renderLiveReport({ coverage, docs: { ...docs, skipped: "apps/cli/dist/index.js missing (the CLI was not built)" }, vertical: null, excluded: [], run: { commit: null, runUrl: null } });
assert(skipped.includes("检索语料：没跑（apps/cli/dist/index.js missing"), "a skipped run names why it did not run");

console.log("eval-live-report: " + passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
