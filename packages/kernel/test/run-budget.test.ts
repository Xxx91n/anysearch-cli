// #973: the run's budget books, without a PI session.
//
// These tests import the extracted module directly — no pi-runtime, so no
// pi-ai/pi-coding-agent load, no SQLite — and drive it with a fake ledger. The
// contract under test is the arithmetic and the ORDER of the ledger calls:
// reserve at the boundary, release on the way out, book what a stalled stream
// reports later as a delta, and never charge the same spend twice.
//
// The reservations that refuse a run are covered too, because the refusal text
// is user-facing: `runInternal()` only yields what this module answers.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { BudgetCaps } from "@anysearch-cli/store";
import type { BudgetLedgerPort } from "../src/ports";
import { emptyUsageTotals, type UsageTotals } from "../src/usage";
import { RunBudgetCycle, pendingLateSettlements, resolveTokenReserve, settleStreamUsage, type BudgetForm } from "../src/run-budget";

interface TokenWrite { reserved: number; actual: number }
interface CallWrite { reserved: number; actual: number }

class FakeLedger implements BudgetLedgerPort {
  readonly ops: string[] = [];
  readonly tokenWrites: TokenWrite[] = [];
  readonly usdWrites: number[] = [];
  readonly callWrites: CallWrite[] = [];
  readonly caps: BudgetCaps[] = [];
  reserveTokensResult = true;
  reserveCallsResult = true;
  throwOnReserveTokens = false;
  throwOnReserveCalls = false;
  unowned = false;
  failSettleTokens = false;
  failSettleUsd = false;
  failInitBudget = false;
  reclaimed = 0;
  capsCleared = 0;

  reserveCalls(_id: string, count: number): boolean {
    this.ops.push(`reserveCalls:${count}`);
    if (this.throwOnReserveCalls) throw new Error("ledger locked");
    return this.reserveCallsResult;
  }
  settleCalls(_id: string, reserved: number, actual: number): void {
    this.ops.push(`settleCalls:${reserved}:${actual}`);
    this.callWrites.push({ reserved, actual });
  }
  reserveTokens(_id: string, amount: number): boolean {
    this.ops.push(`reserveTokens:${amount}`);
    if (this.throwOnReserveTokens) throw new Error("ledger locked");
    return this.reserveTokensResult;
  }
  settleTokens(_id: string, reserved: number, actual: number): void {
    if (this.failSettleTokens) throw new Error("ledger locked");
    this.ops.push(`settleTokens:${reserved}:${actual}`);
    this.tokenWrites.push({ reserved, actual });
  }
  reserveUsd(): boolean {
    return true;
  }
  settleUsd(_id: string, _reserved: number, actual: number): void {
    if (this.failSettleUsd) throw new Error("ledger locked");
    this.ops.push(`settleUsd:${actual}`);
    this.usdWrites.push(actual);
  }
  initBudget(_id: string, caps: BudgetCaps): void {
    if (this.failInitBudget) throw new Error("caps locked");
    this.caps.push(caps);
  }
  clearBudgetCaps(): void {
    this.capsCleared++;
  }
  reclaimDeadReservations(): number {
    this.reclaimed++;
    return 1;
  }
  hasUnownedReservedTokens(): boolean {
    return this.unowned;
  }
}

function cycle(
  ledger: FakeLedger,
  over: { form?: BudgetForm; questionWritten?: () => boolean } = {},
): RunBudgetCycle {
  return new RunBudgetCycle({
    scope: { taskId: "task-1", ledger },
    form: over.form ?? "session",
    questionWritten: over.questionWritten ?? (() => true),
  });
}

/** The boundary estimate, as the runtime hands it over: computed only if booked. */
const estimate = (inputTokens: number, outputReserveTokens: number) => () => ({ inputTokens, outputReserveTokens });

function usage(totalTokens: number, costUsd = 0): UsageTotals {
  return { ...emptyUsageTotals(), totalTokens, costUsd };
}

