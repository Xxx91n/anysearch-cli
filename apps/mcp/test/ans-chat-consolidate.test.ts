// #260 — the MCP consolidation entry, over a real store (spec D5, T1/T2).
//
// These calls go through the real tool registration (real JSON-RPC round trip
// over the in-memory transport), so the wire schema, the scope rule and the
// result shape are all exercised together. No LLM is configured, which is the
// honest path: the run reports llmUnavailable and the usage block says the
// model was never called — it never renders as a free run.
//
// What is pinned here:
//   - chat is still the default operation,
//   - a missing or malformed scope is a rejected call, never a full-archive run,
//   - memoryIds is the scope and a sessionId does not widen it,
//   - the scope the run really used comes back in structuredContent,
//   - dryRun reports itself and saves nothing.
//
// Run: pnpm --filter @anysearch-cli/mcp run test

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../src/server.js";
import { SqliteSessionStore } from "@anysearch-cli/store";
import { captureHostEnv, type CompositionResult } from "@anysearch-cli/kernel";
import { inMemoryRpc } from "./helpers/mcp-harness.js";

// Offline by construction: the surrounding shell may carry a real endpoint, and
// a test must never spend real money on a provider call. Clearing the pair makes
// the tool take its "not configured" path, which is also the honest usage shape
// (calls=0, costBasis=not-called) this file pins.
for (const key of ["ANS_LLM_PROVIDER", "ANS_LLM_MODEL", "ANS_LLM_BASE_URL", "ANS_LLM_API", "ANS_LLM_API_KEY"]) {
  delete process.env[key];
}

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string): void {
  if (!cond) { failed++; console.error("FAIL: " + msg); return; }
  passed++;
}

const dir = mkdtempSync(join(tmpdir(), "ans-260-mcp-"));
const dbPath = join(dir, "mcp.db");

// Minimal observation span: recordOperation just invokes the callback with it.
const fakeSpan: any = {
  traceId: "t260",
  spanId: "s260",
  addEvent: () => {},
  setAttributes: () => {},
  startSpan: async (_o: any, cb: any) => cb(fakeSpan),
  finish: () => {},
};

// The store the tool will use, plus the engine shape it needs to reach it.
const store = new SqliteSessionStore(dbPath);
const sessionA = await store.createSession("mcp");
const sessionB = await store.createSession("mcp");
const idsA: number[] = [];
const idsB: number[] = [];
for (let i = 1; i <= 3; i++) {
  const ra = await store.adjudicateMemory(sessionA.id, [
    { url: "https://ex.com/alpha", title: "Alpha note v" + i, snippet: "Alpha uses Beta, revision " + i, source: "exa", evidence: 0.9, entity: "AlphaA" },
  ]);
  if (ra[0]?.insertedId) idsA.push(ra[0].insertedId);
  const rb = await store.adjudicateMemory(sessionB.id, [
    { url: "https://ex.com/beta", title: "Beta note v" + i, snippet: "Beta uses Gamma, revision " + i, source: "exa", evidence: 0.9, entity: "BetaB" },
  ]);
  if (rb[0]?.insertedId) idsB.push(rb[0].insertedId);
}

const engine = {
  host: captureHostEnv(),
  store,
  retriever: {
    search: async () => ({
      results: [], answers: [],
      metadata: { providersQueried: [], providersFailed: [], providersCancelled: [], elapsedMs: 0, outcome: "empty" },
    }),
  },
  observation: { recordOperation: async (_o: unknown, cb: (span: unknown) => unknown) => cb(fakeSpan) },
} as unknown as CompositionResult;

const server = buildServer(engine);
const { rpc, notify } = await inMemoryRpc(server);
await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t260", version: "1" } });
notify("notifications/initialized");

