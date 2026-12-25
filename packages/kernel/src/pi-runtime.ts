// PiAgentRuntime: full PI AgentSession driver for anysearch-cli.
// Lives in packages/kernel; it maps PI session events to AgentEvent
// and consumes the Domain's 5 layers.
// Budget metering (amended by #90/#103, #188): token/USD usage is accumulated
// from session events and settled at the end of a run. The token dimension also
// reserves at run start — input occupancy + the output static limit — and stops
// the run when the reserve is rejected. USD comes from pi-ai Usage.cost; there
// is no price table in the domain TOML or in the kernel.
// Dual session: PI keeps the conversation record, SqliteSessionStore keeps the
// research archive and its FTS5 index.
// #258: the runtime runs a full pi-coding-agent AgentSession, not a bare
// pi-agent-core Agent. PI owns the session record, resume and compaction; the
// anysearch side keeps only the research store and its anchors.
// MemoryPipeline + SufficiencyEvaluator extracted as sibling deep modules.

import type { Agent, AgentMessage, AgentTool, FinishTurn } from "@earendil-works/pi-agent-core";
import { normalizeContext, resolveTranscript, type AssistantMessage, type StreamFunction } from "@earendil-works/pi-ai";
// The full PI session runtime. pi-coding-agent publishes only an ESM entry, so
// every host that links the kernel (CLI, MCP) builds as ESM; it is loaded
// lazily through ./pi-sdk so a command that never starts a run does not pay for
// its multi-second module evaluation (#258).
import { loadPiCodingAgent } from "./pi-sdk";
import type { ChatAttemptContext } from "./chat-attempt";
import { PI_TOOL_STARTED, PI_TURN_STARTED, PI_TURN_COMPLETED } from "./pi-session-recovery";
import { findPiSessionRecord, judgePiSessionRecord, piSessionKey, repairPiSessionTornTail } from "./pi-session-record";
import type { ModelDescriptor, ModelsPort, StreamPort } from "./llm-port";
import {
  acquireSessionLock,
  ensurePrivateSessionDir,
  resolveSessionLockWindows,
  SESSION_BUSY_MESSAGE,
  SESSION_LOCKS_DIRNAME,
  type SessionLockWindows,
} from "./session-lock";
import { estimateTranscriptTokens, mapAssistantMessageEvent, omitPartialAnswerFromSummary } from "./message-text";
import { accumulateUsage, emptyUsageTotals, reportBudgetFault, reserveTaskModelCall, toRunUsage, type ModelCallReservation, type SummaryUsage } from "./usage";
import { Type } from "@sinclair/typebox";
import { appendFileSync, chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CONTENT_TRUST_SCHEMA_VERSION,
  RETRIEVAL_CONTENT_SCHEMA_URL,
  isPositiveWholeInt,
  redactedErrorText,
  wrapRetrieved,
  writeStderrDiagnostic,
  type NormalizedResult,
  type RetrievalContent,
  type FetchProvider,
} from "@anysearch-cli/retriever";
import { ENV_ALLOW_OVERRIDE, ansProjectHitlPath, ansProjectPiAgentDir, createDomainReloader, parseEnvOverrideSwitch, resolveOutputReserveTokens, resolveUrlPolicy, type Message, type ResearchConfig } from "@anysearch-cli/store";
import type { RetrieverPort, DomainConfigPort, BudgetLedgerPort, Query, RetrievalObservationSink, TaskBudgetScope } from "./ports";
import type { AgentEvent, SummaryRebuildReport } from "./runtime";
import { MemoryPipeline, type MemoryPipelineStorePort } from "./memory-pipeline";
import { SufficiencyEvaluator } from "./sufficiency-gate";
import { SEARCH_MODE_DESCRIPTION } from "./tool-schemas";
import { BUILTIN_FETCH_TOOL, createFetchTool, type FetchStorePort, type FetchTrustRequest } from "./fetch-tool";
import { FETCH_LIMITS, extractUserUrlTickets, searchHandle } from "./fetch-admission";
import { BUILTIN_SEARCH_TOOL, createToolAdmission, resolveFetchRegistration } from "./tool-admission";
import { displaySourceUrl, recordTurnEvidence, resolveContextOccupancy, type PendingToolResultEnrichment } from "./turn-evidence";
import { DomainProbe } from "./domain-reload";
import { resolveTokenReserve, RunBudgetCycle, settleStreamUsage, type BudgetForm } from "./run-budget";
import { RESEARCH_LEDGER_NOTE, researchProtocolText, type ResearchLedger } from "./research-protocol";

/** Strip C0/C1 controls and bidi overrides so a crafted URL cannot rewrite the terminal line. */
function stripControl(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
}

/**
 * The exact text a TOFU prompt shows: every URL the model wants to read, then
 * the one host the ticket would cover. Exported so the user-facing text has a
 * test that does not need a TTY.
 */
export function fetchTrustPrompt(request: FetchTrustRequest): string {
  const lines = request.urls.map((url) => "  - " + stripControl(url)).join("\n");
  return "[anysearch] 模型想读这些网址，但本会话还没有读它们的凭据：\n" + lines + "\n\n" +
    "[anysearch] 信任 " + stripControl(request.domain) + " 这个主机吗？只对本会话的这个主机生效，不写域名配置。[y/N] ";
}

/**
 * The text the host's terminal adapter shows for a `HumanRequest`. Product
 * copy stays in the kernel; reading the terminal belongs to the CLI (#775).
 */
export function humanRequestPrompt(request: HumanRequest): string {
  switch (request.kind) {
    case "fetch-trust":
      return fetchTrustPrompt(request);
    case "url-once":
      return "[anysearch] retrieved-derived URL not on allowlist: " + stripControl(request.url) + " — allow once? [y/N] ";
    default: {
      const unhandled: never = request;
      throw new Error("unhandled HumanRequest: " + String((unhandled as { kind?: unknown }).kind));
    }
  }
}

// Headless deny path: queue the blocked URL for `ans hitl review` recovery.
export function enqueueHitl(record: { url: string; host: string; toolName: string; reason: string; at?: string }, cwd: string): void {
  try {
    const file = ansProjectHitlPath(cwd);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(
      file,
      JSON.stringify({ ...record, at: record.at ?? new Date().toISOString() }) + "\n",
      "utf8",
    );
  } catch { /* fail-open: queue write failure must not crash the agent loop */ }
}

const DEFAULT_AGENT_TIMEOUT_MS = 300_000;
const PARTIAL_ANSWER_NOTICE = "这条回答当时被打断，只留下半截，不要当成完整回答。";

function markPartialAnswer(message: AgentMessage): AgentMessage {
  if (message.role !== "assistant" || message.stopReason !== "aborted") return message;
  // Send only visible text. Unfinished tool calls and reasoning blocks can
  // make a provider reject the next request.
  const textParts = message.content.filter((part) => part.type === "text");
  const firstText = textParts.findIndex((part) => part.text.trim());
  if (firstText === -1) return message;
  // Design: mark the visible text at replay time — PI drops aborted messages
  // from requests, and the saved record still needs the original stop reason.
  const part = textParts[firstText]!;
  textParts[firstText] = { ...part, text: PARTIAL_ANSWER_NOTICE + "\n\n" + part.text };
  return {
    ...message,
    stopReason: "stop",
    content: textParts,
  };
}

/**
 * One failure line for a PI upgrade that broke the hook slot: it names the
 * property and what stops running.
 */
function piHookBroken(reason: string): Error {
  return new Error("agent.finishTurn " + reason +
    " The evidence check and consolidation ride this hook, so the run stops instead of answering without them.");
}

function findPropertyDescriptor(target: object, key: string): PropertyDescriptor | undefined {
  for (let cursor: object | null = target; cursor; cursor = Object.getPrototypeOf(cursor)) {
    const descriptor = Object.getOwnPropertyDescriptor(cursor, key);
    if (descriptor) return descriptor;
  }
  return undefined;
}

/** Which half of the turn shape PI failed to provide, if any. */
function piTurnShapeFault(turn: unknown): "context.messages" | "toolResults" | undefined {
  const shape = turn as { context?: { messages?: unknown }; toolResults?: unknown } | undefined;
  if (!Array.isArray(shape?.context?.messages)) return "context.messages";
  if (!Array.isArray(shape?.toolResults)) return "toolResults";
  return undefined;
}

/**
 * Install the one post-construction hook anysearch keeps: `agent.finishTurn`.
 *
 * `createAgentSession` takes no parameter for it, so the session's own hook is
 * wrapped by assignment. A PI upgrade that freezes the agent, renames the field
 * or keeps it private would turn that assignment into a silent no-op — the
 * evidence check and consolidation would simply stop running. These checks make
 * that an error at install time instead.
 *
 * Returns a counter of how many turns the hook actually ran for; a normal run
 * with zero means PI bypassed it and the run is not a normal answer.
 *
 * Exported for the hook contract test; `run()` is the only production caller.
 */
export function attachPiAgentFinishTurn(
  agent: Agent,
  install: (sessionFinishTurn: FinishTurn) => FinishTurn,
): () => number {
  const descriptor = findPropertyDescriptor(agent, "finishTurn");
  if (!descriptor) throw piHookBroken("is gone: PI renamed it or made it private.");
  const writable = "value" in descriptor ? descriptor.writable === true : typeof descriptor.set === "function";
  if (!writable) throw piHookBroken("is not writable (frozen or read-only).");
  const sessionFinishTurn = agent.finishTurn;
  if (typeof sessionFinishTurn !== "function") {
    throw piHookBroken("is not a function: the AgentSession no longer installs its own hook.");
  }
  let calls = 0;
  const wrapped = install(sessionFinishTurn);
  agent.finishTurn = (turn, signal) => {
    calls++;
    const fault = piTurnShapeFault(turn);
    if (!fault) return wrapped(turn, signal);
    // PI's own hook runs first, so a malformed turn cannot swallow turn_end;
    // then this fails with a name instead of a TypeError from deeper in the
    // wrapper. A rejected promise keeps the return type the hook contract allows.
    return (async () => {
      try {
        await sessionFinishTurn(turn, signal);
      } catch (error) {
        // The shape is the known cause, but PI's hook may have failed for a
        // different reason, so its message goes to the log before the named
        // failure below replaces it.
        writeStderrDiagnostic("[anysearch] PI's own finishTurn threw on a malformed turn: " +
          redactedErrorText(error) + "\n");
      }
      throw piHookBroken("was called without the turn shape (" + fault + ").");
    })();
  };
  return () => calls;
}

/**
 * Put the gate's rewritten tool result into ONE request.
 *
 * Returns undefined when the target tool result is gone: compaction may have
 * dropped it, and then there is nothing to rewrite and no new source the model
 * actually read. Exported for the hook contract test.
 */
export function applyToolResultEnrichment(
  messages: AgentMessage[],
  pending: { toolCallId: string; text: string; urls: string[] },
  addSource: (url: string) => void,
): AgentMessage[] | undefined {
  let applied = false;
  const patched = messages.map((message): AgentMessage => {
    if (message.role !== "toolResult" || message.toolCallId !== pending.toolCallId) return message;
    applied = true;
    for (const url of pending.urls) addSource(url);
    const content = Array.isArray(message.content)
      ? message.content.map((block) => (block.type === "text" ? { ...block, text: pending.text } : block))
      : message.content;
    return { ...message, content };
  });
  return applied ? patched : undefined;
}

// r19 T2 (r18 seal-0 finding): a stop condition other than the wall-clock budget.
// On adversarial questions the model kept re-searching (46–62 calls per question in
// r18) until timeout. Track the URLs each search returns; once `maxNoNewStreak`
// consecutive searches add nothing new, or `maxCalls` searches have run, further
// search calls are blocked and the model is told to answer from what it has.
export const SEARCH_SATURATION_DEFAULTS = { maxCalls: 12, maxNoNewStreak: 2 } as const;

// #996: the domain's `[research]` caps over today's defaults. Either number may
// be overridden; anything absent keeps the constant above, so an empty section
// is the same run as no section at all. Presence also arms the research
// protocol when the domain exposes fetch (#998); the ledger is #1000.
export function resolveSearchLimits(
  research?: ResearchConfig,
): { maxCalls: number; maxNoNewStreak: number } {
  return {
    maxCalls: research?.maxSearches ?? SEARCH_SATURATION_DEFAULTS.maxCalls,
    maxNoNewStreak: research?.maxNoNewStreak ?? SEARCH_SATURATION_DEFAULTS.maxNoNewStreak,
  };
}

// #999: reserve → settle → release keeps parallel search batches under the cap.
// Design: the slot is taken inside the search tool's execute, not in the
// admission hook, because admission has block paths that never reach execute and
// a slot taken there would leak. PI prepares every call in a parallel batch
// before executing any, and starts the next turn only after every result lands,
// so inFlight back to zero is one round for the no-new streak; batches PI runs
// sequentially (fetch present) keep the old per-search counting. A trailing
// release closes the round too, or a mixed batch's fresh flag would leak.
export class SearchSaturation {
  private readonly seen = new Set<string>();
  private callsDone = 0;
  private inFlightCount = 0;
  private streak = 0;
  private roundFresh = false;
  private roundSettled = false;
  constructor(private readonly limits: { maxCalls: number; maxNoNewStreak: number } = SEARCH_SATURATION_DEFAULTS) {}

