// #769 — the session-registration decision tree, once, for both hosts.
//
// The two hosts used to write this tree twice (`wireChatMemory` for the CLI,
// `resolveAnsChatSession` for MCP); their five differences are the knobs this
// file pins. Both knob sets are exercised against a real SqliteSessionStore,
// because the decisions that matter are the store's: a session row must exist
// before an anchor writes to it (foreign_keys = ON), a [budget] row is created
// on the same registration, and a reservation left by a killed run is released.
//
// The runtime side — that `store && sessionId` really opens MemoryPipeline and
// injects the anchor — is proven at the end, through the same pair this
// function hands the host.
//
// Run: pnpm --filter @anysearch-cli/kernel run test

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { SqliteSessionStore, BudgetLedger, loadDomainFromString } from "@anysearch-cli/store";
import { registerChatSession, isValidSessionHandle } from "../src/chat-turn";
import { PiAgentRuntime } from "../src/pi-runtime";
import type { BudgetLedgerPort, SessionStorePort } from "../src/ports";

let passed = 0, failed = 0;
function check(cond: boolean, msg: string): void {
  if (cond) { passed++; } else { failed++; console.error("FAIL: " + msg); }
}

/** The CLI's knob set: UUID handle, the caller's domain, always sync [budget]. */
function cli(
  store: SessionStorePort | undefined,
  budget?: Parameters<typeof registerChatSession>[1]["budget"],
  ledger?: BudgetLedgerPort,
  requested?: string,
) {
  return registerChatSession(store, {
    domain: "default",
    mint: "uuid",
    syncBudget: true,
    ...(requested !== undefined ? { requested } : {}),
    ...(budget ? { budget } : {}),
    ...(ledger ? { ledger } : {}),
  });
}

/** MCP's knob set: store-minted id, row domain "mcp", validate + check seams. */
function mcp(
  store: SessionStorePort | undefined,
  budget?: Parameters<typeof registerChatSession>[1]["budget"],
  ledger?: BudgetLedgerPort,
  requested?: string,
) {
  return registerChatSession(store, {
    domain: "mcp",
    mint: "store",
    syncBudget: true,
    validateRequested: true,
    checkSeams: true,
    ...(requested !== undefined ? { requested } : {}),
    ...(budget ? { budget } : {}),
    ...(ledger ? { ledger } : {}),
  });
}

