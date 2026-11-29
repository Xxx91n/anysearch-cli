// The weekly live report: four coverage columns from the corpus labels (and the
// quarantine ledger), and a separate run section stamped with the budget the
// engine reported. The point of this test is the separation — a run's numbers
// (including a widened budget) must never move the coverage columns.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { docsGoldenCoverage, type DocsGoldenEntry, type GoldenScope } from "../src/eval/docs-golden";
import { quarantineLedgerProblem, readQuarantine } from "../src/eval/quarantine-ledger";
import {
  DOCS_SUMMARY_SCHEMA,
  VERTICAL_DELTA_SCHEMA,
  readDocsSummary,
  readVerticalDelta,
  renderLiveReport,
  type DocsRunSummary,
  type VerticalRunSummary,
} from "../src/eval/live-report";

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
  report.includes("一共 4 题（墓碑不算）：每次提交跑 2，每周跑 3，只本机、没跑过或被隔离 0（有 1 题两档都跑，所以 2 + 3 比 4 多）。"),
  "coverage totals come from the corpus labels, and the both overlap is stated",
);
assert(
  report.includes("| 维度 | 总共 | 每次提交 | 每周 | 只本机、没跑过或被隔离 |"),
  "the fourth column says it also holds quarantined rows",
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
  quarantined.includes("每次提交跑 0，每周跑 0，只本机、没跑过或被隔离 1"),
  "a quarantined row leaves the weekly column and lands in the fourth one",
);
assert(
  quarantined.includes("整维被隔离（有 lane，台账按住的）：intent"),
  "a dimension held by the ledger reads quarantined, not as having no lane",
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

// 7. The readers refuse what the renderer would otherwise print as a measured
// zero: a truncated file, a version bump, a missing key, a value outside the
// vocabulary, an arm key that vanished instead of null.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-live-report-"));
const writeFile = (name: string, body: unknown): string => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  return file;
};
const docsWithoutStamp: Record<string, unknown> = { ...docs };
delete docsWithoutStamp.generatedAt;
const docsCases: Array<[string, string | null, string]> = [
  ["no env var", null, "没设 ANS_EVAL_SUMMARY_OUT"],
  ["truncated JSON", writeFile("trunc.json", '{"schema": "anysearch/eval-live-summary@1"'), "不是完整 JSON"],
  ["schema bump", writeFile("v2.json", { ...docs, schema: "anysearch/eval-live-summary@2" }), "schema 对不上"],
  ["missing generatedAt", writeFile("nostamp.json", docsWithoutStamp), "形状不完整"],
  ["out-of-vocabulary outcome", writeFile("outcome.json", { ...docs, entries: [{ id: "docs-g0001", outcome: "skipped" }] }), "形状不完整"],
  ["control that is not a boolean", writeFile("control.json", { ...docs, entries: [{ id: "docs-g0001", outcome: "fail", control: "yes" }] }), "形状不完整"],
  ["per-entry assertions that are not numbers", writeFile("entry-assertions.json", { ...docs, entries: [{ id: "docs-g0001", outcome: "pass", assertions: "oops" }] }), "形状不完整"],
];
for (const [label, file, problem] of docsCases) {
  const read = readDocsSummary(file);
  assert(read.doc === null, "docs reader refuses " + label);
  assert(read.problem !== null && read.problem.includes(problem), "docs reader names the reason for " + label + " (" + read.problem + ")");
}
const verticalCases: Array<[string, unknown, string]> = [
  ["a missing arm key", { ...vertical, rows: [{ id: "vert-a1201", role: "subject", hadVerticalSpec: true, armOff: {}, delta: { verdict: "better" } }] }, "形状不完整"],
  ["a verdict outside the vocabulary", { ...vertical, rows: [{ ...vertical.rows[0], delta: { verdict: "maybe" } }] }, "形状不完整"],
  ["a missing control tally", { ...vertical, controlDegraded: undefined }, "形状不完整"],
  ["an n that disagrees with the rows", { ...vertical, n: vertical.rows.length + 1 }, "形状不完整"],
];
for (const [label, body, problem] of verticalCases) {
  const read = readVerticalDelta(writeFile("v-" + label.replace(/\W+/g, "-") + ".json", body));
  assert(read.doc === null, "vertical reader refuses " + label);
  assert(read.problem !== null && read.problem.includes(problem), "vertical reader names the reason for " + label + " (" + read.problem + ")");
}
// A whole, well-formed artifact still reads.
assert(readDocsSummary(writeFile("ok.json", docs)).doc !== null, "a complete summary passes the reader");
assert(readVerticalDelta(writeFile("v-ok.json", vertical)).doc !== null, "a complete delta passes the reader");

