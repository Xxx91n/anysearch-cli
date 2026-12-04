// #834 — `ans search` 人读每行由同一份报告值渲染，文字逐字不变。
//
// 老代码在命令里逐行拼字符串。这些断言钉住当时拼出来的字节：结果页、答案、
// 归因、失败与凭据措辞、被掐的臂、拒答、空池，一行都不许漂。
// 报告值进、console.log 参数出，中间没有第二次读信封。

import { test } from "node:test";
import assert from "node:assert/strict";
import type {
  AttributionReport,
  FailureEntry,
  NormalizedResult,
  ProviderAnswer,
  RoundArms,
  SearchReport,
} from "@anysearch-cli/retriever";
import { renderSearchHuman } from "../src/commands/search-render";

// 逐行 console.log 拼起来就是 stdout 的字节：每行一个 "\n"。
function stdoutOf(lines: string[]): string {
  return lines.map((line) => line + "\n").join("");
}

const ATTRIBUTION: AttributionReport = {
  schema: "anysearch/attribution-report@1",
  generatedAt: "2026-12-03T00:00:00.000Z",
  claims: [
    {
      id: "c1",
      text: "the claim",
      label: "supported",
      evidence: [{ url: "https://example.com/one", provider: "anysearch", sourceKey: "retrieval_results[0]" }],
    },
  ],
  gaps: [],
  supportedCount: 1,
  uncertainCount: 0,
  unsupportedCount: 0,
  judgeEnhanced: false,
};

function reportOf(args: {
  outcome: SearchReport["verdict"]["outcome"];
  abstain?: SearchReport["verdict"]["abstain"];
  arms?: Partial<RoundArms>;
  failures?: FailureEntry[];
  attribution?: AttributionReport;
  results?: NormalizedResult[];
  answers?: string[];
  providerAnswers?: ProviderAnswer[];
  partial?: boolean;
  elapsedMs?: number;
  credentialSources?: SearchReport["credentials"]["generation"];
}): SearchReport {
  const arms: RoundArms = {
    queried: ["anysearch"],
    answered: ["anysearch"],
    failed: [],
    cancelled: [],
    buildErrors: {},
    ...args.arms,
  };
  const failures = args.failures ?? [];
  const elapsedMs = args.elapsedMs ?? 1;
  const results = args.results ?? [];
  return {
    input: { query: "q", mode: "fast", vertical: null },
    verdict: {
      outcome: args.outcome,
      ...(args.abstain ? { abstain: args.abstain } : {}),
    },
    rounds: [
      {
        round: 1,
        query: "q",
        arms,
        failures,
        timing: { elapsedMs, providerElapsedMs: {} },
        outcome: args.outcome,
        ...(args.abstain ? { abstain: args.abstain } : {}),
        ...(args.attribution ? { attribution: args.attribution } : {}),
      },
    ],
    failures,
    coverage: { partial: args.partial ?? false, total: results.length, shown: results.length },
    timing: { elapsedMs, deadlineMs: 4000 },
    credentials: {
      generation: args.credentialSources ?? { status: "resolved", tavily: "none", exa: "none", anysearch: "none" },
    },
    detail: {
      results,
      answers: args.answers ?? [],
      answersAvailable: (args.answers?.length ?? 0) > 0,
      providerAnswers: args.providerAnswers ?? [],
    },
  };
}

const ABSTAIN_MARKER = {
  abstain: true as const,
  reason: "domain_filter_empty" as const,
  domain: "docs",
  preFiltered: 10,
  postFiltered: 0,
  gate: "post" as const,
};
const ABSTAIN_LINE = "abstain: no results within allowed docs domain(s) (pre-filtered 10, post-filtered 0, gate post)";

