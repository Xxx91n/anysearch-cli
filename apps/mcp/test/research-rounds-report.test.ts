// #835 characterization: research_web's `rounds` used to be a number. The
// `preChangeHalves` function below is the projection this ticket replaced; it
// is a fixture, not a second implementation. Every test asserts the new output
// keeps each old key and value and changes only `rounds` (now one report per
// readable round, also added to `structuredContent`).
import assert from "node:assert/strict";
import test from "node:test";
import { registerResearchWeb } from "../src/tools/research-web.tool.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { isInterrupted, providerFailureMetadata } from "../src/tools/failure.js";
import {
  reportedDeadlineMs,
  runResearchRounds,
  type CompositionResult,
  type Query,
  type ResearchDepth,
  type ResearchRoundsResult,
} from "@anysearch-cli/kernel";
import type { FusedEnvelope, RoundReport } from "@anysearch-cli/retriever";
import type { SessionStore } from "@anysearch-cli/store";

interface ToolResult {
  isError?: boolean;
  content?: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
}
type Handler = (args: unknown) => Promise<ToolResult>;

const fakeSpan = {
  traceId: "t",
  spanId: "s",
  addEvent: () => {},
  setAttributes: () => {},
  startSpan: async (_o: unknown, cb: (span: typeof fakeSpan) => unknown) => cb(fakeSpan),
  finish: () => {},
};

/** A fresh engine per run, so the direct loop and the tool consume the same
 * scripted envelopes without sharing a call counter. */
function makeEngine(rounds: FusedEnvelope[]): CompositionResult {
  let call = 0;
  return {
    retriever: {
      requestTimeoutMs: 9000,
      search: async (_q: Query) => rounds[Math.min(call++, rounds.length - 1)],
    },
    store: {
      createSession: async () => ({ id: "s", domain: "mcp", createdAt: "" }),
      append: async () => {},
      searchFts5: async () => [],
      searchMemory: async () => [],
      saveResults: async () => {},
      saveAnchor: async () => {},
      getAnchors: async () => [],
    } as unknown as SessionStore,
    observation: { recordOperation: async (_o: unknown, cb: (span: typeof fakeSpan) => unknown) => cb(fakeSpan) },
    requestTimeoutMs: 9000,
    providerBuildErrors: {},
  } as unknown as CompositionResult;
}

function capture(eng: CompositionResult): Handler {
  let handler: Handler | undefined;
  const server = {
    registerTool: (name: string, _def: unknown, h: Handler) => {
      if (name === "research_web") handler = h;
    },
  };
  registerResearchWeb(server as unknown as McpServer, eng);
  assert.ok(handler, "research_web handler registered");
  return handler;
}

function envelope(spec: {
  results: Array<{ url: string; title: string; snippet: string; source: string }>;
  queried?: string[];
  failed?: string[];
  cancelled?: string[];
  elapsed?: Record<string, number>;
  outcome?: FusedEnvelope["metadata"]["outcome"];
  omitArms?: boolean;
}): FusedEnvelope {
  const metadata: Partial<FusedEnvelope["metadata"]> = {
    elapsedMs: 7,
    outcome: spec.outcome ?? "answer",
    ...(spec.elapsed ? { providerElapsedMs: spec.elapsed } : {}),
    ...(spec.failed ? { providerErrorClasses: { exa: "transient" } } : {}),
    ...(spec.failed ? { providerErrorRetryAfterSeconds: { exa: 30 } } : {}),
  };
  if (!spec.omitArms) {
    metadata.providersQueried = spec.queried ?? ["exa"];
    metadata.providersFailed = spec.failed ?? [];
    metadata.providersCancelled = spec.cancelled ?? [];
  }
  return {
    results: spec.results,
    answers: [],
    // `omitArms` exists to build the broken envelope the tool must refuse,
    // which the full type forbids; only the arm lists may be missing.
    metadata: metadata as FusedEnvelope["metadata"],
  };
}