const noUsage = emptyUsageTotals;

test("resolveTokenReserve sums occupancy and output limit, ignoring non-finite input", () => {
  assert.equal(resolveTokenReserve(1000, 12288), 13288);
  assert.equal(resolveTokenReserve(-5, 10), 10);
  assert.equal(resolveTokenReserve(Number.NaN, 10), 10);
});

test("a reserve the caps cannot cover refuses the run and mentions the session cap", () => {
  const ledger = new FakeLedger();
  ledger.reserveTokensResult = false;
  const budget = cycle(ledger);

  const result = budget.reserveRun(estimate(1000, 12288));

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(ledger.ops.join(","), "reserveTokens:13288");
  assert.match(result.message, /needs 13288 tokens reserved \(input 1000 \+ output limit 12288\)/);
  assert.match(result.message, /the session cap cannot cover it/);
  assert.match(result.message, /raise \[budget\] tokenCap/);
});

test("a task-form reserve blames the task budget, and the #279 residue adds its hint", () => {
  const ledger = new FakeLedger();
  ledger.reserveTokensResult = false;
  ledger.unowned = true;
  const budget = cycle(ledger, { form: "task" });

  const result = budget.reserveRun(estimate(10, 20));

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.message, /this task's budget cannot cover it/);
  assert.match(result.message, /claimed by no owner row/);
});

test("a taken reserve is released with the provider's own total, not the estimate", () => {
  const ledger = new FakeLedger();
  const budget = cycle(ledger);

  assert.deepEqual(budget.reserveRun(estimate(1000, 500)), { ok: true });
  budget.reserveCall();
  budget.complete(usage(700, 0.25), usage(50, 0.05));

  assert.deepEqual(ledger.tokenWrites, [{ reserved: 1500, actual: 750 }]);
  assert.deepEqual(ledger.callWrites, [{ reserved: 1, actual: 1 }]);
  assert.deepEqual(ledger.usdWrites, [0.3]);
});

test("a call quota rejection only stops a task-form run, and frees the token reserve first", () => {
  const ledger = new FakeLedger();
  ledger.reserveCallsResult = false;

  const task = cycle(ledger, { form: "task" });
  task.reserveRun(estimate(1000, 500));
  const stopped = task.reserveCall();

  assert.equal(stopped.stopRun, true);
  if (!stopped.stopRun) return;
  assert.match(stopped.message, /Call budget exhausted/);
  // The reservation is released with zero spend BEFORE the caller yields.
  assert.deepEqual(ledger.tokenWrites, [{ reserved: 1500, actual: 0 }]);

  const session = new FakeLedger();
  session.reserveCallsResult = false;
  const sessionBudget = cycle(session);
  sessionBudget.reserveRun(estimate(1000, 500));
  const unbilled = sessionBudget.reserveCall();

  // Session form: the run continues, the call is simply not billed.
  assert.deepEqual(unbilled, { stopRun: false });
  assert.deepEqual(session.tokenWrites, []);
});

test("an abort without a usage report settles the reservation conservatively", () => {
  const ledger = new FakeLedger();
  const budget = cycle(ledger);

  budget.reserveRun(estimate(1000, 500));
  budget.reserveCall();
  budget.finalize({ abortedEarly: true, usageReported: false, promptStopped: true }, () => ({
    run: noUsage(),
    compaction: noUsage(),
  }));

  assert.deepEqual(ledger.tokenWrites, [{ reserved: 1500, actual: 1500 }]);
  // The request was sent and aborted, so it still counts as one billable call.
  assert.deepEqual(ledger.callWrites, [{ reserved: 1, actual: 1 }]);
});

test("a provider-reported zero after an abort settles as zero", () => {
  const ledger = new FakeLedger();
  const budget = cycle(ledger);

  budget.reserveRun(estimate(1000, 500));
  budget.reserveCall();
  budget.finalize({ abortedEarly: true, usageReported: true, promptStopped: true }, () => ({
    run: noUsage(),
    compaction: noUsage(),
  }));

  assert.deepEqual(ledger.tokenWrites, [{ reserved: 1500, actual: 0 }]);
});