function textOf(res: any): string {
  return (res?.result?.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
}
function isError(res: any): boolean {
  return res?.result?.isError === true;
}
async function callConsolidate(args: Record<string, unknown>) {
  return rpc("tools/call", { name: "ans_chat", arguments: { operation: "consolidate", ...args } });
}

// --- 1. wire schema: chat remains the default ---
{
  const res = await rpc("tools/list", {});
  const tool = (res?.result?.tools ?? []).find((t: any) => t.name === "ans_chat");
  assert(tool !== undefined, "ans_chat is registered");
  const props = tool?.inputSchema?.properties ?? {};
  assert(props.operation !== undefined, "the wire schema exposes operation");
  assert(props.memoryIds !== undefined, "the wire schema exposes memoryIds");
  assert(props.allowSingleEvidence !== undefined, "the wire schema exposes allowSingleEvidence (#261)");
  assert(props.dryRun !== undefined, "the wire schema exposes dryRun");
  const required: string[] = tool?.inputSchema?.required ?? [];
  assert(!required.includes("message"), "message is no longer unconditionally required (consolidate does not use it)");
}

// --- 2. a missing scope is a rejected call, not a full-archive run ---
{
  const noScope = await callConsolidate({});
  assert(isError(noScope), "no scope at all is an error result");
  assert(/explicit scope is required/i.test(textOf(noScope)), "the error says an explicit scope is required");
  assert(noScope?.result?.structuredContent === undefined, "a rejected call carries no report");

  const emptyMemory = await callConsolidate({ memoryIds: [] });
  assert(isError(emptyMemory), "an empty memoryIds list is an error result");

  const badSession = await callConsolidate({ sessionId: "bad id with spaces" });
  assert(isError(badSession), "a malformed sessionId is an error result");
  assert(/sessionId/i.test(textOf(badSession)), "the error names sessionId");

  const badMemory = await callConsolidate({ memoryIds: [0] });
  assert(isError(badMemory), "a non-positive memory id is rejected by the wire schema or the handler");

  const bothNull = await callConsolidate({ sessionId: null, memoryIds: null });
  assert(isError(bothNull), "explicit nulls are not a scope");
}

// --- 3. session scope: reads only that session, and says so ---
{
  const res = await callConsolidate({ sessionId: sessionA.id });
  assert(!isError(res), "a session scope is accepted (text: " + textOf(res).slice(0, 160) + ")");
  const sc = res?.result?.structuredContent as any;
  assert(sc?.operation === "consolidate", "structuredContent marks the operation");
  assert(sc?.scope?.by === "session", "the report says it scoped by session");
  assert(sc?.scope?.sessionIds?.[0] === sessionA.id, "the report echoes the session id");
  assert(sc?.scope?.materialsRead === 3, "the run read the three materials of that session (got " + sc?.scope?.materialsRead + ")");
  assert(sc?.usage?.costBasis === "not-called", "no LLM configured -> the model was not called");
  assert(Array.isArray(sc?.usage?.missing) && sc.usage.missing.length > 0, "the usage block names the gaps instead of zeros");
  assert(/llmUnavailable|failure/i.test(textOf(res)), "the readable line names the unavailable model");
}

// --- 4. memory scope: the list is the scope, the session does not widen it ---
{
  const res = await callConsolidate({ memoryIds: idsB, sessionId: sessionA.id });
  assert(!isError(res), "memoryIds with a sessionId is accepted");
  const sc = res?.result?.structuredContent as any;
  assert(sc?.scope?.by === "memory", "the report says it scoped by memory");
  assert(sc?.scope?.materialsRead === 3, "the run read exactly the three listed materials (got " + sc?.scope?.materialsRead + ")");
  assert(sc?.scope?.sessionIdNotApplied === true, "the report says the sessionId did not decide the scope");
  assert(sc?.scope?.requestedMaterials === 3, "the report echoes how many materials were requested");
  // #304: this fixture's domain declares no [budget], so the task form answers
  // "no declared caps". Either way, a sessionId echoed alongside memoryIds must
  // never become a billing target.
  assert(sc?.budgetUnmetered === true, "a memory-list scope is reported unmetered, not charged to the session it merely echoed");
}

// --- 5. cross-session list: explicit selection across sessions is allowed ---
{
  const res = await callConsolidate({ memoryIds: [idsA[0], idsB[0]] });
  assert(!isError(res), "a cross-session memory list is accepted");
  const sc = res?.result?.structuredContent as any;
  assert(sc?.scope?.materialsRead === 2, "the run read the two listed materials (got " + sc?.scope?.materialsRead + ")");
}

// --- 6. dry-run reports itself and saves nothing ---
{
  const before = new SqliteSessionStore(dbPath);
  const res = await callConsolidate({ sessionId: sessionA.id, dryRun: true });
  assert(!isError(res), "a dry-run is accepted");
  const sc = res?.result?.structuredContent as any;
  assert(sc?.report?.dryRun === true, "the report marks itself a dry-run");
  assert(/dry-run/i.test(textOf(res)), "the readable line says it was a dry-run");
  assert(/nothing saved/i.test(textOf(res)), "the readable line says nothing was saved");
  before.close();
}

// --- 7. chat without a message is a usage error, not a prompt ---
{
  const res = await rpc("tools/call", { name: "ans_chat", arguments: {} });
  assert(isError(res), "message is still required for operation=chat");
  assert(/message is required/i.test(textOf(res)), "the error says the message is required for chat");
}

// --- 8. #261: allowSingleEvidence is accepted; without an LLM the run says so ---
{
  // A single material is below the batch threshold; the flag opts into the
  // correction exception. With no model configured the cluster reports
  // llmUnavailable (the honest shape), and the new count fields are present.
  // idsB holds three revisions of one URL; only the newest is live (#613).
  const res = await callConsolidate({ memoryIds: [idsB[idsB.length - 1]!], allowSingleEvidence: true });
  // #778: this run reached the model seam, had no model, and wrote nothing.
  // That is "nothing finished", so it is an error result now — the old success
  // flag was the MCP host missing the CLI's fourth condition.
  assert(isError(res), "a run that called no model and wrote nothing is an error result (#778)");
  assert(/nothing was written/i.test(textOf(res)), "the error says nothing was written");
  const sc = res?.result?.structuredContent as any;
  assert(sc?.report?.clustersTriggered === 1 && sc?.report?.llmUnavailable === 1,
    "one material reaches the single-evidence path before the unavailable LLM");
  assert(sc?.counts?.verifyRejected === 0, "counts carries verifyRejected");
  assert(sc?.counts?.correctionsIncomplete === 0, "counts carries correctionsIncomplete");
}

// --- 8b. #778: the other half of the fourth condition, through the host ---
// A run that wrote something finished some of the work, even if the model was
// absent elsewhere. Driving the real handler with a stub store keeps this an
// assertion about the TOOL, not about the kernel helper it calls.
{
  const report = {
    dryRun: false, clustersScanned: 2, clustersTriggered: 2, llmUnavailable: 1, noConclusion: 0,
    gateRejected: 0, add: 1, noop: 0, update: 0, embeddingAbsent: 0,
    scope: { by: "session", sessionIds: [sessionA.id], memoryIds: [], sessionIdNotApplied: false, requestedMaterials: 0, materialsRead: 3 },
    budgetRejected: 0, singleEvidenceSkipped: 0, supersededClusterSkipped: 0,
    duplicateMaterialSkipped: 0, summariesSuspended: 0, suspendedSummaries: [],
    verifyRejected: 0, verifyDetails: [], verifiedCorrections: [],
    correctionsIncomplete: 0, incompleteDetails: [], conflicts: 0, conflictDetails: [],
    resolvedCollisions: [], semanticIds: [42], updates: [],
    quotes: [], quotesMissing: 0, quotesMalformed: 0, clusterTokenBudget: 24_000, clustersOverBudget: 0,
    materialsFed: [],
  };
  const stub = Object.create(store) as SqliteSessionStore;
  stub.consolidateMemory = async () => report as never;
  const serverWithWrite = buildServer({ ...(engine as any), store: stub } as CompositionResult);
  const rpc2 = await inMemoryRpc(serverWithWrite);
  await rpc2.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t778", version: "1" } });
  rpc2.notify("notifications/initialized");
  const res = await rpc2.rpc("tools/call", {
    name: "ans_chat",
    arguments: { operation: "consolidate", sessionId: sessionA.id },
  });
  assert(!isError(res), "a run that wrote one row is not 'nothing finished' (text: " + textOf(res).slice(0, 200) + ")");
  const sc = res?.result?.structuredContent as any;
  assert(sc?.counts?.add === 1, "the report still carries the write");
}

// --- 9. #261: the result renders refusal and incomplete details for
//        content-only proxies (no structuredContent readers) ---
{
  const { buildAnsChatConsolidateResult } = await import("../src/ans-chat-session.js");
  const report = {
    dryRun: false, clustersScanned: 1, clustersTriggered: 1, llmUnavailable: 0,
    gateRejected: 0, add: 0, noop: 0, update: 0, embeddingAbsent: 0,
    scope: { by: "memory", sessionIds: [], memoryIds: [9], sessionIdNotApplied: false, requestedMaterials: 1, materialsRead: 1 },
    budgetRejected: 0,
    singleEvidenceSkipped: 0,
    verifyRejected: 1,
    verifyDetails: [{
      oldId: 4, oldContent: "Acme support runs weekdays 9-17.", candidate: "Acme support is 24x7.",
      evidence: [{ title: "Forum post", snippet: "heard it changed", url: "https://forum.example/t1" }],
      sameFact: false, reliable: false, relation: "different", reason: "different subject",
      followUp: "与旧结论可能不是同一对象/事项/范围/时间，不能当成纠正；旧结论保留，请补查对应关系后再试。",
    }],
    verifiedCorrections: [],
    correctionsIncomplete: 1,
    incompleteDetails: [{
      oldId: 4, oldContent: "Acme support runs weekdays 9-17.", candidate: "Acme support is 24x7.",
      evidence: [{ title: "Notice", snippet: "changed", url: "https://acme.example/n1" }],
      stage: "final-check", reason: "the email fact vanished",
    }],
    semanticIds: [],
    updates: [],
  };
  const usage = {
    calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    totalTokens: 0, costUsd: 0, costBasis: "not-called" as const,
    missing: ["consolidation usage"],
  };
  const result = buildAnsChatConsolidateResult(report as never, usage as never, {});
  const text = result.content[0]!.text;
  assert(/refused corrections: 1/.test(text), "the readable line counts refused corrections");
  assert(/correction refused \(knowledge 4, sameFact=false, reliable=false, relation=different\)/.test(text),
    "the refusal line shows the verdict");
  assert(text.includes("old: Acme support runs weekdays 9-17."), "the refusal line shows the old content");
  assert(text.includes("candidate: Acme support is 24x7."), "the refusal line shows the candidate");
  assert(text.includes("https://forum.example/t1"), "the refusal line shows the source url");
  assert(text.includes("next: "), "the refusal line shows the follow-up");
  assert(/incomplete corrections: 1/.test(text), "the readable line counts incomplete corrections");
  assert(/correction incomplete \(final-check, knowledge 4 NOT replaced; the email fact vanished\)/.test(text),
    "the incomplete line names the stage and reason");
  assert(text.split("correction incomplete (")[1]?.includes("old: Acme support runs weekdays 9-17."),
    "text-only incomplete detail includes the old knowledge");
  const sc = result.structuredContent as any;
  assert(sc.counts.verifyRejected === 1 && sc.counts.correctionsIncomplete === 1,
    "structuredContent counts carry both new fields");
  assert(Array.isArray(sc.report.verifyDetails) && sc.report.verifyDetails.length === 1,
    "the full report travels in structuredContent");
}

// --- 10. #262 (D11): the result renders unresolved conflicts and resolved
//         collisions for content-only proxies; the counts carry them ------
{
  const { buildAnsChatConsolidateResult } = await import("../src/ans-chat-session.js");
  const report = {
    dryRun: false, clustersScanned: 2, clustersTriggered: 2, llmUnavailable: 0,
    gateRejected: 0, add: 0, noop: 1, update: 0, embeddingAbsent: 0,
    scope: { by: "memory", sessionIds: [], memoryIds: [9, 10], sessionIdNotApplied: false, requestedMaterials: 2, materialsRead: 2 },
    budgetRejected: 0,
    singleEvidenceSkipped: 0,
    verifyRejected: 0,
    verifyDetails: [],
    verifiedCorrections: [],
    correctionsIncomplete: 0,
    incompleteDetails: [],
    conflicts: 1,
    conflictDetails: [{
      plannedTargetId: 4, plannedContent: "Acme support runs weekdays 9-17.",
      candidate: "Acme support is weekend-only 10-18.",
      evidence: [{ title: "Conflicting note", snippet: "weekend only", url: "https://b.example/notice-2" }],
      currentTargetId: 7, currentContent: "Acme support is 24x7.",
      currentEvidence: [{ title: "Official notice", snippet: "24x7", url: "https://acme.example/n1" }],
      sameFact: true, reliable: true, relation: "unclear",
      reason: "the re-judge could not reconcile this correction with the current version",
      followUp: "并发冲突：两边各执一词……请先查证再决定。",
      retries: 1,
    }],
    resolvedCollisions: [{ plannedTargetId: 4, targetId: 7, targetContent: "Acme support is 24x7.", resolution: "duplicate", sameFact: true, reliable: true, relation: "same", retries: 1 }],
    semanticIds: [],
    updates: [],
  };
  const usage = {
    calls: 5, inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0,
    totalTokens: 30, costUsd: 0, costBasis: "unknown" as const,
    missing: ["consolidation cost"],
  };
  const result = buildAnsChatConsolidateResult(report as never, usage as never, {});
  const text = result.content[0]!.text;
  assert(/unresolved conflicts: 1/.test(text), "the readable line counts unresolved conflicts");
  assert(/collisions resolved after re-read: 1/.test(text), "the readable line counts resolved collisions");
  assert(/concurrent correction conflict \(planned knowledge 4, current knowledge 7, retries=1\)/.test(text),
    "the conflict line names both knowledge rows and the retry count");
  assert(text.includes("we planned to replace: Acme support runs weekdays 9-17."),
    "the conflict block shows the planned target's text");
  assert(text.includes("our candidate: Acme support is weekend-only 10-18."),
    "the conflict block shows our candidate");
  assert(text.includes("current live content: Acme support is 24x7."),
    "the conflict block shows the CURRENT live content — not a guess");
  assert(text.includes("https://b.example/notice-2") && text.includes("https://acme.example/n1"),
    "the conflict block shows BOTH sides' source urls");
  assert(/collision resolved \(duplicate no new version, knowledge 7 keeps the correction; re-judge retries=1/.test(text),
    "the resolved-collision line names the duplicate resolution and its one retry");
  const sc = result.structuredContent as any;
  assert(sc.counts.unresolvedConflicts === 1, "counts.unresolvedConflicts carries the real conflicts");
  assert(sc.counts.resolvedCollisions === 1, "counts.resolvedCollisions carries the resolved count");
  assert(sc.counts.conflict === 0, "counts.conflict stays the claim-gate counter (0 here)");
  assert(Array.isArray(sc.report.conflictDetails) && sc.report.conflictDetails.length === 1,
    "the full conflict detail travels in structuredContent");
}

// --- 11. the material report lists every fed material ---------------------
// The MCP text half is the only feed a content-only host reads, so it must not
// trim (the CLI does, with --verbose for the rest). The installed acceptance
// lane asserts these lines too.
{
  const { buildAnsChatConsolidateResult } = await import("../src/ans-chat-session.js");
  const base = {
    dryRun: false, clustersScanned: 1, clustersTriggered: 1, llmUnavailable: 0, noConclusion: 0,
    gateRejected: 0, add: 1, noop: 0, update: 0, embeddingAbsent: 0,
    scope: { by: "memory", sessionIds: [], memoryIds: [9], sessionIdNotApplied: false, requestedMaterials: 1, materialsRead: 1 },
    budgetRejected: 0, singleEvidenceSkipped: 0, verifyRejected: 0, verifyDetails: [],
    verifiedCorrections: [], correctionsIncomplete: 0, incompleteDetails: [], conflicts: 0,
    conflictDetails: [], resolvedCollisions: [], semanticIds: [], updates: [],
    quotes: [], quotesMissing: 0, quotesMalformed: 0, clusterTokenBudget: 24_000, clustersOverBudget: 0,
  };
  const feed = {
    cluster: 1, materialId: 7, url: "https://a.example/full", title: "Official notice",
    originalChars: 40, fedChars: 40, estimatedTokens: 10, sections: [],
    overBudget: false, truncated: false, cacheHit: false, source: "content" as const,
  };
  const usage = { calls: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2, costUsd: 0, costBasis: "unknown" as const, missing: ["consolidation cost"] };

  const allGood = buildAnsChatConsolidateResult({ ...base, materialsFed: [feed] } as never, usage as never, {});
  const allGoodText = allGood.content[0]!.text;
  assert(allGoodText.includes("material (cluster 1"), "a material that fitted is still listed");
  assert(allGoodText.includes("https://a.example/full"), "the material line names its url");

  const noneFed = buildAnsChatConsolidateResult({ ...base, materialsFed: [] } as never, usage as never, {});
  assert(!/material \(cluster/.test(noneFed.content[0]!.text), "no materials fed: no material line at all");

  // The list is capped, but the cap never hides a material that needs
  // attention, and the count line names where the rest are.
  const many = Array.from({ length: 25 }, (_, i) => ({
    ...feed, materialId: 100 + i, url: "https://a.example/" + i,
  }));
  const needsRoom = { ...feed, materialId: 999, url: "https://a.example/starved", fedChars: 0 };
  const capped = buildAnsChatConsolidateResult(
    { ...base, materialsFed: [...many, needsRoom] } as never, usage as never, {},
  );
  const cappedText = capped.content[0]!.text;
  assert(cappedText.includes("https://a.example/starved"),
    "capped list: a material that got nothing is still printed");
  assert((cappedText.match(/material \(cluster/g) ?? []).length === 20,
    "capped list: exactly the cap is printed");
  assert(/\(20 of 26 materials shown/.test(cappedText),
    "capped list: the count line says how many were left out");

  const fits = buildAnsChatConsolidateResult({ ...base, materialsFed: many.slice(0, 3) } as never, usage as never, {});
  assert(!/materials shown/.test(fits.content[0]!.text), "under the cap: no count line");

  // Over the cap with nothing needing attention: the count line must not claim
  // that the shown ones were picked out.
  const allFitMany = Array.from({ length: 22 }, (_, i) => ({
    ...feed, materialId: 200 + i, url: "https://b.example/" + i,
  }));
  const noAttention = buildAnsChatConsolidateResult(
    { ...base, materialsFed: allFitMany } as never, usage as never, {},
  );
  const noAttentionText = noAttention.content[0]!.text;
  assert(/\(20 of 22 materials shown; the rest are/.test(noAttentionText),
    "over the cap with nothing notable: a plain count line");
  assert(!/need attention first/.test(noAttentionText),
    "over the cap with nothing notable: no false 'attention first' claim");

  // More materials need attention than the list can show: the count line must
  // not read as "the hidden ones are fine".
  const starvedMany = Array.from({ length: 24 }, (_, i) => ({
    ...feed, materialId: 300 + i, url: "https://c.example/" + i, fedChars: 0,
  }));
  const starvedText = buildAnsChatConsolidateResult(
    { ...base, materialsFed: starvedMany } as never, usage as never, {},
  ).content[0]!.text;
  assert(/more than this list can show still need attention/.test(starvedText),
    "attention list itself capped: the count line says so");

  // The counters are per cluster and independent: the note appears only when
  // two of them are non-zero, because one cluster can land under both.
  const oneCounter = buildAnsChatConsolidateResult(
    { ...base, materialsFed: [feed], quotesMissing: 1 } as never, usage as never, {},
  );
  assert(!/do not add them up/.test(oneCounter.content[0]!.text),
    "one counter: no overlap note");
  const twoCounters = buildAnsChatConsolidateResult(
    { ...base, materialsFed: [feed], quotesMissing: 1, noConclusion: 1 } as never, usage as never, {},
  );
  assert(/do not add them up/.test(twoCounters.content[0]!.text),
    "two counters: the overlap note says they are independent");
}

await server.close();
store.close();
rmSync(dir, { recursive: true, force: true });

console.log("ans-chat-consolidate: " + passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