/** A pid this host can confirm is gone: a child that has already exited. */
async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
  const pid = child.pid;
  if (pid === undefined) throw new Error("could not start a child to obtain a dead pid");
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return pid;
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "ans-769-register-"));
  const dbPath = join(dir, "anysearch.db");

  // ---------- C1: the CLI registration connects a real store ----------
  {
    const writer = new SqliteSessionStore(dbPath);
    const writerLedger = writer.createBudgetLedger();
    try {
      const wiring = await cli(writer, { tokenCap: 1234, callCap: 7 }, writerLedger);
      check(Boolean(wiring.store) && typeof wiring.sessionId === "string" && wiring.sessionId.length > 0,
        "C1: registration returns store + a non-empty sessionId");
      // #178: the ledger rides with the successful registration, so the runtime
      // receives the engine's own instance instead of a dead port.
      check(wiring.ledger === writerLedger,
        "C1: successful registration hands the runtime the engine ledger instance");
      // #187: [budget] is registered at the same session-registration point.
      const budgetRow = new BudgetLedger((writer as any).db).getBalance(wiring.sessionId!);
      check(budgetRow?.tokenCap === 1234 && budgetRow?.callCap === 7,
        "C1: Active Domain [budget] creates the session ledger row");
      await writer.saveAnchor(wiring.sessionId!, "query", { query: "seed", timestamp: 1 });
      const anchors = await writer.getAnchors(wiring.sessionId!);
      check(
        anchors.some((a) => a.anchorType === "query" && (a.payload as { query?: string } | null)?.query === "seed"),
        "C1: the registered id accepts anchor writes (FK satisfied, row reads back)",
      );
      await writer.saveResults(wiring.sessionId!, [
        { url: "https://intra.example/wiki", title: "internal wiki", snippet: "the intranet wiki proxy runs on port 8080", source: "tavily" },
      ]);
      const handle = wiring.sessionId!;
      writer.close();

      // ---------- C2: a second process resumes the same row ----------
      const store = new SqliteSessionStore(dbPath);
      try {
        const fresh = await cli(store, undefined, undefined, handle);
        check(fresh.sessionId === handle, "C2: an explicit handle resumes the same session after a restart");
        // #187: the restart runs a domain without [budget]; the existing session
        // becomes unmetered (the released row keeps spend history internally).
        check(new BudgetLedger((store as any).db).getBalance(handle) === null,
          "C2: dropping [budget] makes the existing session unmetered");
        const hits = await store.searchMemory("internal wiki port", 5);
        check(hits.some((h) => (h.content ?? "").includes("port 8080")),
          "C2: memory written before the restart is recalled after re-registering");
      } finally {
        store.close();
      }
    } finally {
      try { writer.close(); } catch { /* already closed */ }
    }
  }

  // ---------- C3: a failed registration closes the gate, and says why ----------
  {
    const broken = {
      ensureSession: async () => { throw new Error("disk on fire"); },
    } as unknown as SessionStorePort;
    const brokenLedger = { reserveCalls: () => true } as unknown as BudgetLedgerPort;
    const wiring = await cli(broken, undefined, brokenLedger);
    check(wiring.store === undefined && wiring.sessionId === undefined && wiring.ledger === undefined,
      "C3: a failed ensureSession yields no wiring, including no ledger (the runtime gate stays closed)");
    check(wiring.fault?.kind === "register-failed" && /disk on fire/.test(wiring.fault.message),
      "C3: the fault carries the store's own message (the host words it, not this module)");
  }

  // ---------- C3b: #200 a failed budget setup keeps memory, drops the ledger ----------
  {
    const budgetBroken = {
      ensureSession: async () => {},
      initBudget: () => { throw new Error("budget row locked"); },
    } as unknown as SessionStorePort;
    const budgetLedger = { reserveCalls: () => true } as unknown as BudgetLedgerPort;
    const wiring = await cli(budgetBroken, { callCap: 1 }, budgetLedger);
    check(wiring.store === budgetBroken && typeof wiring.sessionId === "string",
      "C3b: a failed budget setup keeps the registration");
    check(wiring.ledger === undefined,
      "C3b: a failed budget setup omits the ledger (reserve cannot abort chat)");
    check(wiring.budgetFault?.kind === "init-failed" && /budget row locked/.test(wiring.budgetFault.message),
      "C3b: the budget fault travels to the host");
  }

  // ---------- C4: a cold launch mints and registers its own id ----------
  {
    let ensuredCalls = 0;
    const probeStore = { ensureSession: async () => { ensuredCalls += 1; } } as unknown as SessionStorePort;
    const wiring = await cli(probeStore);
    check(wiring.sessionId !== undefined && ensuredCalls === 1,
      "C4: a cold launch generates and registers a non-empty chat id");
  }

  // ---------- C4b: #297 S4 / #299 independent launches do not share a handle ----------
  {
    const quiet = { ensureSession: async () => {} } as unknown as SessionStorePort;
    const defaultOne = await cli(quiet);
    const defaultTwo = await cli(quiet);
    check(defaultOne.sessionId !== defaultTwo.sessionId,
      "C4b: independent launches get different chat handles");
    const explicit = await cli(quiet, undefined, undefined, defaultOne.sessionId);
    check(explicit.sessionId === defaultOne.sessionId,
      "C4b: an explicit handle still resumes the selected conversation");
  }

  // ---------- C5: #187 no [budget] means no row, not a zero-cap row ----------
  {
    const plainDir = mkdtempSync(join(tmpdir(), "ans-769-plain-"));
    const plainStore = new SqliteSessionStore(join(plainDir, "anysearch.db"));
    try {
      const plain = await cli(plainStore);
      check(plain.sessionId !== undefined, "C5: a no-budget registration still registers");
      check(new BudgetLedger((plainStore as any).db).getBalance(plain.sessionId!) === null,
        "C5: no [budget] section -> no budget row (unmetered)");
    } finally {
      plainStore.close();
      try { rmSync(plainDir, { recursive: true, force: true }); } catch { /* Windows WAL lock */ }
    }
  }

  // ---------- C6: #187 full TOML -> toBudgetCaps -> DB chain ----------
  {
    const chainDir = mkdtempSync(join(tmpdir(), "ans-769-chain-"));
    const chainStore = new SqliteSessionStore(join(chainDir, "anysearch.db"));
    const chainLedger = new BudgetLedger((chainStore as any).db);
    try {
      const zero = loadDomainFromString('name = "zero"\n[rag]\nadapter = "x"\n[budget]\ntokenCap = 0\ncallCap = 0\n');
      const zeroWiring = await cli(chainStore, zero.budget);
      check(zeroWiring.sessionId !== undefined, "C6: TOML 0 case registers the session");
      const zeroRow = chainLedger.getBalance(zeroWiring.sessionId!);
      check(zeroRow?.tokenCap === 0 && zeroRow?.callCap === 0, "C6: TOML explicit 0 reaches the ledger as 0");
      check(!chainLedger.reserveTokens(zeroWiring.sessionId!, 0), "C6: TOML 0 rejects even a zero token reserve");
      check(!chainLedger.reserveCalls(zeroWiring.sessionId!, 1), "C6: TOML 0 rejects calls");

      const partialDoc = loadDomainFromString('name = "partial"\n[rag]\nadapter = "x"\n[budget]\noutputReserveTokens = 4096\n');
      const partial = await cli(chainStore, partialDoc.budget);
      const partialRow = chainLedger.getBalance(partial.sessionId!);
      check(partialRow?.tokenCap === Number.MAX_SAFE_INTEGER && partialRow?.callCap === Number.MAX_SAFE_INTEGER,
        "C6: TOML omitted caps reach the ledger as unlimited, not 0");
      check(chainLedger.reserveTokens(partial.sessionId!, 1), "C6: an omitted token cap passes a real reserve");
    } finally {
      chainStore.close();
      try { rmSync(chainDir, { recursive: true, force: true }); } catch { /* Windows WAL lock */ }
    }
  }

  // ---------- C7: #275 registration releases a killed run's reservation ----------
  {
    const killDir = mkdtempSync(join(tmpdir(), "ans-769-kill-"));
    const killStore = new SqliteSessionStore(join(killDir, "anysearch.db"));
    try {
      const handle = "cli-sigkill-275";
      // budget_ledger and budget_reservations both have an FK to sessions, so
      // the killed run's own registration row has to exist first.
      await killStore.ensureSession(handle, "default");
      // The fixture's owner pid has to be one this host can really confirm dead:
      // a hardcoded pid can belong to a live process on another machine.
      const deadPid = await exitedPid();
      const killLedger = killStore.createBudgetLedger();
      const killed = new BudgetLedger((killStore as any).db, {
        owner: { pid: deadPid, host: hostname() },
        isOwnerAlive: (pid) => pid !== deadPid,
      });
      killed.initBudget(handle, { tokenCap: 20_000, timeLimitMs: 60_000 });
      check(killed.reserveTokens(handle, 12_304),
        "C7: fixture killed run holds 12304 before the CLI re-registers");
      check(killLedger.getBalance(handle)!.reservedTokens === 12_304,
        "C7: the leftover is really on the row before registration runs");
      const wiring = await cli(killStore, { tokenCap: 20_000 }, killLedger, handle);
      check(wiring.sessionId === handle, "C7: the re-registration still wires the session");
      check(killLedger.getBalance(handle)!.reservedTokens === 0,
        "C7: registration released the killed run's reservation");
      check(killLedger.reserveTokens(handle, 12_304),
        "C7: the session takes a full-size reserve again after the release");
    } finally {
      killStore.close();
      try { rmSync(killDir, { recursive: true, force: true }); } catch { /* Windows WAL lock */ }
    }
  }

  // ---------- M1: MCP mints exactly one "mcp" row ----------
  {
    const calls: string[] = [];
    const store = {
      createSession: async (domain: string) => {
        calls.push(domain);
        return { id: "mcp-mint-0001", domain, createdAt: new Date().toISOString() };
      },
      ensureSession: async () => {},
    } as unknown as SessionStorePort;
    const ledger = {} as BudgetLedgerPort;
    const wiring = await mcp(store, undefined, ledger);
    check(wiring.sessionId === "mcp-mint-0001", "M1: mint returns the created session id");
    check(wiring.store === store, "M1: mint returns the same store handle");
    // #178: the ledger rides with the registered session.
    check(wiring.ledger === ledger, "M1: mint path returns the engine ledger");
    check(calls.length === 1 && calls[0] === "mcp", "M1: createSession called once with domain mcp");
  }

  // ---------- M2: a supplied handle is ensured first, never minted ----------
  {
    const ensured: Array<[string, string]> = [];
    const store = {
      createSession: async () => {
        throw new Error("must not mint when a handle is supplied");
      },
      ensureSession: async (id: string, domain: string) => {
        ensured.push([id, domain]);
      },
    } as unknown as SessionStorePort;
    const ledger = {} as BudgetLedgerPort;
    const wiring = await mcp(store, undefined, ledger, "client-handle-01");
    check(wiring.sessionId === "client-handle-01", "M2: the handle is echoed back unchanged");
    check(wiring.ledger === ledger, "M2: the threaded-handle path returns the engine ledger");
    check(ensured.length === 1 && ensured[0][0] === "client-handle-01" && ensured[0][1] === "mcp",
      "M2: ensureSession(id, mcp) runs before reuse");
  }

  // ---------- M3: two handle-less calls share nothing ----------
  {
    let seq = 0;
    const store = {
      createSession: async (domain: string) => ({ id: "fresh-" + (++seq) + "-0000", domain }),
      ensureSession: async () => {},
    } as unknown as SessionStorePort;
    const first = await mcp(store);
    const second = await mcp(store);
    check(!!first.sessionId && !!second.sessionId && first.sessionId !== second.sessionId,
      "M3: two handle-less calls get distinct sessions");
  }

  // ---------- M4: malformed handles are refused before the store sees them ----------
  {
    let ensured = 0;
    const store = {
      createSession: async () => {
        throw new Error("must not mint on an invalid supplied handle");
      },
      ensureSession: async () => { ensured++; },
    } as unknown as SessionStorePort;
    const invalid: unknown[] = ["", "   ", "line\nbreak", "x".repeat(129)];
    for (const value of invalid) {
      // The wire allows a non-string; the adapter casts, so keep that shape here.
      const wiring = await mcp(store, undefined, undefined, value as string);
      check(wiring.store === undefined && wiring.sessionId === undefined && wiring.fault?.kind === "invalid-handle",
        "M4: invalid handle " + JSON.stringify(value) + " registers nothing and names the fault");
    }
    check(ensured === 0, "M4: invalid handles never reach ensureSession");
    check(isValidSessionHandle("a"), "M4: 1 visible ASCII char is accepted");
    check(isValidSessionHandle("0123456789abcdef"), "M4: 32-hex (CLI anchor shape) accepted");
    check(isValidSessionHandle("8f14e45f-ea0f-4f3a-9c1b-2c3d4e5f6a7b"), "M4: UUID shape accepted");
    check(!isValidSessionHandle("bad handle"), "M4: embedded space rejected");
    check(!isValidSessionHandle("x".repeat(129)), "M4: >128 chars rejected");
  }

  // ---------- M5a: a failed mint is not cached, the next call retries ----------
  {
    let attempts = 0;
    const store = {
      createSession: async (domain: string) => {
        attempts++;
        if (attempts === 1) throw new Error("lock unavailable");
        return { id: "retry-ok-0001", domain };
      },
      ensureSession: async () => {},
    } as unknown as SessionStorePort;
    const first = await mcp(store);
    check(first.sessionId === undefined && first.fault?.kind === "mint-failed",
      "M5a: a failed mint registers nothing and names the fault");
    const second = await mcp(store);
    check(second.sessionId === "retry-ok-0001", "M5a: the next call retries and succeeds");
    check(attempts === 2, "M5a: createSession retried (no poisoned cache)");
  }

  // ---------- M5b: a row that cannot be ensured leaves no ledger ----------
  {
    const store = {
      createSession: async () => { throw new Error("must not mint"); },
      ensureSession: async () => { throw new Error("FK target rejected"); },
    } as unknown as SessionStorePort;
    const wiring = await mcp(store, undefined, {} as BudgetLedgerPort, "unregistered-01");
    check(wiring.sessionId === undefined && wiring.fault?.kind === "register-failed",
      "M5b: a registration failure registers nothing and names the fault");
    // #178: no session row -> no ledger either; settlement must not target it.
    check(wiring.ledger === undefined, "M5b: a registration failure hands no ledger to the runtime");
  }

  // ---------- M5c: a store without the seam is refused loudly ----------
  {
    const wiring = await mcp({ createSession: async () => ({ id: "x-000000" }) } as unknown as SessionStorePort);
    check(wiring.sessionId === undefined && wiring.fault?.kind === "no-seams",
      "M5c: a store without ensureSession registers nothing and names the missing seam");
  }

  // ---------- M5d: #200 a failed budget setup omits the ledger, keeps the handle ----------
  {
    const store = {
      ensureSession: async () => {},
      createSession: async (domain: string) => ({ id: "budget-broken-01", domain }),
      initBudget: () => { throw new Error("budget row locked"); },
    } as unknown as SessionStorePort;
    const ledger = {} as BudgetLedgerPort;
    const byHandle = await mcp(store, { callCap: 1 }, ledger, "budget-broken-01");
    check(byHandle.sessionId === "budget-broken-01", "M5d: a budget failure keeps the supplied handle");
    check(byHandle.ledger === undefined && byHandle.budgetFault?.kind === "init-failed",
      "M5d: the supplied-handle path omits the ledger and names the fault");
    const minted = await mcp(store, { callCap: 1 }, ledger);
    check(!!minted.sessionId && minted.ledger === undefined,
      "M5d: the mint path omits the ledger on a budget failure");
  }

  // ---------- M6: real store — the pair this returns opens MemoryPipeline ----------
  {
    const m6Dir = mkdtempSync(join(tmpdir(), "ans-769-mcp-"));
    const store = new SqliteSessionStore(join(m6Dir, "anysearch.db"));
    try {
      const first = await mcp(store);
      check(!!first.sessionId, "M6: first call mints a handle");
      const handle = first.sessionId!;
      await store.saveAnchor(handle, "rolling_summary", { summary: "remember the checkpoint", sources: [] });

      const second = await mcp(store, undefined, undefined, handle);
      check(second.sessionId === handle, "M6: a threaded handle resumes the same session");
      const anchors = await store.getAnchors(handle);
      check(anchors.some((a) => a.anchorType === "rolling_summary"),
        "M6: the earlier anchor is readable under the threaded handle");

      const third = await mcp(store);
      check(!!third.sessionId && third.sessionId !== handle,
        "M6: a handle-less call starts a distinct single-shot session");

      // The acceptance that matters: the pair is exactly what opens the
      // runtime's `store && sessionId` gate.
      const runtime = new PiAgentRuntime({
        env: process.env,
        cwd: process.cwd(),
        retriever: { search: async () => ({}) } as never,
        domain: {
          sources: { enabled: [] },
          prompts: [],
          skills: { active: [] },
          hooks: { toolWhitelist: [] },
          rag: { adapter: "none" },
        } as never,
        model: { id: "test-model" } as never,
        streamFn: (() => ({ async *[Symbol.asyncIterator]() {} })) as never,
        ...second,
      });
      check((runtime as any).pipeline !== undefined,
        "M6: store + threaded handle constructs MemoryPipeline");
      const injected = await (runtime as any).pipeline.inject([{ role: "user", content: "hello" }]);
      check(JSON.stringify(injected).includes("remember the checkpoint"),
        "M6: the pipeline injects the anchor written under the threaded handle");
    } finally {
      store.close();
      try { rmSync(m6Dir, { recursive: true, force: true }); } catch { /* OS temp */ }
    }
  }

  // ---------- M7: #187 [budget] on both MCP registration paths ----------
  {
    const m7Dir = mkdtempSync(join(tmpdir(), "ans-769-mcp-budget-"));
    const store = new SqliteSessionStore(join(m7Dir, "anysearch.db"));
    const budget = { tokenCap: 4321, usdCap: 1.5, callCap: 3, outputReserveTokens: 4096 };
    const ledger = new BudgetLedger((store as any).db);
    try {
      const byHandle = await mcp(store, budget, undefined, "budget-handle-187");
      check(byHandle.sessionId === "budget-handle-187", "M7: a supplied handle still echoes back");
      const handleRow = ledger.getBalance("budget-handle-187");
      check(handleRow?.tokenCap === 4321 && handleRow?.callCap === 3 && handleRow?.usdCap === 1.5,
        "M7: the ensureSession path creates the budget row from the Active Domain");

      const minted = await mcp(store, budget);
      check(!!minted.sessionId, "M7: a handle-less call still mints");
      check(ledger.getBalance(minted.sessionId!)?.tokenCap === 4321,
        "M7: the createSession path creates the budget row from the Active Domain");

      const plain = await mcp(store, undefined, undefined, "no-budget-handle-187");
      check(plain.sessionId === "no-budget-handle-187", "M7: a no-budget registration still registers");
      check(ledger.getBalance("no-budget-handle-187") === null,
        "M7: no [budget] -> no row -> unmetered (pass), not a zero-cap row");

      // The same threaded handle under a domain that dropped [budget] must stop
      // enforcing the old caps (history stays internally for audit).
      const released = await mcp(store, undefined, undefined, "budget-handle-187");
      check(released.sessionId === "budget-handle-187", "M7: the released handle still resumes");
      check(ledger.getBalance("budget-handle-187") === null,
        "M7: dropping [budget] makes the existing MCP session unmetered");
    } finally {
      store.close();
      try { rmSync(m7Dir, { recursive: true, force: true }); } catch { /* OS temp */ }
    }
  }

  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows WAL lock */ }
  console.log("--- chat session registration tests: " + passed + " passed, " + failed + " failed ---");
  if (failed > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
