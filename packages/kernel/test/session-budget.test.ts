// The session [budget] rule (#769 step 2a).
//
//   B1 a declared [budget] initializes the row with the domain's caps;
//   B2 no [budget] releases an existing row (a fresh session is a no-op);
//   B3 a store with no `initBudget` reports `init-missing` and drops the
//      ledger — a declared cap that cannot be established is not a usable
//      budget wiring;
//   B4 a throwing `initBudget` reports `init-failed` with the store's text;
//   B5 a throwing `clearBudgetCaps` reports `clear-failed`;
//   B6 a store with no `clearBudgetCaps` is ready (nothing to release), and a
//      successful call always returns `ready` with no fault.
//
// Run: pnpm --filter @anysearch-cli/kernel run test

import { syncSessionBudget } from "../src/session-budget";
import type { SessionStorePort } from "../src/ports";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) { failed++; console.error("FAIL: " + msg); return; }
  passed++;
}

const budget = { tokenCap: 1234, callCap: 7 } as never;

async function main() {
  // ---------- B1 / B2: the two normal paths ----------
  {
    const seen: Array<{ id: string; caps: unknown }> = [];
    const store = {
      initBudget: (id: string, caps: unknown) => { seen.push({ id, caps }); },
    } as unknown as SessionStorePort;
    const result = syncSessionBudget(store, "s1", budget);
    assert(result.ready === true && result.fault === undefined, "B1: a declared budget is ready");
    assert(seen.length === 1 && seen[0].id === "s1", "B1: the caps land on the session row");
    assert((seen[0].caps as { tokenCap?: number }).tokenCap === 1234, "B1: the caps are the domain's");
  }
  {
    const released: string[] = [];
    const store = { clearBudgetCaps: (id: string) => { released.push(id); } } as unknown as SessionStorePort;
    const result = syncSessionBudget(store, "s2");
    assert(result.ready === true && result.fault === undefined, "B2: no [budget] is ready");
    assert(released.length === 1 && released[0] === "s2", "B2: an existing row is released");
  }
  {
    // No seam at all: nothing to release, so the session is ready and unmetered.
    const store = {} as unknown as SessionStorePort;
    const result = syncSessionBudget(store, "s3");
    assert(result.ready === true && result.fault === undefined, "B6: a store with no clear seam is ready");
  }

  // ---------- B3: declared but no seam ----------
  {
    const result = syncSessionBudget({} as unknown as SessionStorePort, "s4", budget);
    assert(result.ready === false, "B3: a declared budget with no init seam is not ready");
    assert(result.fault?.kind === "init-missing", "B3: the fault names the missing seam");
    assert(result.fault?.message === "", "B3: nothing threw, so there is no message to quote");
  }

  // ---------- B4: init throws ----------
  {
    const store = {
      initBudget: () => { throw new Error("budget row locked"); },
    } as unknown as SessionStorePort;
    const result = syncSessionBudget(store, "s5", budget);
    assert(result.ready === false, "B4: a throwing init is not ready");
    assert(result.fault?.kind === "init-failed", "B4: the fault is an init failure");
    assert(result.fault?.message === "budget row locked", "B4: the store's own text is carried through");
  }

  // ---------- B5: clear throws ----------
  {
    const store = {
      clearBudgetCaps: () => { throw new Error("no such table"); },
    } as unknown as SessionStorePort;
    const result = syncSessionBudget(store, "s6");
    assert(result.ready === false, "B5: a throwing clear is not ready");
    assert(result.fault?.kind === "clear-failed", "B5: the fault is a clear failure");
    assert(result.fault?.message === "no such table", "B5: the store's own text is carried through");
  }

  // ---------- B6: success carries no fault ----------
  {
    const store = {
      initBudget: () => {},
      clearBudgetCaps: () => {},
    } as unknown as SessionStorePort;
    assert(syncSessionBudget(store, "s7", budget).fault === undefined, "B6: a successful init has no fault");
    assert(syncSessionBudget(store, "s7").fault === undefined, "B6: a successful clear has no fault");
  }

  console.log("--- session budget tests: " + passed + " passed, " + failed + " failed ---");
  if (failed > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
