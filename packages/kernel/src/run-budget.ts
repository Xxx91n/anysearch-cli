// The run-level budget books: what a run reserved, what it actually spent, and
// the late write a cancelled run still owes the ledger.
//
// Design: the runtime keeps WHEN each step runs (abort the session, close the run
// scope, then finalize) and what a refusal means for the run — the books only
// own the ledger calls and the arithmetic, so they can be tested without a PI
// session or a real SQLite file.
//
// Design: money settles by delta — a figure that arrives after the reservation
// was released is booked as the difference, and the written amount advances only
// on success, because one "already settled" flag would silently drop a stalled
// stream's late spend.

import { toBudgetCaps, type BudgetConfig } from "@anysearch-cli/store";
import type { BudgetLedgerPort, TaskBudgetScope } from "./ports";
import { reportBudgetFault, type ModelCallReservation, type ProviderUsage, type UsageTotals } from "./usage";

/** The token reserve formula: input-side occupancy plus the output static limit. */
export function resolveTokenReserve(inputTokens: number, outputReserveTokens: number): number {
  const input = Number.isFinite(inputTokens) ? Math.max(0, inputTokens) : 0;
  const output = Number.isFinite(outputReserveTokens) ? Math.max(0, outputReserveTokens) : 0;
  return input + output;
}

/** The two books a run settles: its own calls and PI's compaction. */
export interface UsageBooks {
  run: UsageTotals;
  compaction: UsageTotals;
}

/**
 * How a run's spend is booked:
 * - `session`: the chat session's own row, reserved once for the run.
 * - `task`: one execution's task row, reserved once for the run.
 * - `task-per-call`: one execution's task row, each model request reserving its
 *   own tokens instead (a task budget with `enforcePerCall`).
 */
export type BudgetForm = "session" | "task" | "task-per-call";

export interface RunBudgetDeps {
  /** The scope every reserve and settle bills; absent means this run is unmetered. */
  scope?: TaskBudgetScope;
  form: BudgetForm;
  /** Whether the question reached the record; see `takeQuestionReservation`. */
  questionWritten: () => boolean;
}

/** What a boundary reservation needs: the occupancy and the output ceiling. */
export interface RunReserveEstimate {
  /** Input-side occupancy: the provider usage anchor, or an estimate on a cold start. */
  inputTokens: number;
  /** The output-side static limit ([budget].outputReserveTokens, default 12288). */
  outputReserveTokens: number;
}

export type ReserveRunResult =
  | { ok: true }
  /** The run must not start: the caps cannot cover its reservation. */
  | { ok: false; message: string };

export type ReserveCallResult =
  /** A call slot was taken and will be settled. */
  | { ok: true; stopRun: false }
  /** No slot, but the run may continue: the session form is a soft gate. */
  | { ok: false; stopRun: false }
  /** The task form's hard stop, before its first controlled call. */
  | { ok: false; stopRun: true; message: string };

export interface FinalizeInput {
  /** The run stopped before its loop finished, so its final usage chunk may be missing. */
  abortedEarly: boolean;
  /**
   * The provider reported usage at least once. Only then is a zero a genuine
   * zero; a missing figure after an abort is reconciled conservatively.
   */
  usageReported: boolean;
  /** The in-flight prompt already stopped: nothing can arrive after this point. */
  promptStopped: boolean;
  /** The prompt still running when the run ended; its late figure is booked later. */
  latePrompt?: Promise<unknown>;
}

/**
 * One run's budget books. Created at the run boundary, settled at the end, and
 * kept afterwards only so a host can drain the late write it scheduled.
 */
export class RunBudgetCycle {
  private readonly ledger?: BudgetLedgerPort;
  private readonly id?: string;
  /** Run-level books for the session form and a non-per-call task; a per-call task books each request. */
  private readonly billed: boolean;

  // Token dimension: what this run takes at the boundary, and how much of it
  // has already been settled.
  private reservedTokens = 0;
  private tokenSettled = false;
  private settledTokens = 0;

  // Call dimension: the one slot a run takes before its first controlled call.
  private callReserved = false;
  private callSettled = false;

  // USD dimension: settle-only, recorded up to the amount already written.
  private settledUsd = 0;

