// #129 — how `ans chat` words a memory-wiring fault.
//
// Design: the sentences live outside `chat.ts` so `chat.ts` keeps only its
// printing, and so a fault is worded once for both the interactive run and
// `index.ts`'s non-chat callers (#769).
import type { ChatSessionFault, SessionBudgetFault } from "@anysearch-cli/kernel";

/** What this host says when a session row could not be registered. */
export function warnCliSessionFault(fault: ChatSessionFault): void {
  try {
    process.stderr.write(
      "[warn] session row registration failed for " + (fault.sessionId ?? "") + ": " +
      fault.message + " — continuing without memory anchors\n",
    );
  } catch { /* stderr unavailable */ }
}

/** What this host says when the [budget] row could not be applied. */
export function warnCliBudgetFault(fault: SessionBudgetFault & { sessionId: string }): void {
  try {
    process.stderr.write(
      fault.kind === "init-missing"
        ? "[warn] session store lacks initBudget — continuing unmetered\n"
        : "[warn] budget sync failed for " + fault.sessionId + ": " +
          fault.message + " — continuing unmetered\n"
    );
  } catch { /* stderr unavailable */ }
}
