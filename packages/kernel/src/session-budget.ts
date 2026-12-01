// The session's [budget] row: one rule, two hosts (#769 step 2a).
//
// `ans chat` and MCP `ans_chat` both register the Active Domain's optional
// [budget] at the same point they register the session row. The rule is the
// same on both sides and getting it wrong spends money, so it lives here once:
//
//   declared [budget]  -> initialize/refresh the row's caps
//   no [budget]        -> release an existing row to unlimited (spend kept)
//   any fault          -> report it; the caller drops the ledger (unmetered)
//
// Design: the message is NOT built here. The CLI writes one stderr line per
// run; a long-lived MCP server dedupes by corner. Both need the same facts and
// different words, so this returns a fault kind plus the store's own text.
import { toBudgetCaps, type BudgetConfig } from "@anysearch-cli/store";
import type { SessionPort } from "./ports";

export type SessionBudgetFaultKind = "init-missing" | "init-failed" | "clear-failed";

export interface SessionBudgetFault {
  kind: SessionBudgetFaultKind;
  /** The store's own error text. Empty for `init-missing` (nothing threw). */
  message: string;
}

export interface SessionBudgetResult {
  /**
   * False means: do not hand the ledger on. A budget that could not be
   * established must not be able to settle against an absent row or abort
   * `agent.prompt` (CodeRabbit #200). Memory itself stays wired.
   */
  ready: boolean;
  fault?: SessionBudgetFault;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Apply the Active Domain's [budget] to this session row.
 *
 * Design: fail-open, always. A broken ledger must not turn a usable chat
 * session into a failed one: no row (or unlimited caps) is the safe unmetered
 * state, and the caller says so once. `store.initBudget` also sweeps a
 * reservation left by a killed run (#275), which is why registration — not any
 * later read — is the point that calls it.
 */
export function syncSessionBudget(
  store: Pick<SessionPort, "initBudget" | "clearBudgetCaps">,
  sessionId: string,
  budget?: BudgetConfig,
): SessionBudgetResult {
  if (budget) {
    const init = store.initBudget;
    if (!init) return { ready: false, fault: { kind: "init-missing", message: "" } };
    try {
      init.call(store, sessionId, toBudgetCaps(budget));
      return { ready: true };
    } catch (e) {
      return { ready: false, fault: { kind: "init-failed", message: errText(e) } };
    }
  }
  // No [budget]: release a pre-existing row (a fresh session has no row, so
  // this is a no-op). Stores without the seam simply have nothing to release.
  const clear = store.clearBudgetCaps;
  if (!clear) return { ready: true };
  try {
    clear.call(store, sessionId);
    return { ready: true };
  } catch (e) {
    return { ready: false, fault: { kind: "clear-failed", message: errText(e) } };
  }
}