  /**
   * The question's own first reservation. Kept as a slot rather than consumed
   * on sight: PI's startup compaction also sends a model call, and that call
   * must not eat the reservation the question was priced at.
   */
  private firstReservation?: ModelCallReservation;

  // The late token settlement a cancelled run schedules when its provider stream
  // never closed, plus whether that write failed. Both are read by
  // `drainLateSettlement` so a host can tell a final row from a lost write.
  private lateSettlement?: Promise<void>;
  private lateWriteFailed = false;

  /** The exit path settles once; a second call must not book the same spend. */
  private finalized = false;

  constructor(private readonly deps: RunBudgetDeps) {
    this.ledger = deps.scope?.ledger;
    this.id = deps.scope?.taskId;
    // A per-call run books its requests individually; there is no run-level row
    // to reserve at the boundary or refresh.
    this.billed = !!deps.scope && deps.form !== "task-per-call";
  }

  /** The scope is one execution's task budget, not the chat session's row. */
  private get taskForm(): boolean {
    return this.deps.form !== "session";
  }

  /**
   * #275: release reservations whose owner this machine can prove is gone,
   * before this run reserves anything. A run killed by SIGKILL never reaches its
   * finally, so its leftover would keep eating the cap and later runs would be
   * refused as "budget exhausted" over nothing.
   *
   * The rule is per owner (same host + dead pid), not "clear the session": a
   * consolidation running in another process holds reservations without the
   * session lock, and clearing those would loosen its cap mid-run. A fault here
   * is the usual fail-open budget fault — the reserve below then reports any
   * real exhaustion.
   *
   * The sweep runs at the run boundary rather than only at registration — a
   * long-lived host reuses one ledger, so a leftover inherited at startup would
   * otherwise stay until the process restarted.
   *
   * Not done here: clearing counter amounts that no owner row claims. Those are
   * left by a pre-#275 build, and a build that old does not take the session
   * lock either, so holding the lock cannot prove the writer is gone — clearing
   * it would let a still-running old process and this run both spend against the
   * cap. That upgrade window is tracked separately (#279).
   */
  reclaimDead(): void {
    // A task-scoped run bills its own row; the sweep exists for the session
    // form's inherited leftovers.
    if (!this.billed || this.taskForm) return;
    try {
      this.ledger!.reclaimDeadReservations?.(this.id!);
    } catch (e) {
      reportBudgetFault("reservation reclaim", e);
    }
  }

  /**
   * #188: refresh the ledger caps from the budget now in force. The registration
   * sites (#187) sample the domain once, so a long-lived process that reuses its
   * startup engine snapshot would only see a cap raise after a restart. A
   * removed [budget] deactivates the row (spend history kept).
   */
  applyCaps(budget: BudgetConfig | undefined): { ok: boolean } {
    if (!this.ledger || !this.id) return { ok: true };
    try {
      if (budget) this.ledger.initBudget?.(this.id, toBudgetCaps(budget));
      else this.ledger.clearBudgetCaps?.(this.id);
      return { ok: true };
    } catch (e) {
      reportBudgetFault("budget refresh", e);
      return { ok: false };
    }
  }

  /**
   * #188 (T9): reserve tokens before the prompt is sent, so an exhausted budget
   * stops the run instead of being discovered after a provider call.
   *
   * A rejected reserve is the hard stop: the caller yields the structured error
   * and starts nothing — no done event, no settlement, no fabricated summary.
   * A ledger FAULT at reserve is not exhaustion (#200): it is reported and the
   * run continues unreserved, matching the fail-open budget contract.
   */
  reserveRun(estimate: () => RunReserveEstimate): ReserveRunResult {
    if (!this.billed) return { ok: true };
    const { inputTokens, outputReserveTokens } = estimate();
    const reserveAmount = resolveTokenReserve(inputTokens, outputReserveTokens);
    try {
      if (!this.ledger!.reserveTokens(this.id!, reserveAmount)) {
        return { ok: false, message: this.exhaustedText(inputTokens, outputReserveTokens, reserveAmount) };
      }
      this.reservedTokens = reserveAmount;
    } catch (e) {
      reportBudgetFault("token reserve", e);
    }
    return { ok: true };
  }

