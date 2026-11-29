// The weekly live-run report: the corpus coverage table (computed from
// eval-golden.json's labels) next to what this round actually measured.
//
// The two halves stay separate on purpose. Coverage counts labels, so no run
// number — a red round, an UNMEASURED entry, an extended-budget calibration —
// can ever move the four columns. The run half is stamped with the budget the
// engine reported, so a reader can tell the user clock from a widened one.
//
// Rendering is pure: the script (scripts/eval-live-report.ts) reads the files
// and hands parsed shapes in, which keeps this testable without a live run.
import type { CoverageReport } from "./docs-golden";

// The docs executor's ANS_EVAL_SUMMARY_OUT document.
export interface DocsRunSummary {
  schema: string;
  generatedAt: string;
  runRef: string | null;
  commit: string | null;
  requestTimeoutMs: number | null;
  skipped: string | null;
  counts: { total: number; pass: number; fail: number; unmeasured: number; quarantined: number };
  controlDegraded: number;
  assertions: { passed: number; failed: number };
  entries: Array<{ id: string; outcome: string; reason?: string; assertions?: { passed: number; failed: number } }>;
}

// The vertical executor's anysearch/vertical-delta@1 artifact, narrowed to the
// fields this report reads.
export interface VerticalRunSummary {
  schema: string;
  generatedAt: string;
  datasetFingerprint: string;
  n: number;
  controlDegraded: number;
  instrumentFlag: boolean;
  rows: Array<{
    id: string;
    role: string;
    hadVerticalSpec: boolean;
    armOn: unknown;
    armOff: unknown;
    delta: { verdict: string };
  }>;
}

export interface LiveRunReportInput {
  coverage: CoverageReport;
  docs: DocsRunSummary | null;
  vertical: VerticalRunSummary | null;
  run: { commit: string | null; runUrl: string | null };
}

const MAX_IDS = 12;

function idList(entries: DocsRunSummary["entries"]): string {
  const ids = entries.map((e) => e.id);
  const shown = ids.slice(0, MAX_IDS).join("、");
  return ids.length > MAX_IDS ? shown + " 等 " + ids.length + " 条" : shown;
}

function lanesRow(label: string, lanes: { total: number; perCommit: number; weekly: number; localOnly: number }): string {
  return "| " + label + " | " + lanes.total + " | " + lanes.perCommit + " | " + lanes.weekly + " | " + lanes.localOnly + " |";
}

function budgetLine(docs: DocsRunSummary | null): string {
  if (!docs) return "- 预算：不知道（检索语料没有产物）";
  if (docs.skipped) return "- 预算：没跑，不适用";
  if (docs.requestTimeoutMs === null) return "- 预算：引擎没报（本次 `--json` 里没有 `requestTimeoutMs`）";
  return "- 预算：引擎自报 " + docs.requestTimeoutMs + " ms";
}

function renderDocs(docs: DocsRunSummary | null): string[] {
  if (!docs) {
    return ["### 这一轮的结果", "", "- 检索语料：没有产物（执行器没跑完，或没写 `ANS_EVAL_SUMMARY_OUT`）。"];
  }
  if (docs.skipped) {
    return ["### 这一轮的结果", "", "- 检索语料：没跑（" + docs.skipped + "）。"];
  }
  const c = docs.counts;
  const lines = [
    "### 这一轮的结果",
    "",
    "| 执行器 | 执行 | 通过 | 失败 | 没测到 | 隔离跳过 |",
    "|---|---:|---:|---:|---:|---:|",
    "| 检索语料（live） | " + c.total + " | " + c.pass + " | " + c.fail + " | " + c.unmeasured + " | " + c.quarantined + " |",
    "",
    "断言：" + docs.assertions.passed + " 条通过，" + docs.assertions.failed + " 条红。",
  ];
  const fails = docs.entries.filter((e) => e.outcome === "fail");
  const unmeasured = docs.entries.filter((e) => e.outcome === "unmeasured");
  if (fails.length > 0) lines.push("", "- 真坏了（FAIL）：" + idList(fails));
  if (unmeasured.length > 0) lines.push("- 没测到（UNMEASURED，不算 pass 也不算 fail）：" + idList(unmeasured));
  if (docs.controlDegraded > 0) lines.push("- 控制组降级（进降级名单，不进红门）：" + docs.controlDegraded + " 条");
  return lines;
}

function renderVertical(vertical: VerticalRunSummary | null): string[] {
  if (!vertical) return ["### 垂直专线", "", "- 没有产物（垂直执行器没跑完，或没写 delta 文件）。"];
  const rows = vertical.rows;
  const paired = rows.filter((r) => (r.hadVerticalSpec ? r.armOn !== null && r.armOff !== null : r.armOff !== null));
  const subjects = paired.filter((r) => r.role !== "control");
  const verdict = (v: string): number => subjects.filter((r) => r.delta?.verdict === v).length;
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
  const { coverage, docs, vertical, run } = input;
  const commit = run.commit === null ? "未知" : "`" + run.commit.slice(0, 12) + "`";
  const lines: string[] = [
    "## 真联网评测（每周）",
    "",
    "- 提交：" + commit,
    run.runUrl === null ? "- 运行：本地" : "- 运行：" + run.runUrl,
    budgetLine(docs),
    "",
    "### 语料覆盖（从 `eval-golden.json` 的标签现算，不看这一轮跑成什么样）",
    "",
    "一共 " + coverage.lanes.total + " 题（墓碑不算）：每次提交跑 " + coverage.lanes.perCommit +
      "，每周跑 " + coverage.lanes.weekly + "，只本机或没跑过 " + coverage.lanes.localOnly + "。",
    "",
    "| 维度 | 总共 | 每次提交 | 每周 | 只本机或没跑过 |",
    "|---|---:|---:|---:|---:|",
    ...coverage.dimensions.map((d) => lanesRow(d.dimension, d.lanes)),
    "",
    lanesRow("合计（题数，不是标签数）", coverage.lanes),
  ];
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
    "> 覆盖四栏只用语料标签算：这一轮跑出来的任何数都不进那四栏，放宽时限（extended）的那批数也一样。" +
      "「每周」是自动化排班，不等于本轮测到了；本轮谁没测到看上面的执行结果。",
  );
  return lines.join("\n") + "\n";
}
