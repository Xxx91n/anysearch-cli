// #129 — the memory-wiring decision behind `ans chat`.
//
// Lives in its own module for two reasons that still hold: the wiring can be
// tested without loading `chat.ts` (which pulls the engine and process-level
// I/O), and the two stderr sentences below are shared with `chat.ts` so a fault
// is worded once (#769).
import {
  registerChatSession,
  type BudgetLedgerPort,
  type ChatSessionFault,
  type SessionBudgetFault,
  type SessionStorePort,
} from "@anysearch-cli/kernel";
import type { BudgetConfig } from "@anysearch-cli/store";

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

export interface ChatMemoryWiring {
  store?: SessionStorePort;
  sessionId?: string;
  // Design: the ledger travels only with a registered session row whose budget
  // setup succeeded — the runtime budgets on `store && sessionId && ledger`, so
  // neither a failed registration nor a failed budget setup may leave a ledger
  // that could settle against an absent row or abort `agent.prompt` (#178,
  // CodeRabbit #200).
  ledger?: BudgetLedgerPort;
}

/**
 * Decide what `ans chat` hands to PiAgentRuntime for memory.
 *
 * Design: default to a fresh chat handle (#297 S4 / #299) — the former
 * user-wide anchor silently carried another task’s full conversation into a
 * new launch. Explicit handles still resume it; readSessionId() keeps its
 * separate observation role.
 *
 * #769: the decision tree (mint, register, sync [budget], drop the ledger on a
 * fault) lives in the kernel beside the MCP copy. This function is the CLI's
 * adapter: a UUID handle, the domain the caller really ran, always syncing the
 * session row, and one stderr line per fault.
 *
 * Returns store + sessionId (and #178's ledger) only when registration and
 * budget setup succeeded; an empty object leaves the runtime's
 * `store && sessionId` gate closed, and the runtime then names the gap itself.
 */
export async function wireChatMemory(
  store: SessionStorePort,
  domain: string,
  budget?: BudgetConfig,
  ledger?: BudgetLedgerPort,
  requestedSessionId?: string,
): Promise<ChatMemoryWiring> {
  const registration = await registerChatSession(store, {
    domain,
    ...(requestedSessionId !== undefined ? { requested: requestedSessionId } : {}),
    mint: "uuid",
    syncBudget: true,
    ...(budget ? { budget } : {}),
    ...(ledger ? { ledger } : {}),
  });

  // Budget setup is fail-open: a broken ledger must not disable memory either.
  // No row (or unlimited caps) is the safe unmetered default rather than an
  // accidental rejection.
  if (registration.fault) warnCliSessionFault(registration.fault);
  if (registration.budgetFault) warnCliBudgetFault(registration.budgetFault);

  if (!registration.sessionId) return {};
  return {
    store: registration.store,
    sessionId: registration.sessionId,
    ...(registration.ledger ? { ledger: registration.ledger } : {}),
  };
}