  /** Completed searches. */
  get calls(): number { return this.callsDone; }
  /** Searches reserved and not yet settled or released. */
  get inFlight(): number { return this.inFlightCount; }
  /** Closed rounds in a row that added no fresh URL. */
  get noNewStreak(): number { return this.streak; }

  reserve(): boolean {
    if (this.callsDone + this.inFlightCount >= this.limits.maxCalls) return false;
    this.inFlightCount++;
    return true;
  }

  settle(urls: string[]): void {
    this.inFlightCount--;
    this.callsDone++;
    let fresh = 0;
    for (const u of urls) if (u && !this.seen.has(u)) { this.seen.add(u); fresh++; }
    if (fresh > 0) this.roundFresh = true;
    this.roundSettled = true;
    if (this.inFlightCount === 0) this.finishRound();
  }

  release(): void {
    this.inFlightCount--;
    if (this.inFlightCount === 0) this.finishRound();
  }

  /** Width-1 helper: reserve then settle, matching one search in its own round. */
  record(urls: string[]): void {
    if (!this.reserve()) return;
    this.settle(urls);
  }

  private finishRound(): void {
    // A round where every search threw or was cancelled is not an empty round.
    if (this.roundSettled) {
      this.streak = this.roundFresh ? 0 : this.streak + 1;
    }
    this.roundFresh = false;
    this.roundSettled = false;
  }

  exhausted(): boolean {
    return this.callsDone >= this.limits.maxCalls || this.streak >= this.limits.maxNoNewStreak;
  }

  reason(): string {
    const why = this.streak >= this.limits.maxNoNewStreak
      ? "the last " + this.streak + " search " + (this.streak === 1 ? "round" : "rounds") + " returned no new results"
      : "the search limit of " + this.limits.maxCalls + " calls was reached";
    return "Search stopped: " + why + ". Do not search again; answer now from the evidence already gathered and state what remains uncertain.";
  }
}

// Wiring-gap diagnostics, deduped per missing-half combination. A stateless MCP
// host builds one runtime per request, so these live at module scope.
const warnedWiring = new Set<string>();

function resolveDomainPolicy(domain: DomainConfigPort, env: NodeJS.ProcessEnv) {
  // DomainConfigPort narrows sources on purpose; the URL arrays live on the
  // loaded domain schema.
  const sources = (domain as { sources?: { urlAllowlist?: string[]; urlDenylist?: string[] } }).sources;
  return resolveUrlPolicy({
    tomlHosts: sources?.urlAllowlist ?? [],
    denyHosts: sources?.urlDenylist ?? [],
    env,
  });
}

/** Test hook: forget which wiring gaps were already announced. */
export function resetWiringWarnings(): void {
  warnedWiring.clear();
}

function warnOnce(key: string, message: string): void {
  if (warnedWiring.has(key)) return;
  warnedWiring.add(key);
  writeStderrDiagnostic(message);
}

/**
 * Name a memory-wiring gap once per process.
 *
 * Both halves absent is normal for a host with no session concept — but it is
 * also exactly the shape that hid #129 for months, so it still gets one line.
 */
function warnMissingMemoryWiring(memory: MemoryWiring): void {
  if (memory.kind === "wired") return;
  const missing = memory.missing;
  if (warnedWiring.has(missing)) return;
  warnedWiring.add(missing);
  // stdout stays protocol-pure for MCP; a dead stderr must not break construction.
  writeStderrDiagnostic(
    "[anysearch] PiAgentRuntime: " + missing + " not supplied — MemoryPipeline NOT constructed; " +
    "RAG and L1/L2 memory injection are disabled for this runtime\n",
  );
}

// #259: index one internal search into the shared research archive.
//
// One writer for both internal retrieval paths (the search tool and the
// sufficiency reround), so the abort rule, the fail-open rule and the warning
// text cannot drift apart. Before this, only the standalone `search_web` tool
// wrote to `retrieval_results`, so a search made inside ans_chat was invisible
// to later turns, other sessions, and `recall_memory`.
//
// Design: a cancelled search is not a completed one (#209), so nothing is
// archived once the caller's signal has aborted. Design: a failed write never
// fails the turn — the archive is an enhancement, not a precondition for
// answering.
async function writeSearchTickets(
  store: FetchStorePort,
  sessionId: string,
  ids: ReadonlyArray<number | null>,
): Promise<boolean> {
  const values = ids.filter(isPositiveWholeInt);
  if (values.length === 0) return true;
  if (typeof store.saveFetchTickets !== "function") return false;
  try {
    await store.saveFetchTickets(sessionId, "search", values.map(String));
    return true;
  } catch (e) {
    writeStderrDiagnostic(
      "[anysearch] fetch ticket write failed: " + redactedErrorText(e) + "\n",
    );
    return false;
  }
}

async function indexSearchResults(
  writer: { store: RunRecordPort; sessionId: string } | undefined,
  results: unknown[] | null | undefined,
  signal?: AbortSignal,
): Promise<Array<number | null> | undefined> {
  if (!writer || signal?.aborted || !results || results.length === 0) return undefined;
  try {
    const withIds = writer.store.saveResultsWithIds;
    if (typeof withIds === "function") {
      // #263: the ids back the summary's dependency. Only the seam that reports
      // them is used here; `saveResults` stays the plain write.
      return await withIds.call(writer.store, writer.sessionId, results as any);
    }
    await writer.store.saveResults(writer.sessionId, results as any);
    return undefined;
  } catch (e) {
    writeStderrDiagnostic(
      "[anysearch] search result indexing failed: " + redactedErrorText(e) + "\n",
    );
    return undefined;
  }
}

/**
 * Attach the archive row ids to the search results the model will read.
 *
 * #263: a summary records which rows it was built from, and a URL alone cannot
 * answer that — one URL may hold a row a correction retired plus a newer row a
 * later fetch wrote. The id is what tells the versions apart, so the id has to
 * travel WITH the result the model sees (the envelope JSON inside the tool
 * result), where `distillGap` can read it back.
 *
 * Copies rather than mutates: `envelope.results` is also handed to the
 * sufficiency gate and to `onResults`, and adding a field to shared objects
 * would leak the annotation into surfaces that never asked for it.
 */
function stampArchiveRowIds(envelope: any, ids: Array<number | null> | undefined, withHandle = false): any {
  const results = envelope?.results;
  if (!ids || !Array.isArray(results)) return envelope;
  return {
    ...envelope,
    results: results.map((r: any, i: number) => {
      const id = ids[i];
      return isPositiveWholeInt(id)
        ? { ...(r ?? {}), archiveRowId: id, ...(withHandle ? { handle: searchHandle(id) } : {}) }
        : r;
    }),
  };
}

// Build the search AgentTool: wraps RetroaererdEngine.search() with TypeBox schema.
// The LLM sees this as a tool it can call to search the web.
export function createSearchTool(
  retriever: RetrieverPort,
  saturation: SearchSaturation,
  span?: RetrievalObservationSink,
  onResults?: (urls: string[], results: NormalizedResult[]) => void,
  // #259: the archive writer for this session, or absent when the runtime has
  // no wired session (nothing is indexed then).
  archive?: { store: ArchiveStorePort; sessionId: string },
  /** Stamp m: handles and write tickets only when the fetch tool is registered. */
  fetchRegistered = false,
): AgentTool {
  return {
    name: BUILTIN_SEARCH_TOOL,
    label: "Search",
    // answer is provider-fulfilled (Exa/Tavily only); no CLI-side
    // synthesis. When no provider supports it, answers=[] and metadata.answersAvailable=false.
    description: "Search the web for information using multiple search engines. Returns fused, deduplicated results with RRF ranking. mode=answer returns provider-generated answers (Exa/Tavily only, unverified) alongside results; answers are provider-side, not synthesized locally.",
    parameters: Type.Object({
      query: Type.String({ description: "The search query" }),
      mode: Type.Optional(Type.Union([
        Type.Literal("fast"),
        Type.Literal("index"),
        Type.Literal("deep"),
        Type.Literal("answer"),
      ], { description: SEARCH_MODE_DESCRIPTION })),
    }),
    execute: async (_toolCallId: string, params: any, signal?: AbortSignal) => {
      if (!saturation.reserve()) {
        return {
          content: [{ type: "text", text: saturation.reason() }],
          details: { resultCount: 0, answerCount: 0, providerAnswers: [] },
          isError: true,
        };
      }
      let settled = false;
      try {
        const q: Query = {
          query: String(params.query),
          mode: (params.mode as "fast" | "index" | "deep" | "answer") || "fast",
          // pass the caller span through so retrieval
          // domain_filter.* audit events + anysearch.outcome land inside the
          // caller's trace (ans_chat path). Single span, multi-event — no
          // sub-spans per agent-loop turn.
          ...(span ? { span } : {}),
          // Design: forward the agent run's active signal into the retrieval
          // query — a cancelled ans_chat then aborts an in-flight internal
          // search through the engine's #209 caller-signal seam.
          ...(signal ? { signal } : {}),
        };
        const rawEnvelope = await retriever.search(q);
        const results = rawEnvelope.results ?? [];
        const urls = results.map((result) => result.url);
        saturation.settle(urls);
        settled = true;
        onResults?.(urls, results);
        // #259: archive this search so a later call — same session or another one —
        // can recall the material instead of searching again.
        // #263: the write also reports which row each result landed in, and those
        // ids are stamped onto the results BELOW — the model reads that JSON, so
        // it is the only place a later summary can recover which version it saw.
        const archiveIds = await indexSearchResults(archive, rawEnvelope.results, signal);
        let ticketWriteOk = true;
        if (fetchRegistered && archive && archiveIds) {
          ticketWriteOk = await writeSearchTickets(archive.store, archive.sessionId, archiveIds);
        }
        const envelope = stampArchiveRowIds(rawEnvelope, archiveIds, fetchRegistered && ticketWriteOk);
        // every retrieved payload crosses the LLM boundary through wrapRetrieved
        // (Anthropic tool_result wire format). The full envelope JSON rides in snippet untruncated
        // ponytail: schema maxLength(4000) is not enforced here; downstream parses via unwrapRetrieved.
        const tagged: RetrievalContent = {
          schema: RETRIEVAL_CONTENT_SCHEMA_URL,
          version: CONTENT_TRUST_SCHEMA_VERSION,
          url: "search://envelope/" + _toolCallId,
          title: q.query,
          snippet: JSON.stringify(envelope),
          source: "engine",
          label: { source: "retrieved", traceId: "search-" + _toolCallId },
          disposal: "accepted",
        };
        const summary = wrapRetrieved(tagged).content[0]!.text;
        return {
          content: [{ type: "text", text: summary }],
          details: {
            resultCount: envelope.results?.length || 0,
            // expose answers + provenance as first-class details.
            answerCount: envelope.answers?.length || 0,
            providerAnswers: envelope.metadata?.providerAnswers ?? [],
          },
        };
      } finally {
        if (!settled) saturation.release();
      }
    },
  };
}

// Build systemPrompt from domain prompts layer.
// Design: a declared `[research]` section arms the research tier. With fetch,
// inject the full protocol (a search-only domain must not be told to read
// pages); without fetch, inject only RESEARCH_LEDGER_NOTE because the ledger
// still prints pages as n/a. Every unarmed domain keeps the exact prompt bytes
// it had before #998.
export function buildSystemPrompt(
  domain: DomainConfigPort,
  options: { hasFetch?: boolean } = {},
): string {
  const prompts = domain.prompts.map(p => p.content).join("\n\n");
  const base = prompts || "You are a helpful research assistant with web search capabilities.";
  if (!domain.research) return base;
  // #1000: an armed no-fetch domain still prints a ledger (pages n/a), so it
  // must still hear that the tool fills in the ledger and the model must not.
  if (!options.hasFetch) return base + "\n\n" + RESEARCH_LEDGER_NOTE;
  const limits = resolveSearchLimits(domain.research);
  return base + "\n\n" + researchProtocolText({
    maxSearches: limits.maxCalls,
    maxNoNewStreak: limits.maxNoNewStreak,
    maxPages: FETCH_LIMITS.maxPages,
    maxUrlsPerCall: FETCH_LIMITS.maxUrlsPerCall,
  });
}

