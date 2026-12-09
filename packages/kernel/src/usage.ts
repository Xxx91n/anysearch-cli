// Token / cache / cost accounting for every model call this process makes.
//
// Shared by the agent run and the memory pipeline's own summary calls so both
// report the same way. The rule that matters: a cost figure is only
// provider-reported when the server sent it. pi-ai otherwise fills `usage.cost`
// from its own rate card and stamps `totalFromProvider: false`, which is an
// estimate; a custom endpoint declares all-zero rates, which must not read as
// "free". Both stay distinguishable from a server-sent price, and every
// dimension that never arrived is named instead of zero-filled.

import type { RunUsage } from "./runtime";
import type { TaskBudgetScope } from "./ports";

/** Where a cost figure came from. `mixed` spans a provider figure and an estimate. */
export type CostSource = "provider" | "estimated" | "unknown" | "mixed";

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  // Provider-reported cache reads/writes. An absent figure stays 0 here, but the
  // report names it as unavailable instead of pretending the call was free.
  cacheReadTokens: number;
  cacheWriteTokens: number;
  // Whether the provider actually reported each dimension, so a reported zero
  // stays distinguishable from an absent number.
  cacheReported: boolean;
  // True only when the server sent the price. pi-ai's own rate-card figure is
  // an estimate, so it does NOT set this flag.
  costReported: boolean;
  // True when costUsd came from pi-ai's local rate card (an estimate, not a
  // provider-reported figure).
  costEstimated: boolean;
  // Assistant calls that actually returned usage.
  assistantCalls: number;
  // Calls that were SENT but came back with no usage block at all. Their token
  // figures are unknown, not zero: `assistantCalls` already counts them (the
  // request happened), and this field is what lets the report name the gap
  // instead of printing `in=0 out=0` as if the call were free (#273 review).
  //
  // Optional on purpose: the run ledger never sets it, so no existing
  // initializer has to change.
  callsWithoutUsage?: number;
  // Latest assistant message's totalTokens (input incl. cache + output of the
  // most recent LLM call). One input to the L0 watermark's occupancy:
  // max(this, estimateTranscriptTokens(messages)) in resolveContextOccupancy.
  // Cumulative totals are ledger-only and must never feed the watermark —
  // they are monotonic, so a crossed watermark would re-fire every turn.
  lastTotalTokens: number;
}

export function emptyUsageTotals(): UsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheReported: false,
    costReported: false,
    costEstimated: false,
    assistantCalls: 0,
    lastTotalTokens: 0,
  };
}

/** The provenance of this ledger's cost figure. */
/**
 * The provenance of this ledger's cost figure.
 *
 * `mixed` covers the case the label used to get wrong: one run can contain both
 * server-priced and rate-card-estimated calls, and calling that total "provider"
 * would misreport the estimated slice as server-sent truth.
 */
export function costSourceOf(totals: UsageTotals): CostSource {
  if (totals.costReported && totals.costEstimated) return "mixed";
  if (totals.costReported) return "provider";
  if (totals.costEstimated) return "estimated";
  return "unknown";
}

/**
 * Fold one message_end payload into the ledger. Pure; exported for tests.
 * Non-assistant messages are ignored — message_end also fires for user prompts
 * and tool results, and only AssistantMessage carries the call's usage.
 *
 * Honesty limit worth stating: pi-ai's per-provider parsers always materialise
 * `cacheRead`/`cacheWrite` as numbers (defaulting to 0), so a provider that
 * never sends cache figures is indistinguishable from one that reports zero
 * hits. We therefore only claim cache usage was reported when a non-zero
 * figure actually arrived; a run with zero cache tokens is named as unknown
 * instead of being presented as "reported zero".
 */
export function accumulateUsage(totals: UsageTotals, message: unknown): void {
  const msg = message as {
    role?: string;
    usage?: {
      input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number;
      cost?: { total?: number; totalFromProvider?: boolean };
    };
  } | undefined;
  if (!msg || msg.role !== "assistant" || !msg.usage) return;
  const input = Number(msg.usage.input) || 0;
  const output = Number(msg.usage.output) || 0;
  const cacheRead = Number(msg.usage.cacheRead) || 0;
  const cacheWrite = Number(msg.usage.cacheWrite) || 0;
  totals.inputTokens += input;
  totals.outputTokens += output;
  totals.cacheReadTokens += cacheRead;
  totals.cacheWriteTokens += cacheWrite;
  if (cacheRead > 0 || cacheWrite > 0) totals.cacheReported = true;
  const cost = msg.usage.cost;
  if (cost && cost.totalFromProvider === true) {
    totals.costReported = true;
    totals.costUsd += Number(cost.total) || 0;
  } else if (cost && Number.isFinite(Number(cost.total))) {
    totals.costEstimated = true;
    totals.costUsd += Number(cost.total) || 0;
  }
  totals.assistantCalls += 1;
  // totalTokens includes cache read/write tokens when the provider reports
  // them; fall back to input+output when absent.
  const messageTotal = Number(msg.usage.totalTokens) || (input + output);
  totals.totalTokens += messageTotal;
  totals.lastTotalTokens = messageTotal;
}

