// PI session record continuity and honest accounting (#258).
//
// Three behaviours this ticket owes:
//   R1 the same anysearch sessionId resumes the same PI record across runtime
//      instances (what a restart looks like), and a different handle does not
//      inherit that history;
//   R2 the done event reports calls, tokens, cache and cost, and names the
//      dimensions the provider never reported instead of zero-filling them;
//   R3 the declared 1M-class window reaches the PI session (requests, context
//      reporting) and an invalid declaration fails fast rather than degrading
//      silently to 128K.
//
// Run: pnpm --filter @anysearch-cli/kernel run test

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeRuntimeStore } from "./helpers/fake-store";
import { parseContextWindow } from "../src/llm-init";
import { piSessionKey, PiAgentRuntime } from "../src/pi-runtime";
import { forkChatSession } from "../src/fork-session";
import { findPiSessionRecord } from "../src/pi-session";
import { accumulateUsage, emptyUsageTotals, toRunUsage } from "../src/usage";
import { makeRuntime } from "./helpers/runtime";

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) { failed++; console.error("FAIL: " + msg); return false; }
  passed++; return true;
}

// PI requires usage on a completed assistant message. Tests for missing
// provider dimensions exercise the accounting helpers separately below.
const probeUsage = {
  input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
function reply(text: string, usage: any) {
  const message: any = {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "probe",
    model: "probe-model",
    stopReason: "stop",
    timestamp: Date.now(),
    usage,
  };
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: { ...message, content: [] } };
      yield { type: "text_delta", contentIndex: 0, delta: text, partial: message };
      yield { type: "done", reason: "stop", message };
    },
    result: async () => message,
  };
}

function provider(text: string, usage: any = probeUsage) {
  const calls: any[] = [];
  const fn = (_model: any, context: any, options: any) => {
    calls.push({ context, options });
    return reply(text, usage);
  };
  return { fn, calls };
}

