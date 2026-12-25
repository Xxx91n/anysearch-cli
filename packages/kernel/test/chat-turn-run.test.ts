// One chat turn end to end (#769 step 3): the paths through runChatTurn.
//
//   R1 a run that reaches its end reports the answer and the accounting;
//   R2 a caller that cancels mid-stream ends as interrupted, and the reserve it
//      took is closed rather than left held (a cancelled turn must not lock quota);
//   R3 a run that finishes without any answer text is still answered — the host
//      decides what an empty answer prints as;
//   R4 a provider that throws is a failed turn carrying the runtime's message;
//   R5 a scripted run whose last message is a tool call returns no answer, so
//      streamed narration never prints as one;
//   R6 a turn whose caller demanded a resume is refused when registration fails;
//   R7 the same failure with no such demand runs single-shot instead;
//   R8 a fork whose registration fails hands the fault to the host and stops
//      (the caller chose fork, so a silent single-shot would lose the record);
//   R9 a fork whose budget sync fails still answers, and says so once;
//   R10 a caller that was already gone runs nothing at all;
//   R11 another attempt holding the conversation is a busy turn, carrying the
//       lease facts the host words;
//   R12 a declared [budget] with no task object to hold it stops the run;
//   R13 a handed-over task object is a billing promise: a scripted run that
//       established no scope stops, even when the object carries no taskId.
//
// The stream is a faux provider in pi-ai's own event union, so these assertions
// are about the wiring this module owns, not about a model.
//
// Run: pnpm --filter @anysearch-cli/kernel run test

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runChatTurn, ChatTurnForkError, type ChatSessionFault, type ChatTurnResult, type ChatTurnTask } from "../src/chat-turn";
import { runChatAttempt, type ChatCollisionChoice } from "../src/chat-attempt";
import { piSessionKey } from "../src/pi-session-record";
import type { SessionBudgetFault } from "../src/session-budget";
import { makeHostEnv } from "../src/host-env";
import type { TaskBudgetWiring } from "../src/task-budget";
import type { CompositionResult } from "../src/composition";
import type { DomainConfigPort, RetrieverPort, Query, BudgetLedgerPort } from "../src/ports";
import type { LlmSession } from "../src/llm-port";
import type { FusedEnvelope } from "@anysearch-cli/retriever";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) { failed++; console.error("FAIL: " + msg); return; }
  passed++;
}

const domain: DomainConfigPort = {
  sources: { enabled: ["tavily"] },
  prompts: [{ name: "system", content: "You are a research assistant." }],
  skills: { active: ["search"] },
  hooks: { toolWhitelist: ["search"] },
  rag: { adapter: "none" },
};

/** A retriever that never really searches; the runs below never ask it to. */
const retriever: RetrieverPort = {
  async search(q: Query): Promise<FusedEnvelope> {
    return { query: q.query, mode: q.mode || "fast", results: [], answers: [] } as never;
  },
};

/** A ledger that records what was reserved and what was settled back. */
class RecordingLedger implements BudgetLedgerPort {
  tokenSettles: Array<{ reserved: number; actual: number }> = [];
  callSettles: Array<{ reserved: number; actual: number }> = [];
  reserveCalls(): boolean { return true; }
  settleCalls(_s: string, reserved: number, actual: number): void { this.callSettles.push({ reserved, actual }); }
  reserveTokens(): boolean { return true; }
  settleTokens(_s: string, reserved: number, actual: number): void { this.tokenSettles.push({ reserved, actual }); }
  reserveUsd(): boolean { return true; }
  settleUsd(): void { /* cost is not this test's question */ }
}

function assistantMessage(text: string, stopReason = "stop") {
  return {
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    api: "test", provider: "test", model: "test-model",
    usage: {
      input: 120, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 150,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.003 },
    },
    stopReason, timestamp: 1,
  };
}