  /**
   * Per-call reserve, two forms (#178 / #302):
   * - session form: a soft gate — a rejection lets the run continue and the call
   *   is simply not billed (the token dimension is the hard stop there).
   * - task form: a declared call quota is enforced consistently (S5) — a
   *   rejection stops this run before its first controlled call. The wiring
   *   established a budget for exactly this execution, so "unbilled but running"
   *   is not an honest state for it; raising [budget] callCap lets the NEXT task
   *   through, since every task starts with a fresh budget.
   */
  reserveCall(): ReserveCallResult {
    if (!this.billed) return { ok: false, stopRun: false };
    try {
      this.callReserved = this.ledger!.reserveCalls(this.id!, 1);
    } catch (e) {
      reportBudgetFault("reserve", e);
      this.callReserved = false;
      return { ok: false, stopRun: false };
    }
    if (this.callReserved) return { ok: true, stopRun: false };
    if (!this.taskForm) return { ok: false, stopRun: false };
    // The run never starts, so the token reservation taken above is released
    // with zero spend: no provider call exists to settle. The caller disposes
    // the session and closes the run scope BEFORE it yields the error.
    this.settleTokens(0);
    return {
      ok: false,
      stopRun: true,
      message:
        "Call budget exhausted: this run needs 1 call reserved but the task's call quota is used up. " +
        "The run was not started; raise [budget] callCap and retry (the next run re-reads the domain TOML).",
    };
  }

  /**
   * The first per-call reservation this run took, but only once the question is
   * in the record. PI's startup compaction can send a model call earlier; that
   * request gets its own reservation instead of consuming the question's.
   */
  takeQuestionReservation(): ModelCallReservation | undefined {
    if (!this.deps.questionWritten()) return undefined;
    const reservation = this.firstReservation;
    this.firstReservation = undefined;
    return reservation;
  }

  /** Hold the question's priced reservation until its own request arrives. */
  setFirstReservation(reservation: ModelCallReservation): void {
    this.firstReservation = reservation;
  }

  /**
   * Settle a run that reached its normal end.
   *
   * Design: a rejected per-call reserve is not settled — it was never recorded,
   * so settling would fabricate a billable call. Every settlement attempt is
   * independently fail-open and reported: a locked ledger must not fail an
   * already-completed chat, or skip message synchronization and the final event
   * (CodeRabbit #200).
   *
   * Token settle stays "by actuals" — the reserved amount is released and the
   * provider-reported total is recorded as spent, even when it exceeds the
   * reservation. PI's compaction is a real provider call this run caused, so its
   * tokens and dollars settle on the same ledger.
   */
  complete(run: UsageTotals, compaction: UsageTotals): void {
    if (!this.billed) return;
    if (this.callReserved) {
      try {
        this.ledger!.settleCalls(this.id!, 1, 1);
        this.callSettled = true;
      } catch (e) {
        reportBudgetFault("call settlement", e);
      }
    }
    this.settleTokens(run.totalTokens + compaction.totalTokens);
    this.settleUsdUpTo(run.costUsd + compaction.costUsd);
  }

  /**
   * Settle whatever the run still owes on its exit path, including the run that
   * never reached the completion path above.
   *
   * An aborted run may never receive its final usage chunk. Missing usage is not
   * a genuine zero: keep the reservation as the conservative estimate. A
   * provider-reported zero still settles as zero.
   *
   * Money is settled here too. A cancelled or early-closed run still spent
   * whatever the provider already reported, and skipping it would leave that
   * spend unrecorded whenever the happy path never ran. `settleUsdUpTo` books
   * only the difference, so the two paths can never charge the same spend twice.
   *
   * @param readUsage read at settlement time, not at call time: the books keep
   *   growing while a stalled stream finishes.
   */
  finalize(input: FinalizeInput, readUsage: () => UsageBooks): void {
    if (this.finalized) return;
    this.finalized = true;
    // A reservation still held here means the run never reached the provider.
    this.firstReservation?.settle(undefined, false);
    this.firstReservation = undefined;

    const usage = readUsage();
    const actual = input.abortedEarly && !input.usageReported
      ? this.reservedTokens
      : usage.run.totalTokens + usage.compaction.totalTokens;
    this.settleTokens(actual);
    this.settleUsdUpTo(usage.run.costUsd + usage.compaction.costUsd);
    if (this.billed && this.callReserved && !this.callSettled) {
      // A provider call happened if it reported usage, or if we aborted it
      // before the final chunk arrived.
      const actualCalls = input.usageReported || input.abortedEarly ? 1 : 0;
      try {
        this.ledger!.settleCalls(this.id!, 1, actualCalls);
      } catch (e) {
        reportBudgetFault("call settlement", e);
      }
    }
    if (this.billed && !input.promptStopped && input.latePrompt) this.scheduleLate(input.latePrompt, readUsage);
  }