// Filter AgentTools by domain skills.active + hooks.toolWhitelist.
// Exported for the shipped-domain regression test (r19 T1, 2026-10-22).
// Design: the skill→tool mapping is declarative ([skills.toolRequires]), not derived
// — pi-agent-core Skill is a pure prompt carrier and carries no tool binding (#90).
// hooks.toolWhitelist stays the security upper bound. When the domain declares the
// field, the effective set is whitelist ∩ (∪ toolRequires[active skills] ∪ {built-in
// search}) and skills.active becomes a real activation filter. Without the field the
// union is taken as "everything", preserving the pre-toolRequires behavior (an
// explicitly empty map degrades the same way).
export function filterAgentTools(tools: AgentTool[], domain: DomainConfigPort): AgentTool[] {
  return tools.filter((tool) => domainAllowsTool(domain, tool.name));
}

function domainAllowsTool(domain: DomainConfigPort, name: string): boolean {
  if (!domain.hooks || !domain.skills) {
    throw new Error("domain policy is missing hooks/skills");
  }
  const whitelist = new Set(domain.hooks.toolWhitelist);
  const toolRequires = domain.skills.toolRequires;
  const declared = !!toolRequires && Object.keys(toolRequires).length > 0;
  if (!declared) return whitelist.size === 0 || whitelist.has(name);
  const allowed = new Set<string>([BUILTIN_SEARCH_TOOL]);
  for (const skill of domain.skills.active) {
    for (const tool of (Object.hasOwn(toolRequires, skill) ? toolRequires[skill] : [])) allowed.add(tool);
  }
  return (whitelist.size === 0 || whitelist.has(name)) && allowed.has(name);
}

/** 一次运行自己写的行：消息记录 + 研究档案。 */
export interface RunRecordPort {
  append(sessionId: string, message: Message): Promise<void>;
  saveResults(sessionId: string, results: NormalizedResult[]): Promise<void>;
  // #263: 同一次写，顺便带回每行落进哪个档案 id。可选：没有这条缝的 store
  // 只写不回报，摘要的依赖退化成 URL 桥。
  saveResultsWithIds?(sessionId: string, results: NormalizedResult[]): Promise<Array<number | null>>;
}

/** 运行存档的写口：运行记录 + 页/票据。三处用它，写一次名字比抄三遍交集省心。 */
export type ArchiveStorePort = RunRecordPort & FetchStorePort;

/**
 * Design: runtime 自己只写运行记录和页/票据，但它也是 memory pipeline 的
 * 构造点，所以把 pipeline 那几口一并带上。pipeline 的 deps 因此可以保持
 * 只列自己用到的口，不用为了「传得进来」而放宽。
 */
export type RuntimeStorePort = ArchiveStorePort & MemoryPipelineStorePort;

/** Where the run happens: the working directory and the frozen host env. */
export interface HostWiring {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** Which domain loaded, and where its TOML came from (for the run-boundary reloader). */
export interface DomainWiring {
  config: DomainConfigPort;
  /**
   * #306: `declared: false` says the file is the product's own `default`
   * convention rather than a name the operator declared, so an absent file is
   * the legal fallback every other entry also takes.
   */
  source?: { file: string; declared?: boolean; dirs?: string[] };
}

/** The model client and the knobs that describe it. */
export interface ModelWiring {
  model: ModelDescriptor;
  /**
   * The {@link StreamPort}, opaque here on purpose: PI's session machinery also
   * hands this slot a hanging promise in cancellation tests, and the only
   * consumers (pipeline, gate) cast it at their own seam.
   */
  stream: unknown;
  models?: ModelsPort; // catalog lookup for the independent summary model
  /** API key handed to the PI provider registration; never logged. */
  apiKey?: string;
  getApiKey?: () => Promise<string | undefined>;
  /** #113: REAL model context window (LlmSession.contextWindow); undefined = unknown. */
  contextWindow?: number;
  /** PI auto-compaction thresholds (enabled unless explicitly disabled). */
  piCompaction?: { enabled?: boolean; reserveTokens?: number; keepRecentTokens?: number };
}

/** Retrieval: the search port, extra tools, page-read providers and the caller's span. */
export interface RetrievalWiring {
  retriever: RetrieverPort;
  tools?: AgentTool[]; // extra tools beyond search
  /**
   * The page-read providers this host wired, in preference order. The fetch
   * tool is registered only when all four hold: the domain policy allows
   * fetch, this list is non-empty, the archive has the page/ticket seams, and
   * the host has no tool already named `fetch`.
   */
  fetchProviders?: FetchProvider[];
  /** Caller observation span — retrieval audit events land inside it. */
  span?: RetrievalObservationSink;
}

/**
 * The three independent session gates, named as arms:
 * - memory needs `store && sessionId` (PiAgentRuntime's pipeline/archive)
 * - the PI record needs `sessionId && piSessionDir`
 * - the process queue needs `sessionId` alone
 *
 * Every combination the old flat options could express is reachable, except
 * `store` without `sessionId` — a half-wiring that only existed to write FTS
 * rows under the literal "default" (#775).
 */
export type SessionWiring =
  | { kind: "none" }
  | { kind: "serialize"; sessionId: string; lock?: SessionLockWindows }
  | {
    kind: "durable";
    sessionId: string;
    piSessionDir: string;
    lock?: SessionLockWindows;
    requireRecord?: boolean;
  }
  | { kind: "memory"; sessionId: string; store: RuntimeStorePort }
  | {
    kind: "full";
    sessionId: string;
    store: RuntimeStorePort;
    piSessionDir: string;
    lock?: SessionLockWindows;
    requireRecord?: boolean;
  };

/**
 * Which account a run bills, and how hard it enforces it. `session` takes its
 * row id from the session arm; the store gate is unchanged (#178), so a
 * store-less arm keeps billing closed. Only `none` (no row id at all) is
 * refused at construction. `fault` is #302's third state (declared but not
 * established), which stops the run before any controlled call.
 */
export type BudgetWiring =
  | { kind: "unmetered"; reason?: string }
  | { kind: "session"; ledger: BudgetLedgerPort }
  | { kind: "task"; scope: TaskBudgetScope; enforcePerCall?: boolean }
  | { kind: "fault"; reason: string };

/** What the kernel asks a host when a decision needs a person. */
export type HumanRequest =
  | { kind: "fetch-trust"; domain: string; urls: string[] }
  | { kind: "url-once"; url: string };

/** `cannot-ask` means the host has an adapter but cannot show a prompt right now. */
export type AskHuman = (request: HumanRequest, signal?: AbortSignal) => Promise<"yes" | "no" | "cannot-ask">;

/** Per-run observation and cancellation. */
export interface RunWiring {
  // #211: caller cancellation (the MCP request signal for ans_chat). When it
  // aborts, the active Agent is aborted and run() ends without the completion
  // path — no done summary, no FTS sync, no memory consolidation, and no
  // completion-shaped budget settlement. An already-aborted signal starts no
  // provider call and reserves no budget.
  signal?: AbortSignal;
  /** Timeout threshold for the run loop and deadline for a scripted model request. */
  timeoutMs?: number;
  /**
   * Called once, immediately before the provider request is issued (#299).
   * Everything that can refuse a run returns before it; everything the caller
   * sees as output happens after it.
   */
  onRunStart?: () => void;
  /**
   * Include the final answer and its search sources in the done event, and ask
   * the retriever for source URLs (`includeSourceUrls`).
   */
  includeAnswer?: boolean;
}

/**
 * Eight pockets. All are required except `human` and `run`; a host that has no
 * terminal omits `human`, and a host with no per-run observation omits `run`.
 * Every other pocket states its answer instead of leaving a missing field
 * indistinguishable from a switch that was off (#775 / #754).
 */
export interface PiAgentRuntimeOptions {
  host: HostWiring;
  domain: DomainWiring;
  model: ModelWiring;
  retrieval: RetrievalWiring;
  session: SessionWiring;
  budget: BudgetWiring;
  /** Omitted means no terminal adapter: trust is unavailable and URLs go to HITL. */
  human?: AskHuman;
  /** Per-run observation and cancellation; omitted means no signal and no answer sources. */
  run?: RunWiring;
}

/** The one archive writer: `store && sessionId` (§129 keeps that gate). */
export interface ArchiveWiring {
  store: RuntimeStorePort;
  sessionId: string;
}

/**
 * The memory gate names its missing store instead of silently closing: both
 * absent is a supported no-memory runtime, while a session without a store is
 * the shape that hid #129 for months.
 */
export type MemoryWiring =
  | { kind: "wired"; archive: ArchiveWiring }
  | { kind: "none"; missing: "store" | "store and sessionId" };

/** Whether this run can register the built-in fetch tool, and why not. */
export interface FetchWiring {
  registered: boolean;
  allowed: boolean;
  collision: boolean;
  store?: FetchStorePort;
}

/**
 * The five states the old constructor derived from "which field is present".
 * Named once so the run gate, the archive writer, the retrieval scope, the
 * billing route and the fetch registration cannot drift apart.
 */
export interface RuntimeWiring {
  archive?: ArchiveWiring;
  memory: MemoryWiring;
  billingScope?: TaskBudgetScope;
  scopedRetriever: RetrieverPort;
  /** Live: a domain TOML reload changes `allowed` on the next call. */
  fetch: () => FetchWiring;
}

export function resolveWiring(opts: PiAgentRuntimeOptions): RuntimeWiring {
  const session = opts.session;
  // A caller through a cast or plain JS can still hand us an arm with no id;
  // the type says that cannot happen, so refuse instead of writing under "".
  if (session.kind !== "none" && !session.sessionId) {
    throw new Error('session: { kind: "' + session.kind + '" } requires sessionId');
  }
  const store = session.kind === "memory" || session.kind === "full" ? session.store : undefined;
  const sessionId = session.kind === "none" ? undefined : session.sessionId;
  const archive: ArchiveWiring | undefined = store && sessionId ? { store, sessionId } : undefined;
  const memory: MemoryWiring = archive
    ? { kind: "wired", archive }
    : { kind: "none", missing: sessionId ? "store" : "store and sessionId" };

  const budget = opts.budget;
  const run = opts.run;
  const taskBudget = budget.kind === "task" ? budget.scope : undefined;
  // #129/#178: only a registered session row is allowed to ride along. A
  // serialize/durable arm has an id but no store, so it must not thread one.
  const wiredSessionId = store && sessionId ? sessionId : undefined;
  const scopedRetriever: RetrieverPort = wiredSessionId || taskBudget || run?.includeAnswer
    ? {
      search: (q) => opts.retrieval.retriever.search({
        ...q,
        ...(wiredSessionId ? { sessionId: q.sessionId ?? wiredSessionId } : {}),
        taskBudget: taskBudget ?? q.taskBudget,
        ...(run?.includeAnswer ? { includeSourceUrls: true } : {}),
      }),
    }
    : opts.retrieval.retriever;

  // #754: a session form without a session arm has no row id to bill at all.
  // The store still gates the actual billing below (#178): a session arm with
  // an id but no registered row keeps the gate closed, as it always did.
  if (budget.kind === "session" && session.kind === "none") {
    throw new Error('budget: { kind: "session" } needs a session arm; session is "none"');
  }
  const billingScope = taskBudget
    ?? (budget.kind === "session" && store && sessionId
      ? { taskId: sessionId, ledger: budget.ledger }
      : undefined);

  const fetch = (): FetchWiring => {
    const fetchStore = archive?.store;
    const allowed = domainAllowsTool(opts.domain.config, BUILTIN_FETCH_TOOL);
    const collision = (opts.retrieval.tools ?? []).some((tool) => tool.name === BUILTIN_FETCH_TOOL);
    const wiring = !!fetchStore
      && typeof fetchStore.savePage === "function"
      && typeof fetchStore.saveFetchTickets === "function"
      && typeof fetchStore.hasFetchTicket === "function"
      && typeof fetchStore.searchRowForFetch === "function";
    const hasProviders = !!opts.retrieval.fetchProviders?.length;
    return {
      registered: allowed && hasProviders && wiring && !collision,
      allowed,
      collision,
      ...(fetchStore ? { store: fetchStore } : {}),
    };
  };

  return {
    ...(archive ? { archive } : {}),
    memory,
    ...(billingScope ? { billingScope } : {}),
    scopedRetriever,
    fetch,
  };
}

/**
 * Input side of the pre-run token reserve (#188).
 *
 * Reuse resolveContextOccupancy's provider-usage anchor when the context carries
 * one: `lastUsageTokens` is the most recent message_end totalTokens and
 * `messages` is the transcript handed to the run. When both are empty the run
 * is a cold start — which is the normal shape here, because every run builds a
 * fresh pi-agent-core Agent — so fall back to estimating the request that is
 * about to be sent (system prompt + user prompt). An estimate, not a historical
 * rolling average: #186 decision 2 rejects rolling averages as point forecasts.
 */
export function resolveReserveInputTokens(
  lastUsageTokens: number,
  messages: any[],
  prompt: string,
  systemPrompt: string,
): { tokens: number; coldStart: boolean } {
  const anchor = Number(lastUsageTokens) || 0;
  const transcript = Array.isArray(messages) ? messages : [];
  // 1.5.1 folds the system prompt AND the tool declarations into a leading
  // system message inside the session transcript. That message is the request's
  // static head, not carried conversation: counting it as history would skip the
  // cold-start branch and count the tool declarations twice (#258).
  const conversation = transcript.filter((m: any) => m?.role !== "system");
  if (anchor > 0 || conversation.length > 0) {
    // Occupancy covers the carried transcript, but this run's own request is
    // not in it yet: the new prompt and the system head have not been sent,
    // and the call site passes anchor 0. Count both once here, or a resumed
    // turn with a long question and a long system prompt under-reserves and
    // the token cap stops catching it.
    let tokens = resolveContextOccupancy(anchor, conversation);
    try {
      tokens += Math.ceil(estimateTranscriptTokens([{ role: "user", content: prompt }] as any));
      if (systemPrompt) {
        tokens += Math.ceil(estimateTranscriptTokens([{ role: "user", content: systemPrompt }] as any));
      }
    } catch { /* fail-open: the carried-transcript estimate still counts */ }
    return { tokens, coldStart: false };
  }
  let tokens = 0;
  try {
    // The estimator only reads `role`/`content`; wrapping the system prompt in a
    // user-shaped message puts it inside the same character estimate (a "system"
    // role is not an agent message role and would count as 0).
    tokens += Math.ceil(estimateTranscriptTokens([{ role: "user", content: prompt }] as any));
    if (systemPrompt) {
      tokens += Math.ceil(estimateTranscriptTokens([{ role: "user", content: systemPrompt }] as any));
    }
  } catch { /* fail-open: the output reserve alone is still a valid lower bound */ }
  return { tokens, coldStart: true };
}

// Design: same session -> one run at a time, different sessions in parallel —
// one PI record has one writer, and two runs appending to it at once would
// interleave entries. This queue is the in-process half; the cross-process
// half is the file lock in ./session-lock (#266). Both waits share one
// deadline, so a same-session caller hits the same wait cap either way.
const sessionQueues = new Map<string, Promise<void>>();

async function acquireSessionQueue(key: string, deadlineAt: number, signal?: AbortSignal): Promise<() => void> {
  if (sessionQueues.has(key) && Date.now() >= deadlineAt) throw new Error(SESSION_BUSY_MESSAGE);
  const previous = sessionQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  sessionQueues.set(key, tail);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(SESSION_BUSY_MESSAGE)), Math.max(0, deadlineAt - Date.now()));
    timer.unref?.();
    // #259: a caller who gave up while queued must not be held for the whole
    // cap. The wait ends here; run()'s finally releases what was already
    // acquired, and the catch below hands this slot on.
    if (signal) {
      onAbort = () => reject(new Error(SESSION_BUSY_MESSAGE));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    await Promise.race([previous, expired]);
  } catch (e) {
    // Resolve our slot so later waiters chain onto a settled promise instead
    // of hanging on one nobody will ever release; the abandoned request runs
    // nothing, so there is nothing to interleave.
    release();
    void tail.then(() => { if (sessionQueues.get(key) === tail) sessionQueues.delete(key); });
    throw e;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
  return () => {
    release();
    if (sessionQueues.get(key) === tail) sessionQueues.delete(key);
  };
}