/**
 * One faux provider stream. pi-agent-core consumes the provider's own event
 * union (`start` / `text_delta` / `done`), not the agent events it derives from
 * them: an agent-shaped stream is read as empty, and the run still reports the
 * final message's usage.
 */
function answerStream(text: string, stopReason: "stop" | "toolUse" = "stop") {
  const message = assistantMessage(text, stopReason);
  return (_model: unknown, _context: unknown, _options?: unknown) => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: message };
      if (text) yield { type: "text_delta", contentIndex: 0, delta: text, partial: message };
      yield { type: "done", reason: stopReason, message };
    },
    result: async () => message,
  });
}

interface FauxMessage {
  role: "assistant";
  content: unknown[];
  api: string;
  provider: string;
  model: string;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } };
  stopReason: string;
  timestamp: number;
}

function fauxAssistant(content: unknown[], stopReason: string): FauxMessage {
  return {
    role: "assistant",
    content,
    api: "test",
    provider: "test",
    model: "test-model",
    usage: {
      input: 120, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 150,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.003 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function streamOfMessage(message: FauxMessage) {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: { ...message, content: [] } };
      for (const block of message.content) {
        if (block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block) {
          yield { type: "text_delta", contentIndex: 0, delta: String(block.text), partial: message };
        }
      }
      yield { type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message };
    },
    result: async () => message,
  };
}

function searchCallStream(query: string) {
  return () => streamOfMessage(fauxAssistant(
    [{ type: "toolCall", id: "ledger-s1", name: "search", arguments: { query } }],
    "toolUse",
  ));
}

/** A stream that starts and then never settles — the shape cancellation is for. */
function neverResolvingStream(onCall: (signal?: AbortSignal) => void) {
  return (_model: unknown, _context: unknown, options?: { signal?: AbortSignal }) => {
    onCall(options?.signal);
    return new Promise(() => { /* never settles on purpose */ });
  };
}

/** A stream that throws the moment the provider is asked. */
function throwingStream() {
  return () => { throw new Error("provider refused the request"); };
}

/** Only `model` and `streamFn` are read by the runtime; the registry fields are not. */
function llmWith(streamFn: unknown): LlmSession {
  return {
    model: { id: "test-model", provider: "test" },
    streamFn,
    models: undefined,
    providerName: "test",
    modelName: "test-model",
  } as unknown as LlmSession;
}

/** A store that only answers the registration seam; nothing is written. */
function noopStore(): CompositionResult["store"] {
  return {
    ensureSession: async () => {},
    createSession: async (domain: string) => ({ id: "s-769", domain, createdAt: "" }),
    getAnchors: () => [],
    append: async () => {},
    searchFts5: () => [],
    searchMemory: async () => [],
    saveResults: async () => {},
    saveAnchor: async () => {},
  } as unknown as CompositionResult["store"];
}

function engineWith(store: CompositionResult["store"]): CompositionResult {
  return {
    retriever,
    store,
    observation: {},
    providerBuildErrors: {},
    domainsDirs: [],
  } as unknown as CompositionResult;
}

const host = makeHostEnv({ env: { ...process.env }, cwd: process.cwd() });

/**
 * A PI record for `sessionId`, plus a lease another attempt is holding right
 * now. The next turn on that handle is refused the lease, which is the fork
 * path; `finish()` releases the holder.
 */
async function heldLease(dir: string, sessionId: string): Promise<{ finish: () => Promise<void> }> {
  const key = piSessionKey(sessionId);
  writeFileSync(
    join(dir, "2026-01-01_" + key + ".jsonl"),
    JSON.stringify({ type: "session", version: 3, id: key, cwd: "/project", timestamp: "2026-01-01T00:00:00Z" }) + "\n",
  );
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const holder = runChatAttempt({ sessionId, piSessionDir: dir, projectRoot: null }, async () => {
    entered.resolve();
    await held.promise;
    return { completed: true };
  });
  await entered.promise;
  return {
    finish: async () => { held.resolve(); await holder; },
  };
}

