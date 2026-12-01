// The session's [budget] row: one rule, two hosts (#769 step 2a).
//
// Declared [budget] initializes/refreshes the row's caps; no [budget] releases
// an existing row to unlimited (spend kept); any fault is reported and the
// caller drops the session ledger. That does not make the run unmetered when a
// task budget scope is already established — the task row still bills it.
// Design: the words are NOT built here —
// the CLI writes one stderr line per run, a resident MCP server dedupes by
// corner, and the two need the same facts in different sentences.
//
// Design: this syncs the caps of the domain object handed over at registration,
// so a mid-run domain switch does not re-initialize a conversation already
// running. A TOML edit made later is picked up by the runtime's run-boundary
// refresh (`PiAgentRuntime`, #188), not here.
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
   * Present when the row could not be applied, and the caller must therefore
   * not hand the ledger on: a budget that could not be established must not
   * settle against an absent row or abort `agent.prompt`. Memory itself stays
   * wired.
   */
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
 * reservation left by a killed run, which is why registration — not any later
 * read — is the point that calls it.
 */
export function syncSessionBudget(
  store: Pick<SessionPort, "initBudget" | "clearBudgetCaps">,
  sessionId: string,
  budget?: BudgetConfig,
): SessionBudgetResult {
  if (budget) {
    const init = store.initBudget;
    if (!init) return { fault: { kind: "init-missing", message: "" } };
    try {
      init.call(store, sessionId, toBudgetCaps(budget));
      return {};
    } catch (e) {
      return { fault: { kind: "init-failed", message: errText(e) } };
    }
  }
  // No [budget]: release a pre-existing row (a fresh session has no row, so
  // this is a no-op). Stores without the seam simply have nothing to release.
  const clear = store.clearBudgetCaps;
  if (!clear) return {};
  try {
    clear.call(store, sessionId);
    return {};
  } catch (e) {
    return { fault: { kind: "clear-failed", message: errText(e) } };
  }
}
