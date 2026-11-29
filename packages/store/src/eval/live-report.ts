// The weekly live-run report: the corpus coverage table (computed from
// eval-golden.json's scope labels plus the quarantine ledger) next to what this
// round actually measured.
//
// Design: coverage and run results are two separate sections — coverage counts
// corpus labels and policy marks, so no run number (a red round, an UNMEASURED
// entry, an extended-budget calibration) can move the four columns; the run
// section is stamped with the budget the engine reported so a reader can tell
// the user clock from a widened one.
//
// Design: the run summary is entries only — every count this report prints is
// derived from the per-entry outcomes, so there is no second copy of the same
// number to drift. The executor types its document with DocsRunSummary.
//
// Rendering is pure: the script (scripts/eval-live-report.ts) reads the files
// and hands parsed shapes in, which keeps this testable without a live run.
import type { CoverageColumns, CoverageExclusion, CoverageReport } from "./docs-golden";

export const DOCS_SUMMARY_SCHEMA = "anysearch/eval-live-summary@1";
export const DOCS_OUTCOMES = ["pass", "fail", "unmeasured", "quarantined"] as const;
export type DocsOutcome = (typeof DOCS_OUTCOMES)[number];

// The vertical executor owns this literal (ship-gate pins it there); the report
// only reads it, so the vocabulary lives in one array here for the validator.
export const VERTICAL_DELTA_SCHEMA = "anysearch/vertical-delta@1";
export const VERTICAL_VERDICTS = ["better", "worse", "tied", "unknown"] as const;
export type VerticalVerdict = (typeof VERTICAL_VERDICTS)[number];

export interface DocsRunEntry {
  id: string;
  outcome: DocsOutcome;
  // A control-arm failure is a measured FAIL that walks the degraded list, not
  // a red-gate regression ("真坏了").
  control?: boolean;
  reason?: string;
  assertions?: { passed: number; failed: number };
}

// The docs executor's ANS_EVAL_SUMMARY_OUT document.
export interface DocsRunSummary {
  schema: typeof DOCS_SUMMARY_SCHEMA;
  generatedAt: string;
  runRef: string | null;
  commit: string | null;
  requestTimeoutMs: number | null;
  skipped: string | null;
  // Per-provider tallies over the entries that ran: "a dead arm is recorded as
  // a dead arm, not lost behind an entry-level reason" (G: 一家没回来只记这一家).
  providers: Record<string, { queried: number; failed: number; cancelled: number }>;
  assertions: { passed: number; failed: number };
  entries: DocsRunEntry[];
}

// The vertical executor's anysearch/vertical-delta@1 artifact, narrowed to the
// fields this report reads. armOn/armOff carry a measurement block or null; the
// contents do not matter here, only whether the arm came back.
export interface VerticalRunSummary {
  schema: typeof VERTICAL_DELTA_SCHEMA;
  generatedAt: string;
  datasetFingerprint: string;
  n: number;
  controlDegraded: number;
  instrumentFlag: boolean;
  rows: Array<{
    id: string;
    role: "subject" | "control";
    hadVerticalSpec: boolean;
    armOn: unknown;
    armOff: unknown;
    delta: { verdict: VerticalVerdict };
  }>;
}

export interface LiveRunReportInput {
  coverage: CoverageReport;
  docs: DocsRunSummary | null;
  vertical: VerticalRunSummary | null;
  excluded: CoverageExclusion[];
  run: { commit: string | null; runUrl: string | null };
}

// Design: id lists stop at 12 in the step summary — the artifact holds every
// id, and a 50-line FAIL list buries the counts it belongs to.
const MAX_IDS = 12;

function idList(entries: DocsRunEntry[]): string {
  const ids = entries.map((e) => e.id);
  const shown = ids.slice(0, MAX_IDS).join("、");
  return ids.length > MAX_IDS ? shown + " 等 " + ids.length + " 条" : shown;
}

function columnsRow(label: string, columns: CoverageColumns): string {
  return "| " + label + " | " + columns.total + " | " + columns.perCommit + " | " + columns.weekly + " | " + columns.localOnly + " |";
}

function budgetLine(docs: DocsRunSummary | null): string {
  if (!docs) return "- 预算：不知道（检索语料没有产物）";
  if (docs.skipped) return "- 预算：没跑，不适用";
  if (docs.requestTimeoutMs === null) return "- 预算：引擎没报（本次 `--json` 里没有 `requestTimeoutMs`）";
  return "- 预算：引擎自报 " + docs.requestTimeoutMs + " ms";
}

// Design: the "both" overlap is derived, not stored — |P∩W| = perCommit +
// weekly + localOnly - total, so the lead line cannot disagree with the columns.
function coverageLead(columns: CoverageColumns): string {
  const both = columns.perCommit + columns.weekly + columns.localOnly - columns.total;
  const overlap = both > 0
    ? "（有 " + both + " 题两档都跑，所以 " + columns.perCommit + " + " + columns.weekly + " 比 " + columns.total + " 多）"
    : "";
  return "一共 " + columns.total + " 题（墓碑不算）：每次提交跑 " + columns.perCommit +
    "，每周跑 " + columns.weekly + "，只本机或没跑过 " + columns.localOnly + overlap + "。";
}