const domain: any = {
  sources: { enabled: [] },
  prompts: [{ name: "system", content: "RESUME-PROBE: answer briefly." }],
  skills: { active: ["search"] },
  hooks: { toolWhitelist: ["search"] },
  rag: { adapter: "none" },
};
const model: any = {
  id: "probe-model", name: "probe-model", api: "openai-completions", provider: "probe",
  contextWindow: 200000, maxTokens: 4096, reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

class NoopRetriever {
  async search(q: any) {
    return { query: String(q.query), mode: "fast", results: [], answers: [], metadata: {} } as any;
  }
}

function textOf(context: any): string {
  return JSON.stringify((context?.messages ?? []).map((m: any) => ({
    role: m?.role,
    text: typeof m?.content === "string" ? m.content : (m?.content ?? []).map((c: any) => c?.text ?? "").join(""),
  })));
}

async function drain(run: AsyncIterable<any>) {
  const events: any[] = [];
  for await (const e of run) events.push(e);
  return events;
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), "ans-258-resume-"));
  const piDir = join(workDir, "pi-sessions");
  const store = fakeRuntimeStore();

  try {
    // ---------- R1a an old 0755 directory is tightened on open ----------
    // The upgrade path: earlier builds left the directory at the umask. Its
    // presence must not be taken as "someone else owns it" when this process
    // created it — same uid, so chmod 0700 applies.
    if (process.platform !== "win32") {
      const legacyDir = join(workDir, "legacy-pi-sessions");
      mkdirSync(legacyDir, { recursive: true });
      chmodSync(legacyDir, 0o755);
      const legacySession = await store.createSession("chat");
      const legacy = makeRuntime({
        domain: {
          config: domain,
        },
        model: {
          model: model,
          stream: provider("LEGACY-ANSWER").fn as any,
          getApiKey: async () => "probe-key",
        },
        retrieval: {
          retriever: new NoopRetriever() as any,
        },
        session: {
          kind: "full",
          sessionId: legacySession.id,
          store: store,
          piSessionDir: legacyDir,
        },
      });
      await drain(legacy.run("LEGACY-QUESTION-MARKER"));
      assert((statSync(legacyDir).mode & 0o777) === 0o700,
        "R1a/#722: an existing 0755 session dir is tightened to 0700");
    }

    // ---------- R1 resume across runtime instances ----------
    {
      const session = await store.createSession("chat");
      const first = provider("FIRST-ANSWER");
      const r1 = makeRuntime({
        domain: {
          config: domain,
        },
        model: {
          model: model,
          stream: first.fn as any,
          getApiKey: async () => "probe-key",
        },
        retrieval: {
          retriever: new NoopRetriever() as any,
        },
        session: {
          kind: "full",
          sessionId: session.id,
          store: store,
          piSessionDir: piDir,
        },
      });
      const firstEvents = await drain(r1.run("FIRST-QUESTION-MARKER"));
      assert(firstEvents.some((e) => e.type === "done"), "R1: the first run completes");

      if (process.platform !== "win32") {
        // #722: the record carries raw conversation text, so a new directory and
        // file must not be readable by other accounts.
        assert((statSync(piDir).mode & 0o777) === 0o700, "R1/#722: a new session dir is 0700");
        const created = readdirSync(piDir).find((f) => f.endsWith(".jsonl"))!;
        assert((statSync(join(piDir, created)).mode & 0o777) === 0o600,
          "R1/#722: a new session record is 0600");
        // Simulate a record written by an older build; resuming it repairs the mode.
        chmodSync(join(piDir, created), 0o644);
      }

      // A second runtime instance is exactly what a process restart looks like.
      const second = provider("SECOND-ANSWER");
      const r2 = makeRuntime({
        domain: {
          config: domain,
        },
        model: {
          model: model,
          stream: second.fn as any,
          getApiKey: async () => "probe-key",
        },
        retrieval: {
          retriever: new NoopRetriever() as any,
        },
        session: {
          kind: "full",
          sessionId: session.id,
          store: store,
          piSessionDir: piDir,
        },
      });
      const secondEvents = await drain(r2.run("SECOND-QUESTION-MARKER"));
      assert(secondEvents.some((e) => e.type === "done"), "R1: the resumed run completes");

      const resumedRequest = textOf(second.calls[0]?.context);
      assert(resumedRequest.includes("FIRST-QUESTION-MARKER"),
        "R1: the resumed run's request carries the first turn's question");
      assert(resumedRequest.includes("SECOND-QUESTION-MARKER"),
        "R1: the resumed run's request carries the new question");

      const files = readdirSync(piDir).filter((f) => f.endsWith(".jsonl"));
      assert(files.length === 1, "R1: one session handle keeps one PI record (got " + files.length + ")");
      const jsonl = readFileSync(join(piDir, files[0]!), "utf8");
      assert(jsonl.includes("FIRST-QUESTION-MARKER") && jsonl.includes("SECOND-QUESTION-MARKER"),
        "R1: one append-only record holds both turns");
      if (process.platform !== "win32") {
        assert((statSync(join(piDir, files[0]!)).mode & 0o777) === 0o600,
          "R1/#722: resuming a record created 0644 repairs it to 0600");
      }

      // A different handle must not inherit that history.
      const other = await store.createSession("chat");
      const third = provider("OTHER-ANSWER");
      const r3 = makeRuntime({
        domain: {
          config: domain,
        },
        model: {
          model: model,
          stream: third.fn as any,
          getApiKey: async () => "probe-key",
        },
        retrieval: {
          retriever: new NoopRetriever() as any,
        },
        session: {
          kind: "full",
          sessionId: other.id,
          store: store,
          piSessionDir: piDir,
        },
      });
      await drain(r3.run("OTHER-QUESTION-MARKER"));
      assert(!textOf(third.calls[0]?.context).includes("FIRST-QUESTION-MARKER"),
        "R1: a different session handle does not inherit another session's transcript");
      assert(readdirSync(piDir).filter((f) => f.endsWith(".jsonl")).length === 2,
        "R1: each session handle gets its own record file");
      assert(piSessionKey(session.id) !== piSessionKey(other.id),
        "R1: the record key is derived from the handle, not shared");

      // #317: a copy must actually resume through PI, not merely parse as JSON.
      // Reuse this test's recorded turns and fake endpoint response.
      const fork = await store.createSession("chat");
      const originalFile = findPiSessionRecord(piDir, piSessionKey(session.id))!;
      const originalBytes = readFileSync(originalFile);
      forkChatSession(piDir, session.id, fork.id);
      const forkProvider = provider("SECOND-ANSWER");
      const forkRuntime = makeRuntime({
        domain: {
          config: domain,
        },
        model: {
          model: model,
          stream: forkProvider.fn as any,
          getApiKey: async () => "probe-key",
        },
        retrieval: {
          retriever: new NoopRetriever() as any,
        },
        session: {
          kind: "full",
          sessionId: fork.id,
          store: store,
          piSessionDir: piDir,
          requireRecord: true,
        },
      });
      const forkEvents = await drain(forkRuntime.run("SECOND-QUESTION-MARKER"));
      assert(forkEvents.some(e => e.type === "done"), "R1/#317: the forked conversation completes");
      assert(textOf(forkProvider.calls[0]?.context).includes("FIRST-QUESTION-MARKER"),
        "R1/#317: the fork restores the source's question in the actual provider request");
      assert(readFileSync(originalFile).equals(originalBytes), "R1/#317: running the fork leaves the original byte-for-byte unchanged");
      assert(findPiSessionRecord(piDir, piSessionKey(fork.id)) !== originalFile,
        "R1/#317: the fork appends to its own record");
    }

    // ---------- R1b resume from a different working directory ----------
    // PI's findById filters a record by the cwd it was created in whenever a
    // custom session dir is in use. Running the same handle from another folder
    // would then silently start a new conversation, which is exactly the
    // "restart lost my progress" failure this ticket is about.
    {
      // This scenario owns its record directory; earlier forks must not change
      // its assertion that two working directories keep one conversation file.
      const piDir = join(workDir, "cwd-resume");
      const session = await store.createSession("chat");
      const firstProvider = provider("FIRST-ANSWER");
      const r1 = makeRuntime({
        host: {
          cwd: join(workDir, "dir-a"),
        },
        domain: {
          config: domain,
        },
        model: {
          model: model,
          stream: firstProvider.fn as any,
          getApiKey: async () => "probe-key",
        },
        retrieval: {
          retriever: new NoopRetriever() as any,
        },
        session: {
          kind: "full",
          sessionId: session.id,
          store: store,
          piSessionDir: piDir,
        },
      });
      await drain(r1.run("QUESTION-FROM-DIR-A"));

      const secondProvider = provider("SECOND-ANSWER");
      const r2 = makeRuntime({
        host: {
          cwd: join(workDir, "dir-b"),
        },
        domain: {
          config: domain,
        },
        model: {
          model: model,
          stream: secondProvider.fn as any,
          getApiKey: async () => "probe-key",
        },
        retrieval: {
          retriever: new NoopRetriever() as any,
        },
        session: {
          kind: "full",
          sessionId: session.id,
          store: store,
          piSessionDir: piDir,
        },
      });
      await drain(r2.run("QUESTION-FROM-DIR-B"));

      assert(textOf(secondProvider.calls[0]?.context).includes("QUESTION-FROM-DIR-A"),
        "R1b: the same handle resumes its record when run from another directory");
      const files = readdirSync(piDir).filter((f) => f.endsWith(".jsonl"));
      assert(files.length === 1,
        "R1b: a new cwd does not create a second record for the same handle (files=" + files.length + ")");
    }

    // ---------- R2 honest accounting ----------
    {
      const session = await store.createSession("chat");
      // A provider-reported price carries totalFromProvider: true. That is the
      // only shape that may be presented as a server-sent figure.
      const reported = provider("ANSWER", {
        input: 1200, output: 80, cacheRead: 400, cacheWrite: 0,
        totalTokens: 1680,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.012, totalFromProvider: true },
      });
      const r = makeRuntime({
        domain: {
          config: domain,
        },
        model: {
          model: model,
          stream: reported.fn as any,
        },
        retrieval: {
          retriever: new NoopRetriever() as any,
        },
      });
      const events = await drain(r.run("usage reported"));
      const done = events.find((e) => e.type === "done");
      assert(done?.usage?.assistantCalls === 1, "R2: the reported assistant call is counted");
      assert(done?.usage?.inputTokens === 1200 && done?.usage?.outputTokens === 80,
        "R2: input and output tokens match the provider report");
      assert(done?.usage?.cacheReadTokens === 400, "R2: cache reads are carried separately");
      assert(done?.usage?.totalTokens === 1680, "R2: the run total matches the provider's totalTokens");
      assert(Math.abs((done?.usage?.costUsd ?? 0) - 0.012) < 1e-9, "R2: a provider-sent cost is carried as-is");
      assert(done?.usage?.costSource === "provider",
        "R2: a server-sent price is labelled provider, not estimate (got " + JSON.stringify(done?.usage?.costSource) + ")");
      assert(Array.isArray(done?.usage?.missing) && done!.usage!.missing.length === 0,
        "R2: nothing is reported missing when the provider answered every dimension (got " + JSON.stringify(done?.usage?.missing) + ")");

      // pi-ai's own rate-card figure arrives with totalFromProvider: false. It
      // is an estimate, and must not masquerade as a provider report.
      {
        const totals = emptyUsageTotals();
        accumulateUsage(totals, {
          role: "assistant",
          usage: {
            input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false },
          },
        });
        const estimated = toRunUsage(totals, emptyUsageTotals());
        assert(estimated.costSource === "estimated",
          "R2: a locally computed cost is labelled estimated (got " + estimated.costSource + ")");
        assert(estimated.missing.includes("cost (estimated)"),
          "R2: the estimate is named in missing rather than presented as a provider figure");
        assert(!estimated.missing.includes("cost"),
          "R2: an estimate is not also reported as an unknown cost");
      }

      // PI 1.5.1 normalizes a provider message into a complete Usage object, so
      // an in-run check cannot distinguish "reported zero" from "not reported".
      // The honesty contract therefore lives in the accounting helpers: a
      // dimension that never arrived is named, never rendered as free.
      {
        const totals = emptyUsageTotals();
        accumulateUsage(totals, {
          role: "assistant",
          usage: { input: 100, output: 10, totalTokens: 110 },
        });
        const silent = toRunUsage(totals, emptyUsageTotals());
        assert(silent.assistantCalls === 1, "R2: the call itself is still counted");
        assert(silent.costSource === "unknown", "R2: with no cost object the source is unknown");
        assert(silent.missing.includes("cache usage"), "R2: absent cache figures are named (got " + JSON.stringify(silent.missing) + ")");
        assert(silent.missing.includes("cost"), "R2: absent cost is named instead of resting at 0");
        assert(!silent.missing.includes("assistant usage"), "R2: a reported call is not reported missing");
      }

      // Nothing reported at all: every dimension is named.
      {
        const none = toRunUsage(emptyUsageTotals(), emptyUsageTotals());
        assert(none.missing.includes("assistant usage"), "R2: a run with no usage names the missing assistant usage");
        assert(none.missing.includes("cost"), "R2: a run with no usage names the missing cost");
      }

      // A compaction call that returned no usage at all is named; one that ran
      // but reported zero tokens is a real zero, not a missing figure.
      {
        const totals = emptyUsageTotals();
        accumulateUsage(totals, {
          role: "assistant",
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0 } },
        });
        // No message_end for the compaction call at all.
        const withCompaction = toRunUsage(totals, emptyUsageTotals());
        assert(withCompaction.compactionCalls === 0, "R2: no compaction call means no compaction count");
        assert(!withCompaction.missing.includes("compaction usage"),
          "R2: a run with no compaction does not name compaction usage missing");

        // A compaction call that did run, with a usage report.
        const compaction = emptyUsageTotals();
        accumulateUsage(compaction, {
          role: "assistant",
          usage: { input: 0, output: 0, totalTokens: 0 },
        });
        const reported = toRunUsage(totals, compaction);
        assert(reported.compactionCalls === 1, "R2: the compaction call is counted separately");
        assert(reported.missing.includes("compaction cost"),
          "R2: a compaction call without a price is named (got " + JSON.stringify(reported.missing) + ")");
      }

      // A reported cache hit is carried; a run where no cache figure ever
      // arrived names it missing instead of presenting a zero as a report.
      {
        const hit = emptyUsageTotals();
        accumulateUsage(hit, {
          role: "assistant",
          usage: { input: 10, output: 5, cacheRead: 400, cacheWrite: 0, totalTokens: 415 },
        });
        const hitReport = toRunUsage(hit, emptyUsageTotals());
        assert(hitReport.cacheReadTokens === 400, "R2: cache reads are carried");
        assert(!hitReport.missing.includes("cache usage"),
          "R2: a reported cache hit is not named missing (got " + JSON.stringify(hitReport.missing) + ")");
      }
    }

    // ---------- R3 declared window ----------
    {
      const session = await store.createSession("chat");
      const p = provider("WINDOW-ANSWER", {
        input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      });
      const r = makeRuntime({
        domain: {
          config: domain,
        },
        model: {
          model: model,
          stream: p.fn as any,
          contextWindow: 1048000,
        },
        retrieval: {
          retriever: new NoopRetriever() as any,
        },
      });
      const events = await drain(r.run("window probe"));
      const done = events.find((e) => e.type === "done");
      assert(done?.context?.window === 1048000,
        "R3: the declared 1048000 window is what PI reports (got " + JSON.stringify(done?.context) + ")");
      assert(done?.context?.window !== 128000,
        "R3: the declared window is not silently downgraded to 128K");
    }

    // An invalid declaration fails fast instead of degrading.
    {
      let threw = false;
      try { parseContextWindow("1048000abc"); } catch { threw = true; }
      assert(threw, "R3: a non-numeric window declaration throws");
      let threwNegative = false;
      try { parseContextWindow("-1"); } catch { threwNegative = true; }
      assert(threwNegative, "R3: a negative window declaration throws");
      assert(parseContextWindow(undefined) === undefined,
        "R3: an unset window stays unknown rather than becoming a number");
      assert(parseContextWindow("1048000") === 1048000, "R3: a valid declaration parses to its real value");
    }

    // A model without a declared window keeps its own catalogue window: nothing
    // is promoted to 1M behind the user's back.
    {
      const session = await store.createSession("chat");
      const p = provider("CATALOG-ANSWER", {
        input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      });
      const r = makeRuntime({
        domain: {
          config: domain,
        },
        model: {
          model: model,
          stream: p.fn as any,
        },
        retrieval: {
          retriever: new NoopRetriever() as any,
        },
      });
      const events = await drain(r.run("catalog window"));
      const done = events.find((e) => e.type === "done");
      assert(done?.context?.window === 200000,
        "R3: without a declaration the model's own window is used (got " + JSON.stringify(done?.context) + ")");
    }
  } finally {
    try { store.close?.(); } catch { /* already closed */ }
    try { rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best effort */ }
  }

  console.log("\nPI session resume/usage/window tests: " + passed + " passed, " + failed + " failed");
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error("PI session resume test threw:", e);
  process.exit(1);
});