  /** Whether a late write this run scheduled is still in flight. */
  hasLateSettlement(): boolean {
    return this.lateSettlement !== undefined;
  }

  /**
   * Give the late settlement a bounded window before closing the task row.
   *
   * A cancelled run whose provider stream never closed books the provider's real
   * figure later, when the stream finally ends (#188). That write lands on the
   * same task row, so a host that wants the row final before writing `ended_at`
   * has to wait for it — but never unboundedly: the stream may never end.
   *
   * @param ms how long to wait. Small on purpose: cancellation must stay snappy
   *   (#211), and a provider that never ends is not helped by a longer wait.
   *   Default 250 ms.
   * @returns "settled" when there is no late settlement or it finished inside
   *   the window; "still-running" when the window closed with it on its way;
   *   "failed" when the write itself failed — a caller must not report that as
   *   a final row, because the spend was never booked.
   */
  async drainLateSettlement(ms = 250): Promise<"settled" | "still-running" | "failed"> {
    const pending = this.lateSettlement;
    if (!pending) return "settled";
    // ES2022 libs (apps/mcp, apps/cli) have no Promise.withResolvers; keep the
    // resolver-store shape so this shared source typechecks everywhere.
    let expire: () => void = () => {};
    const expired = new Promise<"still-running">((resolve) => { expire = () => resolve("still-running"); });
    const timer = setTimeout(expire, ms);
    // A waiting caller must not be the reason a process stays alive.
    timer.unref?.();
    // A failed tail is no longer pending, and this method must never throw out
    // of a closeout path. Clear only the tail THIS call captured: a later run
    // may already have installed its own.
    const clearIfStillOurs = (): void => {
      if (this.lateSettlement === pending) this.lateSettlement = undefined;
    };
    const settled: Promise<"settled" | "failed"> = pending.then(
      () => { clearIfStillOurs(); return this.lateWriteFailed ? "failed" : "settled"; },
      () => { clearIfStillOurs(); return "failed"; },
    );
    try {
      return await Promise.race([settled, expired]);
      // An expired window keeps the reference: dropping it would let the next
      // call answer "settled" for spend still in flight. The tail is cleared
      // only when it actually settles (either way).
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * One tail per run, not a growing chain: both hosts build a runtime per run,
   * so a later run replaces this reference rather than chaining onto a tree
   * nobody waits for. The failure flag is what lets `drainLateSettlement` tell
   * "settled" from a failed write.
   */
  private scheduleLate(prompt: Promise<unknown>, readUsage: () => UsageBooks): void {
    this.lateWriteFailed = false;
    const settleDelta = (): void => {
      const usage = readUsage();
      this.lateWriteFailed = !this.settleTokenDelta(usage.run.totalTokens + usage.compaction.totalTokens);
    };
    this.lateSettlement = prompt.then(settleDelta, settleDelta).then(
      () => undefined,
      // settleDelta does not throw; this only keeps a surprise rejection from
      // becoming an unhandled one in a host that never drains.
      () => { this.lateWriteFailed = true; },
    );
  }

  /**
   * #188: every path after a successful reservation must release it, even when
   * the generator is closed early (CLI returns on the first error or timeout,
   * stdout EPIPE, MCP client abort) or the provider reports zero usage.
   * Otherwise reserved_tokens leaks for the rest of the session and healthy runs
   * are later rejected as "exhausted".
   */
  private settleTokens(actual: number): void {
    if (!this.billed || this.tokenSettled) return;
    this.tokenSettled = true;
    if (this.reservedTokens <= 0 && actual <= 0) return;
    try {
      this.ledger!.settleTokens(this.id!, this.reservedTokens, actual);
      this.settledTokens = actual;
    } catch (e) {
      // A failed settle leaves the reservation behind; let the finally fallback
      // retry once instead of dropping the release for good.
      this.tokenSettled = false;
      reportBudgetFault("token settlement", e);
    }
  }

  /**
   * Late usage from a stalled prompt is added as a delta after the reservation
   * was already released, so an exiting process cannot leave reserved_tokens
   * behind. Returns false when the write failed, so the host can report that
   * instead of claiming the row is final.
   */
  private settleTokenDelta(finalActual: number): boolean {
    if (!this.billed) return true;
    if (!this.tokenSettled) {
      // The reservation release itself failed earlier; retry the full settle
      // (release + actual) rather than recording spend with the reservation
      // still held.
      this.settleTokens(finalActual);
      return this.tokenSettled;
    }
    const delta = Math.max(0, finalActual - this.settledTokens);
    if (delta <= 0) return true;
    try {
      this.ledger!.settleTokens(this.id!, 0, delta);
      this.settledTokens = finalActual;
      return true;
    } catch (e) {
      reportBudgetFault("token settlement", e);
      return false;
    }
  }

  private settleUsdUpTo(amount: number): void {
    if (!this.billed) return;
    const delta = Math.round((amount - this.settledUsd) * 1e9) / 1e9;
    if (!(delta > 0)) return;
    try {
      this.ledger!.settleUsd(this.id!, 0, delta);
      this.settledUsd = amount;
    } catch (e) {
      reportBudgetFault("usd settlement", e);
    }
  }

  /** The refusal text for a reserve the caps cannot cover, including #279's hint. */
  private exhaustedText(inputTokens: number, outputReserve: number, reserveAmount: number): string {
    // #279: when the session holds reserved tokens that no owner row claims, the
    // cap is being eaten by a pre-#275 build's leftover. That residue is
    // deliberately not cleared (clearing it cannot prove the old writer is
    // gone), so the actionable fix is restarting the session with a new id, not
    // raising the cap. Read-only probe; a fault omits the hint and the rejection
    // still stands on its own.
    let unownedHint = "";
    try {
      if (this.ledger!.hasUnownedReservedTokens?.(this.id!)) {
        unownedHint = " Part of the reserved tokens is claimed by no owner row — likely a leftover from a pre-#275 build; start a new session to get a clean budget.";
      }
    } catch { /* read-only probe; omit the hint */ }
    return "Token budget exhausted: this run needs " + reserveAmount +
      " tokens reserved (input " + inputTokens +
      " + output limit " + outputReserve + ") but " +
      (this.taskForm ? "this task's budget" : "the session cap") +
      " cannot cover it. " +
      "The run was not started; raise [budget] tokenCap and retry (the next run re-reads the domain TOML)." + unownedHint;
  }
}

/** What the books read off a stream's final message: its usage block. */
interface StreamReport {
  usage?: ProviderUsage;
}

/** The result is PI's own message object; only its usage block is ours. */
function hasUsage(value: unknown): value is StreamReport {
  return typeof value === "object" && value !== null && "usage" in value;
}

/**
 * Watch one model request's stream until it reports usage, then settle it.
 *
 * Design: 中断后给服务端一点时间回报用量 — 没回报就按预留结算，避免卡住退出。
 * The settle call runs exactly once, whichever comes first: the stream's final
 * usage, a timeout after an abort, or a stream that reports nothing.
 */
export function settleStreamUsage(
  stream: { result?(): Promise<unknown> },
  settle: (usage?: ProviderUsage) => void,
  signal?: AbortSignal,
): Promise<void> {
  // ES2022 libs (apps/mcp, apps/cli) have no Promise.withResolvers.
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => { resolve = r; });
  let finished = false;
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  const finish = (message?: unknown) => {
    if (finished) return;
    finished = true;
    clearTimeout(abortTimer);
    signal?.removeEventListener("abort", onAbort);
    settle(hasUsage(message) ? message.usage : undefined);
    resolve();
  };
  const onAbort = () => { abortTimer = setTimeout(() => finish(), 1000); };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const reported = stream.result?.();
  if (reported) void reported.then(finish, () => finish());
  else finish();
  return promise;
}