/**
 * Fold the run ledger and PI's own compaction ledger into the caller-facing
 * accounting. `missing` is the honest half: a dimension nobody reported is
 * named, never rendered as free.
 *
 * Cost provenance across the two ledgers: when both halves reported
 * prices, or both left them to the local rate card, one label covers the total.
 * A mix is labelled `mixed` rather than picking one side, because calling a
 * partly-estimated total "provider" would misreport part of it as server-sent.
 */
export function toRunUsage(
  totals: UsageTotals,
  compaction: UsageTotals,
): RunUsage {
  const missing = missingDimensions(totals, "assistant usage", "");
  if (compaction.assistantCalls > 0) {
    missing.push(...missingDimensions(compaction, "compaction usage", "compaction"));
  }
  const runSource = costSourceOf(totals);
  const compactionSource = costSourceOf(compaction);
  const hasCost = totals.assistantCalls > 0 || compaction.assistantCalls > 0;
  const costSource = combineCostSources(runSource, compactionSource, hasCost);
  const costUsd = totals.costUsd + compaction.costUsd;
  // Tokens and dollars use the same scope: both totals cover the run AND PI's
  // compaction. A total that counted only the main calls while its price
  // counted both would make the two fields unreadable by one rule, and the
  // ledger settles the sum. compactionTokens below is the compaction slice of
  // this total, exactly like compactionCostUsd is of costUsd.
  const totalTokens = totals.totalTokens + compaction.totalTokens;
  return {
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cacheReadTokens: totals.cacheReadTokens,
    cacheWriteTokens: totals.cacheWriteTokens,
    totalTokens,
    costUsd,
    costSource,
    assistantCalls: totals.assistantCalls,
    compactionCalls: compaction.assistantCalls,
    compactionTokens: compaction.totalTokens,
    compactionCostUsd: compaction.costUsd,
    compactionCostSource: compactionSource,
    missing,
  };
}

/**
 * One label for a total that may span two ledgers. `mixed` means part of the
 * figure was provider-sent and part was estimated.
 */
function combineCostSources(a: CostSource, b: CostSource, hasCost: boolean): RunUsage["costSource"] {
  if (!hasCost) return "unknown";
  if (a === "unknown" && b === "unknown") return "unknown";
  if (a === "unknown") return b;
  if (b === "unknown") return a;
  return a === b ? a : "mixed";
}

/**
 * Name every dimension this ledger never received. `usageLabel` is the surface's
 * own word for the call count ("assistant usage" for the run, "summary usage"
 * for the memory pipeline); `prefix` qualifies the cache and cost entries.
 */
function missingDimensions(totals: UsageTotals, usageLabel: string, prefix: string): string[] {
  const label = prefix ? prefix + " " : "";
  const missing: string[] = [];
  if (totals.assistantCalls === 0) missing.push(usageLabel);
  // A call that was sent but reported no usage: its tokens are unknown. Naming
  // them keeps `in=0 out=0` from reading as a free call. Placed before the
  // cache/cost lines because tokens are the primary figure.
  if ((totals.callsWithoutUsage ?? 0) > 0) missing.push(label + "token usage");
  if (totals.assistantCalls > 0 && !totals.cacheReported) missing.push(label + "cache usage");
  // A locally estimated figure is not a provider report: say so, so the caller
  // never presents it as server-sent truth. A ledger that mixes both kinds
  // names the estimate as well, because part of the total is still estimated.
  if (!totals.costReported) missing.push(totals.costEstimated ? label + "cost (estimated)" : label + "cost");
  else if (totals.costEstimated) missing.push(label + "cost (partly estimated)");
  return missing;
}

/**
 * One labelled slice of the memory pipeline's own model calls.
 *
 * Same honesty rules as the run ledger: a dimension that never arrived is
 * named in `missing`, never rendered as a zero.
 */
export interface MemoryCallUsage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  costSource: CostSource;
  missing: string[];
}

