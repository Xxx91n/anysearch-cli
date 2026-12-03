// `ans search` human output, rendered from the one report value that also
// feeds `--json`.
//
// Design: takes the assembled SearchReport and nothing else, so no field can
// come from a second reading of the envelope; returns one console.log argument
// per entry, in print order, and the command writes them. The attribution
// entry is the only one that carries its own newlines.

import type { SearchReport, RoundReport } from "@anysearch-cli/retriever";
import { soleRound } from "@anysearch-cli/retriever";
import { renderAttributionText } from "@anysearch-cli/kernel";
import {
  formatAbstainLine,
  formatFailedArmLines,
  formatProviderAbsentLine,
  formatProvidersCancelledLine,
  formatResultsLine,
} from "./search-abstain";

const SNIPPET_LIMIT = 200;

/** The failed-arm block: the "Providers failed" line and one remedy per hint
 * the assembly already filled. Both halves come from the report, so a branch
 * cannot print a remedy for an arm the report does not name. */
function failedArmLines(report: SearchReport, round: RoundReport): string[] {
  const hints: Record<string, string> = {};
  for (const failure of report.failures) {
    if (failure.hint !== undefined) hints[failure.provider] = failure.hint;
  }
  return formatFailedArmLines({
    providersFailed: round.arms.failed,
    credentialSources: report.credentials.generation ?? undefined,
    hints,
  });
}

export function renderSearchHuman(
  report: SearchReport,
  answerTruncateCap?: number,
): string[] {
  const round = soleRound(report, "ans search");
  const lines: string[] = [];
  lines.push("ans search: " + JSON.stringify({ query: report.input.query, mode: report.input.mode }));
  lines.push("---");

  const queriedLine = "Providers queried: " + round.arms.queried.join(", ");
  const absentLine = formatProviderAbsentLine(round.arms.buildErrors);
  const failedLines = failedArmLines(report, round);
  const elapsedLine = "Elapsed: " + report.timing.elapsedMs + "ms";

  // First-class abstain — one structured line, not an error. A refusal needs
  // no arm cut off (one cut arm would make "nothing in this domain" too
  // strong), so this branch never prints the cancelled line.
  const abstain = report.verdict.abstain;
  if (abstain) {
    lines.push(formatAbstainLine(abstain));
    lines.push("---");
    lines.push(queriedLine);
    lines.push(...failedLines);
    if (absentLine) lines.push(absentLine);
    lines.push(elapsedLine);
    return lines;
  }

  const detail = report.detail;
  const results = detail?.results ?? [];
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    lines.push(i + 1 + ". [" + r.source + "] " + r.title);
    lines.push("   " + r.url);
    if (r.snippet) {
      const snippet = r.snippet.length > SNIPPET_LIMIT
        ? r.snippet.slice(0, SNIPPET_LIMIT) + "..."
        : r.snippet;
      lines.push("   " + snippet);
    }
    lines.push("");
  }

  lines.push("---");

  // Provider answers are unverified, provider-side text. A provider that sent
  // only a plain answer string still gets a line, under "unknown".
  const answers = detail?.answers ?? [];
  if (answers.length > 0) {
    lines.push("Provider answers (unverified):");
    const providerAnswers = detail?.providerAnswers ?? [];
    const entries = providerAnswers.length > 0
      ? providerAnswers
      : answers.map((text) => ({ provider: "unknown", text }));
    const cap = answerTruncateCap;
    for (const answer of entries) {
      const truncated = cap !== undefined && cap > 0 && answer.text.length > cap;
      const text = truncated ? answer.text.slice(0, cap) + "..." : answer.text;
      lines.push(
        "  [" + answer.provider + "] " + text +
          (truncated ? " (truncated; unset ANSWER_CLI_TRUNCATE for full text)" : ""),
      );
    }
    lines.push("");
  }

  if (round.attribution) {
    lines.push(renderAttributionText(round.attribution));
  }

  lines.push(queriedLine);
  lines.push(...failedLines);
  // This command passes no caller signal, so a cut arm can only be the request
  // deadline — the wording the formatter prints.
  const cancelledLine = formatProvidersCancelledLine(round.arms.cancelled);
  if (cancelledLine) lines.push(cancelledLine);
  if (absentLine) lines.push(absentLine);
  // "unknown" cannot arrive from `ans search`'s assembly; the count only
  // claims partial when the report actually knows the pool was cut. The count
  // and the rows read the same array, so the screen cannot print a total it
  // does not list.
  lines.push(formatResultsLine(results.length, report.coverage.partial === true));
  lines.push(elapsedLine);
  return lines;
}
