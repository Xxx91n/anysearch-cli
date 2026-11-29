// The weekly live run as Markdown, plus the readers for the two artifacts.
// renderLiveReport is pure; readDocsSummary / readVerticalDelta do the file I/O
// and shape checks themselves. scripts/eval-live-report.ts resolves the corpus,
// the ledger and the paths and hands those in.
//
// Coverage comes from eval-golden.json's labels plus the quarantine ledger; run
// results come from the artifacts. Neither borrows from the other, so a red
// round or a widened clock cannot move the four columns.
import { existsSync, readFileSync } from "node:fs";
import type { CoverageColumns, CoverageExclusion, CoverageReport } from "./docs-golden";

export const DOCS_SUMMARY_SCHEMA = "anysearch/eval-live-summary@1";
export const DOCS_OUTCOMES = ["pass", "fail", "unmeasured", "quarantined"] as const;
export type DocsOutcome = (typeof DOCS_OUTCOMES)[number];

// The vertical executor writes this literal; the report only reads it.
export const VERTICAL_DELTA_SCHEMA = "anysearch/vertical-delta@1";
export const VERTICAL_VERDICTS = ["better", "worse", "tied", "unknown"] as const;
export type VerticalVerdict = (typeof VERTICAL_VERDICTS)[number];

export interface DocsRunEntry {
  id: string;
  outcome: DocsOutcome;
  // A control-arm failure is a measured FAIL that walks the degraded list, not
  // a red-gate regression.
  control?: boolean;
  reason?: string;
  assertions?: { passed: number; failed: number };
}

// The docs executor's ANS_EVAL_SUMMARY_OUT document. Counts are not stored: the
// report derives every one of them from `entries`, so there is no second copy
// to drift.
export interface DocsRunSummary {
  schema: typeof DOCS_SUMMARY_SCHEMA;
  generatedAt: string;
  runRef: string | null;
  commit: string | null;
  requestTimeoutMs: number | null;
  skipped: string | null;
  // Per-provider tallies over the entries that ran: a dead arm is recorded as a
  // dead arm, not lost behind an entry-level reason.
  providers: Record<string, { queried: number; failed: number; cancelled: number }>;
  assertions: { passed: number; failed: number };
  entries: DocsRunEntry[];
}

// The vertical executor's artifact, narrowed to the fields this report reads.
// armOn/armOff carry a measurement block or null; the contents do not matter
// here, only whether the arm came back.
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
  // Why an artifact could not be read, rendered next to "没有产物" instead of
  // dying on stderr where the step summary never shows it.
  docsProblem?: string | null;
  verticalProblem?: string | null;
  // Same for a ledger that exists but does not parse: the rows it holds then
  // stay in the weekly column instead of moving to the fourth, so the report
  // has to name that direction.
  quarantineProblem?: string | null;
}

// The step summary names at most 12 ids; the artifact holds every one.
const MAX_IDS = 12;

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type ArtifactRead<T> = { doc: T; problem: null } | { doc: null; problem: string };

// An unreadable artifact reads as unknown, and the reason travels with it.
function readArtifactJson(file: string): { value: unknown; problem: null } | { value: null; problem: string } {
  if (!existsSync(file)) return { value: null, problem: "文件不存在" };
  try {
    return { value: JSON.parse(readFileSync(file, "utf8")) as unknown, problem: null };
  } catch (err) {
    return { value: null, problem: "不是完整 JSON（" + (err instanceof Error ? err.message : String(err)) + "）" };
  }
}

// A version bump and a truncated file need different fixes, so the reason says
// which one it is; the schema is only a mismatch when it actually differs.
function artifactProblem(doc: unknown, want: string): string {
  const got = isRecord(doc) ? doc.schema : undefined;
  return typeof got === "string" && got !== want
    ? "schema 对不上：要 " + want + "，拿到 " + got
    : "形状不完整（缺字段或取值超出词表）";
}

