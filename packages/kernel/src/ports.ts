// Kernel ports: dependency inversion interfaces.
// Split 3 from the atomcode kernel-split research.
// Kernel only imports these interfaces; CLI wiring injects implementations.

import type { FusedEnvelope, SearchRequest, SourceTraceLabel } from "@anysearch-cli/retriever";
import type {
  SessionStore, BudgetConfig, BudgetCaps, CompactionConfig,
  Session, ChatSessionEntry, MemoryHit, ResumeAnchor, T0PreferenceRow, TaskBudgetLedger,
} from "@anysearch-cli/store";
export type { T0PreferenceRow, T0PreferenceInput } from "@anysearch-cli/store";

// per-call observation sink. The engine emits the dual audit
// events retrieval.domain_filter.pre/post (plus the anysearch.outcome dimension)
// into the caller's active span. Structural subset of pi-telemetry TelemetrySpan
// (addEvent/setAttributes); absent = audit events are not recorded, envelope
// markers still set. Kernel stays free of a pi-telemetry dependency.
export interface RetrievalObservationSink {
  addEvent(name: string, attributes?: Record<string, unknown>): void;
  setAttributes?(attributes: Record<string, unknown>): void;
}

export type Query = SearchRequest & {
  providers?: string[]; // restrict to subset of registered providers
  /** Include full links for display. Normalized result URLs still key dedup and the archive. */
  includeSourceUrls?: boolean;
  // caller-side recordOperation span for the domain-filter audit events.
  span?: RetrievalObservationSink;
  // #302: the task-scoped budget this search bills to — the chat run's own
  // task. Present: the engine reserves/settles its per-call budget on the
  // task's ledger, so one execution's internal searches belong to that
  // execution instead of accumulating on the conversation's session row.
  // Absent: the construction-time session form, unchanged. Kernel-side extra:
  // like the
  // other Query fields here it never crosses the provider boundary.
  taskBudget?: TaskBudgetScope;
  // T2 #177: per-search session id supplied by the composition path that owns a
  // session (PiAgentRuntime threads the wired CLI anchor / MCP minted handle
  // here). The engine opens its budget ledger reserve→settle and resume
  // anchor gates only when both the port and a session id are present; a bare
  // `search` call without a session keeps both gates closed (unchanged).
  sessionId?: string;
  // #209: caller cancellation. The engine combines it with its per-provider
  // AbortControllers, so aborting it stops in-flight provider work, ends the
  // fanout wait, and suppresses post-cancellation anchor writes. Caller-absent
  // means the engine's request deadline is the only canceller.
  signal?: AbortSignal;
};

// RetrieverPort: the kernel calls this to search.
export interface RetrieverPort {
  search(q: Query): Promise<FusedEnvelope>;
  // The timeout this retriever enforces, when it runs its own timer: fill it in
  // so the reported budget uses it. A wrapper that only delegates leaves it out,
  // and the budget then comes from the CompositionResult.
  readonly requestTimeoutMs?: number;
}

// SessionStorePort: re-export from store package (thin alias).
export type SessionStorePort = SessionStore;

/**
 * Design: 先收窄，假实现才写得出来；假实现就是第二份 adapter。决策 2A 要的第二份，就是它。
 * 这道缝早就开了（原 `SessionStorePort` 是个薄别名），这次不是新开，是改尺寸。
 *
 * 一个口只列一个消费方真正用到的方法。口与口之间不互相继承：store 的真实现
 * 本来就同时满足它们，而假的实现只写自己那份。
 */