type LegacyMerged = Omit<ResearchRoundsResult, "roundsStarted" | "roundReports"> & { rounds: number };

interface LegacyHalves {
  text: Record<string, unknown>;
  structured: Record<string, unknown>;
}

/** The pre-#835 projection, copied from the handler at the change's base. */
function preChangeHalves(
  merged: LegacyMerged,
  eng: CompositionResult,
  question: string,
  depth: ResearchDepth,
): LegacyHalves {
  const providerFailures = providerFailureMetadata(
    merged.failedProviders,
    merged.providerBuildErrors,
    merged.providerErrorClasses,
    merged.providerErrorRetryAfterSeconds,
  );
  const deadlineMs = reportedDeadlineMs(eng);
  const text = {
    question,
    depth,
    rounds: merged.rounds,
    totalResults: merged.totalResults,
    results: merged.results,
    citations: merged.citations,
    ...(merged.lastRoundSufficiency ? { sufficiency: merged.lastRoundSufficiency } : {}),
    ...(merged.attribution ? { attribution: merged.attribution } : { attribution: null }),
    abstain: merged.lastRoundAbstain,
    outcome: merged.outcome,
    providersQueried: merged.providersQueried,
    providersCancelled: merged.providersCancelled,
    ...(merged.armStateUnknown ? {} : { partial: merged.partial }),
    deadlineMs,
    providerElapsedMs: merged.providerElapsedMs,
    ...(merged.armStateUnknown ? { armStateUnknown: merged.armStateUnknown } : {}),
    credentialSources: merged.credentialSources,
    vertical: null,
    ...(providerFailures ?? {}),
  };
  const structured = {
    ...(isInterrupted(merged.outcome, undefined) ? { interrupted: true } : {}),
    ...(merged.lastRoundSufficiency ? { sufficiency: merged.lastRoundSufficiency } : {}),
    ...(merged.attribution ? { attribution: merged.attribution } : {}),
    ...(merged.lastRoundAbstain ? { abstain: merged.lastRoundAbstain } : {}),
    outcome: merged.outcome,
    ...(providerFailures ?? {}),
    providersQueried: merged.providersQueried,
    providersCancelled: merged.providersCancelled,
    ...(merged.armStateUnknown ? {} : { partial: merged.partial }),
    deadlineMs,
    providerElapsedMs: merged.providerElapsedMs,
    ...(merged.armStateUnknown ? { armStateUnknown: merged.armStateUnknown } : {}),
    credentialSources: merged.credentialSources,
  };
  return { text, structured };
}

/** Every old key must survive with the same value; `rounds` is the one key the
 * ticket replaces, so only its type is allowed to change. */
function assertOnlyOldKeys(oldValue: unknown, nextValue: unknown, path: string): void {
  if (Array.isArray(oldValue) || Array.isArray(nextValue)) {
    assert.deepEqual(nextValue, oldValue, path + " changed");
    return;
  }
  if (oldValue !== null && typeof oldValue === "object") {
    assert.ok(nextValue !== null && typeof nextValue === "object", path + " is no longer an object");
    const next = nextValue as Record<string, unknown>;
    for (const [key, value] of Object.entries(oldValue)) {
      if (path === "" && key === "rounds") continue;
      assert.ok(key in next, path + key + " disappeared");
      assertOnlyOldKeys(value, next[key], path + key + ".");
    }
    return;
  }
  assert.deepEqual(nextValue, oldValue, path + " changed");
}

async function legacyFor(rounds: FusedEnvelope[]): Promise<{ legacy: LegacyHalves; eng: CompositionResult }> {
  const eng = makeEngine(rounds);
  const merged = await runResearchRounds({
    question: "q",
    depth: "standard",
    engine: eng,
    progress: { rounds: 0 },
  });
  return { legacy: preChangeHalves({ ...merged, rounds: merged.roundsStarted }, eng, "q", "standard"), eng };
}