function isDocsSummary(doc: unknown): doc is DocsRunSummary {
  if (!isRecord(doc) || doc.schema !== DOCS_SUMMARY_SCHEMA) return false;
  if (typeof doc.generatedAt !== "string") return false;
  if (doc.runRef !== null && typeof doc.runRef !== "string") return false;
  if (doc.commit !== null && typeof doc.commit !== "string") return false;
  if (doc.requestTimeoutMs !== null && !isCount(doc.requestTimeoutMs)) return false;
  if (doc.skipped !== null && typeof doc.skipped !== "string") return false;
  const providers = doc.providers;
  if (
    !isRecord(providers) ||
    !Object.values(providers).every((p) => isRecord(p) && isCount(p.queried) && isCount(p.failed) && isCount(p.cancelled))
  ) return false;
  const assertions = doc.assertions;
  if (!isRecord(assertions) || !isCount(assertions.passed) || !isCount(assertions.failed)) return false;
  if (!Array.isArray(doc.entries)) return false;
  return doc.entries.every(
    (e) =>
      isRecord(e) &&
      typeof e.id === "string" &&
      DOCS_OUTCOMES.includes(e.outcome as (typeof DOCS_OUTCOMES)[number]) &&
      (e.control === undefined || typeof e.control === "boolean") &&
      (e.reason === undefined || typeof e.reason === "string") &&
      (e.assertions === undefined ||
        (isRecord(e.assertions) && isCount(e.assertions.passed) && isCount(e.assertions.failed))),
  );
}