/** 开会话 + 登记预算。宿主和预算接线用这一口。 */
export interface SessionPort {
  createSession(domain: string): Promise<Session>;
  ensureSession(sessionId: string, domain: string): Promise<void>;
  // #187: 域里声明了 [budget] 就登记额度，没声明就释放旧行（spend 记录保留）。
  initBudget?(sessionId: string, caps: BudgetCaps): void;
  clearBudgetCaps?(sessionId: string): void;
  // T2 #177: 这次运行自己的账本。真 store 上它是类方法，不在 SessionStore
  // 接口上；口里必须写出来，否则装配根一换成具体类，调用点先红。
  createBudgetLedger(): BudgetLedgerPort;
  // #302: 一次执行（任务）的账本。宿主读它的 getBalance 出结算报告，所以这里
  // 写具体返回类型，而不是只写 BudgetLedgerPort。
  createTaskBudgetLedger?(): TaskBudgetLedger;
}

/** 聊天会话的列表 / 查询 / 归属记录。 */
export interface ChatSessionPort {
  getChatSession?(sessionId: string): ChatSessionEntry | undefined;
  listChatSessions?(projectRoot: string | null): ChatSessionEntry[];
  recordChatProject?(sessionId: string, projectRoot: string | null, completed?: boolean): void;
}

/** 恢复锚点的写和读（memory-pipeline 用）。 */
export interface AnchorPort {
  saveAnchor(sessionId: string, anchorType: string, payload: unknown): Promise<void>;
  getAnchors(sessionId: string): Promise<ResumeAnchor[]>;
}

/** 研究档案的召回面（memory-pipeline、rag-adapter 用）。 */
export interface MemoryRecallPort {
  searchMemory(query: string, limit?: number): Promise<MemoryHit[]>;
  searchMemoryMulti?(queries: string[], limit?: number): Promise<MemoryHit[]>;
}

/** T0 偏好的只读面（memory-pipeline、t0-projection 用）。 */
export interface PreferenceReadPort {
  listPreferences(projectScope?: string): Promise<T0PreferenceRow[]>;
}

// ToolPort: a tool the agent can call.
export interface ToolPort {
  name: string;
  description: string;
  execute(args: unknown): Promise<unknown>;
}

// DomainConfigPort: provides the active domain tool whitelist.
// decision 4C: mirrors the domain sections the kernel consumes — the five
// whole-section replacements (prompts/skills/sources/rag/hooks) plus budget and
// compaction; settings and base stay store-side, and entityAliases is read by
// `ans consolidate`, not here. sources declares only enabled/weights:
// urlAllowlist and urlDenylist are read through a cast in pi-runtime, while
// vertical is read off DomainSchema, which declares it.
export interface DomainConfigPort {
  // optional per-provider weight Record (user preference overlay).
  sources: { enabled: string[]; weights?: Record<string, number> };
  prompts: { name: string; content: string }[];
  // Design: skills.toolRequires is a declarative skill→required-tool-names map —
  // pi-agent-core Skill is a pure prompt carrier, so tool needs cannot be derived
  // from the skill itself (#90); optional — when absent, tool filtering stays
  // hooks.toolWhitelist-only.
  skills: { active: string[]; toolRequires?: Record<string, string[]> };
  hooks: { toolWhitelist: string[] };
  rag: { adapter: string; config?: Record<string, unknown> };
  // #187: optional domain budget declaration. Runtime consumers read the caps
  // and the output reserve from here; an absent section means unmetered.
  budget?: BudgetConfig;
  // compaction config for independent summary model.
  // Design: this is store's CompactionConfig (packages/store/src/domain-schema.ts),
  // not a copy of its shape — restating the fields here is what let
  // sufficiencyMaxRerounds drift (#493).
  compaction?: CompactionConfig;
}

