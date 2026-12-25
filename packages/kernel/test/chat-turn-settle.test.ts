// One chat turn's accounting (#769 step 1): drain first, then read.
//
// What this pins:
//   S1 the drain runs before every read — a summary rebuild is background work
//      the drain waits for, so reading earlier describes an attempt that had
//      not run;
//   S2 a failed drain throws by default (the CLI rule: the answer must not be
//      printed as if the turn had been recorded) and reads nothing;
//   S3 `ignore` (the MCP rule) keeps the answer and still reads;
//   S4 each budget report reads its own row: the task row by task id, the
//      session row by the conversation handle;
//   S5 a missing row, a missing read seam, or a missing handle is `null`, not a
//      zero-filled balance.
//
// Run: pnpm --filter @anysearch-cli/kernel run test

import { settleChatTurn, type ChatTurnRuntimeView } from "../src/chat-turn";
import type { SummaryUsage } from "../src/usage";
import type { SummaryRebuildReport } from "../src/runtime";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) { failed++; console.error("FAIL: " + msg); return; }
  passed++;
}

function usage(calls: number): SummaryUsage {
  return {
    calls,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    totalTokens: 0, costUsd: 0, costSource: "unknown", missing: [],
  } as unknown as SummaryUsage;
}

const rebuild: SummaryRebuildReport = {
  anchorId: 7, outcome: "rebuilt", reasons: [], newAnchorId: 9, cleared: false,
};

function balance(id: string, spentTokens = 0) {
  return {
    sessionId: id,
    tokenCap: 100, usdCap: 0, timeLimitMs: 0,
    reservedTokens: 0, spentTokens, reservedUsd: 0, spentUsd: 0,
    reservedCalls: 0, billableCalls: 0, callCap: 10,
    remainingTokens: 100 - spentTokens, remainingUsd: 0, remainingTimeMs: 0, remainingCalls: 10,
  };
}

