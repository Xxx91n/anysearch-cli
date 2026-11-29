// #614 — the cost block is the part of the report that once lied: `costOf` was
// read before the run populated `usage`, so every arm came out "unknown" while
// the store had already priced the run, and the JSON dropped the real figure.
// These assertions pin what the report may claim about money.
//
// Run: pnpm --filter @anysearch-cli/kernel run test

import type { ConsolidationUsage } from "../src/consolidation";
import { MISSING_CONSOLIDATION_COST, MISSING_CONSOLIDATION_USAGE } from "../src/consolidation";
import { costNoteOf, costOf, paidUsage, promptTokensOf } from "../src/eval/fact-coverage/runner";

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) passed++;
  else { failed++; console.error("FAIL: " + msg); }
}

function usage(part: Partial<ConsolidationUsage>): ConsolidationUsage {
  return {
    calls: 2,
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 300,
    cacheWriteTokens: 100,
    totalTokens: 1600,
    costUsd: 0,
    costBasis: "unknown",
    missing: [],
    ...part,
  };
}

// --- prompt side ----------------------------------------------------------
assert(promptTokensOf(usage({})) === 1400, "prompt: input plus cache reads plus cache writes");

// --- a price the run already carries wins ---------------------------------
const priced = costOf(usage({ costBasis: "price-estimate", costUsd: 0.0123 }), undefined, undefined);
assert(priced.basis === "price-estimate", "price-estimate: the store's catalogue price is kept, not thrown away");
assert(priced.usd === 0.0123, "price-estimate: the dollar figure survives");

const reported = costOf(usage({ costBasis: "provider-reported", costUsd: 0.5 }), 1, 2);
assert(reported.basis === "provider-reported", "provider-reported: the provider's bill beats the operator rates");
assert(reported.usd === 0.5, "provider-reported: figure unchanged");

const mixed = costOf(usage({ costBasis: "mixed", costUsd: 0.2 }), undefined, undefined);
assert(mixed.basis === "mixed" && mixed.usd === 0.2, "mixed: kept as reported");

// --- operator rates price the whole prompt --------------------------------
const rated = costOf(usage({}), 1, 2);
assert(rated.basis === "operator-rate", "operator-rate: both rates given");
assert(rated.usd === (1400 * 1 + 200 * 2) / 1_000_000, "operator-rate: cache tokens are prompt tokens and are priced");

const partial = costOf(usage({}), 1, undefined);
assert(partial.basis === "operator-rate-partial", "operator-rate-partial: a missing rate is named, not treated as zero");
assert(partial.usd === (1400 * 1) / 1_000_000, "operator-rate-partial: only the half it was given");

// --- nothing to go on -----------------------------------------------------
const unknown = costOf(usage({}), undefined, undefined);
assert(unknown.basis === "unknown", "unknown: no price anywhere");
assert(unknown.usd === null, "unknown: null, never a fake 0");

