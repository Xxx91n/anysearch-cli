// One chat turn end to end (#769 step 3): the four paths through runChatTurn.
//
//   R1 a run that reaches its end reports the answer and the accounting;
//   R2 a caller that cancels mid-stream ends as interrupted, and the reserve it
//      took is closed rather than left held (a cancelled turn must not lock quota);
//   R3 a run that finishes without any answer text is still answered — the host
//      decides what an empty answer prints as;
//   R4 a provider that throws is a failed turn carrying the runtime's message.
//
// The stream is the repo's usual faux provider (`pi-runtime.test.ts` shape), so
// these assertions are about the wiring this module owns, not about a model.
//
// Run: pnpm --filter @anysearch-cli/kernel run test

import { runChatTurn, type ChatTurnResult } from "../src/chat-turn";
import { makeHostEnv } from "../src/host-env";
import type { TaskBudgetWiring } from "../src/task-budget";
import type { CompositionResult } from "../src/composition";
import type { DomainConfigPort, RetrieverPort, Query, BudgetLedgerPort } from "../src/ports";
import type { LlmSession } from "../src/llm-init";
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

function assistantMessage(text: string) {
  return {
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    api: "test", provider: "test", model: "test-model",
    usage: {
      input: 120, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 150,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.003 },
    },
    stopReason: "stop", timestamp: 1,
  };
}

/** One faux provider stream, in the shape pi-runtime.test.ts already proves. */
function answerStream(text: string) {
  const message = assistantMessage(text);
  return (_model: unknown, _context: unknown, _options?: unknown) => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "message_start", message: { role: "assistant", content: [] } };
      if (text) yield { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } };
      yield { type: "message_end", message };
    },
    result: async () => message,
  });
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

async function turn(opts: {
  streamFn: unknown;
  scripted?: boolean;
  signal?: AbortSignal;
  ledger?: RecordingLedger;
}): Promise<ChatTurnResult> {
  return runChatTurn({
    host,
    request: {
      query: "hello",
      attemptProject: null,
      ...(opts.scripted ? { scripted: true } : {}),
      drainFailure: "ignore",
    },
    engine: {
      engine: engineWith(noopStore()),
      domain,
      sessionDomain: "default",
      durableStore: true,
    },
    llm: llmWith(opts.streamFn),
    task: opts.ledger
      ? {
          taskId: "task-769",
          prewired: {
            declared: false,
            taskBudget: { taskId: "task-769", ledger: opts.ledger },
          } as unknown as TaskBudgetWiring,
        }
      : undefined,
    session: { syncBudget: true },
  }, {
    ...(opts.signal ? { signal: opts.signal } : {}),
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
    assert(result.started === true, "R1: the provider was reached, so the attempt started");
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
    assert(result.started === true, "R2: the provider was reached before the cancel");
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
    assert(result.text === "", "R3: there is no text to show");
    assert(result.answer === "" || result.answer === undefined, "R3: an empty answer is not invented");
  }

  // ---------- R4: the provider throws ----------
  {
    const result = await turn({ streamFn: throwingStream() });
    assert(result.outcome === "failed", "R4: a throwing provider is a failed turn (got " + result.outcome + ")");
    assert(result.error?.kind === "run", "R4: the error is classified as a run failure");
    assert(/provider refused the request/.test(result.error?.detail ?? ""),
      "R4: the runtime's own message travels through (got " + JSON.stringify(result.error?.detail) + ")");
    assert(result.started === true, "R4: the run had reached the provider");
  }

  console.log("--- chat-turn run tests: " + passed + " passed, " + failed + " failed ---");
  if (failed > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