async function main() {
  // ---------- S1: the drain runs before every read ----------
  {
    const order: string[] = [];
    const runtime: ChatTurnRuntimeView = {
      async flushMemory() { order.push("drain"); },
      getMemoryUsage() { order.push("memory"); return usage(2); },
      getSummaryRebuilds() { order.push("rebuilds"); return [rebuild]; },
    };
    const taskLedger = {
      getBalance(id: string) { order.push("task:" + id); return balance(id, 5); },
    };
    const sessionLedger = {
      getBalance(id: string) { order.push("session:" + id); return balance(id, 1); },
    };
    const settled = await settleChatTurn(runtime, {
      taskBudget: { taskId: "task-1", ledger: taskLedger } as never,
      sessionId: "conv-1",
      sessionLedger: sessionLedger as never,
    });
    assert(order[0] === "drain", "S1: the drain is the first thing settlement does");
    assert(order.slice(1).sort().join(",") === "memory,rebuilds,session:conv-1,task:task-1",
      "S1: every read happens after the drain — got " + order.join(" > "));
    assert(settled.memoryUsage?.calls === 2, "S1: the memory usage is returned");
    assert(settled.summaryRebuilds.length === 1 && settled.summaryRebuilds[0].anchorId === 7,
      "S1: the rebuild report is returned");
  }

  // ---------- S2: a failed drain throws and reads nothing ----------
  {
    let reads = 0;
    const runtime: ChatTurnRuntimeView = {
      async flushMemory() { throw new Error("anchor write failed"); },
      getMemoryUsage() { reads++; return usage(1); },
      getSummaryRebuilds() { reads++; return []; },
    };
    let thrown: unknown;
    try {
      await settleChatTurn(runtime, { sessionId: "conv-2", sessionLedger: { getBalance: () => { reads++; return balance("conv-2"); } } as never });
    } catch (e) {
      thrown = e;
    }
    assert(thrown instanceof Error && thrown.message === "anchor write failed",
      "S2: the drain failure is rethrown unchanged");
    assert(reads === 0, "S2: nothing is read after a failed drain");
  }

  // ---------- S3: `ignore` keeps going ----------
  {
    const order: string[] = [];
    const runtime: ChatTurnRuntimeView = {
      async flushMemory() { order.push("drain"); throw new Error("drain fault"); },
      getMemoryUsage() { order.push("memory"); return usage(3); },
      getSummaryRebuilds() { order.push("rebuilds"); return [rebuild]; },
    };
    const settled = await settleChatTurn(runtime, {}, { drainFailure: "ignore" });
    assert(order.join(",") === "drain,memory,rebuilds", "S3: ignore drains, then reads");
    assert(settled.memoryUsage?.calls === 3, "S3: the usage that did land is still reported");
    assert(settled.summaryRebuilds.length === 1, "S3: the rebuild report survives a drain fault");
  }

  // ---------- S4 / S5: each report reads its own row ----------
  {
    const seen: string[] = [];
    const settled = await settleChatTurn({
      async flushMemory() {},
      getMemoryUsage() { return null; },
      getSummaryRebuilds() { return []; },
    }, {
      taskBudget: {
        taskId: "task-9",
        ledger: { getBalance(id: string) { seen.push("task:" + id); return balance(id, 42); } },
      } as never,
      sessionId: "conv-9",
      sessionLedger: { getBalance(id: string) { seen.push("session:" + id); return balance(id, 7); } } as never,
    });
    assert(seen.includes("task:task-9"), "S4: the task report reads the task row");
    assert(seen.includes("session:conv-9"), "S4: the session report reads the conversation row");
    assert(settled.taskBudget?.taskId === "task-9" && settled.taskBudget.balance.spentTokens === 42,
      "S4: the task balance is returned with its task id");
    assert(settled.sessionBudget?.spentTokens === 7, "S4: the session balance is returned");
  }

  // ---------- S5: absence stays absence ----------
  {
    const runtime: ChatTurnRuntimeView = {
      async flushMemory() {},
      getMemoryUsage() { return null; },
      getSummaryRebuilds() { return []; },
    };

    // No task scope at all.
    {
      const settled = await settleChatTurn(runtime, { sessionId: "conv-a", sessionLedger: { getBalance: () => balance("conv-a") } as never });
      assert(settled.taskBudget === null, "S5: no task scope -> no task report");
    }

    // A task ledger without the read seam: the kernel port has no getBalance.
    {
      const settled = await settleChatTurn(runtime, {
        taskBudget: { taskId: "task-b", ledger: {} } as never,
        sessionId: "conv-b",
        sessionLedger: { getBalance: () => balance("conv-b") } as never,
      });
      assert(settled.taskBudget === null, "S5: a ledger with no read seam reports null, not a fake zero");
    }

    // A task row that does not exist.
    {
      const settled = await settleChatTurn(runtime, {
        taskBudget: { taskId: "task-c", ledger: { getBalance: () => null } } as never,
      });
      assert(settled.taskBudget === null, "S5: a missing task row reports null");
    }

    // No handle: the session row is not even read.
    {
      let read = false;
      const settled = await settleChatTurn(runtime, {
        sessionLedger: { getBalance: () => { read = true; return balance("x"); } } as never,
      });
      assert(settled.sessionBudget === null && read === false,
        "S5: no conversation handle -> the session row is never read");
    }

    // A handle but no ledger.
    {
      const settled = await settleChatTurn(runtime, { sessionId: "conv-d" });
      assert(settled.sessionBudget === null, "S5: no session ledger -> no session report");
    }

    // A row that does not exist (unmetered conversation).
    {
      const settled = await settleChatTurn(runtime, {
        sessionId: "conv-e",
        sessionLedger: { getBalance: () => null } as never,
      });
      assert(settled.sessionBudget === null, "S5: an unmetered conversation reports null, not zero");
    }
  }

  // ---------- S6: the research ledger is read after the drain; absent is null ----------
  {
    const order: string[] = [];
    const ledger = {
      quota: { searches: 12, pages: 10 },
      searches: 1,
      queries: 1,
      pagesRead: 0,
      pageCap: null,
      hosts: 1,
      failed: 0,
    };
    const runtime: ChatTurnRuntimeView = {
      async flushMemory() { order.push("drain"); },
      getMemoryUsage() { order.push("memory"); return null; },
      getSummaryRebuilds() { order.push("rebuilds"); return []; },
      getResearchLedger() { order.push("ledger"); return ledger; },
    };
    const settled = await settleChatTurn(runtime, {}, { drainFailure: "ignore" });
    assert(order[0] === "drain" && order.indexOf("ledger") > order.indexOf("drain"),
      "S6: the research ledger is read after the drain");
    assert(settled.researchLedger === ledger, "S6: the research ledger is returned");
    const unarmed = await settleChatTurn({
      async flushMemory() {},
      getMemoryUsage() { return null; },
      getSummaryRebuilds() { return []; },
    });
    assert(unarmed.researchLedger === null, "S6: no ledger reader -> null, not a fake zero ledger");
  }

  console.log("--- chat-turn settle tests: " + passed + " passed, " + failed + " failed ---");
  if (failed > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