function renderDocs(docs: DocsRunSummary | null): string[] {
  if (!docs) {
    return ["### 这一轮的结果", "", "- 检索语料：没有产物（执行器没跑完，或没写 `ANS_EVAL_SUMMARY_OUT`）。"];
  }
  if (docs.skipped) {
    return ["### 这一轮的结果", "", "- 检索语料：没跑（" + docs.skipped + "）。"];
  }
  const counts = { pass: 0, fail: 0, degraded: 0, unmeasured: 0, quarantined: 0 };
  for (const e of docs.entries) {
    if (e.outcome === "pass") counts.pass += 1;
    else if (e.outcome === "unmeasured") counts.unmeasured += 1;
    else if (e.outcome === "quarantined") counts.quarantined += 1;
    else if (e.control) counts.degraded += 1;
    else counts.fail += 1;
  }
  const executed = counts.pass + counts.fail + counts.degraded + counts.unmeasured;
  const lines = [
    "### 这一轮的结果",
    "",
    "| 执行器 | 执行 | 通过 | 失败 | 控制组降级 | 没测到 | 隔离跳过 |",
    "|---|---:|---:|---:|---:|---:|---:|",
    // 执行 excludes the quarantined rows: they were listed, never run.
    "| 检索语料（live） | " + executed + " | " + counts.pass + " | " + counts.fail + " | " + counts.degraded + " | " + counts.unmeasured + " | " + counts.quarantined + " |",
    "",
    "断言：" + docs.assertions.passed + " 条通过，" + docs.assertions.failed + " 条红。",
  ];
  const fails = docs.entries.filter((e) => e.outcome === "fail" && !e.control);
  const degraded = docs.entries.filter((e) => e.outcome === "fail" && e.control);
  const unmeasured = docs.entries.filter((e) => e.outcome === "unmeasured");
  if (fails.length > 0) lines.push("", "- 真坏了（FAIL）：" + idList(fails));
  if (degraded.length > 0) lines.push("- 控制组失败（进降级名单，不进红门）：" + idList(degraded));
  if (unmeasured.length > 0) lines.push("- 没测到（UNMEASURED，不算 pass 也不算 fail）：" + idList(unmeasured));
  const providers = Object.entries(docs.providers);
  if (providers.length > 0) {
    lines.push(
      "- 源：" + providers
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, p]) => name + " 问 " + p.queried + " / 失败 " + p.failed + " / 掐断 " + p.cancelled)
        .join("；") + "（按条记）",
    );
  }
  return lines;
}

function renderVertical(vertical: VerticalRunSummary | null): string[] {
  if (!vertical) return ["### 垂直专线", "", "- 没有产物（垂直执行器没跑完，或没写 delta 文件）。"];
  const paired = vertical.rows.filter((r) => (r.hadVerticalSpec ? r.armOn !== null && r.armOff !== null : r.armOff !== null));
  const subjects = paired.filter((r) => r.role !== "control");
  const verdict = (v: VerticalVerdict): number => subjects.filter((r) => r.delta.verdict === v).length;
  return [
    "### 垂直专线",
    "",
    "测量矩阵，不分通过/失败：一共 " + vertical.n + " 条，成对 " + paired.length + "，缺臂 " +
      (vertical.n - paired.length) + "，控制组降级 " + vertical.controlDegraded +
      "，仪器告警 " + (vertical.instrumentFlag ? "是（本轮在控制组就停了，没花主语料配额）" : "否") +
      "，语料指纹 `" + vertical.datasetFingerprint + "`。",
    "",
    "- 配对结论（只算 subject 的 " + subjects.length + " 条）：better " + verdict("better") +
      " / worse " + verdict("worse") + " / tied " + verdict("tied") + " / unknown " + verdict("unknown"),
  ];
}

export function renderLiveReport(input: LiveRunReportInput): string {
  const { coverage, docs, vertical, excluded, run } = input;
  const commit = run.commit === null ? "未知" : "`" + run.commit.slice(0, 12) + "`";
  const lines: string[] = [
    "## 真联网评测（每周）",
    "",
    "- 提交：" + commit,
    run.runUrl === null ? "- 运行：本地" : "- 运行：" + run.runUrl,
    budgetLine(docs),
    "",
    "### 语料覆盖（从 `eval-golden.json` 的标签 + 隔离名单现算，不看这一轮跑成什么样）",
    "",
    coverageLead(coverage.columns),
    "",
    "| 维度 | 总共 | 每次提交 | 每周 | 只本机或没跑过 |",
    "|---|---:|---:|---:|---:|",
    ...coverage.dimensions.map((d) => columnsRow(d.dimension, d.columns)),
  ];
  if (excluded.length > 0) {
    lines.push(
      "",
      "- 隔离（quarantine，每周那趟跳过）：" + excluded.slice(0, MAX_IDS).map((e) => e.id + "（" + e.reason + "）").join("；") +
        (excluded.length > MAX_IDS ? " 等 " + excluded.length + " 条" : ""),
    );
  }
  const deferred = coverage.dimensions.filter((d) => d.status === "deferred");
  if (deferred.length > 0) {
    lines.push(
      "",
      "还没题的维度：" + deferred.map((d) => d.dimension + "（" + (d.entryTrigger ?? "") + "；" + (d.owner ?? "") + "）").join("；"),
    );
  }
  lines.push("");
  lines.push(...renderDocs(docs));
  lines.push("");
  lines.push(...renderVertical(vertical));
  lines.push("");
  lines.push(
    "> 覆盖四栏只用语料标签和隔离名单算：这一轮跑出来的任何数都不进那四栏，放宽时限（extended）的那批数也一样。" +
      "「每周」是自动化排班，不等于本轮测到了；本轮谁没测到看上面的执行结果。",
  );
  return lines.join("\n") + "\n";
}
