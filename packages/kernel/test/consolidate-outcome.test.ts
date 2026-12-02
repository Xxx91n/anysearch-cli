// #778 (step 2): one receipt for "did this consolidation run finish?".
// The CLI used to answer with four branches and the MCP tool with three; this
// test pins the one decision both now read, by number combinations only — no
// sqlite, no model, because the question is arithmetic plus priority.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CONSOLIDATION_OUTCOME_TEXT,
  consolidationCliMessage,
  consolidationExitCode,
  consolidationOutcome,
  consolidationOutcomeMessage,
  type ConsolidationOutcomeSource,
} from "../src/consolidate-outcome";

function report(over: Partial<ConsolidationOutcomeSource> = {}): ConsolidationOutcomeSource {
  return {
    dryRun: false,
    budgetRejected: 0,
    correctionsIncomplete: 0,
    conflicts: 0,
    llmUnavailable: 0,
    noConclusion: 0,
    add: 0,
    update: 0,
    ...over,
  };
}

test("a quiet run finished: exit 0, not an error", () => {
  const outcome = consolidationOutcome(report());
  assert.equal(outcome.state, "completed");
  assert.deepEqual(outcome.reasons, []);
  assert.equal(consolidationExitCode(outcome), 0);
  assert.equal(consolidationOutcomeMessage(outcome, report()), null);
});

test("the budget is the first thing reported, even when other things also went wrong", () => {
  const r = report({
    budgetRejected: 2,
    correctionsIncomplete: 1,
    conflicts: 3,
    llmUnavailable: 1,
  });
  const outcome = consolidationOutcome(r);
  assert.equal(outcome.state, "budget-stopped");
  // Every condition that hit is kept: a run stopped by its budget can also have
  // left a conflict unresolved, and hiding that would misfile the report.
  assert.deepEqual(outcome.reasons, [
    "budget-stopped",
    "corrections-incomplete",
    "conflicts-unresolved",
    "nothing-finished",
  ]);
  assert.equal(consolidationExitCode(outcome), 1);
  assert.match(consolidationOutcomeMessage(outcome, r)!, /budget/);
  assert.match(consolidationOutcomeMessage(outcome, r)!, /2 model call/);
});

test("a withheld correction outranks a conflict", () => {
  const r = report({ correctionsIncomplete: 1, conflicts: 2 });
  const outcome = consolidationOutcome(r);
  assert.equal(outcome.state, "corrections-incomplete");
  assert.deepEqual(outcome.reasons, ["corrections-incomplete", "conflicts-unresolved"]);
});

test("an unresolved conflict is its own state", () => {
  const outcome = consolidationOutcome(report({ conflicts: 1 }));
  assert.equal(outcome.state, "conflicts-unresolved");
  assert.match(consolidationOutcomeMessage(outcome, report({ conflicts: 1 }))!, /1 concurrent correction/);
});

test("a missing or conclusion-less model with nothing written is 'nothing finished'", () => {
  for (const over of [{ llmUnavailable: 1 }, { noConclusion: 2 }, { llmUnavailable: 1, noConclusion: 1 }]) {
    const r = report(over);
    const outcome = consolidationOutcome(r);
    assert.equal(outcome.state, "nothing-finished", JSON.stringify(over));
    assert.equal(consolidationExitCode(outcome), 1, JSON.stringify(over));
    assert.match(consolidationOutcomeMessage(outcome, r)!, /nothing was written/);
  }
});

test("the 'nothing finished' sentence names only what happened", () => {
  const noConclusionOnly = report({ noConclusion: 2 });
  const text = consolidationOutcomeMessage(consolidationOutcome(noConclusionOnly), noConclusionOnly)!;
  assert.doesNotMatch(text, /not available/i, "a zero llmUnavailable count must not be mentioned");
  assert.match(text, /no conclusion \(2 cluster/);

  const unavailableOnly = report({ llmUnavailable: 3 });
  const text2 = consolidationOutcomeMessage(consolidationOutcome(unavailableOnly), unavailableOnly)!;
  assert.doesNotMatch(text2, /no conclusion/i);
  assert.match(text2, /not available \(3 cluster/);
});

test("a run that wrote something did not finish nothing", () => {
  // The fourth condition is about the whole RUN, not one cluster: one add is
  // enough to say work landed, so an unavailable model elsewhere is a counter,
  // not a failed run.
  const added = report({ llmUnavailable: 5, add: 1 });
  assert.equal(consolidationOutcome(added).state, "completed");
  assert.equal(consolidationExitCode(consolidationOutcome(added)), 0);

  const updated = report({ noConclusion: 1, update: 1 });
  assert.equal(consolidationOutcome(updated).state, "completed");
  assert.equal(consolidationExitCode(consolidationOutcome(updated)), 0);
});

test("the CLI keeps its silence on 'nothing finished', the table still speaks for MCP", () => {
  // #778 freezes the CLI's output: it exited 1 without a sentence for this
  // state before the split, and only MCP gains it.
  const r = report({ noConclusion: 2 });
  const outcome = consolidationOutcome(r);
  assert.equal(consolidationCliMessage(outcome, r), null);
  assert.match(consolidationOutcomeMessage(outcome, r)!, /nothing was written/);

  const conflicts = report({ conflicts: 1 });
  assert.match(consolidationCliMessage(consolidationOutcome(conflicts), conflicts)!, /conflict/);
});

test("the message table covers every non-completed state", () => {
  const states = ["budget-stopped", "corrections-incomplete", "conflicts-unresolved", "nothing-finished"] as const;
  for (const state of states) {
    assert.equal(typeof CONSOLIDATION_OUTCOME_TEXT[state], "function", state);
    const text = CONSOLIDATION_OUTCOME_TEXT[state](report({ budgetRejected: 1, correctionsIncomplete: 1, conflicts: 1, llmUnavailable: 1 }));
    assert.ok(text.length > 0, state);
    assert.doesNotMatch(text, /ans consolidate|ans_chat/, "the sentence is host-neutral; each host adds its own name");
  }
});

test("the correction sentence matches what landed, in apply and in dry-run", () => {
  const applied = report({ correctionsIncomplete: 1, update: 2 });
  assert.match(consolidationOutcomeMessage(consolidationOutcome(applied), applied)!, /2 other correction\(s\) did land/);
  const dry = report({ dryRun: true, correctionsIncomplete: 1, update: 2 });
  assert.match(consolidationOutcomeMessage(consolidationOutcome(dry), dry)!, /2 other correction\(s\) would land/);
  const nothingLanded = report({ correctionsIncomplete: 1 });
  assert.doesNotMatch(consolidationOutcomeMessage(consolidationOutcome(nothingLanded), nothingLanded)!, /other correction/);
});