test("a second finalize never settles the same spend twice", () => {
  const ledger = new FakeLedger();
  const budget = cycle(ledger);
  const books = () => ({ run: usage(800, 0.5), compaction: noUsage() });

  budget.reserveRun(estimate(1000, 500));
  budget.reserveCall();
  budget.finalize({ abortedEarly: false, usageReported: true, promptStopped: true }, books);
  budget.finalize({ abortedEarly: false, usageReported: true, promptStopped: true }, books);

  assert.deepEqual(ledger.tokenWrites, [{ reserved: 1500, actual: 800 }]);
  assert.equal(ledger.usdWrites.length, 1);
  assert.equal(ledger.callWrites.length, 1);
});

test("a late figure from a stalled stream adds only the delta", async () => {
  const ledger = new FakeLedger();
  const budget = cycle(ledger);
  // Both books keep growing after the run settled: that is the late chunk.
  const run = usage(800, 0.4);
  const compaction = noUsage();

  budget.reserveRun(estimate(1000, 500));
  budget.reserveCall();
  let releasePrompt: () => void = () => {};
  const latePrompt = new Promise<void>((resolve) => { releasePrompt = resolve; });
  budget.finalize({ abortedEarly: false, usageReported: true, promptStopped: false, latePrompt }, () => ({
    run,
    compaction,
  }));

  assert.deepEqual(ledger.tokenWrites, [{ reserved: 1500, actual: 800 }]);
  run.totalTokens = 1100;
  run.costUsd = 0.55;
  releasePrompt();

  assert.equal(await budget.drainLateSettlement(1000), "settled");
  // Only the difference is booked on either dimension: 300 tokens and $0.15.
  assert.deepEqual(ledger.tokenWrites, [
    { reserved: 1500, actual: 800 },
    { reserved: 0, actual: 300 },
  ]);
  assert.deepEqual(ledger.usdWrites, [0.4, 0.15]);
});

test("drainLateSettlement reports a failed late write instead of calling the row final", async () => {
  const ledger = new FakeLedger();
  const budget = cycle(ledger);
  const run = usage(800);

  budget.reserveRun(estimate(1000, 500));
  let releasePrompt: () => void = () => {};
  const latePrompt = new Promise<void>((resolve) => { releasePrompt = resolve; });
  budget.finalize({ abortedEarly: false, usageReported: true, promptStopped: false, latePrompt }, () => ({
    run,
    compaction: noUsage(),
  }));

  ledger.failSettleTokens = true;
  run.totalTokens = 900;
  releasePrompt();

  assert.equal(await budget.drainLateSettlement(1000), "failed");
});

test("drainLateSettlement keeps a still-running tail pending for the next caller", async () => {
  const ledger = new FakeLedger();
  const budget = cycle(ledger);
  const run = usage(800);
  const beforePending = pendingLateSettlements();

  budget.reserveRun(estimate(1000, 500));
  let releasePrompt: () => void = () => {};
  const latePrompt = new Promise<void>((resolve) => { releasePrompt = resolve; });
  budget.finalize({ abortedEarly: false, usageReported: true, promptStopped: false, latePrompt }, () => ({
    run,
    compaction: noUsage(),
  }));
  assert.equal(pendingLateSettlements(), beforePending + 1, "the late tail is process activity while pending");

  assert.equal(await budget.drainLateSettlement(1), "still-running");
  assert.equal(pendingLateSettlements(), beforePending + 1, "a window that closes first keeps it pending");
  run.totalTokens = 900;
  releasePrompt();
  // The reference survived the expired window, so the delta still lands here.
  assert.equal(await budget.drainLateSettlement(1000), "settled");
  assert.equal(pendingLateSettlements(), beforePending, "a settled tail is no longer activity");
  assert.deepEqual(ledger.tokenWrites, [
    { reserved: 1500, actual: 800 },
    { reserved: 0, actual: 100 },
  ]);
});

