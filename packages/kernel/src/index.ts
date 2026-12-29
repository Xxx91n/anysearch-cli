// @anysearch-cli/kernel: retrieval engine ports + agent runtime
export * from "./ports";
export * from "./fallback-domain";
export * from "./runtime";
export * from "./engine";
export * from "./envelope-arms";
// One remedy sentence per provider error class, printed by both hosts.
export * from "./provider-error-hints";
// What is wrong with the user credential file, said once for every surface.
export * from "./credential-file-notice";
// One frozen environment per assembly, captured at the host boundary.
export * from "./host-env";
// The credential record as the CLI/MCP tools render it, aliased to retriever's shape.
export * from "./credential-sources";
// Pick the per-search credential generation out of an envelope, falling back to
// the values the caller supplies.
export * from "./envelope-generation";
// One search's report value, assembled from its envelope; the host's records
// are read only where the envelope has none.
export * from "./search-report";
// The typed budget refusal the retrieval path throws, so the CLI and the
// MCP search tools can name it instead of matching the message text.
export * from "./budget-error";
// The runtime's surface is listed by name: the test seams
// (`attachPiAgentFinishTurn`, `applyToolResultEnrichment`, `buildSystemPrompt`)
// stay out of the package API (#901).
export {
  PLACEHOLDER_API_KEY,
  PiAgentRuntime,
  SEARCH_SATURATION_DEFAULTS,
  SESSION_RECORD_CWD,
  SearchSaturation,
  createSearchTool,
  enqueueHitl,
  fetchTrustPrompt,
  filterAgentTools,
  humanRequestPrompt,
  resetWiringWarnings,
  resolveReserveInputTokens,
  resolveSearchLimits,
  resolveWiring,
} from "./pi-runtime";
// The token reserve formula (#973).
export { resolveTokenReserve } from "./run-budget";
// Pending late-settlement count for daemon idle-exit activity (#1124).
export { pendingLateSettlements } from "./run-budget";
export { BUILTIN_SEARCH_TOOL } from "./tool-admission";
export { resolveContextOccupancy } from "./turn-evidence";
export type {
  ArchiveStorePort,
  ArchiveWiring,
  AskHuman,
  BudgetWiring,
  DomainWiring,
  FetchWiring,
  HostWiring,
  HumanRequest,
  MemoryWiring,
  ModelWiring,
  PiAgentRuntimeOptions,
  RetrievalWiring,
  RunRecordPort,
  RunWiring,
  RuntimeStorePort,
  RuntimeWiring,
  SessionWiring,
} from "./pi-runtime";
// Token/cache/cost accounting shared by the agent run and the memory pipeline.
export * from "./usage";
// PI session-record location + compaction thresholds, shared by both hosts.
export * from "./pi-session";
// The record module stays mostly internal; hosts get the reader, the verdict
// type they store, and the key helper their tests use to build fixtures.
export {
  describePiSessionVerdict,
  lookupPiSessionRecord,
  piSessionKey,
  sessionVerdictsForDir,
} from "./pi-session-record";
export type {
  PiSessionRecordVerdict,
} from "./pi-session-record";
// Cross-process session lock: one PI record, one writer.
export * from "./session-lock";
// One chat attempt = lease -> record start -> run -> record result. Both
// hosts call this instead of writing completion state themselves.
export * from "./chat-attempt";
// One chat turn's pipeline: settlement, session registration, budget wiring,
// runtime, and the event loop. `ans chat` and MCP `ans_chat` both call it.
export * from "./chat-turn";
// The conversation's own [budget] row, applied when a session is registered.
export * from "./session-budget";
export * from "./memory-pipeline";
// Rebuild a suspended summary from current sources plus the user's
// own stored turns.
export * from "./summary-rebuild";
// Rag adapter layer: registry + note/fts adapters, injected at Stage-1.
export * from "./rag-adapter";
// Recovery summary: read side of the resume anchor.
export * from "./recovery-digest";
// Message-shape helpers for the inject seam (pi normalizes to content blocks).
export * from "./message-text";
export * from "./sufficiency-gate";
export * from "./ir-schema";
export * from "./tool-schemas";
export * from "./tool-json-schemas";
export * from "@anysearch-cli/retriever";

export * from "./composition";
export * from "./host-engine";
export * from "./llm-init";
export * from "./llm-port";

// One per-execution task-budget decision, shared by `ans chat` and `ans_chat`.
export * from "./task-budget";

// One three-state answer to "is the Active Domain in effect?", shared by
// every entry that is about to do something the domain constrains.
export * from "./domain-constraint";

// Explicit consolidation seams (D4/D5): one summarize + fidelity gate + usage
// ledger shared by `ans consolidate` and `ans_chat operation=consolidate`.
export * from "./consolidation";
// The receipt for "did this consolidation run finish?": one decision, so the
// two hosts cannot disagree about exit code vs isError.
export * from "./consolidate-outcome";

// S1 query rewrite (pure + LLM seam, fail-open).
export * from "./query-rewrite";
export * from "./t0-projection";

// claim-level attribution layer (deterministic multi-signal fusion).
export * from "./attribution";
export * from "./attribution-schema";

// Deep research: depth → rounds + what each round asks (one copy, shared with
// the model-facing schema), then the multi-round loop itself, then the prompt
// and parse for a host model that writes the next question.
export * from "./research-depth";
export * from "./research-protocol";
export * from "./research-rounds";
export * from "./research-next-query";

// beta calibration + held-out dual thresholds (pure core).
export * from "./calibrate";