// Credential handed to the synthetic provider registration when the caller has
// none of its own. PI refuses a provider with no auth method, but this value
// must never travel onward: pi-ai treats any non-empty apiKey as authoritative
// and would skip the provider's env fallback. streamSimple strips it.
export const PLACEHOLDER_API_KEY = "anysearch-local-stream";

// Historical PI session header marker. PI resolves this relative path against
// the creating process, so record discovery uses the handle across directories.
export const SESSION_RECORD_CWD = "anysearch-session";

function normalizeLedgerQuery(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

function mapSessionEvent(event: any, buffer: AgentEvent[], state: { textSeen: boolean }): string | undefined {
  switch (event.type) {
    case "message_start":
      state.textSeen = false;
      break;
    case "message_update": {
      const mapped = mapAssistantMessageEvent(event.assistantMessageEvent, state);
      if (mapped) buffer.push(mapped);
      return mapped?.type === "text" ? mapped.content : undefined;
    }
    case "tool_execution_start":
      buffer.push({ type: "tool_call", name: event.toolName, args: event.args });
      if (event.toolName === BUILTIN_SEARCH_TOOL) {
        buffer.push({ type: "search", query: String(event.args?.query || "") });
      }
      break;
    case "tool_execution_end":
      buffer.push({ type: "tool_result", name: event.toolName, result: event.result });
      if (event.toolName === BUILTIN_SEARCH_TOOL) {
        buffer.push({ type: "search_result", envelope: event.result });
      }
      break;
  }
  return undefined;
}

export class PiAgentRuntime {
  private opts: PiAgentRuntimeOptions;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cwd: string;
  private readonly taskBudgetSettlements = new Set<Promise<void>>();

  /**
   * #306: an undeclared domain whose TOML is simply gone is the legal fallback,
   * not a fault — `ans search`, `ans consolidate` and `ans doctor` read it the
   * same way. Only a declared name, or a file that is present but unreadable,
   * stops the run. One predicate, so the run gate and the per-call gate cannot
   * drift apart.
   */
  private legalAbsence(failure: { fault: "missing" | "broken" }): boolean {
    return failure.fault === "missing" && this.opts.domain.source?.declared === false;
  }

  private get sessionId(): string | undefined {
    const session = this.opts.session;
    return session.kind === "none" ? undefined : session.sessionId;
  }
  private get sessionStore(): RuntimeStorePort | undefined {
    const session = this.opts.session;
    return session.kind === "memory" || session.kind === "full" ? session.store : undefined;
  }
  private get durableSessionDir(): string | undefined {
    const session = this.opts.session;
    return session.kind === "durable" || session.kind === "full" ? session.piSessionDir : undefined;
  }
  private get sessionLock(): SessionLockWindows | undefined {
    const session = this.opts.session;
    return session.kind === "serialize" || session.kind === "durable" || session.kind === "full"
      ? session.lock
      : undefined;
  }
  private get requireSessionRecord(): boolean {
    const session = this.opts.session;
    return (session.kind === "durable" || session.kind === "full") && session.requireRecord === true;
  }
  private get taskBudget(): TaskBudgetScope | undefined {
    return this.opts.budget.kind === "task" ? this.opts.budget.scope : undefined;
  }
  private get enforcesTaskBudgetPerCall(): boolean {
    return this.opts.budget.kind === "task" && this.opts.budget.enforcePerCall === true;
  }
  private get taskBudgetFault(): string | undefined {
    return this.opts.budget.kind === "fault" ? this.opts.budget.reason : undefined;
  }
  private get runSignal(): AbortSignal | undefined {
    return this.opts.run?.signal;
  }
  private get includeAnswer(): boolean {
    return this.opts.run?.includeAnswer === true;
  }
  /** Shared with the per-run tool admission so the env notice prints once per runtime. */
  private readonly admissionState = { envWarned: false };
  /**
   * The live domain re-read, shared by every run: the epoch a mid-run reload
   * leaves behind and the once-per-runtime absent notice both outlive one run.
   */
  private readonly domainProbe: DomainProbe;
  /**
   * Books of every run that still owes a late write. A host builds one runtime
   * per run, but a reused runtime must not answer "settled" for spend an earlier
   * cancelled run is still paying off.
   */
  private runBudgets: RunBudgetCycle[] = [];
  private pipeline?: MemoryPipeline;
  private gate?: SufficiencyEvaluator;
  // #1000: the armed turn's ledger reader. Rebuilt per run; null when the
  // domain did not declare [research].
  private researchLedgerReader: (() => ResearchLedger | null) | null = null;
  // T2 #177: every internal retrieval (search tool, sufficiency rerounds) goes
  // through this retriever so the wired session handle rides along. The gate
  // mirrors MemoryPipeline (`store && sessionId`): a half-wired runtime stays a
  // no-memory/no-billing runtime instead of hitting budget_ledger's FK on an
  // unregistered session id.
  private get scopedRetriever(): RetrieverPort {
    return this.wiring.scopedRetriever;
  }
  // #259: the cancellation scope of the run currently in progress. Set for the
  // duration of a run; the sufficiency gate reads it so a reround stops when the
  // run does (not only when the caller aborts).
  private activeRunSignal?: AbortSignal;
  // The controller behind `activeRunSignal`, so the outer `run()` exit path can
  // abort it (`.return()` on the consumer generator lands there first).
  private runScopeController?: AbortController;
  // #259: the one archive writer this runtime has — `store && sessionId`, the
  // same gate the pipeline uses. Absent for a half-wired runtime, which then
  // indexes nothing.
  private get archive(): ArchiveWiring | undefined {
    return this.wiring.archive;
  }
  /** The five derived gates, resolved once at construction. */
  private readonly wiring: RuntimeWiring;
  // How much of the memory pipeline's own spend has already been settled, so a
  // repeated flushMemory adds only the new delta instead of billing twice.
  private settledMemoryTokens = 0;
  private settledMemoryCostUsd = 0;
  // #302: the scope every budget reserve/settle in this runtime bills to — the
  // task's own budget when one is wired, the session form otherwise. Defined
  // once here: the run gate, the cap-refresh seam and the memory settlement
  // all read this same rule instead of re-deriving it, because drift between
  // three derivations is exactly how one ledger ends up holding a reservation
  // another ledger settles.
  private get billingScope(): TaskBudgetScope | undefined {
    return this.wiring.billingScope;
  }

  constructor(opts: PiAgentRuntimeOptions) {
    const { env, cwd } = opts.host;
    this.env = env;
    this.cwd = cwd;
    const domainSource = opts.domain.source;
    const domainReloader = domainSource?.file
      ? createDomainReloader(domainSource.file, domainSource.dirs, { forceFirst: true, cwd, env })
      : null;
    this.domainProbe = new DomainProbe({
      ...(domainReloader ? { reload: domainReloader } : {}),
      legalAbsence: (failure) => this.legalAbsence(failure),
      apply: (schema) => { opts.domain.config = schema; },
      warn: (message) => writeStderrDiagnostic(message),
    });
    // acceptance-4: the override switch is a strict enum at EVERY runtime
    // (server, hook, kernel), not just the plugin server. Misset -> throw at startup.
    parseEnvOverrideSwitch(env[ENV_ALLOW_OVERRIDE]);
    this.opts = opts;
    this.wiring = resolveWiring(opts);

    // The wiring's stream slot stays opaque (PI's agent loop and tests hand it
    // shapes that are not the port); this is the one place it is named.
    const streamPort = opts.model.stream as StreamPort;
    const taskStream: StreamPort | undefined = opts.budget.kind === "task" && opts.budget.enforcePerCall
      // The budget wrapper speaks PI's stream shape; it is the one place a
      // budgeted request is counted before dispatch. The pipeline and gate only
      // call it, so the shape it hands back is our port's.
      ? this.budgetedModelStream(streamPort as unknown as StreamFunction, opts.budget.scope) as unknown as StreamPort
      : undefined;
    // constructor internally creates pipeline + gate instances.
    // The caller supplies the wiring; caller opts unchanged.
    // Design: the gate stays exactly `store && sessionId` — narrowing it here
    // would change every startup path, far beyond this boundary (#129).
    // What was missing is not the gate but a TRACE: a root that omitted either
    // half got a pipeline-less runtime with no signal, which is why `ans chat`
    // and `ans_chat` ran without memory for so long. Both-absent remains a
    // supported "no memory" runtime, but it now announces itself instead of
    // degrading silently.
    if (this.wiring.memory.kind === "wired") {
      const memory = this.wiring.memory;
      this.pipeline = new MemoryPipeline({
        store: memory.archive.store,
        models: opts.model.models,
        retriever: this.scopedRetriever,
        domain: opts.domain.config,
        model: opts.model.model,
        streamFn: taskStream ?? streamPort,
        sessionId: memory.archive.sessionId,
        getApiKey: opts.model.getApiKey,
        contextWindow: opts.model.contextWindow,
      });
    } else {
      warnMissingMemoryWiring(this.wiring.memory);
    }
    this.gate = new SufficiencyEvaluator({
      retriever: this.scopedRetriever,
      domain: opts.domain.config,
      streamFn: taskStream ?? streamPort,
      model: opts.model.model,
      getApiKey: opts.model.getApiKey,
      // #259: the reround indexes into the same archive as the search tool.
      // Same gate as the pipeline above (store + sessionId); a half-wired
      // runtime writes nothing, so it cannot seed rows the recall path would
      // then treat as shared material.
      //
      // The write checks the scope the gate hands in, captured for that
      // evaluation. It must NOT re-read `activeRunSignal` here: an abort clears
      // that field, so the re-read would come back `undefined` and the write
      // would go through — the hole this guard exists to close.
      ...(this.archive
        ? { archive: (results: unknown[], signal?: AbortSignal) => this.archiveReround(results, signal) }
        : {}),
    });
  }

  /**
   * Archive a sufficiency reround's fresh results, then give them the same
   * `m:<rowId>` handles and search tickets the search tool gives its own.
   * The model sees these results in the merged envelope; without a ticket a
   * fetch call would reject a URL it just read.
   */
  private async archiveReround(results: unknown[], signal?: AbortSignal): Promise<void> {
    const ids = await indexSearchResults(this.archive, results, signal);
    if (!ids || signal?.aborted) return;
    const items = results as Array<{ handle?: string; archiveRowId?: number }>;
    // Row ids are unconditional; only a usable fetch ticket adds the handle.
    ids.forEach((id, index) => {
      if (isPositiveWholeInt(id) && items[index]) items[index].archiveRowId = id;
    });
    if (!this.fetchEligible()) return;
    const store = this.archive!.store;
    if (!await writeSearchTickets(store, this.archive!.sessionId, ids)) return;
    ids.forEach((id, index) => {
      if (isPositiveWholeInt(id) && items[index]) items[index].handle = searchHandle(id);
    });
  }

  private fetchEligible(): boolean {
    return this.wiring.fetch().registered;
  }

  // run returns AsyncIterable<AgentEvent>, mapping PI session events.
  // Serialization: same session -> one run at a time (the process-local queue
  // above plus the cross-process file lock); different sessions run in
  // parallel. The file lock only exists when the PI record is durable (#258):
  // an in-memory session cannot be shared with another process in the first
  // place (#266).
  async *run(input: string | undefined, attempt?: ChatAttemptContext): AsyncIterable<AgentEvent> {
    if (this.runSignal?.aborted) return;
    const key = this.sessionId ?? "";
    // Design: the queue and file lock share one deadline — the default is an
    // immediate refusal in either process. An explicit wait cap must not be
    // spent twice, once on the queue and again on the file lock. Both paths
    // surface contention as an error event, like every other run failure.
    const windows = resolveSessionLockWindows(this.sessionLock);
    const deadlineAt = Date.now() + windows.waitMs;
    let releaseQueue: () => void = () => {};
    let releaseLock: (() => void) | undefined;
    try {
      if (key) releaseQueue = await acquireSessionQueue(key, deadlineAt, this.runSignal);
      if (this.durableSessionDir && key) {
        // The run lock's own recursive mkdir would create the session
        // directory with the process umask; make it private first.
        ensurePrivateSessionDir(this.durableSessionDir);
        const lockPath = join(this.durableSessionDir, SESSION_LOCKS_DIRNAME, piSessionKey(key) + ".lock");
        // The lock gets whatever is left of the shared budget, so the two
        // waits never add up past the cap.
        releaseLock = await acquireSessionLock(lockPath, {
          staleMs: windows.staleMs,
          waitMs: Math.max(0, deadlineAt - Date.now()),
        });
      }
      yield* this.runInternal(input, attempt);
    } catch (e) {
      yield { type: "error", message: e instanceof Error ? e.message : String(e) };
    } finally {
      // #259: a consumer that stops reading (`.return()`) lands HERE first —
      // before runInternal's own finally runs. Closing the run's cancellation
      // scope now is what stops an in-flight reround from archiving after
      // nobody is waiting for the answer.
      try { this.runScopeController?.abort("consumer stopped reading"); } catch { /* already aborted */ }
      this.activeRunSignal = undefined;
      this.runScopeController = undefined;
      releaseLock?.();
      releaseQueue();
    }
  }

  private async *runInternal(input: string | undefined, attempt?: ChatAttemptContext): AsyncIterable<AgentEvent> {
    this.researchLedgerReader = null;
    // #211: a signal that is already aborted means the caller gave up before
    // this run began. Do not start a provider call, reserve budget, or touch
    // session state for a request nobody is waiting for.
    const callerSignal = this.runSignal;
    if (callerSignal?.aborted) return;

    // #259: one cancellation scope for this run. It covers the caller's abort
    // AND the runtime's own stop (the consumer closing the stream, the wall-clock
    // timeout, an early return). Anything that keeps working after a stop — the
    // sufficiency reround in particular — checks this instead of the caller
    // signal, which is absent on those paths and would let a late reround write
    // rows into a database other sessions read.
    const runAbort = new AbortController();
    this.activeRunSignal = runAbort.signal;
    this.runScopeController = runAbort;
    const runScope = (): AbortSignal => runAbort.signal;
    const stopRunScope = (reason: string): void => {
      try { runAbort.abort(reason); } catch { /* already aborted */ }
      if (this.activeRunSignal === runAbort.signal) this.activeRunSignal = undefined;
      if (this.runScopeController === runAbort) this.runScopeController = undefined;
    };
    // A caller-signal abort has to reach the scope as well, and it may arrive
    // before `cancelRun` is installed below; wire it here so the window is
    // closed from the very start of the run. Named so the exit path can remove
    // it: an unremoved listener would pile up on a long-lived signal.
    const onCallerAbort = (): void => { runAbort.abort("caller cancelled"); };
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

    // SECURITY: timeout to prevent agent loop hang (CWE-400, CWE-840).
    // ponytail: 5-minute default, override via opts.run.timeoutMs.
    const timeoutMs = this.opts.run?.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS;
    const startTime = Date.now();
    const timedOut = () => Date.now() - startTime > timeoutMs;

    // #188/#306: re-read the Active Domain at the run boundary. A change swaps
    // the config this run obeys; a failed read stops the run before any
    // controlled call, unless an undeclared domain's file is simply absent.
    const domainProbe = this.domainProbe.atRunStart();
    if (!domainProbe.ok) {
      callerSignal?.removeEventListener("abort", onCallerAbort);
      stopRunScope("domain constraint fault");
      yield { type: "error", message: domainProbe.message, reason: "domain-not-established" };
      return;
    }

    // `store` is not destructured: the billing gate reads the constructor's
    // billingScope (#302) and the FTS sync reads this.sessionStore directly, so
    // the local would be an unused binding.
    const domain = this.opts.domain.config;
    const { model, stream: streamFn } = this.opts.model;
    const sessionId = this.sessionId;
    const taskBudget = this.taskBudget;
    const perCallBudget = this.enforcesTaskBudgetPerCall ? taskBudget : undefined;
    // Read live by the books below: the question reaches the record mid-run,
    // while PI's startup compaction can already be asking the model.
    let questionWritten = false;
    let budgetForm: BudgetForm = "session";
    if (taskBudget) budgetForm = "task";
    if (perCallBudget) budgetForm = "task-per-call";
    const budget = new RunBudgetCycle({
      ...(this.billingScope ? { scope: this.billingScope } : {}),
      form: budgetForm,
      questionWritten: () => questionWritten,
    });
    // Keep an earlier run's books while its late write is in flight, or failed
    // and nobody has been told yet: the drain reads every one of them.
    this.runBudgets = this.runBudgets.filter((books) => books.needsDrain());
    this.runBudgets.push(budget);

    // #302: a declared task budget that could not be established stops the run
    // before any controlled call. S9 keeps three states apart — undeclared
    // (run unmetered), established (enforce), declared-but-failed (stop) — and
    // failing open here would turn a broken registry into an unmetered chat,
    // exactly the hole this ticket closes. No session work has happened yet at
    // this point, so there is nothing to dispose or settle; stopRunScope runs
    // before the yield so a consumer that returns at the error event still
    // leaves a closed scope behind.
    if (this.taskBudgetFault) {
      stopRunScope("task budget fault");
      yield {
        type: "error",
        message:
          "Task budget not established: " + this.taskBudgetFault +
          ". The run was not started; no provider call was made.",
        reason: "budget-not-established",
      };
      return;
    }

    // Build tools: search tool + any extra tools, filtered by domain.
    const limits = resolveSearchLimits(domain.research);
    const saturation = new SearchSaturation(limits);
    const sources = new Set<string>();
    // #1000: raw tool-event counts for the research ledger. Queries pair by
    // toolCallId (start carries the args, end carries success and duration).
    const ledgerCounts = {
      queries: new Set<string>(),
      hosts: new Set<string>(),
      pagesRead: 0,
      failed: 0,
    };
    const pendingQueries = new Map<string, string>();
    // Decide fetch registration before search or user tickets are written, so
    // no handle exists for a tool the model cannot call.
    const fetchState = this.wiring.fetch();
    const fetchStore = fetchState.store;
    const extraTools = this.opts.retrieval.tools || [];
    const fetchRegistered = resolveFetchRegistration({
      state: fetchState,
      hasProviders: !!this.opts.retrieval.fetchProviders?.length,
      warn: warnOnce,
    });
    const searchTool = createSearchTool(this.scopedRetriever, saturation, this.opts.retrieval.span, (urls, results) => {
      // Hosts count even when the turn does not keep an answer source list
      // (interactive chat): the ledger is independent of includeAnswer.
      for (const url of urls) {
        try {
          const host = new URL(url).hostname.toLowerCase();
          if (host) ledgerCounts.hosts.add(host);
        } catch { /* non-URLs do not name a domain */ }
      }
      if (!this.includeAnswer) return;
      for (const result of results) {
        const url = displaySourceUrl(result);
        if (url) sources.add(url);
      }
    }, this.archive, fetchRegistered);
    let fetchTool: AgentTool | undefined;
    const human = this.opts.human;
    if (fetchRegistered && this.archive && fetchStore) {
      fetchTool = createFetchTool({
        store: fetchStore,
        sessionId: this.archive.sessionId,
        providers: this.opts.retrieval.fetchProviders!,
        // Read `this.opts.domain.config` here, not a captured schema: a reload
        // replaces that property and the next read must see it.
        policy: () => {
          const resolved = resolveDomainPolicy(this.opts.domain.config, this.env);
          return { allow: resolved.allow, deny: resolved.deny };
        },
        ...(this.billingScope ? { ledger: this.billingScope.ledger, budgetId: this.billingScope.taskId } : {}),
        ...(this.opts.retrieval.span ? { span: this.opts.retrieval.span } : {}),
        ...(human
          ? {
            confirmTrust: async (request: FetchTrustRequest, signal?: AbortSignal) => {
              const answer = await human({ kind: "fetch-trust", domain: request.domain, urls: [...request.urls] }, signal);
              if (answer === "yes") return true;
              if (answer === "no") return false;
              return undefined;
            },
          }
          : {}),
      });
    }
    const allTools = [searchTool, ...(fetchTool ? [fetchTool] : []), ...extraTools];
    const activeTools = filterAgentTools(allTools, domain);

    // The domain's prompt layer becomes the session system prompt.
    // Only the kernel's own registered fetch tool counts; a host tool with the
    // same name wins the collision and never follows the m:<rowId> contract.
    const hasFetch = fetchTool !== undefined && activeTools.includes(fetchTool);
    const systemPrompt = buildSystemPrompt(domain, { hasFetch });
    // #1000: [research] present arms the ledger for this turn; the protocol
    // still needs fetch, but the ledger prints without it (pages show n/a).
    if (domain.research) {
      const pageCap = hasFetch ? FETCH_LIMITS.maxPages : null;
      const quota = { searches: limits.maxCalls, pages: pageCap };
      this.researchLedgerReader = () => ({
        quota,
        searches: saturation.calls,
        queries: ledgerCounts.queries.size,
        pagesRead: ledgerCounts.pagesRead,
        pageCap,
        hosts: ledgerCounts.hosts.size,
        failed: ledgerCounts.failed,
      });
    }

    // Token/USD budget tracking (amended #103):
    // accumulated from message_end events, settled at the end of the run.
    const usageTotals = emptyUsageTotals();
    // #188 (CodeRabbit): distinguish "provider reported zero" from "abort cut the
    // final usage chunk off". Only an actual assistant usage report counts as a
    // genuine zero; missing usage after abort is reconciled conservatively.
    let usageReported = false;

    // Event buffer: collect events from subscribe() to yield them.
    const eventBuffer: AgentEvent[] = [];
    let resolveEvent: (() => void) | null = null;
    let agentDone = false;
    let agentError: string | null = null;
    // #211: set by the caller-signal listener below. It gates the event loop
    // and the completion path (settlement, FTS sync, done summary), so a
    // cancelled chat is never recorded as a finished run.
    let callerCancelled = false;
    const wakeGenerator = () => {
      if (resolveEvent) {
        const wake = resolveEvent;
        resolveEvent = null;
        wake();
      }
    };

    // What the sufficiency gate wants to change for the NEXT request, scoped to
    // this run: only the rewritten tool-result text, keyed by tool call. PI
    // rebuilds the request from the session record and may compact there, so
    // handing it a whole message array would resurrect history compaction just
    // removed; the `context` handler below applies this on top of the projection.
    let pendingToolResultEnrichment: PendingToolResultEnrichment | null = null;

    // #913: the gate's rewritten tool result, applied to ONE request. The
    // pending value describes the turn that just ended, so it is consumed on
    // the next request either way.
    const applyPendingToolResultEnrichment = (messages: AgentMessage[]): AgentMessage[] | undefined => {
      const pending = pendingToolResultEnrichment;
      if (!pending) return undefined;
      pendingToolResultEnrichment = null;
      return applyToolResultEnrichment(messages, pending, (url) => sources.add(url));
    };

    // Full PI SDK session. The provider registration below routes every model
    // call back through the caller's streamFn, so auth/baseUrl stay owned by
    // llm-init while session persistence, resume, compaction and accounting come
    // from pi-coding-agent (#258).
    const cwd = this.cwd;
    const baseModel = (model ?? {}) as any;
    const modelId = typeof baseModel.id === "string" && baseModel.id ? baseModel.id : "anysearch-model";
    const api = typeof baseModel.api === "string" && baseModel.api ? baseModel.api : "openai-completions";
    // The declared window is what the session, the compaction trigger and the
    // budget estimate all read. An unknown custom endpoint falls back to the
    // absolute 128K floor; nothing is promoted to 1M.
    const contextWindow =
      this.opts.model.contextWindow && this.opts.model.contextWindow > 0
        ? this.opts.model.contextWindow
        : (Number(baseModel.contextWindow) > 0 ? Number(baseModel.contextWindow) : 128000);
    const sdkProviderId = "anysearch";
    const persistentDir = this.durableSessionDir && sessionId ? this.durableSessionDir : undefined;
    let sessionManager: import("@earendil-works/pi-coding-agent").SessionManager;
    let turnStarted = false;
    let partialAnswer: AssistantMessage | undefined;
    let partialText = "";
    let recordWriteError: Error | undefined;
    // The 0700 directory is the real protection; this chmod only repairs an
    // old record file. A fresh record is created on the first user message, so
    // message_end is the pass that actually tightens it.
    const restrictSessionRecord = (): void => {
      try {
        const recordPath = sessionManager.getSessionFile();
        if (recordPath && existsSync(recordPath)) chmodSync(recordPath, 0o600);
      } catch { /* best effort */ }
    };
    const writeSessionRecord = (append: () => void): void => {
      if (recordWriteError) throw recordWriteError;
      try {
        append();
        restrictSessionRecord();
      } catch (error) {
        recordWriteError = error instanceof Error ? error : new Error(String(error));
        const path = sessionManager.getSessionFile();
        try {
          if (path && sessionId) {
            // PI can catch the error and append its own error message. Remove
            // an unfinished entry first so that append starts on a new line.
            const verdict = judgePiSessionRecord(path, sessionId);
            if (!verdict.ok) throw new Error(verdict.message);
            if (verdict.tornTail && !repairPiSessionTornTail(path, verdict)) throw recordWriteError;
          }
        } catch {
          // If the file cannot be repaired, detach PI's writer. A later open
          // can still cut off the unfinished last line.
          try { session.dispose(); } catch { /* already disposed */ }
          agentDone = true;
          wakeGenerator();
        }
        throw recordWriteError;
      }
    };
    const openProviderStream: StreamFunction = (providerModel, context, options) => {
      if (persistentDir && questionWritten && !turnStarted) {
        writeSessionRecord(() => sessionManager.appendCustomEntry(PI_TURN_STARTED));
        turnStarted = true;
      }
      // The kernel speaks our port; PI's agent loop speaks this shape. Crossing
      // back here is the same seam `llm-init` owns on the way in.
      return (streamFn as StreamFunction)(providerModel, context, options);
    };
    const providerStream = perCallBudget
      ? this.budgetedModelStream(openProviderStream, perCallBudget, () => budget.takeQuestionReservation())
      : openProviderStream;
    // The one place the PI SDK is loaded: a run is the only thing that needs it.
    const sdk = await loadPiCodingAgent("agent");
    const modelRuntime = await sdk.ModelRuntime.create({ modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
    // Design: register a synthetic provider whose streamSimple is a thin bridge
    // back to the caller's streamFn — auth, base URL and wire format stay owned
    // by llm-init (one place decides what endpoint is talked to), while PI
    // gains a model it can budget, compact and report against.
    modelRuntime.registerProvider(sdkProviderId, {
      name: "AnySearch",
      // Required by the provider composer even though streamSimple below never
      // dials it; the real endpoint stays on the llm-init model.
      baseUrl: typeof baseModel.baseUrl === "string" && baseModel.baseUrl ? baseModel.baseUrl : "http://127.0.0.1:1/v1",
      // Placeholder credential: the provider composer refuses a provider with
      // no auth method, and our streamFn resolves the real key itself.
      //
      // It must never reach the caller's streamFn, though: pi-ai treats a
      // non-empty `apiKey` as authoritative and skips the provider's own env
      // fallback (getClientApiKey returns it as-is), so forwarding this
      // placeholder would shadow OPENAI_API_KEY and break catalog auth.
      // streamSimple below therefore drops it again. Never printed.
      apiKey: this.opts.model.apiKey || PLACEHOLDER_API_KEY,
      api,
      models: [{
        id: modelId,
        name: typeof baseModel.name === "string" ? baseModel.name : modelId,
        api,
        input: Array.isArray(baseModel.input) ? baseModel.input : ["text"],
        cost: baseModel.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: Boolean(baseModel.reasoning),
        contextWindow,
        maxTokens: Number(baseModel.maxTokens) > 0 ? Number(baseModel.maxTokens) : 8192,
      }],
      // Ignore the registered model: the stream function owns auth and wire
      // config, so catalog and custom-endpoint paths behave identically. The
      // placeholder apiKey PI resolved for this synthetic provider is stripped
      // for the same reason — the caller's own auth must win.
      streamSimple: (_model, context, options) => {
        runScope().throwIfAborted();
        options?.signal?.throwIfAborted();
        // PI writes the question before asking the model. Startup compaction can
        // call a model earlier, before there is a new question to mark.
        if (recordWriteError) throw recordWriteError;
        if (questionWritten) {
          partialAnswer = undefined;
          partialText = "";
        }
        const forwarded = options && typeof options === "object"
          ? { ...options, apiKey: PLACEHOLDER_API_KEY === options.apiKey ? undefined : options.apiKey }
          : options;
        const signal = perCallBudget
          ? AbortSignal.any(options?.signal ? [runScope(), options.signal] : [runScope()])
          : forwarded?.signal;
        return providerStream(baseModel, context, perCallBudget ? { ...forwarded, signal } : forwarded);
      },
    });
    const sdkModel = modelRuntime.getModel(sdkProviderId, modelId);
    if (!sdkModel) throw new Error("PI provider registration did not expose " + modelId);

    // Design: a session handle plus a session dir means PI keeps an append-only
    // record and a later run with the same handle resumes it; without either
    // there is nothing to key a record on, so the session stays in memory.
    const agentDir = persistentDir ? join(persistentDir, "agent") : ansProjectPiAgentDir(cwd);
    let interruptedQuestion: string | undefined;
    if (persistentDir) {
      ensurePrivateSessionDir(persistentDir);
      const piKey = piSessionKey(sessionId!);
      // PI resolves the old relative header cwd against the creating process.
      // Search the record directory by key so another process can resume it.
      const found = findPiSessionRecord(persistentDir, sessionId!);
      if (!found && this.requireSessionRecord) {
        throw new Error("找不到这段会话的对话记录，本次没有发送问题。");
      }
      // Design: PI's loader skips a malformed line and keeps going, so a broken
      // record would be resumed as a shorter history than the user remembers.
      // The whole file is judged before PI opens it (#316): parse every line,
      // check the format version, check identity three ways, and refuse an
      // event kind this build does not know. The run lock is already held here,
      // so the torn-tail repair below cannot race another writer.
      if (found) {
        const verdict = judgePiSessionRecord(found, sessionId!);
        if (!verdict.ok) throw new Error(verdict.message + "。本次没有发送问题，原文件未改动。");
        // A last line with no newline is the tail of an append that died. It
        // carries no fact, so it is cut off before PI appends behind it —
        // otherwise every later line lands after a fragment no reader can
        // parse and one failed write locks the conversation forever.
        if (verdict.tornTail) repairPiSessionTornTail(found, verdict);
      }
      sessionManager = found
        ? sdk.SessionManager.open(found, persistentDir, cwd)
        : sdk.SessionManager.create(SESSION_RECORD_CWD, persistentDir, { id: piKey });
      // PI can create a fresh record if the path vanishes while it is opening.
      // Recheck its id before handing any history or question to the model.
      if (found && sessionManager.getHeader()?.id !== piKey) {
        throw new Error("对话记录打开后发生变化，本次没有发送问题。");
      }
      restrictSessionRecord();
      if (found) {
        const interrupted = attempt?.recoverInterruptedTurn?.(sessionManager);
        interruptedQuestion = interrupted?.question;
        const notice = attempt?.recoverInterruptedTurn ? interrupted?.notice : attempt?.recoverRecord?.(sessionManager);
        if (notice) {
          try {
            yield { type: "session_recovery", notice };
          } finally {
            // The caller may stop after reading the notice, before PI starts.
            callerSignal?.removeEventListener("abort", onCallerAbort);
          }
          if (callerSignal?.aborted) return;
          callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
        }
      }
    } else {
      sessionManager = sdk.SessionManager.inMemory(cwd);
    }
    if (input === undefined) {
      if (!interruptedQuestion?.trim()) {
        callerSignal?.removeEventListener("abort", onCallerAbort);
        stopRunScope("no interrupted question");
        yield { type: "error", message: interruptedQuestion === undefined
          ? "这段会话没有被打断的问题。"
          : "上一轮的记录里没有可重问的文字。" };
        return;
      }
      input = interruptedQuestion;
    }
    // URLs the user typed become this session's `user` tickets before
    // the model can call fetch. The ticket survives the turn, so a later turn
    // can still read a link the user pasted earlier.
    if (this.archive && fetchRegistered) {
      try {
        const tickets = extractUserUrlTickets(typeof input === "string" ? input : "");
        if (tickets.length > 0) {
          await this.archive.store.saveFetchTickets?.(this.archive.sessionId, "user", tickets);
        }
      } catch (e) {
        writeStderrDiagnostic(
          "[anysearch] user fetch tickets not written: " + redactedErrorText(e) + "\n",
        );
      }
    }
    const piCompaction = this.opts.model.piCompaction ?? {};
    // One admission per run: saturation and fetch registration are per-run
    // facts; the env-override notice stays once per runtime through `state`.
    const admit = createToolAdmission({
      readPolicy: () => resolveDomainPolicy(this.opts.domain.config, this.env),
      fetchRegistered,
      saturation,
      ...(human ? { ask: (url: string, signal?: AbortSignal) => human({ kind: "url-once", url }, signal) } : {}),
      enqueue: (record) => enqueueHitl(record, this.cwd),
      warn: writeStderrDiagnostic,
      state: this.admissionState,
      probeDomain: () => this.domainProbe.atToolCall(),
    });
    const settingsManager = sdk.SettingsManager.inMemory({
      compaction: {
        enabled: piCompaction.enabled ?? true,
        reserveTokens: piCompaction.reserveTokens ?? 16384,
        keepRecentTokens: piCompaction.keepRecentTokens ?? 20000,
      },
    });

    // PI's own compaction is a real provider call, so it gets its own ledger
    // rather than being folded into the run's assistant calls. accumulateUsage
    // applies the same cost-provenance rule as the main run.
    const compactionUsage = emptyUsageTotals();
    // Every message finalized in this run. The FTS sync uses this instead of the
    // whole resumed transcript, which would duplicate rows on every call.
    const runMessages: Array<{ role?: string; content?: unknown }> = [];

    // The runtime's memory injection, tool policy and accounting ride the
    // official extension seam. AgentSession owns the turn loop, so wrapping its
    // hooks (rather than re-implementing them) is what keeps compaction and
    // boundary handling from PI intact.
    const controlFactory: import("@earendil-works/pi-coding-agent").ExtensionFactory = (pi) => {
      // Called before every provider request; PI restores system messages
      // afterwards, so the injected block never accumulates in the record. The
      // reround's rewritten tool result goes in first, so memory injection sees
      // the same transcript the model will.
      pi.on("context", async (event) => {
        const enriched = applyPendingToolResultEnrichment(event.messages);
        const messages = enriched ?? event.messages;
        if (!this.pipeline) return enriched ? { messages: enriched } : undefined;
        const injected = await this.pipeline.inject(messages as any);
        return { messages: injected as any };
      });
      pi.on("context_with_system", (event) => ({ messages: event.messages.map(markPartialAnswer) }));
      pi.on("session_before_compact", (event) => {
        const preparation = event.preparation;
        preparation.messagesToSummarize = preparation.messagesToSummarize.map(omitPartialAnswerFromSummary);
        preparation.turnPrefixMessages = preparation.turnPrefixMessages.map(omitPartialAnswerFromSummary);
      });
      pi.on("tool_call", async (event, ctx) => {
        // The prompt stops on either cancellation: PI aborting the call and
        // the run's own teardown (#259).
        const signal = ctx?.signal ? AbortSignal.any([runScope(), ctx.signal]) : runScope();
        return admit({
          input: event.input,
          toolName: event.toolName,
          userText: typeof input === "string" ? input : "",
          signal,
        });
      });
      // #103: accounting from the official message_end event. Absent usage stays
      // absent so a later report can say "unavailable" instead of "free".
      pi.on("message_end", async (event) => {
        const message = event.message as any;
        accumulateUsage(usageTotals, message);
        if (message?.role === "assistant" && message?.usage) usageReported = true;
        if (message?.role !== "system") runMessages.push(message);
        return undefined;
      });
    };

    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      systemPrompt,
      // Zero host discovery: no extensions, skills, prompts, themes, or
      // AGENTS.md from the operator's environment (#258).
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [{ name: "anysearch-control", factory: controlFactory }],
    });
    await resourceLoader.reload();

    const customTools = activeTools as unknown as import("@earendil-works/pi-coding-agent").ToolDefinition[];
    const recordedTools = persistentDir ? customTools.map((tool) => ({
      ...tool,
      execute(...args: Parameters<typeof tool.execute>) {
        runScope().throwIfAborted();
        // PI has accepted the call and checked its arguments and policy by
        // the time it invokes execute. A request alone does not mean it ran.
        if (turnStarted) {
          args[2]?.throwIfAborted();
          writeSessionRecord(() => sessionManager.appendCustomEntry(PI_TOOL_STARTED, { id: args[0], name: tool.name }));
        }
        return tool.execute(...args);
      },
    })) : customTools;
    const created = await sdk.createAgentSession({
      cwd,
      agentDir,
      modelRuntime,
      model: sdkModel,
      thinkingLevel: "off",
      settingsManager,
      resourceLoader,
      sessionManager,
      // The whitelist-filtered set is both the executable set and the declared
      // set, so PI cannot expose a tool the domain excluded.
      customTools: recordedTools,
      tools: activeTools.map((t) => t.name),
    });
    const session = created.session;
    const agent = session.agent;

    // Design: `finishTurn` is the only post-construction hook — a request
    // snapshot taken in another hook is replaced by PI's own rebuild, so the
    // gate's rewritten tool result rides the official `context` event instead.
    // The install checks make a PI upgrade that breaks this slot fail loudly.
    const finishTurnCalls = attachPiAgentFinishTurn(agent, (sessionFinishTurn): FinishTurn => async (turn, signal) => {
      const evidence = await recordTurnEvidence(
        {
          messages: turn.context.messages,
          toolResults: turn.toolResults,
          signal,
          runSignal: runScope(),
          lastUsageTokens: usageTotals.lastTotalTokens,
          includeAnswer: this.includeAnswer,
        },
        {
          ...(this.gate ? { gate: this.gate } : {}),
          ...(this.pipeline ? { pipeline: this.pipeline } : {}),
        },
      );
      if (evidence.kind === "end") return { action: "end" as const };
      if (evidence.pending) pendingToolResultEnrichment = evidence.pending;
      // FinishTurn may resolve to void; the loop only reads a decision, so
      // normalize it to `undefined` before handing it back.
      const decision = await sessionFinishTurn(turn, signal);
      if (decision === undefined) return undefined;
      return decision;
    });

    // session events -> our AgentEvent types.
    // text mapping delegated to mapAssistantMessageEvent (pure, tested).
    const mapState = { textSeen: false };
    let finalAnswer: AssistantMessage | undefined;
    session.subscribe((event: any) => {
      // #1000: read raw tool events before mapping drops toolCallId/durationMs.
      if (event.type === "tool_execution_start" && event.toolName === BUILTIN_SEARCH_TOOL
        && typeof event.toolCallId === "string") {
        pendingQueries.set(event.toolCallId, String(event.args?.query ?? ""));
      }
      if (event.type === "tool_execution_end") {
        // #995: failed counts every tool, including host-registered ones.
        if (event.isError === true) ledgerCounts.failed++;
        if (event.toolName === BUILTIN_SEARCH_TOOL) {
          const query = pendingQueries.get(event.toolCallId) ?? "";
          pendingQueries.delete(event.toolCallId);
          // #995: durationMs is the signal that the call really ran; PI omits
          // it when a call was cut before execution.
          if (event.isError !== true && event.durationMs !== undefined) {
            const normalized = normalizeLedgerQuery(query);
            if (normalized) ledgerCounts.queries.add(normalized);
          }
        } else if (event.toolName === BUILTIN_FETCH_TOOL) {
          // Fetch early-exit paths omit pagesRead; the latest successful count
          // is the max, and a missing field must not reset it.
          const read = event.result?.details?.pagesRead;
          if (typeof read === "number" && Number.isFinite(read) && read > ledgerCounts.pagesRead) {
            ledgerCounts.pagesRead = read;
          }
        }
      }
      // PI's own compaction is a real provider call: count it separate from the
      // run's assistant calls so the report can name both.
      if (event.type === "compaction_end" && event.result?.usage) {
        accumulateUsage(compactionUsage, { role: "assistant", usage: event.result.usage });
      }
      if (event.type === "message_end") {
        // The user message is the first entry PI flushes to disk; tighten the
        // record in the same tick that write happened.
        if (event.message?.role === "user") {
          questionWritten = true;
          if (persistentDir) restrictSessionRecord();
        }
        if (event.message?.role === "assistant") {
          finalAnswer = event.message;
          if (event.message.stopReason !== "aborted" && event.message.stopReason !== "error") {
            partialAnswer = undefined;
            partialText = "";
          }
        }
      }
      // Design: keep the streamed text separately — PI can replace the draft
      // with an empty error when an aborted request unwinds.
      const delta = mapSessionEvent(event, eventBuffer, mapState);
      if (delta && event.message?.role === "assistant") {
        partialAnswer = event.message;
        partialText += delta;
      }
      if (event.type === "agent_end") agentDone = true;
      if (event.type === "error") {
        agentError = event.error?.message || String(event.error || "Unknown error");
      }
      // Wake up the generator if it's waiting.
      wakeGenerator();
    });

    // Design: forward caller cancellation into the session — session.abort()
    // stops the loop at its tool/turn seams, and waking the generator makes
    // run() end even when the stream function never settles. This is the
    // ans_chat request signal; the search tools already forward their own
    // signal to the engine (#209).
    const cancelRun = () => {
      if (callerCancelled) return;
      callerCancelled = true;
      // abort is a request, not a failure: a settled loop is safe to abort.
      try { void session.abort(); } catch { /* no active run to abort */ }
      wakeGenerator();
    };
    callerSignal?.addEventListener("abort", cancelRun, { once: true });
    // Close the check/registration race: an abort that lands between the guard
    // at the top of run() and this listener would otherwise go unnoticed.
    if (callerSignal?.aborted) cancelRun();
    // No reservation or provider call for a run that was cancelled before the
    // prompt started. The finally below is not active yet, so drop the listener
    // and the session here instead of relying on it.
    if (callerCancelled) {
      callerSignal?.removeEventListener("abort", cancelRun);
      callerSignal?.removeEventListener("abort", onCallerAbort);
      try { session.dispose(); } catch { /* already disposed */ }
      stopRunScope("run cancelled before start");
      return;
    }

    // Dead owners are swept before this run reserves, so their leftovers cannot
    // make it look exhausted; a TOML change then refreshes the caps.
    budget.reclaimDead();
    if (domainProbe.epochChanged) {
      const applied = budget.applyCaps(domain.budget);
      // Cleared only here: a run that stopped before this point keeps the epoch
      // for the next boundary, which is what makes a mid-run TOML edit land.
      this.domainProbe.consumeEpoch();
      // A per-call run's caps ARE its budget, so a failed refresh stops it
      // before the first paid request instead of running unbounded.
      if (!applied.ok && perCallBudget) {
        callerSignal?.removeEventListener("abort", cancelRun);
        callerSignal?.removeEventListener("abort", onCallerAbort);
        try { session.dispose(); } catch { /* already disposed */ }
        stopRunScope("budget refresh failed");
        yield { type: "error", message: "无法更新这次提问的任务预算。" };
        return;
      }
    }

    // #188 (T9): reserve before `agent.prompt`, so an exhausted budget stops the
    // run instead of being discovered after a provider call. The estimate is a
    // thunk because an unmetered run must not pay for it.
    //
    // The default output reserve and its re-measure trigger live next to the
    // constant: packages/store/src/domain-schema.ts, DEFAULT_OUTPUT_RESERVE_TOKENS.
    const reserved = budget.reserveRun(() => ({
      inputTokens: resolveReserveInputTokens(0, (agent as any).state?.messages ?? [], input, systemPrompt).tokens,
      outputReserveTokens: resolveOutputReserveTokens(domain.budget),
    }));
    if (!reserved.ok) {
      // Cleanup BEFORE the yield, same reason as the call-quota stop below: a
      // consumer that returns at the error event never resumes code after the
      // yield, and this branch sits before the main try/finally. Nothing was
      // reserved here, so only the session needs disposing before the run is
      // declared stopped.
      try { session.dispose(); } catch { /* already disposed */ }
      stopRunScope("budget rejected");
      yield { type: "error", message: reserved.message, reason: "budget-rejected" };
      return;
    }

    // Per-call reserve (#178 / #302). A task form's rejection is the hard stop:
    // the cycle released the token reservation with zero spend before answering,
    // and the session goes before the yield.
    const callReserve = budget.reserveCall();
    if (callReserve.stopRun) {
      try { session.dispose(); } catch { /* already disposed */ }
      stopRunScope("budget rejected");
      yield { type: "error", message: callReserve.message, reason: "budget-rejected" };
      return;
    }

    let promptPromise: Promise<void> | null = null;
    try {
      if (perCallBudget) {
        // Design: 第一笔额度在写入问题前预留 — 没开始的提问不进入会话记录。
        const occupancy = resolveReserveInputTokens(0, agent.state.messages, input, systemPrompt);
        budget.setFirstReservation(reserveTaskModelCall(perCallBudget,
          resolveTokenReserve(occupancy.tokens, resolveOutputReserveTokens(domain.budget))));
      }
      // #299: the run is about to reach the provider. Everything above could
      // still refuse it (cancelled caller, budget, missing record); from here
      // on it counts as an attempt that ran, even if it is cancelled before a
      // single token arrives.
      //
      // A failure to record the start STOPS the run. Swallowing it would spend
      // a paid turn whose state can never be written down: a later crash would
      // leave the old row reading "complete" with no trace that this attempt
      // happened, and `--continue` would pick the wrong conversation. "写盘失败
      // 即停" applies here exactly as it does to the completion write.
      this.opts.run?.onRunStart?.();
      // Start the session prompt in background. Prompt templates stay off: a
      // user message beginning with "/" is text, not a host command.
      promptPromise = session.prompt(input, { expandPromptTemplates: false }).catch((e: any) => {
        agentError = e?.message || String(e);
        agentDone = true;
        wakeGenerator();
      });

      // Yield events as they arrive.
      while ((!agentDone || eventBuffer.length > 0) && !timedOut() && !callerCancelled) {
        if (eventBuffer.length > 0) {
          yield eventBuffer.shift()!;
        } else if (!agentDone) {
          // Wait for next event.
          await new Promise<void>((resolve) => {
            resolveEvent = resolve;
          });
        }
      }

      // Design: cancellation is a transport outcome, not a completed run —
      // return before usage settlement, FTS sync, and the "Agent completed"
      // summary, and let the #188 finally release the reservation instead.
      // The first check covers a stream that never settles; the second covers
      // an abort that lands while prompt() is resolving.
      if (callerCancelled) return;
      // Wait for prompt() to fully resolve.
      await promptPromise;
      if (recordWriteError) throw recordWriteError;
      if (callerCancelled) return;
      // Drain any events that arrived between agent_end and promptPromise resolution.
      while (eventBuffer.length > 0 && !callerCancelled) {
        yield eventBuffer.shift()!;
      }
      // A yield above suspends the generator; re-check before completion work.
      if (callerCancelled) return;

      // SECURITY: timeout check after loop (CWE-400).
      if (timedOut() && !agentDone) {
        yield { type: "error", message: "Agent timeout after " + timeoutMs + "ms" };
      }
      if (callerCancelled) return;

      // Budget settle at agent_end (amended #103/#188). PI's compaction is a
      // real provider call this run caused, so its tokens and dollars settle on
      // the same ledger (#258). The memory pipeline's own summary calls are
      // drained and settled by flushMemory(), because they are still in flight
      // when the run ends.
      budget.complete(usageTotals, compactionUsage);

      // Design: sync only this run's finalized messages into the FTS5 store —
      // the PI record already owns the full history, so re-appending a resumed
      // session's whole transcript would duplicate rows on every call.
      if (this.sessionStore && sessionId) {
        const syncStore = this.sessionStore;
        // append() is async: an un-awaited rejection is NOT caught by the
        // surrounding try/catch and can terminate the process on Node >= 15, and
        // the message is lost anyway. Each write gets its own try so one failure
        // does not stop the remaining messages.
        for (const msg of runMessages) {
          // A cancelled run stops the remaining sync writes; an append already
          // in flight is the residual window (it cannot be un-awaited).
          if (callerCancelled) break;
          try {
            await syncStore.append(sessionId, {
              role: msg.role || "assistant",
              content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
              timestamp: Date.now(),
            } as any);
          } catch (e) {
            // ponytail: FTS5 sync is best-effort, don't block agent on store failure.
            // But log the error so it's not silently swallowed (debt fix).
            writeStderrDiagnostic("[anysearch] FTS5 sync warning: " + redactedErrorText(e) + "\n");
          }
        }
      }
      if (callerCancelled) return;

      // Final event.
      const modelError = finalAnswer?.stopReason === "error" || finalAnswer?.stopReason === "aborted"
        ? finalAnswer.errorMessage || "模型请求没能完成。"
        : undefined;
      const failure = agentError || modelError;
      if (failure) {
        yield { type: "error", message: failure };
      } else if (finishTurnCalls() === 0) {
        // #901/#913: a run that reached a normal answer while the hook never
        // ran means PI bypassed it (frozen, renamed, private). The evidence
        // check and consolidation did not run, so this is not a normal answer.
        writeStderrDiagnostic("[anysearch] finishTurn ran 0 times in this run: PI bypassed the hook, " +
          "so the evidence check and consolidation did not run.\n");
        yield {
          type: "error",
          message: "这次运行正常拿到了回答，但结果没经过证据检查和整理，按失败处理。",
        };
      } else {
        if (turnStarted && agentDone && finalAnswer) {
          writeSessionRecord(() => sessionManager.appendCustomEntry(PI_TURN_COMPLETED));
        }
        // The summary reports the same scope the ledger settles: main calls
        // plus PI's compaction. Reporting only the main total here would
        // contradict settleTokens the moment compaction runs (#178).
        const settledTotalTokens = usageTotals.totalTokens + compactionUsage.totalTokens;
        const tokenSummary = settledTotalTokens > 0
          ? ` (tokens: ${usageTotals.inputTokens} in + ${usageTotals.outputTokens} out = ${settledTotalTokens} total)`
          : "";
        // #189: make the one-shot recovery visible next to the run summary.
        const recovery = this.pipeline?.getInjectedRecoveryDigest();
        // The window this session actually runs with, read from PI itself. It
        // comes from the SDK model registered above, so it proves the configured
        // window reached the agent session instead of just the CLI config.
        let context: { tokens: number | null; window: number; percent: number | null } | undefined;
        try {
          const cu = session.getContextUsage();
          if (cu) context = { tokens: cu.tokens, window: cu.contextWindow, percent: cu.percent };
        } catch { /* diagnostics only */ }
        yield {
          type: "done",
          summary: `Agent completed${tokenSummary}`,
          ...(this.includeAnswer ? {
            answer: finalAnswer && finalAnswer.stopReason !== "toolUse"
              ? finalAnswer.content.filter((part) => part.type === "text").map((part) => part.text).join("")
              : undefined,
            sources: [...sources],
          } : {}),
          ...(recovery ? { recovery } : {}),
          ...(context ? { context } : {}),
          usage: toRunUsage(usageTotals, compactionUsage),
        };
      }
    } finally {
      callerSignal?.removeEventListener("abort", cancelRun);
      callerSignal?.removeEventListener("abort", onCallerAbort);
      // #188 (CodeRabbit): stop the run before its reservation is released, so
      // a consumer that closed the stream early cannot leave the agent making
      // provider/tool calls after the budget was freed. The signal exists only
      // while a run is active, so a normal end is a no-op.
      let abortedEarly = false;
      if (promptPromise && !agentDone) {
        try { void session.abort(); } catch { /* already idle */ }
        abortedEarly = true;
      }
      // #259: a run that stopped before its loop finished is not a completed run,
      // so the cancellation scope closes here. The reround reads it, so work
      // still in flight (a slow gap search) can neither search on nor archive.
      // A normal end leaves the scope open: that turn's work did complete.
      if (callerCancelled || abortedEarly || timedOut()) stopRunScope("run stopped early");
      // #188 (CodeRabbit): wait briefly for the in-flight prompt so its final
      // usage is recorded. If the provider is stalled, do not block the close:
      // settle once the prompt actually stops instead. A late write can fail if
      // the caller already closed the store; the normal fail-open path reports it.
      let promptStopped = !promptPromise;
      if (promptPromise && !callerCancelled) {
        await Promise.race([
          promptPromise.then(() => { promptStopped = true; }, () => { promptStopped = true; }),
          new Promise<void>((resolve) => setTimeout(resolve, 1000)),
        ]);
      }
      // #188: settle what this run still owes, and hand the still-running prompt
      // to the books so its late figure is booked when it finally ends (#211: a
      // cancelled run returns immediately — the caller is gone, so it does not
      // spend the bounded wait on a stream that may never settle).
      budget.finalize(
        {
          abortedEarly,
          usageReported,
          promptStopped,
          ...(promptPromise ? { latePrompt: promptPromise } : {}),
        },
        () => ({ run: usageTotals, compaction: compactionUsage }),
      );
      // Release the session listeners; the JSONL record is already durable.
      try { session.dispose(); } catch { /* already disposed */ }
      // PI may still be waiting for a cancelled stream. Save text already
      // received while the run still owns the write lock, after detaching PI's
      // listener so a late provider event cannot save the same answer again.
      if (turnStarted && partialAnswer && partialText && (callerCancelled || abortedEarly || timedOut())) {
        const leaf = sessionManager.getLeafEntry();
        const message = leaf?.type === "message" ? leaf.message : undefined;
        const savedText = message?.role === "assistant" && message.stopReason === "aborted"
          ? message.content.map((part) => part.type === "text" ? part.text : "").join("")
          : "";
        if (!savedText.startsWith(partialText)) {
          const interruptedAnswer: AssistantMessage = {
            ...partialAnswer,
            content: [{ type: "text", text: partialText }],
            stopReason: "aborted",
          };
          writeSessionRecord(() => sessionManager.appendMessage(interruptedAnswer));
        }
      }
      // #259: drop the run's scope LAST, after every shutdown step above. A
      // kept scope would make a later run inherit this run's cancellation; a
      // scope dropped early is the opposite hole — an in-flight reround would
      // fall back to the caller signal, which is absent on a consumer-close.
      if (this.runScopeController === runAbort) this.runScopeController = undefined;
    }
  }

  /**
   * Drain background memory writes before the caller closes the store, then
   * settle what those calls actually spent.
   *
   * `consolidate()` intentionally does not block a turn on summary generation or
   * L2 recall, so a run can end with anchor writes still in flight. A caller
   * that owns the store (the CLI, which closes it during teardown) must await
   * this first or those writes are lost. No-op when no pipeline is wired.
   *
   * The summary calls are real provider calls made on this session's behalf, so
   * their spend settles on the same ledger as the main run. Scripted chat
   * settles each request as it finishes. Other callers settle the accumulated
   * usage after draining the pipeline.
   */
  async flushMemory(): Promise<void> {
    await this.pipeline?.flush();
    if (this.enforcesTaskBudgetPerCall && this.taskBudget) {
      await Promise.all(this.taskBudgetSettlements);
    } else {
      await this.settleMemoryUsage();
    }
  }

  private budgetedModelStream(
    streamFn: StreamFunction,
    budget: TaskBudgetScope,
    takeReservation?: () => ModelCallReservation | undefined,
  ): StreamFunction {
    return (model, context, options) => {
      const signals = [AbortSignal.timeout(this.opts.run?.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS)];
      if (options?.signal) signals.push(options.signal);
      if (this.runSignal) signals.push(this.runSignal);
      const signal = AbortSignal.any(signals);
      signal.throwIfAborted();
      const compat = model.compat;
      const keepsSystemHistory = !!compat && "supportsMidConvoSystemMessages" in compat
        && compat.supportsMidConvoSystemMessages === true;
      const { messages } = resolveTranscript(normalizeContext(context), keepsSystemHistory);
      let systemChars = 0;
      for (const message of messages) {
        if (message.role !== "system") continue;
        for (const section of Object.values(message.sections ?? {})) systemChars += section?.length ?? 0;
        if (message.toolsAdded?.length) systemChars += JSON.stringify(message.toolsAdded).length;
      }
      const inputTokens = estimateTranscriptTokens(messages) + systemChars / 4;
      const outputTokens = options?.maxTokens ?? resolveOutputReserveTokens(this.opts.domain.config.budget);
      const requestedTokens = resolveTokenReserve(Math.ceil(inputTokens), outputTokens);
      const reservation = takeReservation?.() ?? reserveTaskModelCall(budget, requestedTokens);
      let stream: ReturnType<StreamFunction>;
      try {
        // The prepared request can carry extra context beyond the early estimate.
        reservation.coverTokens(requestedTokens);
        stream = streamFn(model, context, { ...options, signal });
      } catch (error) {
        reservation.settle(undefined, false);
        throw error;
      }
      // Design: 每次请求一结束就记账 — 后续请求按实际用量检查剩余额度。
      const settlement = settleStreamUsage(stream, reservation.settle, signal);
      this.taskBudgetSettlements.add(settlement);
      void settlement.then(() => this.taskBudgetSettlements.delete(settlement));
      return stream;
    };
  }

  /**
   * Drain every run's late settlement before the caller closes the task row.
   * Each state is documented on `RunBudgetCycle.drainLateSettlement`; the worst
   * one wins, so a failed write is never reported as a final row.
   */
  async drainLateSettlement(ms = 250): Promise<"settled" | "still-running" | "failed"> {
    // A real copy, taken BEFORE awaiting: a run that starts while the window is
    // open adds its own books, and dropping those would re-create the very gap
    // this exists for.
    const books = [...this.runBudgets];
    if (books.length === 0) return "settled";
    const states = await Promise.all(books.map((run) => run.drainLateSettlement(ms)));
    // Only this call's books are prunable, and only once their tail is done.
    this.runBudgets = this.runBudgets.filter((run) => !books.includes(run) || run.needsDrain());
    if (states.includes("failed")) return "failed";
    return states.includes("still-running") ? "still-running" : "settled";
  }

  /**
   * Settle the memory pipeline's own spend. Idempotent: the pipeline reports
   * cumulative totals, so this records only what has not been settled yet, and
   * a second call after another summary call adds only the delta.
   */
  private async settleMemoryUsage(): Promise<void> {
    // #302: the memory pipeline's spend settles on the same scope the run
    // billed — the task's budget when the runtime is task-wired, the session
    // ledger otherwise. The summary/re-judge calls are this execution's own
    // work; leaving them on the session row would bill the conversation's
    // history for a run it did not cause.
    const billingScope = this.billingScope;
    if (!this.pipeline || !billingScope) return;
    const billingLedger = billingScope.ledger;
    const billingId = billingScope.taskId;
    const report = this.pipeline.getSummaryUsage();
    // The adjudication slice is the pipeline's own spend too (D4: never hidden
    // outside the budget), so the settled watermark covers both books. Both
    // only grow, so one delta counter stays correct across flushes.
    const pipelineTokens = report.totalTokens + report.adjudication.totalTokens;
    const pipelineCost = report.costUsd + report.adjudication.costUsd;
    // Each dimension settles and records its own progress. Sharing one catch
    // would let a USD failure skip the token bookkeeping update, and the next
    // flush would bill the same tokens again.
    if (pipelineTokens > this.settledMemoryTokens) {
      try {
        billingLedger.settleTokens(billingId, 0, pipelineTokens - this.settledMemoryTokens);
        this.settledMemoryTokens = pipelineTokens;
      } catch (e) {
        reportBudgetFault("memory summary token settlement", e);
      }
    }
    if (pipelineCost > this.settledMemoryCostUsd) {
      try {
        billingLedger.settleUsd(billingId, 0, pipelineCost - this.settledMemoryCostUsd);
        this.settledMemoryCostUsd = pipelineCost;
      } catch (e) {
        reportBudgetFault("memory summary usd settlement", e);
      }
    }
  }

  /** Usage of the memory pipeline's own summary calls (separate from the run). */
  getMemoryUsage(): SummaryUsage | null {
    return this.pipeline ? this.pipeline.getSummaryUsage() : null;
  }

  /**
   * #264 (D9): rebuild attempts for suspended summaries, once they finished.
   *
   * Read AFTER `flushMemory()`, never from the `done` event: rebuilds are
   * background work the flush drains, so a caller that reported before the drain
   * would describe an attempt that had not run yet.
   */
  getSummaryRebuilds(): SummaryRebuildReport[] {
    return this.pipeline ? this.pipeline.getSummaryRebuilds() : [];
  }

  /** #1000: tool-counted research ledger for the last run; read after settlement. */
  getResearchLedger(): ResearchLedger | null {
    return this.researchLedgerReader ? this.researchLedgerReader() : null;
  }
}