test("drainLateSettlement resolves when the stalled tail is the only thing left on the loop", () => {
  // Run in a child with nothing else on its event loop: inside the test
  // runner's process another handle can mask an unref'd window timer, while
  // an idle process drains before the race settles (exit 13, or node:test's
  // "Promise resolution is still pending but the event loop has already
  // resolved" — seen on the mcp interrupted-turn test).
  const kernelRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const runBudget = pathToFileURL(join(kernelRoot, "src", "run-budget.ts")).href;
  const usagePort = pathToFileURL(join(kernelRoot, "src", "usage.ts")).href;
  const script = `
    import { RunBudgetCycle } from ${JSON.stringify(runBudget)};
    import { emptyUsageTotals } from ${JSON.stringify(usagePort)};
    const ledger = {
      reserveCalls: () => true, settleCalls() {}, reserveTokens: () => true, settleTokens() {},
      reserveUsd: () => true, settleUsd() {}, initBudget() {}, clearBudgetCaps() {},
      reclaimDeadReservations: () => 0, hasUnownedReservedTokens: () => false,
    };
    const budget = new RunBudgetCycle({
      scope: { taskId: "task-1", ledger },
      form: "session",
      questionWritten: () => true,
    });
    budget.reserveRun(() => ({ inputTokens: 10, outputReserveTokens: 10 }));
    budget.finalize(
      { abortedEarly: false, usageReported: true, promptStopped: false, latePrompt: new Promise(() => {}) },
      () => ({ run: emptyUsageTotals(), compaction: emptyUsageTotals() }),
    );
    console.log(await budget.drainLateSettlement(50));
  `;
  const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: kernelRoot,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(r.status, 0, "the child exits cleanly: " + r.stderr);
  assert.equal(r.stdout.trim(), "still-running", "the bounded drain resolves even with an idle loop");
});

test("a failed late write keeps the books until a drain reports it once", async () => {
  const ledger = new FakeLedger();
  const budget = cycle(ledger);
  const run = usage(800);

  budget.reserveRun(estimate(1000, 500));
  let releasePrompt: () => void = () => {};
  const latePrompt = new Promise<void>((resolve) => { releasePrompt = resolve; });
  budget.finalize({ abortedEarly: false, usageReported: true, promptStopped: false, latePrompt }, () => ({
    run,
    compaction: noUsage(),
  }));

  ledger.failSettleTokens = true;
  run.totalTokens = 900;
  releasePrompt();
  await new Promise((resolve) => setTimeout(resolve, 0));

  // The write failed and nobody has been told: these books must not be pruned.
  assert.equal(budget.needsDrain(), true);
  assert.equal(await budget.drainLateSettlement(1000), "failed");
  assert.equal(budget.needsDrain(), false);
  assert.equal(await budget.drainLateSettlement(1000), "settled");
});

test("a late dollar write that fails is reported, not silently dropped", async () => {
  const ledger = new FakeLedger();
  const budget = cycle(ledger);
  const run = usage(800, 0.4);

  budget.reserveRun(estimate(1000, 500));
  let releasePrompt: () => void = () => {};
  const latePrompt = new Promise<void>((resolve) => { releasePrompt = resolve; });
  budget.finalize({ abortedEarly: false, usageReported: true, promptStopped: false, latePrompt }, () => ({
    run,
    compaction: noUsage(),
  }));

  // Tokens land, dollars do not: the row is still not final.
  ledger.failSettleUsd = true;
  run.totalTokens = 900;
  run.costUsd = 0.55;
  releasePrompt();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(budget.needsDrain(), true);
  assert.equal(await budget.drainLateSettlement(1000), "failed");
});

test("drainLateSettlement answers settled when no run left a tail", async () => {
  const budget = cycle(new FakeLedger());
  assert.equal(await budget.drainLateSettlement(1), "settled");
});