// An arm key must be present-and-null for "did not come back"; a missing key is
// a truncated artifact and would read as a measured arm.
function isVerticalDelta(doc: unknown): doc is VerticalRunSummary {
  if (!isRecord(doc) || doc.schema !== VERTICAL_DELTA_SCHEMA) return false;
  if (typeof doc.generatedAt !== "string" || typeof doc.datasetFingerprint !== "string") return false;
  if (!isCount(doc.n) || !isCount(doc.controlDegraded) || typeof doc.instrumentFlag !== "boolean") return false;
  if (!Array.isArray(doc.rows)) return false;
  // 缺臂 is n - paired, so a count that disagrees with the rows renders a
  // negative "unmeasured" number as if it were a measurement.
  if (doc.n !== doc.rows.length) return false;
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

export function readDocsSummary(file: string | null): ArtifactRead<DocsRunSummary> {
  if (file === null) return { doc: null, problem: "没设 ANS_EVAL_SUMMARY_OUT" };
  const read = readArtifactJson(file);
  if (read.problem !== null) return { doc: null, problem: read.problem };
  if (!isDocsSummary(read.value)) return { doc: null, problem: artifactProblem(read.value, DOCS_SUMMARY_SCHEMA) };
  return { doc: read.value, problem: null };
}

export function readVerticalDelta(file: string | null): ArtifactRead<VerticalRunSummary> {
  if (file === null) return { doc: null, problem: "没设 ANS_VERTICAL_DELTA_OUT" };
  const read = readArtifactJson(file);
  if (read.problem !== null) return { doc: null, problem: read.problem };
  if (!isVerticalDelta(read.value)) return { doc: null, problem: artifactProblem(read.value, VERTICAL_DELTA_SCHEMA) };
  return { doc: read.value, problem: null };
}

// One truncation rule for every id list in the report: at most MAX_IDS, the
// separator matches the sentence the list sits in (、 by default, ； for the
// quarantine list), and a cut list says how many it left out.
function idList(entries: DocsRunEntry[], options: { withReason?: boolean; separator?: string } = {}): string {
  const { withReason = false, separator = "、" } = options;
  const shown = entries
    .slice(0, MAX_IDS)
    .map((e) => (withReason && e.reason ? e.id + "（" + e.reason + "）" : e.id))
    .join(separator);
  return entries.length > MAX_IDS ? shown + " 等 " + entries.length + " 条" : shown;
}

function columnsRow(label: string, columns: CoverageColumns): string {
  return "| " + label + " | " + columns.total + " | " + columns.perCommit + " | " + columns.weekly + " | " + columns.localOnly + " |";
}

function budgetLine(docs: DocsRunSummary | null): string {
  if (!docs) return "- 预算：不知道（检索语料没有产物）";
  if (docs.skipped) return "- 预算：没跑，不适用";
  const at = "（产物生成于 " + docs.generatedAt + "）";
  if (docs.requestTimeoutMs === null) return "- 预算：引擎没报（本次 `--json` 里没有 `requestTimeoutMs`）" + at;
  return "- 预算：引擎自报 " + docs.requestTimeoutMs + " ms" + at;
}

// |P∩W| follows from the columns: perCommit + weekly + localOnly - total. No
// stored copy, so the lead line cannot disagree with the table under it.
function coverageLead(columns: CoverageColumns): string {
  const both = columns.perCommit + columns.weekly + columns.localOnly - columns.total;
  const overlap = both > 0
    ? "（有 " + both + " 题两档都跑，所以 " + columns.perCommit + " + " + columns.weekly + " 比 " + columns.total + " 多）"
    : "";
  return "一共 " + columns.total + " 题（墓碑不算）：每次提交跑 " + columns.perCommit +
    "，每周跑 " + columns.weekly + "，只本机、没跑过或被隔离 " + columns.localOnly + overlap + "。";
}

function renderDocs(docs: DocsRunSummary | null, problem: string | null): string[] {
  if (!docs) {
    return ["### 这一轮的结果", "", "- 检索语料：没有产物（" + (problem ?? "原因不明") + "）。"];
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
  // 执行 excludes the quarantined rows: they were listed, never run.
  const executed = counts.pass + counts.fail + counts.degraded + counts.unmeasured;
  const lines = [
    "### 这一轮的结果",
    "",
    "| 执行器 | 执行 | 通过 | 失败 | 控制组降级 | 没测到 | 隔离跳过 |",
    "|---|---:|---:|---:|---:|---:|---:|",
    "| 检索语料（live） | " + executed + " | " + counts.pass + " | " + counts.fail + " | " + counts.degraded + " | " + counts.unmeasured + " | " + counts.quarantined + " |",
    "",
    "断言：" + docs.assertions.passed + " 条通过，" + docs.assertions.failed + " 条红。",
  ];
  const fails = docs.entries.filter((e) => e.outcome === "fail" && !e.control);
  const degraded = docs.entries.filter((e) => e.outcome === "fail" && e.control);
  const unmeasured = docs.entries.filter((e) => e.outcome === "unmeasured");
  if (fails.length > 0) lines.push("", "- 真坏了（FAIL）：" + idList(fails));
  if (degraded.length > 0) lines.push("- 控制组失败（进降级名单，不进红门）：" + idList(degraded));
  if (unmeasured.length > 0) lines.push("- 没测到（UNMEASURED，不算 pass 也不算 fail）：" + idList(unmeasured, { withReason: true }));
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

function renderVertical(vertical: VerticalRunSummary | null, problem: string | null): string[] {
  if (!vertical) return ["### 垂直专线", "", "- 没有产物（" + (problem ?? "垂直执行器没跑完") + "）。"];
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
  // The workflow's env knows the run URL; a local run reads it off the artifact
  // instead, so a file carried out of Actions still says where it came from.
  const runUrl = run.runUrl ?? docs?.runRef ?? null;
  const lines: string[] = [
    "## 真联网评测（每周）",
    "",
    "- 提交：" + commit,
    runUrl === null ? "- 运行：本地" : "- 运行：" + runUrl,
    budgetLine(docs),
    "",
    "### 语料覆盖（从 `eval-golden.json` 的标签 + 隔离名单现算，不看这一轮跑成什么样）",
    "",
    coverageLead(coverage.columns),
    "",
    "| 维度 | 总共 | 每次提交 | 每周 | 只本机、没跑过或被隔离 |",
    "|---|---:|---:|---:|---:|",
    ...coverage.dimensions.map((d) => columnsRow(d.dimension, d.columns)),
  ];
  const quarantineProblem = input.quarantineProblem ?? null;
  if (quarantineProblem !== null) {
    lines.push(
      "",
      "- 隔离台账读不出来（" + quarantineProblem + "）：被台账按住的题会被算进「每周」那栏，第四栏可能偏小，下面的隔离名单也缺了。",
    );
  }
  if (excluded.length > 0) {
    const rows = excluded.map((e) => ({ id: e.id, reason: e.reason }));
    lines.push("", "- 隔离（quarantine，每周那趟跳过）：" + idList(rows, { withReason: true, separator: "；" }));
  }
  // A dimension whose rows are all held by the ledger reads quarantined, not
  // local-only; say which, so the fourth column is not mistaken for "no lane".
  const held = coverage.dimensions.filter((d) => d.status === "quarantined");
  if (held.length > 0) {
    lines.push("- 整维被隔离（有 lane，台账按住的）：" + held.map((d) => d.dimension).join("、"));
  }
  const deferred = coverage.dimensions.filter((d) => d.status === "deferred");
  if (deferred.length > 0) {
    lines.push(
      "",
      "还没题的维度：" + deferred.map((d) => d.dimension + "（" + (d.entryTrigger ?? "") + "；" + (d.owner ?? "") + "）").join("；"),
    );
  }
  lines.push("");
  lines.push(...renderDocs(docs, input.docsProblem ?? null));
  lines.push("");
  lines.push(...renderVertical(vertical, input.verticalProblem ?? null));
  lines.push("");
  lines.push(
    "> 覆盖四栏只用语料标签和隔离名单算：这一轮跑出来的任何数都不进那四栏，放宽时限（extended）的那批数也一样。" +
      "「每周」是自动化排班，不等于本轮测到了；本轮谁没测到看上面的执行结果。",
  );
  return lines.join("\n") + "\n";
}
