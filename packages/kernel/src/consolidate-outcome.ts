// Design (#758/#778): one receipt for "did this consolidation run finish?".
// The CLI and the MCP consolidate tool used to decide this from the same
// counters in two copies, and the copies disagreed (MCP was missing the fourth
// condition). The decision is made here once; a host only turns the outcome
// into an exit code or an `isError` flag and prints the sentence this file
// gives it.

/**
 * How a consolidation run ended.
 *
 * Priority is the order the CLI always used: budget, withheld correction,
 * unresolved conflict, then "nothing finished". `state` is the first condition
 * that hit; `reasons` keeps every condition that hit, so a run stopped by its
 * budget that also left a conflict unresolved does not hide the second fact.
 */
export type ConsolidationOutcomeState =
  | "completed"
  | "budget-stopped"
  | "corrections-incomplete"
  | "conflicts-unresolved"
  | "nothing-finished";

export interface ConsolidationOutcome {
  state: ConsolidationOutcomeState;
  reasons: ConsolidationOutcomeState[];
}

/** The counters the decision reads. A full `ConsolidateReport` satisfies this. */
export interface ConsolidationOutcomeSource {
  dryRun: boolean;
  budgetRejected: number;
  correctionsIncomplete: number;
  conflicts: number;
  llmUnavailable: number;
  noConclusion: number;
  add: number;
  update: number;
}

export function consolidationOutcome(report: ConsolidationOutcomeSource): ConsolidationOutcome {
  const reasons: ConsolidationOutcomeState[] = [];
  if (report.budgetRejected > 0) reasons.push("budget-stopped");
  if (report.correctionsIncomplete > 0) reasons.push("corrections-incomplete");
  if (report.conflicts > 0) reasons.push("conflicts-unresolved");
  // "Nothing finished" is about the whole run, not one cluster: a run that
  // wrote something did finish some of the work, even if the model also failed
  // on another cluster. `noConclusion` is counted apart from `llmUnavailable`
  // so a reader knows whether the model was missing or simply answered with
  // nothing, but both mean "this cluster produced no knowledge".
  if ((report.llmUnavailable > 0 || report.noConclusion > 0) && report.add + report.update === 0) {
    reasons.push("nothing-finished");
  }
  return { state: reasons[0] ?? "completed", reasons };
}

/** 0 only when the run finished; every other state carries "not finished" to the shell. */
export function consolidationExitCode(outcome: ConsolidationOutcome): number {
  return outcome.state === "completed" ? 0 : 1;
}

/**
 * One sentence per non-completed state, host-neutral on purpose: the CLI and
 * the MCP tool prefix their own command name and print the rest verbatim, so
 * the two surfaces cannot describe the same run differently.
 */
export const CONSOLIDATION_OUTCOME_TEXT: Record<
  Exclude<ConsolidationOutcomeState, "completed">,
  (report: ConsolidationOutcomeSource) => string
> = {
  "budget-stopped": (r) =>
    "stopped by this run's budget (" + r.budgetRejected + " model call(s) refused); " +
    (r.add + r.update === 0 ? "nothing was written." : "the rest of the scope was not processed."),
  "corrections-incomplete": (r) =>
    r.correctionsIncomplete + " correction(s) not completed (merge, re-judge, or final check); " +
    "those rows keep their previous knowledge." +
    (r.update > 0
      ? (r.dryRun ? " " + r.update + " other correction(s) would land." : " " + r.update + " other correction(s) did land.")
      : ""),
  "conflicts-unresolved": (r) =>
    r.conflicts + " concurrent correction conflict(s) unresolved — this run did not replace the current knowledge; " +
    "both sides' evidence is in the report.",
  "nothing-finished": (r) => {
    // Name only what actually happened: saying "the model was not available
    // (0 cluster(s))" next to a real no-conclusion count describes a run that
    // never happened.
    const reasons: string[] = [];
    if (r.llmUnavailable > 0) reasons.push("the model was not available (" + r.llmUnavailable + " cluster(s))");
    if (r.noConclusion > 0) reasons.push("the model gave no conclusion (" + r.noConclusion + " cluster(s))");
    return "nothing was written: " + reasons.join(" and ") + ".";
  },
};

/** The host-facing message, or null when the run finished. */
export function consolidationOutcomeMessage(
  outcome: ConsolidationOutcome,
  report: ConsolidationOutcomeSource,
): string | null {
  if (outcome.state === "completed") return null;
  return CONSOLIDATION_OUTCOME_TEXT[outcome.state](report);
}

/**
 * The CLI's sentence, or null when it should stay quiet. #778 freezes the CLI's
 * output: before this split it exited 1 without a sentence when nothing
 * finished. MCP is the one host that gains this state, so only this host drops
 * it — the rule lives here, beside the table, instead of in the print call.
 */
export function consolidationCliMessage(
  outcome: ConsolidationOutcome,
  report: ConsolidationOutcomeSource,
): string | null {
  return outcome.state === "nothing-finished" ? null : consolidationOutcomeMessage(outcome, report);
}