test("a run with no scope reserves nothing and never pretends to settle", async () => {
  const budget = new RunBudgetCycle({
    form: "session",
    questionWritten: () => true,
  });

  budget.reclaimDead();
  assert.deepEqual(budget.reserveRun(estimate(1000, 500)), { ok: true });
  // No ledger to refuse with: the call is simply unbilled.
  assert.deepEqual(budget.reserveCall(), { stopRun: false });
  budget.complete(usage(700), usage(50));
  budget.finalize({ abortedEarly: true, usageReported: false, promptStopped: true }, () => ({
    run: usage(700),
    compaction: noUsage(),
  }));
  assert.equal(await budget.drainLateSettlement(1), "settled");
});

test("a ledger fault at the boundary reserve fails open instead of refusing the run", () => {
  const ledger = new FakeLedger();
  ledger.throwOnReserveTokens = true;
  const budget = cycle(ledger);

  assert.deepEqual(budget.reserveRun(estimate(1000, 500)), { ok: true });
  // Nothing was reserved, so the exit path has nothing to release.
  budget.finalize({ abortedEarly: true, usageReported: false, promptStopped: true }, () => ({
    run: noUsage(),
    compaction: noUsage(),
  }));
  assert.deepEqual(ledger.tokenWrites, []);
});

test("a ledger fault at the call reserve keeps the run going", () => {
  const ledger = new FakeLedger();
  ledger.throwOnReserveCalls = true;
  const budget = cycle(ledger, { form: "task" });

  assert.deepEqual(budget.reserveCall(), { stopRun: false });
});

test("a failed token settle is retried once on the exit path", () => {
  const ledger = new FakeLedger();
  const budget = cycle(ledger);

  budget.reserveRun(estimate(1000, 500));
  ledger.failSettleTokens = true;
  budget.complete(usage(700), noUsage());
  // The failed write left the reservation held, so the exit retries the whole
  // release instead of recording spend with the reservation still in place.
  ledger.failSettleTokens = false;
  budget.finalize({ abortedEarly: false, usageReported: true, promptStopped: true }, () => ({
    run: usage(700),
    compaction: noUsage(),
  }));

  assert.deepEqual(ledger.tokenWrites, [{ reserved: 1500, actual: 700 }]);
});

test("a failed dollar write is absorbed by the next settlement of at least that amount", () => {
  const ledger = new FakeLedger();
  const budget = cycle(ledger);
  const books = () => ({ run: usage(700, 0.4), compaction: noUsage() });

  budget.reserveRun(estimate(1000, 500));
  ledger.failSettleUsd = true;
  budget.complete(usage(700, 0.4), noUsage());
  assert.deepEqual(ledger.usdWrites, [], "the failed write booked nothing");

  ledger.failSettleUsd = false;
  budget.finalize({ abortedEarly: false, usageReported: true, promptStopped: true }, books);

  // settledUsd never advanced, so the exit path writes the whole figure again.
  assert.deepEqual(ledger.usdWrites, [0.4]);
});

test("a per-call run never books the run's own spend on top of each request", () => {
  const ledger = new FakeLedger();
  const budget = cycle(ledger, { form: "task-per-call" });

  // Each request settles its own share through reserveTaskModelCall; booking the
  // whole run here as well would charge the same money twice.
  budget.reserveRun(estimate(1000, 500));
  budget.reserveCall();
  budget.complete(usage(700, 0.4), usage(50, 0.05));
  budget.finalize({ abortedEarly: false, usageReported: true, promptStopped: true }, () => ({
    run: usage(700, 0.4),
    compaction: usage(50, 0.05),
  }));

  assert.deepEqual(ledger.ops, []);
});

