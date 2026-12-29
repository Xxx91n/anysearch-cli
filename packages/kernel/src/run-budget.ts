// The run-level budget books: what a run reserved, what it actually spent, and
// the late write a cancelled run still owes the ledger.
//
// Design: the runtime keeps WHEN each step runs (abort, close the run scope,
// finalize) and what a refusal means; this module keeps only the ledger calls and
// the arithmetic, so the books are testable without a PI session or SQLite.
//
// Design: money settles by delta. A figure that arrives after the reservation
// was released is booked as the difference, and the written amount advances only
// on success, so a stalled stream's late spend is neither dropped nor charged
// twice.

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
 * - `task-per-call`: one execution's task row, each model request reserving and
 *   settling its own share (a task budget with `enforcePerCall`).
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
  /** A call slot was taken, or the session form made this a soft gate. */
  | { stopRun: false }
  /** The task form's hard stop, before its first controlled call. */
  | { stopRun: true; message: string };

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

/** The ledger plus the id every call bills to. Absent means "unmetered". */
interface BillingScope {
  ledger: BudgetLedgerPort;
  id: string;
}

/** 晚结算还在写的 run 集合；daemon 给它留一个空闲周期再退。 */
const cyclesWithPendingLateSettlement = new Set<RunBudgetCycle>();

/** 本进程还在等晚结算的 run 数。 */
export function pendingLateSettlements(): number {
  return cyclesWithPendingLateSettlement.size;
}

/**
 * One run's budget books. Created at the run boundary, settled at the end, and
 * kept afterwards only so a host can drain the late write it scheduled.
 */
export class RunBudgetCycle {
  // Two facts about the books, resolved once: where to bill, and whether this
  // run keeps run-level books at all. Every method gates on them, so a per-call
  // form can never book the same spend a second time at the boundary.
  private readonly scope?: BillingScope;
  private readonly runLevel: boolean;
  /** The scope is one execution's task budget, not the chat session's row. */
  private readonly taskForm: boolean;
  /** Whether the question reached the record; read when its reservation is claimed. */
  private readonly questionWritten: () => boolean;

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
   * The question's own first reservation. Kept as a slot rather than consumed on
   * sight: PI's startup compaction also sends a model call, and that call must
   * not eat the reservation the question was priced at.
   */
  private firstReservation?: ModelCallReservation;

  // The late settlement a cancelled run schedules when its provider stream never
  // closed. `latePending` says whether one is still on its way (the handle can
  // outlive it until someone drains), and `lateWriteFailed` tells a final row
  // from a lost write.
  private lateSettlement?: Promise<void>;
  private latePending = false;
  private lateWriteFailed = false;
  /** 每个已排队的晚结算写；全部结束才把这个 run 从全局集合里移走。 */
  private lateWrites = new Set<Promise<void>>();

  /** The exit path settles once; a second call must not book the same spend. */
  private finalized = false;

  constructor(deps: RunBudgetDeps) {
    this.scope = deps.scope ? { ledger: deps.scope.ledger, id: deps.scope.taskId } : undefined;
    this.runLevel = !!deps.scope && deps.form !== "task-per-call";
    this.taskForm = deps.form !== "session";
    this.questionWritten = deps.questionWritten;
  }

  /**
   * The run-level books: the scope when this form keeps them at all. Every
   * boundary reserve and settle gates on this one value, so a per-call form
   * cannot book the same spend twice. `applyCaps` reads `scope` directly — a
   * per-call run still refreshes the caps its requests are checked against.
   */
  private get books(): BillingScope | undefined {
    return this.runLevel ? this.scope : undefined;
  }

  /**
   * #275: release reservations whose owner this machine can prove is gone, so a
   * run killed by SIGKILL cannot leave a phantom "exhausted" behind. Per owner
   * (same host + dead pid), never "clear the session": a consolidation in another
   * process holds reservations without the session lock.
   */
  reclaimDead(): void {
    const scope = this.books;
    // A task-scoped run bills its own row; the sweep exists for the session
    // form's inherited leftovers.
    if (!scope || this.taskForm) return;
    try {
      scope.ledger.reclaimDeadReservations?.(scope.id);
    } catch (e) {
      reportBudgetFault("reservation reclaim", e);
    }
  }

  /**
   * Refresh the ledger caps from the budget now in force, because the
   * registration sites sampled the domain once. A removed [budget] deactivates
   * the row and keeps its spend history. A per-call run refreshes too: its caps
   * are the budget each request is checked against.
   */
  applyCaps(budget: BudgetConfig | undefined): { ok: boolean } {
    const scope = this.scope;
    if (!scope) return { ok: true };
    try {
      if (budget) scope.ledger.initBudget?.(scope.id, toBudgetCaps(budget));
      else scope.ledger.clearBudgetCaps?.(scope.id);
      return { ok: true };
    } catch (e) {
      reportBudgetFault("budget refresh", e);
      return { ok: false };
    }
  }