async function turn(opts: {
  streamFn: unknown;
  scripted?: boolean;
  signal?: AbortSignal;
  ledger?: RecordingLedger;
  store?: CompositionResult["store"];
  sessionId?: string;
  mustResume?: boolean;
  failOpenSession?: boolean;
  domain?: DomainConfigPort;
  host?: ReturnType<typeof makeHostEnv>;
  onBusy?: (sessionId: string) => Promise<ChatCollisionChoice>;
  onFault?: (fault: ChatSessionFault) => void;
  onBudgetFault?: (fault: SessionBudgetFault & { sessionId: string }) => void;
  task?: ChatTurnTask;
}): Promise<ChatTurnResult> {
  return runChatTurn({
    host: opts.host ?? host,
    request: {
      query: "hello",
      attemptProject: null,
      ...(opts.scripted ? { scripted: true } : {}),
      ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      ...(opts.mustResume ? { mustResume: true } : {}),
      ...(opts.failOpenSession ? { failOpenSession: true } : {}),
      drainFailure: "ignore",
    },
    engine: {
      engine: engineWith(opts.store ?? noopStore()),
      domain: opts.domain ?? domain,
      sessionDomain: "default",
      durableStore: true,
    },
    llm: llmWith(opts.streamFn),
    task: opts.task ?? (opts.ledger
      ? {
          taskId: "task-769",
          prewired: {
            declared: false,
            taskBudget: { taskId: "task-769", ledger: opts.ledger },
          } as unknown as TaskBudgetWiring,
        }
      : undefined),
    session: {
      syncBudget: true,
      ...(opts.onFault ? { onFault: opts.onFault } : {}),
      ...(opts.onBudgetFault ? { onBudgetFault: opts.onBudgetFault } : {}),
    },
  }, {
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.onBusy ? { onBusy: opts.onBusy } : {}),
  });
}