test("an unmetered run never computes the boundary estimate", () => {
  const budget = new RunBudgetCycle({ form: "session", questionWritten: () => true });
  let estimated = 0;
  assert.deepEqual(budget.reserveRun(() => {
    estimated++;
    return { inputTokens: 1, outputReserveTokens: 1 };
  }), { ok: true });
  assert.equal(estimated, 0);

  const booked = cycle(new FakeLedger());
  booked.reserveRun(() => {
    estimated++;
    return { inputTokens: 1, outputReserveTokens: 1 };
  });
  assert.equal(estimated, 1);
});

test("the dead-owner sweep runs for the session form only", () => {
  const session = new FakeLedger();
  cycle(session).reclaimDead();
  assert.equal(session.reclaimed, 1);

  const task = new FakeLedger();
  cycle(task, { form: "task" }).reclaimDead();
  assert.equal(task.reclaimed, 0);
});

test("applyCaps refreshes the row, or clears it when the [budget] section is gone", () => {
  const ledger = new FakeLedger();
  const budget = cycle(ledger);

  assert.deepEqual(budget.applyCaps({ tokenCap: 1000 }), { ok: true });
  assert.equal(ledger.caps.length, 1);
  assert.equal(ledger.caps[0].tokenCap, 1000);

  assert.deepEqual(budget.applyCaps(undefined), { ok: true });
  assert.equal(ledger.capsCleared, 1);
});

test("a failed cap refresh is reported, not thrown", () => {
  const ledger = new FakeLedger();
  ledger.failInitBudget = true;
  assert.deepEqual(cycle(ledger).applyCaps({ tokenCap: 1000 }), { ok: false });
});

test("the question's reservation is only handed out once and only after the question is written", () => {
  const ledger = new FakeLedger();
  let written = false;
  const budget = cycle(ledger, { form: "task-per-call", questionWritten: () => written });

  assert.equal(budget.takeQuestionReservation(), undefined);
  let settled = 0;
  const reservation = {
    coverTokens: () => {},
    settle: () => { settled++; },
  };
  budget.setFirstReservation(reservation);

  assert.equal(budget.takeQuestionReservation(), undefined);
  written = true;
  assert.equal(budget.takeQuestionReservation(), reservation);
  assert.equal(budget.takeQuestionReservation(), undefined);
  // A run that ends before the question's request still releases the slot.
  budget.setFirstReservation(reservation);
  budget.finalize({ abortedEarly: true, usageReported: false, promptStopped: true }, () => ({
    run: noUsage(),
    compaction: noUsage(),
  }));
  assert.equal(settled, 1);
});

test("settleStreamUsage books the stream's reported usage once", async () => {
  const settled: Array<{ totalTokens?: number } | undefined> = [];
  const stream = {
    result: () => Promise.resolve({ usage: { totalTokens: 42, cost: { total: 0.01 } } }),
  };

  await settleStreamUsage(stream, (reported) => settled.push(reported));

  assert.deepEqual(settled, [{ totalTokens: 42, cost: { total: 0.01 } }]);
});

test("settleStreamUsage settles with no usage when the stream reports none", async () => {
  const settled: Array<unknown> = [];
  await settleStreamUsage({ result: () => Promise.reject(new Error("aborted")) }, (reported) => settled.push(reported));
  assert.deepEqual(settled, [undefined]);
});

test("an aborted stream settles once from the grace timer when the provider never reports", async () => {
  // The 1s grace is production's: after an abort the server may still send its
  // usage, and a provider that never does must not keep the run open.
  const settled: Array<unknown> = [];
  const controller = new AbortController();
  controller.abort();
  let resolveStream: (value: unknown) => void = () => {};
  const stream = { result: () => new Promise<unknown>((resolve) => { resolveStream = resolve; }) };

  await settleStreamUsage(stream, (reported) => settled.push(reported), controller.signal);

  // No usage arrived, so the call settles at its reservation.
  assert.deepEqual(settled, [undefined]);
  resolveStream({ usage: { totalTokens: 5000 } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(settled.length, 1, "a late report after the grace window must not settle twice");
});