test("answer page: results, answers, attribution, failed arm, cancelled arm", () => {
  const longSnippet = "x".repeat(201);
  const report = reportOf({
    outcome: "answer",
    results: [
      { title: "First result", url: "example.com/one", snippet: "snippet one", source: "anysearch" },
      { title: "Second result", url: "example.com/two", snippet: longSnippet, source: "anysearch" },
    ],
    answers: ["alpha", "beta"],
    providerAnswers: [{ provider: "anysearch", text: "alpha" }, { provider: "unknown", text: "beta" }],
    attribution: ATTRIBUTION,
    arms: {
      queried: ["anysearch", "tavily", "exa"],
      answered: ["anysearch"],
      failed: ["tavily"],
      cancelled: ["exa"],
    },
    failures: [
      {
        provider: "tavily",
        errorClass: "free-quota-exhausted",
        retryAfterSeconds: 3600,
        hint: "the free quota is used up — wait 3600 seconds and retry, or add a key for this provider",
      },
    ],
    partial: true,
    elapsedMs: 1234,
    credentialSources: { status: "resolved", tavily: "env", exa: "none", anysearch: "none" },
  });

  assert.equal(
    stdoutOf(renderSearchHuman(report)),
    [
      'ans search: {"query":"q","mode":"fast"}',
      "---",
      "1. [anysearch] First result",
      "   example.com/one",
      "   snippet one",
      "",
      "2. [anysearch] Second result",
      "   example.com/two",
      "   " + "x".repeat(200) + "...",
      "",
      "---",
      "Provider answers (unverified):",
      "  [anysearch] alpha",
      "  [unknown] beta",
      "",
      "Attribution: 1 ✓  0 ~  0 ✗",
      "✓  [1]  the claim",
      "Sources:",
      "  [1]  https://example.com/one",
      "",
      "Providers queried: anysearch, tavily, exa",
      "Providers failed: tavily（key 来自环境变量）",
      "  tavily: the free quota is used up — wait 3600 seconds and retry, or add a key for this provider",
      "Providers cancelled: exa（到时限了，没等它回来）",
      "Results: 2 (partial)",
      "Elapsed: 1234ms",
    ].join("\n") + "\n",
  );
});

test("abstain: one structured line, no result page, no cancelled line", () => {
  const report = reportOf({
    outcome: "abstain",
    abstain: ABSTAIN_MARKER,
    arms: {
      queried: ["anysearch"],
      answered: ["anysearch"],
      failed: [],
      cancelled: [],
      buildErrors: { exa: "permanent: missing/invalid credential — set the provider's API key env" },
    },
    elapsedMs: 7,
  });

  const text = stdoutOf(renderSearchHuman(report));
  assert.equal(
    text,
    [
      'ans search: {"query":"q","mode":"fast"}',
      "---",
      ABSTAIN_LINE,
      "---",
      "Providers queried: anysearch",
      "Providers absent (build failure): exa — permanent: missing/invalid credential — set the provider's API key env",
      "Elapsed: 7ms",
    ].join("\n") + "\n",
  );
  assert.equal(text.includes("Providers cancelled"), false, "a refusal never claims an arm was cut off");
  assert.equal(text.includes("Results:"), false, "a refusal has no result count");
});

test("abstain beside a failed arm keeps the failed line and its remedy", () => {
  const report = reportOf({
    outcome: "abstain",
    abstain: ABSTAIN_MARKER,
    arms: {
      queried: ["anysearch", "tavily"],
      answered: ["anysearch"],
      failed: ["tavily"],
    },
    failures: [
      {
        provider: "tavily",
        errorClass: "transient",
        hint: "the upstream had a temporary problem — retry in a moment",
      },
    ],
    elapsedMs: 9,
    credentialSources: { status: "resolved", tavily: "user", exa: "none", anysearch: "none" },
  });

  assert.equal(
    stdoutOf(renderSearchHuman(report)),
    [
      'ans search: {"query":"q","mode":"fast"}',
      "---",
      ABSTAIN_LINE,
      "---",
      "Providers queried: anysearch, tavily",
      "Providers failed: tavily（key 来自用户凭据文件）",
      "  tavily: the upstream had a temporary problem — retry in a moment",
      "Elapsed: 9ms",
    ].join("\n") + "\n",
  );
});