/** Summary-call report: the same ledger, labelled for the memory pipeline. */
export interface SummaryUsage extends MemoryCallUsage {
  /**
   * The reuse/compress adjudication calls (D4 重判), kept apart from the
   * summary slice so neither book inflates the other: a run that only
   * adjudicated reports adjudication calls and summary calls 0, never a
   * summary count the summaries did not produce.
   */
  adjudication: MemoryCallUsage;
}

function toMemoryCallUsage(totals: UsageTotals, usageLabel: string, prefix: string): MemoryCallUsage {
  return {
    calls: totals.assistantCalls,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cacheReadTokens: totals.cacheReadTokens,
    cacheWriteTokens: totals.cacheWriteTokens,
    totalTokens: totals.totalTokens,
    costUsd: totals.costUsd,
    costSource: costSourceOf(totals),
    missing: missingDimensions(totals, usageLabel, prefix),
  };
}

export function toSummaryUsage(totals: UsageTotals, adjudication: UsageTotals): SummaryUsage {
  return {
    ...toMemoryCallUsage(totals, "summary usage", "summary"),
    adjudication: toMemoryCallUsage(adjudication, "adjudication usage", "adjudication"),
  };
}

/** A zeroed run report for a run that never produced accounting. */
export function emptyRunUsage(missing: string[]): RunUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    costSource: "unknown",
    assistantCalls: 0,
    compactionCalls: 0,
    compactionTokens: 0,
    compactionCostUsd: 0,
    compactionCostSource: "unknown",
    missing,
  };
}

/** Send budget faults to stderr so they stay out of command output and MCP replies. */
export function reportBudgetFault(stage: string, e: unknown): void {
  try {
    process.stderr.write(
      "[anysearch] budget " + stage + " failed: " +
      (e instanceof Error ? e.message : String(e)) + "\n",
    );
  } catch { /* stderr unavailable */ }
}

/** The usage block a provider reports for one call; absent means "not reported". */
export interface ReportedUsage {
  totalTokens?: number;
  cost?: { total?: number };
}

/** One in-flight model request's reservation: call slot plus token estimate. */
export interface ModelCallReservation {
  /** Raise the reservation when the prepared request turns out bigger than estimated. */
  coverTokens(required: number): void;
  /**
   * Book the call. `started` false means the request never left, so the slot is
   * released with zero spend.
   */
  settle(usage?: ReportedUsage, started?: boolean): void;
}

/** Reserve one model request. Throws before dispatch if the budget cannot cover it. */
export function reserveTaskModelCall(
  { taskId, ledger }: TaskBudgetScope,
  estimate: number,
): ModelCallReservation {
  if (!ledger.reserveCalls(taskId, 1)) throw new Error("Call budget exhausted.");
  try {
    if (!ledger.reserveTokens(taskId, estimate)) {
      throw new Error("Token budget exhausted. This request needs " + estimate + " tokens. Raise [budget] tokenCap and retry.");
    }
  } catch (error) {
    try { ledger.settleCalls(taskId, 1, 0); }
    catch (settleError) { reportBudgetFault("model call settlement", settleError); }
    throw error;
  }
  let reservedTokens = estimate;
  return {
    coverTokens(required: number) {
      const additional = required - reservedTokens;
      if (additional <= 0) return;
      if (!ledger.reserveTokens(taskId, additional)) {
        throw new Error("Token budget exhausted. This request needs " + required + " tokens, with " + reservedTokens +
          " already reserved. Raise [budget] tokenCap and retry.");
      }
      reservedTokens = required;
    },
    settle(usage?: { totalTokens?: number; cost?: { total?: number } }, started = true) {
      // PI supplies a zero before the provider has reported usage. Keep the estimate in that case.
      const reportedTokens = usage?.totalTokens;
      const hasUsableTokens = typeof reportedTokens === "number" && Number.isFinite(reportedTokens) && reportedTokens > 0;
      const tokens = hasUsableTokens ? reportedTokens : reservedTokens;
      if (started && !hasUsableTokens) {
        try { process.stderr.write("[anysearch] 任务预算：模型未报告 token 用量，按预留的 " + reservedTokens + " token 结算。\n"); }
        catch { /* stderr unavailable */ }
      }
      const cost = usage?.cost?.total ?? 0;
      try { ledger.settleCalls(taskId, 1, Number(started)); }
      catch (error) { reportBudgetFault("model call settlement", error); }
      try { ledger.settleTokens(taskId, reservedTokens, started ? tokens : 0); }
      catch (error) { reportBudgetFault("model token settlement", error); }
      try { if (started && cost > 0) ledger.settleUsd(taskId, 0, cost); }
      catch (error) { reportBudgetFault("model cost settlement", error); }
    },
  };
}