  /**
   * Reserve the run's tokens before the prompt is sent, so an exhausted budget
   * stops the run instead of being discovered after a provider call. A rejected
   * reserve is the hard stop; a ledger FAULT is not exhaustion and the run
   * continues unreserved, matching the fail-open budget contract.
   */
  reserveRun(estimate: () => RunReserveEstimate): ReserveRunResult {
    const scope = this.books;
    if (!scope) return { ok: true };
    const { inputTokens, outputReserveTokens } = estimate();
    const reserveAmount = resolveTokenReserve(inputTokens, outputReserveTokens);
    try {
      if (!scope.ledger.reserveTokens(scope.id, reserveAmount)) {
        return { ok: false, message: this.exhaustedText(scope, inputTokens, outputReserveTokens, reserveAmount) };
      }
      this.reservedTokens = reserveAmount;
    } catch (e) {
      reportBudgetFault("token reserve", e);
    }
    return { ok: true };
  }

  /**
   * The run's one call slot. The session form is a soft gate: a rejection leaves
   * the call unbilled and the run goes on (the token dimension is the hard stop
   * there). A task form's declared quota stops the run before its first
   * controlled call — "unbilled but running" is not an honest state for it.
   */
  reserveCall(): ReserveCallResult {
    const scope = this.books;
    if (!scope) return { stopRun: false };
    try {
      this.callReserved = scope.ledger.reserveCalls(scope.id, 1);
    } catch (e) {
      reportBudgetFault("reserve", e);
      this.callReserved = false;
      return { stopRun: false };
    }
    if (this.callReserved) return { stopRun: false };
    if (!this.taskForm) return { stopRun: false };
    // The run never starts, so the token reservation taken above is released
    // with zero spend: no provider call exists to settle. The caller disposes
    // the session and closes the run scope BEFORE it yields the error.
    this.settleTokens(0);
    return {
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
    if (!this.questionWritten()) return undefined;
    const reservation = this.firstReservation;
    this.firstReservation = undefined;
    return reservation;
  }

  /** Hold the question's priced reservation until its own request arrives. */
  setFirstReservation(reservation: ModelCallReservation): void {
    this.firstReservation = reservation;
  }

  /**
   * Settle a run that reached its normal end: the call slot, then tokens and
   * dollars by actuals. Each attempt is independently fail-open and reported, so
   * a locked ledger cannot fail an already-completed chat or skip the final
   * event. PI's compaction is a real provider call this run caused, so its
   * tokens and dollars settle on the same ledger.
   */
  complete(run: UsageTotals, compaction: UsageTotals): void {
    const scope = this.books;
    if (!scope) return;
    if (this.callReserved) {
      try {
        scope.ledger.settleCalls(scope.id, 1, 1);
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
   * a genuine zero: keep the reservation as the conservative estimate, while a
   * provider-reported zero still settles as zero.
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
    const scope = this.books;
    if (scope && this.callReserved && !this.callSettled) {
      // A provider call happened if it reported usage, or if we aborted it
      // before the final chunk arrived.
      const actualCalls = input.usageReported || input.abortedEarly ? 1 : 0;
      try {
        scope.ledger.settleCalls(scope.id, 1, actualCalls);
      } catch (e) {
        reportBudgetFault("call settlement", e);
      }
    }
    if (this.books && !input.promptStopped && input.latePrompt) this.scheduleLate(input.latePrompt, readUsage);
  }

  /**
   * Whether these books still owe the host an answer: a late write is in flight,
   * or one failed and nobody has been told yet.
   */
  needsDrain(): boolean {
    return this.latePending || this.lateWriteFailed;
  }

  /**
   * Give the late settlement a bounded window before closing the task row: a
   * cancelled run's provider stream may still book its real figure, but it may
   * also never end. Default 250 ms — cancellation must stay snappy.
   *
   * Returns "settled" (nothing pending, or it finished inside the window),
   * "still-running" (the window closed first; the tail stays pending) or
   * "failed" (the write itself failed, so the row is not final).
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
    // A failed tail is no longer pending, and this method must never throw out of
    // a closeout path. Clear only the tail THIS call captured: a later run may
    // already have installed its own.
    const clearIfStillOurs = (): void => {
      if (this.lateSettlement !== pending) return;
      this.lateSettlement = undefined;
      this.clearPendingIfNoWrites();
      // The failure was reported by the call that got here; a second drain must
      // not repeat it, or the book would never be pruned.
      this.lateWriteFailed = false;
    };
    const settled: Promise<"settled" | "failed"> = pending.then(
      () => {
        // Read the failure BEFORE clearing it: clearing is what retires the book.
        const state = this.lateWriteFailed ? "failed" : "settled";
        clearIfStillOurs();
        return state;
      },
      () => { clearIfStillOurs(); return "failed"; },
    );
    try {
      // An expired window keeps the reference, so the next call still answers
      // "still-running" for spend that is in flight.
      return await Promise.race([settled, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * One tail per run, not a growing chain: both hosts build a runtime per run,
   * so a later run replaces this reference rather than chaining onto a tree
   * nobody waits for.
   */
  private scheduleLate(prompt: Promise<unknown>, readUsage: () => UsageBooks): void {
    this.lateWriteFailed = false;
    this.latePending = true;
    cyclesWithPendingLateSettlement.add(this);
    const settleDelta = (): void => {
      const usage = readUsage();
      const tokensOk = this.settleTokenDelta(usage.run.totalTokens + usage.compaction.totalTokens);
      // The late chunk can carry dollars too; the delta makes this a no-op when
      // nothing new arrived.
      const usdOk = this.settleUsdUpTo(usage.run.costUsd + usage.compaction.costUsd);
      // Both dimensions count: a swallowed dollar failure would let the book be
      // pruned while that spend was never written.
      this.lateWriteFailed = !tokensOk || !usdOk;
    };
    let write: Promise<void>;
    write = prompt.then(settleDelta, settleDelta).then(
      // The write landed: a host that never drains must still see it as done,
      // or this run's books would be kept forever.
      () => { this.finishLateWrite(write); },
      // settleDelta does not throw; this keeps a surprise rejection from becoming
      // an unhandled one in a host that never drains.
      () => { this.lateWriteFailed = true; this.finishLateWrite(write); },
    );
    this.lateWrites.add(write);
    this.lateSettlement = write;
  }

  /** 一个晚结算写完；同一 run 还有别的在写就继续算 pending。 */
  private finishLateWrite(write: Promise<void>): void {
    this.lateWrites.delete(write);
    this.clearPendingIfNoWrites();
  }

  private clearPendingIfNoWrites(): void {
    if (this.lateWrites.size > 0) return;
    this.latePending = false;
    cyclesWithPendingLateSettlement.delete(this);
  }

  /**
   * Release the run's token reservation. Every path after a successful reserve
   * must reach this, even when the generator is closed early (CLI returns on the
   * first error or timeout, stdout EPIPE, MCP client abort) or the provider
   * reports zero usage — otherwise reserved_tokens leaks and healthy runs are
   * later refused.
   */
  private settleTokens(actual: number): void {
    const scope = this.books;
    if (!scope || this.tokenSettled) return;
    this.tokenSettled = true;
    if (this.reservedTokens <= 0 && actual <= 0) return;
    try {
      scope.ledger.settleTokens(scope.id, this.reservedTokens, actual);
      this.settledTokens = actual;
    } catch (e) {
      // A failed settle leaves the reservation behind; let the exit path retry
      // once instead of dropping the release for good.
      this.tokenSettled = false;
      reportBudgetFault("token settlement", e);
    }
  }

  /**
   * Book the late delta after the reservation was already released, so an
   * exiting process cannot leave reserved_tokens behind. False means the write
   * failed, so the host must not call the row final.
   */
  private settleTokenDelta(finalActual: number): boolean {
    const scope = this.books;
    if (!scope) return true;
    if (!this.tokenSettled) {
      // The release itself failed earlier; retry the full settle rather than
      // recording spend with the reservation still held.
      this.settleTokens(finalActual);
      return this.tokenSettled;
    }
    const delta = Math.max(0, finalActual - this.settledTokens);
    if (delta <= 0) return true;
    try {
      scope.ledger.settleTokens(scope.id, 0, delta);
      this.settledTokens = finalActual;
      return true;
    } catch (e) {
      reportBudgetFault("token settlement", e);
      return false;
    }
  }

  /**
   * USD is settle-only and books only what has not been written yet; see `books`
   * for why a per-call run never reaches this.
   *
   * False means the write failed: the boundary path only logs it, so that money
   * is dropped unless a later settlement absorbs it (the delta is measured
   * against `settledUsd`); only the late path reports `failed`.
   *
   * shortcut: 边界结算写失败只打 stderr、行照常收尾；要让写失败拦住收尾，得让 drain 认没有句柄的失败。
   */
  private settleUsdUpTo(amount: number): boolean {
    const scope = this.books;
    if (!scope) return true;
    const delta = Math.round((amount - this.settledUsd) * 1e9) / 1e9;
    if (!(delta > 0)) return true;
    try {
      scope.ledger.settleUsd(scope.id, 0, delta);
      this.settledUsd = amount;
      return true;
    } catch (e) {
      reportBudgetFault("usd settlement", e);
      return false;
    }
  }

  /** The refusal text for a reserve the caps cannot cover, including #279's hint. */
  private exhaustedText(
    scope: BillingScope,
    inputTokens: number,
    outputReserve: number,
    reserveAmount: number,
  ): string {
    // #279: reserved tokens that no owner row claims are a pre-#275 build's
    // leftover. That residue is deliberately not cleared, so the actionable fix
    // is a new session id, not a higher cap. Read-only probe; a fault omits it.
    let unownedHint = "";
    try {
      if (scope.ledger.hasUnownedReservedTokens?.(scope.id)) {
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
 * The settle call runs exactly once: on the final usage, or on a timeout after
 * an abort, or when a stream reports nothing at all.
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