// BudgetLedgerPort: per-call reserve-then-settle interface.
// decision 2A: defined as port (one implementation now, two = real seam).
export interface BudgetLedgerPort {
  reserveCalls(sessionId: string, count: number): boolean;
  settleCalls(sessionId: string, reservedCount: number, actualCount: number): void;
  // token dimension reserve-then-settle.
  reserveTokens(sessionId: string, amount: number): boolean;
  settleTokens(sessionId: string, reservedAmount: number, actualAmount: number): void;
  // USD dimension reserve-then-settle.
  reserveUsd(sessionId: string, amount: number): boolean;
  settleUsd(sessionId: string, reservedAmount: number, actualAmount: number): void;
  // #188: optional live cap refresh at the run boundary. When the domain TOML
  // changes, the runtime calls initBudget (declared [budget]) or clearBudgetCaps
  // (section removed) so a cap raise takes effect on the next run in a
  // long-lived process. Optional: mock/embedded ledgers without the seam still
  // satisfy the port, and the runtime guards on presence.
  initBudget?(sessionId: string, caps: BudgetCaps): void;
  clearBudgetCaps?(sessionId: string): void;
  // #275: release reservations whose owner this machine can prove is gone, so
  // a run killed by SIGKILL cannot leave a phantom "budget exhausted" behind.
  // Optional like the cap seams above; a ledger without it simply keeps the
  // pre-#275 behaviour. Returns the number of owner entries released.
  reclaimDeadReservations?(sessionId: string): number;
  // #279: read-only probe for the rejected-reserve hint. True when the session
  // holds reserved tokens that no owner row claims — the signature of a
  // pre-#275 build's leftover (that build recorded no owners and took no
  // session lock). Optional like the seams above; a ledger without it simply
  // omits the hint. Never mutates anything.
  hasUnownedReservedTokens?(sessionId: string): boolean;
}

/**
 * #302: the per-execution task budget a run bills to.
 *
 * One chat execution is one task with its own budget: resuming a conversation
 * consumes none of the history's quota, and everything that execution causes
 * — the agent loop's calls, PI's compaction, the memory pipeline's
 * summary/adjudication, the late settlement, and the internal searches —
 * settles on the same task row instead of the conversation's ledger.
 *
 * The ledger is structurally a BudgetLedgerPort whose methods take the task id
 * as their scope (a store TaskBudgetLedger), so the engine and the runtime
 * route either form through one port shape — "one implementation now, two =
 * real seam" was decision 2A's exact bet. Both fields must travel together:
 * the id without the ledger (or the reverse) is a half-wired budget, the same
 * hole `store && sessionId && ledger` guards for the session form.
 */
export interface TaskBudgetScope {
  taskId: string;
  ledger: BudgetLedgerPort;
}

// ResumeAnchorsPort: engine-side resume-anchor writer (#48).
// Design: resume-anchor writes cross into the engine as an injected port, not a
// store import — kernel stays pure (BudgetLedgerPort pattern, T7 decision #93).
// One conditional append-only "sufficiency" anchor attempt per search that clears
// the provider/budget checks, written after computeSufficiency and before the
// envelope returns; needs both this port and sessionId, early throws write nothing,
// and the store may skip secret-matching payloads. Anchors are a recovery gain
// layer: write failures fail open (named stderr line, retrieval never blocked).
// Read-side design is settled in #186 (T8): the kernel memory pipeline reads the
// last anchor on resume and injects a recovery summary once (#189). The engine
// itself still only writes.
export interface ResumeAnchorsPort {
  saveAnchor(sessionId: string, anchorType: string, payload: unknown): Promise<void>;
}

/**
 * #263 (D9): which summary anchors a correction has suspended.
 *
 * Optional on the port: a hand-built/embedded store may not track suspensions,
 * and the pipeline then injects what it always injected. The real store
 * implements it, and that is the path the product uses.
 */
export interface SummarySuspensionPort {
  suspendedSummaryAnchorIds(sessionId: string): Set<number>;
}

/**
 * #264 (D9): rebuilding a suspended summary from current sources.
 *
 * Split from `SummarySuspensionPort` because the two halves answer different
 * questions and a store may implement one without the other: reading "what is
 * suspended" is cheap and synchronous, planning and committing a rebuild touches
 * the archive and the session's own message log.
 *
 * The plan is computed WITHOUT a model call, so a rebuild that cannot succeed
 * (no recorded sources, no user records, no current version, over budget) costs
 * nothing and says why. Only a complete plan may be generated, and the
 * suspension is cleared only by a commit that is itself current.
 */