function parseRounds(wire: Record<string, unknown>): RoundReport[] {
  const rounds = wire.rounds;
  assert.ok(Array.isArray(rounds), "rounds is an array");
  return rounds as RoundReport[];
}

test("a multi-round call keeps both halves' old keys and replaces only rounds", async () => {
  const script = () => [
    envelope({
      queried: ["exa", "tavily"],
      failed: ["exa"],
      elapsed: { tavily: 5 },
      results: [{ url: "https://a.example/1", title: "A1", snippet: "s1", source: "tavily" }],
    }),
    envelope({
      queried: ["tavily"],
      cancelled: ["exa"],
      elapsed: { tavily: 12 },
      results: [{ url: "https://b.example/2", title: "B2", snippet: "s2", source: "tavily" }],
    }),
  ];
  const { legacy } = await legacyFor(script());
  const result = await capture(makeEngine(script()))({ question: "q", depth: "standard" });

  const text = JSON.parse(String(result.content?.[0]?.text)) as Record<string, unknown>;
  assertOnlyOldKeys(legacy.text, text, "");
  assertOnlyOldKeys(legacy.structured, result.structuredContent, "");

  const textRounds = parseRounds(text);
  const structuredRounds = parseRounds(result.structuredContent ?? {});
  assert.equal(textRounds.length, 2, "one report per readable round");
  assert.deepEqual(textRounds, structuredRounds, "both halves carry the same reports");
  assert.deepEqual(textRounds.map((round) => round.round), [1, 2]);

  assert.deepEqual(textRounds[0].arms.queried, ["exa", "tavily"]);
  assert.deepEqual(textRounds[0].arms.answered, ["tavily"]);
  assert.deepEqual(textRounds[0].arms.failed, ["exa"]);
  assert.equal(textRounds[0].failures[0]?.provider, "exa");
  assert.deepEqual(textRounds[0].timing.providerElapsedMs, { tavily: 5 });
  assert.equal(textRounds[0].outcome, "answer");
  assert.deepEqual(textRounds[1].arms.cancelled, ["exa"]);
  assert.deepEqual(textRounds[1].timing.providerElapsedMs, { tavily: 12 });

  // The call-level fields keep their old windows: last round for arm lists,
  // union for failures.
  assert.deepEqual(text.providersQueried, ["tavily"]);
  assert.deepEqual(text.providersFailed, ["exa"]);
  assert.equal(text.partial, true);
});

test("an unreadable round keeps its old absence rules and adds no fake report", async () => {
  const script = () => [
    envelope({
      queried: ["exa"],
      results: [{ url: "https://a.example/1", title: "A1", snippet: "s1", source: "exa" }],
    }),
    envelope({
      omitArms: true,
      results: [{ url: "https://b.example/2", title: "B2", snippet: "s2", source: "exa" }],
    }),
  ];
  const { legacy } = await legacyFor(script());
  const result = await capture(makeEngine(script()))({ question: "q", depth: "standard" });

  const text = JSON.parse(String(result.content?.[0]?.text)) as Record<string, unknown>;
  assertOnlyOldKeys(legacy.text, text, "");
  assertOnlyOldKeys(legacy.structured, result.structuredContent, "");

  // The pre-change rule still holds: partial is absent, armStateUnknown names
  // the unreadable round.
  assert.equal("partial" in text, false);
  assert.equal("partial" in (result.structuredContent ?? {}), false);
  assert.deepEqual(text.armStateUnknown, { round: 2, message: "retriever envelope metadata missing providersQueried, providersCancelled, providersFailed (research_web round 2)" });

  const textRounds = parseRounds(text);
  assert.deepEqual(textRounds.map((round) => round.round), [1], "only the readable round gets a report");
  assert.deepEqual(textRounds, parseRounds(result.structuredContent ?? {}));
});