async function waitFor(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function main() {
  // ---------- R1: a normal run ----------
  {
    const result = await turn({ streamFn: answerStream("Hello there"), scripted: true });
    assert(result.outcome === "answered", "R1: a run that reached its end is answered (got " + result.outcome + ")");
    assert((result.answer ?? "").includes("Hello there"), "R1: the model's answer is returned");
    assert(result.usage.run?.totalTokens === 150, "R1: the run's usage is reported");
    assert(result.aborted === false, "R1: an undisturbed run is not aborted");
    assert(result.error === undefined, "R1: no error is attached");
  }

  // ---------- R2: cancelled mid-stream, reservation released ----------
  {
    const ledger = new RecordingLedger();
    const caller = new AbortController();
    let streamCalls = 0;
    let streamSignal: AbortSignal | undefined;
    const run = turn({
      streamFn: neverResolvingStream((signal) => { streamCalls++; streamSignal = signal; }),
      signal: caller.signal,
      ledger,
    });
    await waitFor(() => streamCalls === 1, "the stub stream to start");
    caller.abort("client cancelled");
    const result = await run;

    assert(result.outcome === "interrupted", "R2: a cancelled run is interrupted (got " + result.outcome + ")");
    assert(result.aborted === true, "R2: the result says the caller's signal was aborted");
    assert(streamSignal?.aborted === true, "R2: the stalled stream's own signal was aborted");
    // The runtime's own rule (pi-runtime's finalizeBudget): an aborted run may
    // never receive its final usage chunk, so missing usage is not a zero — the
    // reservation closes at its own amount. What matters here is that it closes
    // exactly once and nothing stays held.
    const settle = ledger.tokenSettles[0];
    assert(ledger.tokenSettles.length === 1, "R2: the reservation is settled exactly once");
    assert(!!settle && settle.reserved > 0 && settle.actual === settle.reserved,
      "R2: cancellation closes the reservation at the conservative estimate — nothing stays reserved");
  }

  // ---------- R3: finished, but no answer text ----------
  {
    const result = await turn({ streamFn: answerStream(""), scripted: true });
    assert(result.outcome === "answered", "R3: a run with no text still reached its end");
    assert(result.answer === "", "R3: an empty answer is not invented");
  }

  // ---------- R4: the provider throws ----------
  {
    const result = await turn({ streamFn: throwingStream() });
    assert(result.outcome === "failed", "R4: a throwing provider is a failed turn (got " + result.outcome + ")");
    assert(result.error?.kind === "run", "R4: the error is classified as a run failure");
    assert(/provider refused the request/.test(result.error?.detail ?? ""),
      "R4: the runtime's own message travels through (got " + JSON.stringify(result.error?.detail) + ")");
  }

  // ---------- R5: scripted, streamed text but no final answer ----------
  {
    // A run whose last message is a tool call has no answer to hand back. The
    // streamed narration must not become one: that would let `ans chat -p`
    // print half a turn and exit 0.
    const result = await turn({ streamFn: answerStream("I will look that up.", "toolUse"), scripted: true });
    assert(result.outcome === "answered", "R5: the run still reached its end");
    assert(result.answer === "", "R5: scripted mode returns no answer rather than the narration");
  }

  // ---------- R6: a promised resume that cannot register is refused ----------
  {
    let ensured = 0;
    const failing = {
      ensureSession: async () => { ensured++; throw new Error("disk on fire"); },
    } as unknown as CompositionResult["store"];
    const result = await turn({
      streamFn: answerStream("should not run"),
      store: failing,
      sessionId: "client-handle-01",
      mustResume: true,
    });
    assert(result.outcome === "session-unavailable",
      "R6: an unresumable handle is refused (got " + result.outcome + ")");
    assert(result.sessionUnavailable === "resume", "R6: the refusal names the resume rule");
    assert(ensured === 1, "R6: registration was attempted exactly once");
  }

  // ---------- R7: an unusable handle the host can live without still answers ----------
  {
    let ensured = 0;
    const failing = {
      ensureSession: async () => { ensured++; throw new Error("disk on fire"); },
    } as unknown as CompositionResult["store"];
    const result = await turn({
      streamFn: answerStream("answered without memory"),
      store: failing,
      sessionId: "mistyped-handle",
      failOpenSession: true,
    });
    assert(result.outcome === "answered", "R7: a malformed handle runs single-shot instead of failing");
    assert(result.answer.includes("answered without memory"), "R7: the answer is the run's own");
    assert(ensured === 0, "R7: no session row is created for a handle the caller mistyped");
  }

  // ---------- R8: a fork whose registration fails hands the fault to the host ----------
  {
    const dir = mkdtempSync(join(tmpdir(), "ans-769-fork-"));
    const busy = await heldLease(dir, "held-handle");
    try {
      const faults: ChatSessionFault[] = [];
      const budgetFaults: Array<SessionBudgetFault & { sessionId: string }> = [];
      let ensured = 0;
      const store = {
        ...(noopStore() as unknown as Record<string, unknown>),
        ensureSession: async () => { ensured++; if (ensured === 2) throw new Error("disk on fire"); },
      } as unknown as CompositionResult["store"];
      const forkHost = makeHostEnv({ env: { ...process.env, ANS_PI_SESSION_DIR: dir }, cwd: process.cwd() });
      let forkError: unknown;
      try {
        await turn({
          streamFn: answerStream("should not run"),
          store,
          sessionId: "held-handle",
          host: forkHost,
          onBusy: async () => ({ fork: "forked-handle" }),
          onFault: (fault) => faults.push(fault),
          onBudgetFault: (fault) => budgetFaults.push(fault),
        });
      } catch (e) {
        forkError = e;
      }
      assert(forkError instanceof ChatTurnForkError,
        "R8: a forked handle that cannot register stops the turn (got " + String(forkError) + ")");
      assert(ensured === 2, "R8: the source row and the forked row are each registered once (got " + ensured + ")");
      assert(faults.length === 1 && faults[0].kind === "register-failed",
        "R8: the fork's registration fault reaches the host (got " + JSON.stringify(faults) + ")");
      // Registration bailed before the [budget] step, so inventing a budget
      // fault here would leave the host warning about work nobody attempted.
      assert(budgetFaults.length === 0,
        "R8: no budget fault is invented for a registration that never applied one");
    } finally {
      await busy.finish();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---------- R9: a fork whose budget sync fails still answers ----------
  {
    const dir = mkdtempSync(join(tmpdir(), "ans-769-fork-budget-"));
    const busy = await heldLease(dir, "held-handle");
    try {
      const budgetFaults: Array<SessionBudgetFault & { sessionId: string }> = [];
      let inits = 0;
      const store = {
        ...(noopStore() as unknown as Record<string, unknown>),
        initBudget: () => { inits++; if (inits === 2) throw new Error("budget row on fire"); },
      } as unknown as CompositionResult["store"];
      const forkHost = makeHostEnv({ env: { ...process.env, ANS_PI_SESSION_DIR: dir }, cwd: process.cwd() });
      const result = await turn({
        streamFn: answerStream("forked answer"),
        store,
        sessionId: "held-handle",
        host: forkHost,
        // The domain declares caps, so the run needs a task to hold them (R12);
        // this run has one. Its subject is the fork's session-budget fault.
        ledger: new RecordingLedger(),
        domain: { ...domain, budget: { tokenCap: 1000 } },
        onBusy: async () => ({ fork: "forked-handle" }),
        onBudgetFault: (fault) => budgetFaults.push(fault),
      });
      assert(result.outcome === "answered",
        "R9: a fork whose budget could not be synced still answers (got " + result.outcome + ")");
      assert(result.sessionId === "forked-handle", "R9: the turn continues on the forked handle");
      assert(budgetFaults.length === 1 && budgetFaults[0].kind === "init-failed"
        && budgetFaults[0].sessionId === "forked-handle",
        "R9: the fork's budget fault reaches the host once, naming the forked handle (got "
          + JSON.stringify(budgetFaults) + ")");
    } finally {
      await busy.finish();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---------- R10: a caller that was already gone runs nothing ----------
  {
    const caller = new AbortController();
    caller.abort("caller went away");
    const result = await turn({ streamFn: answerStream("should not run"), signal: caller.signal, scripted: true });
    assert(result.outcome === "cancelled",
      "R10: an already-aborted caller is cancelled (got " + result.outcome + ")");
    assert(result.answer === "" && result.usage.run === null,
      "R10: nothing ran, so there is no answer and no usage");
  }

  // ---------- R11: another attempt holds the conversation ----------
  {
    const dir = mkdtempSync(join(tmpdir(), "ans-769-busy-"));
    const busy = await heldLease(dir, "held-handle");
    try {
      const busyHost = makeHostEnv({ env: { ...process.env, ANS_PI_SESSION_DIR: dir }, cwd: process.cwd() });
      // No onBusy is the scripted rule: never wait on another process. The turn
      // reports the collision and the host words it.
      const result = await turn({
        streamFn: answerStream("should not run"),
        sessionId: "held-handle",
        host: busyHost,
        scripted: true,
      });
      assert(result.outcome === "session-busy",
        "R11: a held lease is a busy turn (got " + result.outcome + ")");
      assert(result.error?.kind === "busy" && !!result.error.busy,
        "R11: the busy error carries the lease facts the host words (got " + JSON.stringify(result.error) + ")");
      assert(result.sessionId === "held-handle", "R11: the answer names the conversation that was busy");
    } finally {
      await busy.finish();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---------- R12: a declared [budget] with nothing to hold it ----------
  {
    // No task object at all. The domain declares caps, so the wiring must still
    // refuse: a paid request nobody can bill is the silent corner this rule
    // exists for, and the host's own forgetfulness must not open it.
    const result = await turn({
      streamFn: answerStream("should not run"),
      domain: { ...domain, budget: { tokenCap: 1000 } },
      scripted: true,
    });
    assert(result.outcome === "budget-stopped",
      "R12: a declared budget with no task stops the run (got " + result.outcome + ")");
    assert(result.error?.kind === "budget" && result.error.reason === "budget-not-established",
      "R12: the stop is a budget fault, not a run failure (got " + JSON.stringify(result.error) + ")");
    assert(result.usage.run === null, "R12: no provider call was made");
  }

  // ---------- R13: a handed-over task object is a billing promise ----------
  {
    // The CLI always hands over a task object; its taskId exists only when the
    // program registered one. A failed registration must stop a scripted run,
    // not quietly fall back: that is the pre-#769 CLI behavior.
    const result = await turn({
      streamFn: answerStream("should not run"),
      scripted: true,
      task: {},
    });
    assert(result.outcome === "budget-stopped",
      "R13: a promised but unestablished task scope stops the run (got " + result.outcome + ")");
    assert(result.error?.kind === "budget" && result.error.reason === "budget-not-established",
      "R13: the stop is a budget fault (got " + JSON.stringify(result.error) + ")");
    assert(result.usage.run === null, "R13: no provider call was made");
  }

  // ---------- R14: unarmed and armed research ledgers ----------
  {
    const unarmed = await turn({ streamFn: answerStream("plain"), scripted: true });
    assert(unarmed.researchLedger === undefined,
      "R14: a domain without [research] carries no ledger");

    const armedDomain: DomainConfigPort = { ...domain, research: {}, hooks: { toolWhitelist: ["search"] } };
    const zero = await turn({ streamFn: answerStream("no tools"), scripted: true, domain: armedDomain });
    const zl = zero.researchLedger;
    assert(zl !== undefined && zl.quota !== null,
      "R14: zero tool calls still print an armed ledger");
    assert(zl !== undefined && zl.searches === 0 && zl.queries === 0 && zl.pagesRead === 0
      && zl.hosts === 0 && zl.failed === 0 && zl.pageCap === null,
      "R14: a zero-tool turn reports zeros and n/a pages (got " + JSON.stringify(zl) + ")");

    let step = 0;
    const completed = await turn({
      streamFn: (m: unknown, c: unknown, o?: unknown) => {
        step++;
        return step === 1 ? searchCallStream("Alpha")() : answerStream("researched")(m, c, o);
      },
      scripted: true,
      domain: armedDomain,
    });
    const cl = completed.researchLedger;
    assert(completed.outcome === "answered", "R14: the search-then-answer turn finished");
    assert(cl !== undefined && cl.searches === 1 && cl.queries === 1,
      "R14: a completed search is counted once (got " + JSON.stringify(cl) + ")");
    assert(cl?.failed === 0,
      "R14: a clean run has no failed calls");
  }

  // ---------- R15: a cancelled turn keeps the counts before the abort ----------
  {
    const armedDomain: DomainConfigPort = { ...domain, research: {}, hooks: { toolWhitelist: ["search"] } };
    const caller = new AbortController();
    let step = 0;
    const run = turn({
      streamFn: (m: unknown, c: unknown, o?: unknown) => {
        step++;
        if (step === 1) return searchCallStream("cancelled query")();
        return new Promise(() => { /* stalls until the caller aborts */ });
      },
      signal: caller.signal,
      domain: armedDomain,
    });
    await waitFor(() => step === 2, "the second model call after the search");
    caller.abort("cancelled");
    const result = await run;
    assert(result.outcome === "interrupted", "R15: the cancelled turn is interrupted (got " + result.outcome + ")");
    const rl = result.researchLedger;
    assert(rl !== undefined && rl.searches === 1 && rl.queries === 1,
      "R15: the cancelled turn keeps the completed search count (got " + JSON.stringify(rl) + ")");
  }

  console.log("--- chat-turn run tests: " + passed + " passed, " + failed + " failed ---");
  if (failed > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