test("failed arms carry the report's credential wording, including a broken file", () => {
  const failedArms = reportOf({
    outcome: "failed",
    arms: { queried: ["anysearch", "tavily", "exa"], answered: [], failed: ["tavily", "exa", "anysearch"] },
    credentialSources: { status: "resolved", tavily: "none", exa: "user", anysearch: "env" },
  });
  assert.ok(
    renderSearchHuman(failedArms).includes(
      "Providers failed: tavily（没配 key，用免费额度跑）, exa（key 来自用户凭据文件）, anysearch（key 来自环境变量）",
    ),
  );

  const brokenFile = reportOf({
    outcome: "failed",
    arms: { queried: ["tavily", "anysearch"], answered: [], failed: ["tavily", "anysearch"] },
    credentialSources: {
      status: "resolved",
      tavily: "none",
      exa: "none",
      anysearch: "none",
      credentialFileFault: { kind: "unreadable", notice: "credential file could not be read" },
    },
  });
  const brokenLines = renderSearchHuman(brokenFile);
  assert.ok(
    brokenLines.includes("Providers failed: tavily（凭据文件坏了，用免费额度跑）, anysearch（凭据文件坏了）"),
    "a broken credential file is named instead of 'no key'",
  );

  const unresolved = reportOf({
    outcome: "failed",
    arms: { queried: ["tavily"], answered: [], failed: ["tavily"] },
    credentialSources: { status: "failed", error: "credential resolution failed" },
  });
  assert.ok(
    renderSearchHuman(unresolved).includes("Providers failed: tavily"),
    "an unresolved generation names no source at all",
  );
});

test("the count follows the printed page, not the pool behind it", () => {
  const report = reportOf({
    outcome: "answer",
    results: [{ title: "Only shown result", url: "example.com/one", snippet: "", source: "anysearch" }],
  });
  report.coverage.total = 20;
  report.coverage.shown = 20;
  const lines = renderSearchHuman(report);
  assert.ok(lines.includes("Results: 1"), "a shorter page prints the rows it shows");
  assert.equal(lines.includes("Results: 20"), false, "the unseen part of the pool is not claimed on screen");
});

test("empty pool: two separators and a plain zero count", () => {
  const report = reportOf({ outcome: "empty", elapsedMs: 3 });
  assert.equal(
    stdoutOf(renderSearchHuman(report)),
    [
      'ans search: {"query":"q","mode":"fast"}',
      "---",
      "---",
      "Providers queried: anysearch",
      "Results: 0",
      "Elapsed: 3ms",
    ].join("\n") + "\n",
  );
});

test("ANSWER_CLI_TRUNCATE caps each answer and says how to lift it", () => {
  const report = reportOf({ outcome: "answer", answers: ["123456789"] });
  assert.equal(
    stdoutOf(renderSearchHuman(report, 5)),
    [
      'ans search: {"query":"q","mode":"fast"}',
      "---",
      "---",
      "Provider answers (unverified):",
      "  [unknown] 12345... (truncated; unset ANSWER_CLI_TRUNCATE for full text)",
      "",
      "Providers queried: anysearch",
      "Results: 0",
      "Elapsed: 1ms",
    ].join("\n") + "\n",
  );
  // No cap (undefined / NaN / 0) keeps the full text, as the old Number() read did.
  for (const cap of [undefined, Number.NaN, 0]) {
    const lines = renderSearchHuman(report, cap);
    assert.ok(lines.includes("  [unknown] 123456789"), "cap " + String(cap) + " passes text through");
  }
});

test("a multi-round report is refused, not rendered as one round", () => {
  const report = reportOf({ outcome: "answer" });
  const multi = { ...report, rounds: [report.rounds[0], report.rounds[0]] };
  assert.throws(() => renderSearchHuman(multi), /ans search reads one round; the report has 2 rounds/);
  assert.throws(() => renderSearchHuman({ ...report, rounds: [] }), /ans search reads one round; the report has 0 rounds/);
});