const neverCalled = costOf(usage({ calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), undefined, undefined);
assert(neverCalled.basis === "not-called", "not-called: a run that never reached the model says so in the store's own words");

const neverCalledPriced = costOf(usage({ calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), 1, 2);
assert(neverCalledPriced.basis === "not-called", "not-called with rates: still unpriced, not a free run");
assert(neverCalledPriced.usd === null, "not-called with rates: null, never $0.0000");

// A call that came back without a usage block reports zero tokens for work that
// happened; a rate would turn that into "$0.0000, priced".
const noUsageBlock = costOf(
  usage({ calls: 2, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, missing: [MISSING_CONSOLIDATION_USAGE] }),
  1,
  2,
);
assert(noUsageBlock.basis === "unknown", "missing usage with rates: unpriced, not $0.0000");
assert(noUsageBlock.usd === null, "missing usage with rates: null");

// A catalogue estimate for a run with calls that reported nothing is not a bill:
// it understates, so the gap wins over the estimate.
const estimateWithGap = costOf(
  usage({ calls: 3, costBasis: "price-estimate", costUsd: 0.002, missing: [MISSING_CONSOLIDATION_USAGE] }),
  1,
  2,
);
assert(estimateWithGap.basis === "unknown", "price estimate plus a usage gap: not priced");
assert(estimateWithGap.usd === null, "price estimate plus a usage gap: null");
const estimateWhole = costOf(usage({ calls: 3, costBasis: "price-estimate", costUsd: 0.002 }), 1, 2);
assert(estimateWhole.basis === "price-estimate", "price estimate with every call reported: kept");

// Only some calls went unpriced but the store still billed the rest: that money is
// real, so the gap must not throw it away.
const partlyPriced = costOf(
  usage({ calls: 3, costBasis: "mixed", costUsd: 0.004, missing: [MISSING_CONSOLIDATION_USAGE] }),
  1,
  2,
);
assert(partlyPriced.basis === "mixed", "mixed with a usage gap: the store's own price wins");
assert(partlyPriced.usd === 0.004, "mixed with a usage gap: real money is kept");

// --- the published usage block agrees with its own price ------------------
const gap = usage({ missing: [MISSING_CONSOLIDATION_COST] });
const pricedUsage = paidUsage(gap, { usd: 0.02, basis: "price-estimate" });
assert(pricedUsage.costUsd === 0.02, "paid usage: the price is on the block");
assert(pricedUsage.costBasis === "price-estimate", "paid usage: the basis is the report's, not the store's");
assert(
  pricedUsage.missing.includes(MISSING_CONSOLIDATION_COST),
  "on a store-priced basis the label means the money is short, so the price does not delete it",
);
const wholeUsage = paidUsage(usage({}), { usd: 0.02, basis: "operator-rate" });
assert(!wholeUsage.missing.includes(MISSING_CONSOLIDATION_COST), "a whole price leaves no gap label");

// The store stamps its own "price unknown" on every call it cannot price. When the
// report prices every token itself, that label is stale, not a short bill.
const storeLabel = usage({ calls: 2, missing: [MISSING_CONSOLIDATION_COST] });
const ownRateCost = costOf(storeLabel, 0.3, 1.2);
const ownRate = paidUsage(storeLabel, ownRateCost);
assert(!ownRate.missing.includes(MISSING_CONSOLIDATION_COST), "operator-rate: the store's own gap label goes");
assert(
  costNoteOf(ownRateCost, ownRate.missing).includes("单价"),
  "operator-rate: the note the report gets is the rate, not a short bill",
);
const storePriced = paidUsage(
  usage({ calls: 2, costBasis: "price-estimate", costUsd: 0.02, missing: [MISSING_CONSOLIDATION_COST] }),
  costOf(usage({ calls: 2, costBasis: "price-estimate", costUsd: 0.02, missing: [MISSING_CONSOLIDATION_COST] }), 0.3, 1.2),
);
assert(storePriced.missing.includes(MISSING_CONSOLIDATION_COST), "price-estimate: the label stays, the money is short");

const unpricedUsage = paidUsage(gap, { usd: null, basis: "unknown" });
assert(unpricedUsage.costUsd === null, "unpriced usage: null, not the store's 0");
assert(unpricedUsage.missing.includes(MISSING_CONSOLIDATION_COST), "unpriced usage: the gap label stays when it is true");

const noUsage = paidUsage(
  usage({
    calls: 2,
    inputTokens: 0,
    outputTokens: 0,
    missing: [MISSING_CONSOLIDATION_USAGE, MISSING_CONSOLIDATION_COST],
  }),
  { usd: null, basis: "unknown" },
);
assert(noUsage.costUsd === null, "no usage block: no price on the block");
assert(noUsage.costBasis === "unknown", "no usage block: the basis says so");

// The basis is `costOf`'s own word, so a run that never called the model keeps
// "not-called" instead of being flattened into "unknown".
const neverCalledReport = paidUsage(usage({ calls: 0 }), costOf(usage({ calls: 0 }), 1, 2));
assert(neverCalledReport.costBasis === "not-called", "not-called survives the report's usage block");
assert(neverCalledReport.costUsd === null, "not-called keeps no price");
assert(noUsage.missing.includes(MISSING_CONSOLIDATION_USAGE), "no usage block: the usage gap stays");
assert(noUsage.missing.includes(MISSING_CONSOLIDATION_COST), "no usage block: the price-unknown label stays");

// --- 7. a rate figure lands on six decimals, the same one the delta reads ---
const longTail = costOf(usage({ calls: 1, inputTokens: 123457, outputTokens: 76543 }), 0.3, 1.2);
assert(
  longTail.usd === Math.round((longTail.usd as number) * 1e6) / 1e6,
  "operator rate: rounded where it is computed, not only in the delta",
);

// --- 8. mixed: the label names a gap the money does not cover ---
const mixedPriced = paidUsage(
  usage({ calls: 2, costBasis: "mixed", costUsd: 0.3, missing: [MISSING_CONSOLIDATION_COST] }),
  costOf(usage({ calls: 2, costBasis: "mixed", costUsd: 0.3, missing: [MISSING_CONSOLIDATION_COST] }), 1, 2),
);
assert(mixedPriced.costUsd === 0.3, "mixed: the reported bill is kept");
assert(mixedPriced.missing.includes(MISSING_CONSOLIDATION_COST), "mixed with a call that never priced: the label stays");
assert(
  costNoteOf({ usd: 0.3, basis: "mixed" }, [MISSING_CONSOLIDATION_COST]).includes("没报价"),
  "mixed note says a call never priced, not that anything was estimated",
);
assert(
  costNoteOf({ usd: 0.3, basis: "mixed" }, [MISSING_CONSOLIDATION_USAGE]).includes("没回用量"),
  "mixed note names the missing usage block",
);
assert(
  costNoteOf({ usd: 0.3, basis: "mixed" }, []).includes("混在一起"),
  "mixed with nothing missing: the mix is all there is to say",
);
assert(costNoteOf({ usd: 0.03, basis: "operator-rate" }, []).includes("单价"), "operator rate keeps its note");

// --- 9. a store price carries the same six decimals as the rate path ---
const storeFloat = costOf(
  usage({ costBasis: "provider-reported", costUsd: 0.024410099999999997 }),
  undefined,
  undefined,
);
assert(storeFloat.usd === 0.02441, "provider-reported: rounded at the same exit as the rate path");
const storeEstimate = costOf(usage({ costBasis: "price-estimate", costUsd: 0.0020000000000000005 }), undefined, undefined);
assert(storeEstimate.usd === 0.002, "price-estimate: rounded too");

// --- 10. an estimate that never covered one call is short, and the label survives ---
const shortEstimate = usage({ calls: 3, costBasis: "price-estimate", costUsd: 0.002, missing: [MISSING_CONSOLIDATION_COST] });
const shortEstimateCost = costOf(shortEstimate, 1, 2);
assert(shortEstimateCost.basis === "price-estimate", "estimate keeps its basis while the money is short");
const shortEstimatePaid = paidUsage(shortEstimate, shortEstimateCost);
assert(shortEstimatePaid.missing.includes(MISSING_CONSOLIDATION_COST), "the price-unknown label stays beside a short estimate");
assert(costNoteOf(shortEstimateCost, shortEstimate.missing).includes("没报价"), "the note says a call never priced");

console.log("fact-coverage-cost: " + passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