export interface SummaryRebuildPort {
  planSummaryRebuild(req: {
    sessionId: string;
    anchorId: number;
    factBudgetChars?: number;
    taskBudgetChars?: number;
    /**
     * The user turn being handled right now, when it is not stored yet. The
     * runtime persists messages at the end of a run, so the turn that triggered
     * the rebuild is absent from the message table while it runs.
     */
    currentUserTurn?: string;
  }): SummaryRebuildPlanShape;
  writeRebuiltSummaryAnchor(req: {
    sessionId: string;
    rebuildOfAnchorId: number;
    legacyEvidenceKey?: string;
    text: string;
    sources: Array<{ kind: "material" | "knowledge"; id: number }>;
    taskRecordIds: number[];
    generator?: { kind: "model"; note?: string };
  }): SummaryRebuildWriteResult;
}

/**
 * Structural mirror of the store's write result.
 *
 * `status` is the discriminator: a written anchor that is not current
 * (`stored-not-current`) and a clear with nothing to clear (`nothing-to-clear`)
 * are different from a rejection, and folding them together is how a stored
 * summary gets reported as a write error.
 */
export interface SummaryRebuildWriteResult {
  anchorId: number | null;
  cleared: boolean;
  status: "cleared" | "stored-not-current" | "nothing-to-clear" | "rejected";
  reason: string | null;
}

/**
 * Structural mirror of the store's plan, so kernel keeps no store type import at
 * this boundary (the same reason `ConsolidationMeteringStore` is structural).
 */
export interface SummaryRebuildPlanShape {
  sessionId: string;
  anchorId: number;
  anchorType: "rolling_summary" | "l2_recall";
  previousSummary: string | null;
  taskRecords: Array<{ messageId: number; text: string; createdAt: string }>;
  facts: Array<{ kind: "material" | "knowledge"; id: number; text: string }>;
  replaced: Array<{
    kind: "material" | "knowledge";
    id: number;
    currentKind: "material" | "knowledge" | null;
    currentId: number | null;
    text: string | null;
  }>;
  exclusions: Array<{ kind: "task" | "material" | "knowledge"; id: number; reason: "over-budget" | "missing-row" | "no-current-version" }>;
  complete: boolean;
  reasons: string[];
  recordedSources: number;
}

/** One adapter's injection payload for a single turn. */
export interface RagRetrievalResult {
  /** Text appended after a blank line to a user message's text channel. */
  block: string;
  /**
   * Provenance for the injected text: recalled rows are `memory` (a tier below
   * `user` per content-trust TRUST_ORDER), the operator-authored note is `system`.
   */
  label: SourceTraceLabel;
  /** Number of recalled rows folded into `block`; 0 for a static note. */
  hitCount: number;
}

/**
 * Domain-scoped retrieval over private/internal data (#35, decision #90).
 *
 * One adapter is selected by `DomainConfigPort.rag.adapter`: `none` skips,
 * `note` keeps the legacy `config.note` injection, `fts` recalls from the
 * existing FTS5 memory surface (`SessionStore.searchMemory`) — zero new index,
 * zero embedding dependency.
 *
 * Injection point: `MemoryPipeline.inject` Stage-1. Following #131, static
 * operator text (`note`) targets the first USER message while query-driven
 * adapters (`fts`) target the latest one; the write is shape-preserving (string
 * or content-block alike).
 */
export interface RagAdapterPort {
  /** Adapter id, matching the `[rag] adapter` value that selected it. */
  readonly id: string;
  /**
   * Resolve `query` into an injectable payload.
   *
   * @param query - Caller text, normally the latest user turn's pre-injection
   *   text (query-driven adapters); adapters may truncate it.
   * @param limit - Max hits to fold into the block.
   * @returns The payload, or null meaning "nothing to inject this turn".
   *   Thrown faults are fail-open at the registry (no injection, named stderr),
   *   so implementations may throw without breaking the agent loop.
   */
  retrieve(query: string, limit?: number): Promise<RagRetrievalResult | null>;
}