// 8. The reader's reason reaches the Markdown; stderr is not where a step
// summary's reader looks.
const problemReport = renderLiveReport({
  coverage,
  docs: null,
  vertical: null,
  excluded: [],
  run: { commit: null, runUrl: null },
  docsProblem: "schema 对不上：要 anysearch/eval-live-summary@1，拿到 anysearch/eval-live-summary@2",
  verticalProblem: "不是完整 JSON（Unexpected end of JSON input）",
});
assert(problemReport.includes("没有产物（schema 对不上"), "an unreadable docs artifact says why");
assert(problemReport.includes("没有产物（不是完整 JSON"), "an unreadable vertical artifact says why");

// 9. A carried-out artifact says where it ran, and why an entry was not measured.
const carried = renderLiveReport({
  coverage,
  docs: {
    ...docs,
    runRef: "https://example.test/actions/runs/7",
    entries: [{ id: "docs-g0003", outcome: "unmeasured", reason: "no provider answered" }],
  },
  vertical: null,
  excluded: [],
  run: { commit: "0123456789abcdef0123456789abcdef01234567", runUrl: null },
});
assert(carried.includes("- 运行：https://example.test/actions/runs/7"), "the artifact's own run URL is used when the env has none");
assert(carried.includes("docs-g0003（no provider answered）"), "an UNMEASURED id carries its reason");
assert(carried.includes("产物生成于 2026-11-29T00:00:00.000Z"), "the artifact's timestamp is stamped on the budget line");

// 10. A ledger that exists but does not parse is not "nobody quarantined": the
// fourth column depends on it, so the number carries the caveat.
const ledgerCases: Array<[string, unknown, string | null]> = [
  ["a valid ledger", { schema: "anysearch/eval-quarantine@1", entries: [] }, null],
  ["a truncated ledger", '{"schema": "anysearch/eval-quarantine@1", "entries": [', "不是完整 JSON"],
  ["a schema bump", { schema: "anysearch/eval-quarantine@2", entries: [] }, "schema 对不上"],
  ["entries that are not an array", { schema: "anysearch/eval-quarantine@1", entries: {} }, "entries 不是数组"],
  // readQuarantine filters an entry without a string id; if this reader stayed
  // quiet, the report would count that row as running every week.
  ["an entry without an id", { schema: "anysearch/eval-quarantine@1", entries: [{ reason: "flaky" }] }, "缺 id 或不是对象"],
  // activeIds never reads a longterm row against a date, so it owes no expiry.
  ["a longterm entry without an expiry", { schema: "anysearch/eval-quarantine@1", entries: [{ id: "docs-g0001", reason: "known issue", longterm: true }] }, null],
  // A dated row whose expiry does not parse never becomes active: keeping it
  // would read as "nobody quarantined" while the row does nothing.
  ["an entry whose expiresAt is not a date", { schema: "anysearch/eval-quarantine@1", entries: [{ id: "docs-g0001", reason: "flaky", expiresAt: "next week" }] }, "expiresAt 不是可解析的日期"],
];
for (const [label, body, expected] of ledgerCases) {
  const file = writeFile("ledger-" + label.replace(/\W+/g, "-") + ".json", body);
  const problem = quarantineLedgerProblem(file);
  assert(
    expected === null ? problem === null : problem !== null && problem.includes(expected),
    "the ledger reader answers " + JSON.stringify(expected) + " for " + label + " (got " + problem + ")",
  );
}
assert(quarantineLedgerProblem(path.join(os.tmpdir(), "no-such-ledger-" + process.pid + ".json")) === null, "an absent ledger is empty, not broken");
const longtermFile = writeFile("ledger-longterm.json", { schema: "anysearch/eval-quarantine@1", entries: [{ id: "docs-g0001", reason: "known issue", longterm: true }] });
assert(readQuarantine(longtermFile).entries.length === 1, "a longterm row needs no expiry and stays in the ledger");
const caveat = renderLiveReport({
  coverage,
  docs,
  vertical,
  excluded: [],
  run: { commit: null, runUrl: null },
  quarantineProblem: "不是完整 JSON（Unexpected end of JSON input）",
});
assert(caveat.includes("隔离台账读不出来（不是完整 JSON"), "an unreadable ledger is stated in the report");
// A broken ledger drops the exclusions, so those rows stay in 每周 and the fourth
// column shrinks — saying 偏大 would point the reader at the wrong number.
assert(caveat.includes("被台账按住的题会被算进「每周」那栏，第四栏可能偏小"), "and it names which column the doubt lands on");
fs.rmSync(dir, { recursive: true, force: true });

console.log("eval-live-report: " + passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
