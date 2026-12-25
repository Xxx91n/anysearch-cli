// One chat turn: a user message goes in, an answer and its accounting come out.
//
// `ans chat` and MCP `ans_chat` used to write this pipeline twice — engine,
// credentials, model, session registration, task budget, runtime, run, settle.
// This module owns it; the hosts keep what is really theirs: argument parsing,
// the engine they built, the model client they cached, and rendering.
//
// Design: the module writes nothing to the terminal and prints nothing — every
// sentence it produces is returned, and the host decides where it goes.
import { randomUUID } from "node:crypto";
import { domainTomlPath, type BudgetBalance, type BudgetConfig, type TaskBudgetBalance, type TaskBudgetLedger } from "@anysearch-cli/store";
import type {
  BudgetLedgerPort,
  DomainConfigPort,
  RetrievalObservationSink,
  SessionPort,
} from "./ports";
import type { SummaryUsage } from "./usage";
import type { RunContextUsage, RunUsage, RuntimeErrorReason, SummaryRebuildReport } from "./runtime";
import type { CompositionResult } from "./composition";
import type { LlmSession } from "./llm-port";
import type { HostEnv } from "./host-env";
import { PiAgentRuntime, type AskHuman, type BudgetWiring, type SessionWiring } from "./pi-runtime";
import type { ResearchLedger } from "./research-protocol";
import { piSessionOptions } from "./pi-session";
import { runChatAttempt, ChatAttemptBusyError, type ChatAttemptOutcome, type ChatCollisionChoice } from "./chat-attempt";
import { isBudgetStopReason, wireTaskBudget, type TaskBudgetWiring } from "./task-budget";
import { syncSessionBudget, type SessionBudgetFault } from "./session-budget";

/**
 * The ledger read seam settlement needs. The kernel port has no `getBalance`
 * (billing call sites never read a row), while the concrete ledger the hosts
 * hold does. Typed structurally so a fake ledger in a test is the same shape.
 *
 * The task ledger does not need this narrowing: #302 already types it as the
 * concrete `TaskBudgetLedger` because the hosts' reports read `getBalance`.
 */
export interface BudgetBalanceReader {
  getBalance(id: string): BudgetBalance | null;
}

/** The runtime surface settlement reads, structurally typed so tests use a fake. */
export interface ChatTurnRuntimeView {
  flushMemory(): Promise<void>;
  getMemoryUsage(): SummaryUsage | null;
  getSummaryRebuilds(): SummaryRebuildReport[];
  getResearchLedger?(): ResearchLedger | null;
}

export interface ChatTurnSettlement {
  /** The memory pipeline's own spend. Null when this run had no pipeline. */
  memoryUsage: SummaryUsage | null;
  /** Rebuild attempts of a suspended summary, read after the drain. */
  summaryRebuilds: SummaryRebuildReport[];
  /** Tool-counted research ledger, read after the drain; null when unarmed. */
  researchLedger: ResearchLedger | null;
  /**
   * This execution's budget row, with the balance read after the drain. The
   * task row's own shape, not the conversation's: it is keyed by task, so it
   * carries `taskId` and no `sessionId` (#302).
   */
  taskBudget: { taskId: string; balance: TaskBudgetBalance } | null;
  /** The conversation's own budget row. Null when it has none. */
  sessionBudget: BudgetBalance | null;
}

export interface SettleChatTurnCollected {
  /**
   * The task this run bills (#302). Absent when no task budget was established.
   * The concrete ledger, exactly as `TaskBudgetWiring` hands it over: the
   * report below reads `getBalance`, which the port does not carry.
   */
  taskBudget?: { taskId: string; ledger: TaskBudgetLedger };
  /** The conversation handle, for the session-row balance. */
  sessionId?: string;
  /**
   * The engine's ledger (the one bound to the conversation row). The port has
   * no reader, so the concrete ledger's `getBalance` is optional here.
   */
  sessionLedger?: BudgetLedgerPort & Partial<BudgetBalanceReader>;
}

export interface SettleChatTurnOptions {
  /**
   * What a failed drain does.
   *
   * `throw` is the CLI rule: a lost rolling_summary / l2_recall write means the
   * answer must not be printed as if the turn had been recorded. `ignore` is
   * the MCP rule: the answer already exists, and a drain fault must not turn a
   * real answer into a tool failure.
   */
  drainFailure?: "throw" | "ignore";
}

/**
 * A budget row, read through the seam the concrete ledger has and the port does
 * not: billing call sites never read a row, so the port declares no reader.
 * Absent on a hand-built ledger means "no row to report", not a fault.
 */
function readBalance(ledger: BudgetLedgerPort & Partial<BudgetBalanceReader>, id: string): BudgetBalance | null {
  return typeof ledger.getBalance === "function" ? ledger.getBalance(id) : null;
}

/**
 * Drain the background memory work, then read the facts about the turn.
 *
 * Design: the order is the whole point. `flushMemory()` waits for the
 * background anchor writes (consolidate is fire-and-forget), and a summary
 * rebuild is background work that drain waits for — so reading the rebuilds or
 * the usage before the drain reports an attempt that had not run yet and a
 * spend that had not been written. The budget balances are read after the drain
 * for the same reason: compaction, summary/re-judge and late settlement are on
 * the row by then.
 *
 * Design: each budget report reads its OWN row. The task row is this
 * execution's spend; the session row is the conversation's history (and, on the
 * task form, one the CLI no longer bills). Two reports, two rows, never mixed.
 */
export async function settleChatTurn(
  runtime: ChatTurnRuntimeView,
  collected: SettleChatTurnCollected = {},
  opts: SettleChatTurnOptions = {},
): Promise<ChatTurnSettlement> {
  const drainFailure = opts.drainFailure ?? "throw";
  try {
    await runtime.flushMemory();
  } catch (error) {
    if (drainFailure === "throw") throw error;
  }
  // Everything below runs after the drain, and after a failed drain only when
  // the caller said the answer must survive it.
  const memoryUsage = runtime.getMemoryUsage();
  const summaryRebuilds = runtime.getSummaryRebuilds();
  const researchLedger = runtime.getResearchLedger?.() ?? null;

  let taskBudget: ChatTurnSettlement["taskBudget"] = null;
  if (collected.taskBudget) {
    const { taskId, ledger } = collected.taskBudget;
    // The wiring hands over a real TaskBudgetLedger, but a hand-built one may
    // omit the read seam; that is "no row to report", not a crash.
    const balance = typeof ledger.getBalance === "function" ? ledger.getBalance(taskId) : null;
    if (balance) taskBudget = { taskId, balance };
  }

  const sessionBudget = collected.sessionId && collected.sessionLedger
    ? readBalance(collected.sessionLedger, collected.sessionId)
    : null;

  return { memoryUsage, summaryRebuilds, researchLedger, taskBudget, sessionBudget };
}

// ---------------------------------------------------------------------------
// Session registration
// ---------------------------------------------------------------------------

const HANDLE_MAX_CHARS = 128;
const HANDLE_PATTERN = /^[\x21-\x7E]+$/;

/**
 * The chat handle rule (#132): visible ASCII, 1..128 chars. The value becomes a
 * SQLite key, so control characters and unbounded lengths are refused.
 *
 * Design: enforced here, not on the wire — `tool-schemas.ts` leaves `sessionId`
 * unconstrained so a malformed handle fails open instead of failing the call.
 * Consolidation is the exception: there the same field names a scope and a bad
 * value fails CLOSED.
 */
export function isValidSessionHandle(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= HANDLE_MAX_CHARS &&
    HANDLE_PATTERN.test(value)
  );
}

export type ChatSessionFaultKind =
  | "no-seams"
  | "mint-invalid"
  | "mint-failed"
  | "register-failed";

export interface ChatSessionFault {
  kind: ChatSessionFaultKind;
  /** The store's own text. Empty for the two refusals that never threw. */
  message: string;
  /** The handle involved, when one exists. */
  sessionId?: string;
}

/**
 * What registering a conversation row actually needs: open/create the row and
 * apply the [budget] that rides with it. Narrowed to those four, per the rule
 * in ./ports — a port lists only what its consumer uses, and a fake implements
 * only that.
 */
export type ChatRegistrationStore =
  Pick<SessionPort, "createSession" | "ensureSession" | "initBudget" | "clearBudgetCaps">;

export interface ChatSessionRegistration {
  sessionId?: string;
  /**
   * The engine ledger, only when registration and budget setup both succeeded.
   * The runtime budgets on `store && sessionId && ledger`, so a failed budget
   * must not leave a ledger that settles against an absent row or aborts
   * `agent.prompt` (#178, CodeRabbit #200).
   */
  ledger?: BudgetLedgerPort;
  fault?: ChatSessionFault;
  budgetFault?: SessionBudgetFault & { sessionId: string };
}

export interface RegisterChatSessionOptions {
  /** The domain recorded on the session row. */
  domain: string;
  /** A caller-supplied handle: resume it instead of minting. */
  requested?: string;
  /** How a brand-new handle is minted: a UUID here, or the store's own. */
  mint?: "uuid" | "store";
  /** Sync the Active Domain's [budget] row on this registration. */
  syncBudget?: boolean;
  budget?: BudgetConfig;
  ledger?: BudgetLedgerPort;
  /** Check the store's seams before use (the MCP rule). */
  checkSeams?: boolean;
}

/**
 * The lease handed back a forked handle whose row could not be registered.
 * Typed so the host can say it in its own words instead of printing a kernel
 * sentence (`Design: this module returns sentences, hosts word them`).
 */
export class ChatTurnForkError extends Error {}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Register the conversation row and apply its [budget] — the decision tree the
 * CLI and MCP hosts used to write twice.
 *
 * Design: the differences between those two copies are inputs, not forks:
 * who mints a new handle (`mint`), what domain the row records (`domain`),
 * whether the [budget] row is touched at all (`syncBudget`), and whether the
 * store's seams are checked first (`checkSeams`). Everything else — ensure
 * before reuse, the ledger rides only a successful budget setup, fail-open on
 * any fault — is one copy. The words for a fault are the caller's: the CLI
 * writes one stderr line, a resident MCP server dedupes by corner.
 *
 * The handle rule itself stays at the boundary that owns it: the MCP tool
 * validates before threading a handle, and the CLI's resume path goes through
 * `selectChatSession`; neither asks registration to re-decide.
 */
export async function registerChatSession(
  store: ChatRegistrationStore | undefined,
  opts: RegisterChatSessionOptions,
): Promise<ChatSessionRegistration> {
  const mintMode = opts.mint ?? "uuid";
  const syncBudget = opts.syncBudget !== false;

  if (!store) return {};
  if (
    opts.checkSeams === true &&
    (typeof (store as Partial<ChatRegistrationStore>).createSession !== "function" ||
      typeof (store as Partial<ChatRegistrationStore>).ensureSession !== "function")
  ) {
    return { fault: { kind: "no-seams", message: "store lacks createSession/ensureSession" } };
  }

  const apply = (sessionId: string): ChatSessionRegistration => {
    if (!syncBudget) return { sessionId };
    const budget = syncSessionBudget(store, sessionId, opts.budget);
    return {
      sessionId,
      ledger: budget.fault ? undefined : opts.ledger,
      ...(budget.fault ? { budgetFault: { ...budget.fault, sessionId } } : {}),
    };
  };

  if (opts.requested !== undefined) {
    try {
      // FK safety: resume_anchors.session_id and messages.session_id reference
      // sessions(id) under foreign_keys = ON. A handle minted by a previous
      // process is not in this store's sessions table yet.
      await store.ensureSession(opts.requested, opts.domain);
    } catch (e) {
      return {
        fault: { kind: "register-failed", message: errText(e), sessionId: opts.requested },
      };
    }
    return apply(opts.requested);
  }

  if (mintMode === "store") {
    let id: string | undefined;
    try {
      const session = await store.createSession(opts.domain);
      id = session?.id;
    } catch (e) {
      return { fault: { kind: "mint-failed", message: errText(e) } };
    }
    if (!isValidSessionHandle(id)) {
      return { fault: { kind: "mint-invalid", message: "createSession returned an empty/malformed id" } };
    }
    return apply(id);
  }

  const id = randomUUID();
  try {
    await store.ensureSession(id, opts.domain);
  } catch (e) {
    return { fault: { kind: "register-failed", message: errText(e), sessionId: id } };
  }
  return apply(id);
}

// ---------------------------------------------------------------------------
// The turn
// ---------------------------------------------------------------------------

/**
 * How one turn ended, in the words both hosts already use.
 *
 * `answered` and `failed` are the two normal answers. `cancelled` is reserved
 * for a caller that was already gone before anything ran; a run cut short
 * mid-flight reports `interrupted` and sets `aborted`, because the two hosts
 * have always disagreed about what to do with that moment and each one reads
 * the flag it wants.
 */
export type ChatTurnOutcome =
  | "answered"
  | "interrupted"
  | "cancelled"
  | "failed"
  | "session-busy"
  | "budget-stopped"
  | "domain-stopped"
  | "session-unavailable";

/** Which error class a runtime stop belongs to. */
function failureKindOf(reason: RuntimeErrorReason | undefined): ChatTurnError["kind"] {
  if (isBudgetStopReason(reason)) return "budget";
  if (reason === "domain-not-established") return "domain";
  return "run";
}

const FAILURE_OUTCOME: Record<ChatTurnError["kind"], ChatTurnOutcome> = {
  busy: "session-busy",
  run: "failed",
  budget: "budget-stopped",
  domain: "domain-stopped",
};

export interface ChatTurnRequest {
  /**
   * The question. Absent means "re-ask the one the interrupted turn stored":
   * `ans chat -c` resumes a run whose prompt never reached the provider, and the
   * runtime reads that question back from the record itself.
   */
  query?: string;
  /** The handle to resume. Absent means a new conversation. */
  sessionId?: string;
  /** Refuse to answer when a known conversation cannot be wired (the MCP rule). */
  mustResume?: boolean;
  /**
   * Scripted mode (`ans chat -p` / a retried turn): buffer the answer instead of
   * streaming it, enforce the task budget before each request, and never wait
   * on another process's lease.
   */
  scripted?: boolean;
  /** The project an attempt records when the conversation has none of its own. */
  attemptProject: string | null;
  /**
   * Design: the caller supplied a handle that cannot be used, so run without
   * memory instead of minting a fresh conversation — a typo in a handle must
   * not create a row the caller never asked for.
   */
  failOpenSession?: boolean;
  /**
   * Design: `done` is the MCP rule (the loop reached its end); `strict` is the
   * CLI's (also not failed and not cancelled, so a run that errored keeps the
   * unfinished row). The two hosts really do disagree about that row.
   */
  attemptCompletion?: "done" | "strict";
  /** What a failed drain does; see `settleChatTurn`. */
  drainFailure?: "throw" | "ignore";
}

export interface ChatTurnEngine {
  /** The assembly the host built: retriever, store, ledger, domain metadata. */
  engine: CompositionResult;
  /** The domain this turn runs under. */
  domain: DomainConfigPort;
  /** The domain recorded on a new session row. */
  sessionDomain: string;
  /** False when the durable store could not be opened (in-memory fallback). */
  durableStore: boolean;
}

/**
 * The host's task-side inputs.
 *
 * Passing this object at all is a promise that a SCRIPTED turn is task-backed:
 * it must end with a task budget scope or a fault. Both current hosts always
 * pass one; the CLI also uses it for warning text, and both use it for the
 * task-to-session link. A caller with no task-side inputs may omit it, and only
 * a DECLARED [budget] stops that scripted run.
 */
export interface ChatTurnTask {
  taskId?: string;
  /** Where the budget wiring reports a degraded corner. */
  warn?: (message: string, key: string) => void;
  /** The sentence after the dash when no task budget can be attached. */
  fallbackText?: string;
  /** Best-effort link from the task record to the conversation it ran under. */
  attachSession?: (sessionId: string) => void;
  /**
   * A budget decision the host already made. A call that can run two operations
   * (chat or consolidate) must decide once, so the host memoizes the wiring and
   * hands the same answer here instead of making the module decide again.
   */
  prewired?: TaskBudgetWiring;
}

/**
 * The host's registration switches are the kernel's own fields: one set of
 * names, so a new switch cannot be added here and silently ignored there.
 *
 * `syncBudget` is required here even though registration defaults it to on:
 * a host that forgot it would silently spend the conversation's account.
 */
export type ChatTurnSessionOptions =
  & Required<Pick<RegisterChatSessionOptions, "syncBudget">>
  & Pick<RegisterChatSessionOptions, "mint" | "checkSeams">
  & {
    /** A registration fault, worded by the host (the CLI prints once; MCP dedupes). */
    onFault?: (fault: ChatSessionFault) => void;
    /** A [budget] fault at registration, worded by the host. */
    onBudgetFault?: (fault: SessionBudgetFault & { sessionId: string }) => void;
  };

export interface ChatTurnRuntimeOptions {
  /** The host's terminal adapter; omitted when nobody can be asked. */
  human?: AskHuman;
  /** The caller's observation span; retrieval audit events land in it. */
  span?: RetrievalObservationSink;
  /**
   * Wait for the late settlement before answering a stop or an interruption,
   * and report how it went. The MCP host needs it because its task row closes
   * on the answer; the CLI never asks.
   */
  awaitLateSettlement?: boolean;
}

/**
 * What a host draws. Design: these are the moments the CLI already printed
 * inline, not a new event protocol — the MCP host ignores every one of them
 * except the recovery notice it forwards as `notifications/progress`.
 */
export type ChatProgressEvent =
  | { kind: "session"; sessionId: string }
  | { kind: "session-fork"; sessionId: string }
  | { kind: "start" }
  | { kind: "recovery"; notice: string }
  | { kind: "text"; content: string }
  | { kind: "tool-call"; name: string; args: unknown }
  | { kind: "tool-result"; name: string }
  | { kind: "search"; query: string }
  | { kind: "search-result" }
  | { kind: "done"; summary: string; recovery?: string; usage: RunUsage | null; context: RunContextUsage | null }
  | { kind: "error"; message: string };

export interface ChatTurnCaps {
  /** Cancellation, from wherever this host gets it (SIGINT, an MCP request). */
  signal?: AbortSignal;
  /**
   * Where progress goes. Absent means the host renders nothing. A host whose
   * rendering is itself async (the MCP progress notification) may return a
   * promise; the turn awaits it so the notice reaches the caller in order.
   */
  progress?: (event: ChatProgressEvent) => void | Promise<void>;
  /** What to do when another attempt holds this conversation's lease. */
  onBusy?: (sessionId: string) => Promise<ChatCollisionChoice>;
}

export interface ChatTurnError {
  kind: "busy" | "run" | "budget" | "domain";
  /** The runtime's own classification of a stop it decided. */
  reason?: RuntimeErrorReason;
  /** Raw text. The host words it: paths and provider detail stay its business. */
  detail: string;
  /** Busy only: the lease facts, so each host words the collision its own way. */
  busy?: ChatAttemptBusyError;
}

export interface ChatTurnResult {
  outcome: ChatTurnOutcome;
  /** True when the caller's signal was aborted by the time the turn ended. */
  aborted: boolean;
  sessionId?: string;
  /**
   * The answer to show. Scripted mode takes only the provider's final answer:
   * a run whose last message was a tool call returns "" there, so the host can
   * say nothing was answered instead of passing narration off as the answer.
   * Every other mode streams text, which is what that host shows.
   */
  answer: string;
  sources?: string[];
  summary?: string;
  recovery?: string;
  usage: { run: RunUsage | null; memorySummary: SummaryUsage | null };
  context: RunContextUsage | null;
  toolCalls: Record<string, number>;
  summaryRebuilds: SummaryRebuildReport[];
  /** Tool-counted research ledger; absent when the research tier was not armed. */
  researchLedger?: ResearchLedger;
  /** Set with `session-unavailable`: could not resume, or could not save. */
  sessionUnavailable?: "resume" | "save";
  error?: ChatTurnError;
  /** Present only when the host asked for the late settlement. */
  lateSettlement?: "settled" | "still-running" | "failed";
  /** This execution's budget row, read after the drain. */
  taskBudget: { taskId: string; balance: TaskBudgetBalance } | null;
  /** The conversation's own row, read after the drain. */
  sessionBudget: BudgetBalance | null;
}

/**
 * A failed drain, carrying the answer it cost.
 *
 * Design: the CLI must not print an answer whose memory write was lost, and it
 * says so in its own sentence — so the answer travels here instead of being
 * printed and retracted. The MCP host never sees this (its rule is `ignore`).
 *
 * Design: the original error rides along as `cause`. This class exists so a
 * failed write is diagnosable, and flattening it to a message would drop the
 * code and stack that make it so.
 */
export class ChatTurnDrainError extends Error {
  constructor(
    cause: unknown,
    /** The run's answer, so the host can judge what its own sentence costs. */
    readonly answer: string | undefined,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ChatTurnDrainError";
  }
}

/**
 * Run one chat turn: register the conversation, wire the budget, build the
 * runtime, run it, settle it.
 *
 * The host keeps everything that is really its own: the engine it built, the
 * model client it resolved or cached, how it words a fault, and what it does
 * with the result. Nothing here writes to the terminal.
 */
export async function runChatTurn(
  input: ChatTurnInput,
  caps: ChatTurnCaps = {},
): Promise<ChatTurnResult> {
  const host = input.host;
  const engine = input.engine.engine;
  // The assembly root hands over its concrete store; each seam below narrows it
  // to the port it actually uses (#770).
  const store = engine.store;
  const signal = caps.signal;
  const emit = async (event: ChatProgressEvent): Promise<void> => {
    try { await caps.progress?.(event); } catch { /* a dead sink must not break the run */ }
  };
  const empty: ChatTurnResult = {
    outcome: "answered",
    aborted: signal?.aborted === true,
    answer: "",
    usage: { run: null, memorySummary: null },
    context: null,
    toolCalls: {},
    summaryRebuilds: [],
    taskBudget: null,
    sessionBudget: null,
  };

  // A caller that is already gone gets no LLM work, no session mint, no budget
  // row. The hosts render this as their own "nothing was answered" answer.
  if (signal?.aborted) return { ...empty, outcome: "cancelled" };

  const task = input.task;
  let taskBudgetScope: { taskId: string; ledger: TaskBudgetLedger } | undefined;
  let taskBudgetFault: string | undefined;
  // Design: the wiring runs even when the host handed over no task object. It
  // owns the three states (undeclared, established, declared-but-failed), so a
  // declared [budget] with nothing to hold it still stops the run — a host that
  // forgot the task must not quietly turn a paid call unmetered.
  const wireBudget = (): void => {
    const wiring = task?.prewired ?? wireTaskBudget(store, task?.taskId, input.engine.domain.budget, {
      ...(task?.fallbackText !== undefined ? { fallbackText: task.fallbackText } : {}),
      ...(task?.warn ? { warn: task.warn } : {}),
    });
    taskBudgetScope = wiring.taskBudget;
    taskBudgetFault = wiring.taskBudgetFault;
    // Task object = scripted billing promise; see ChatTurnTask.
    if (task && input.request.scripted && !taskBudgetFault && !taskBudgetScope) {
      taskBudgetFault = "no task budget scope was established";
    }
  };

  const registerOptions: RegisterChatSessionOptions = {
    domain: input.engine.sessionDomain,
    syncBudget: input.session.syncBudget,
    ...(input.session.mint ? { mint: input.session.mint } : {}),
    ...(input.session.checkSeams ? { checkSeams: true } : {}),
    ...(input.engine.domain.budget ? { budget: input.engine.domain.budget } : {}),
    ...(engine.ledger ? { ledger: engine.ledger } : {}),
  };

  const registration = input.engine.durableStore && input.request.failOpenSession !== true
    ? await registerChatSession(store, {
        ...registerOptions,
        ...(input.request.sessionId !== undefined ? { requested: input.request.sessionId } : {}),
      })
    : {};
  if (registration.fault) input.session.onFault?.(registration.fault);
  if (registration.budgetFault) input.session.onBudgetFault?.(registration.budgetFault);

  let sessionId = registration.sessionId;
  let ledger = registration.ledger;

  // A turn that promised to resume or to save has to be able to do it. The
  // hosts word these two refusals differently, so the reason travels with it.
  if (!sessionId) {
    if (input.request.mustResume) {
      return { ...empty, outcome: "session-unavailable", sessionUnavailable: "resume" };
    }
    if (input.request.scripted) {
      return { ...empty, outcome: "session-unavailable", sessionUnavailable: "save" };
    }
  }

  if (task?.attachSession && sessionId) {
    try { task.attachSession(sessionId); } catch { /* best-effort link */ }
  }
  if (sessionId) await emit({ kind: "session", sessionId });

  wireBudget();

  const toolCalls: Record<string, number> = {};
  let text = "";
  let answer: string | undefined;
  let sources: string[] | undefined;
  let summary: string | undefined;
  let recovery: string | undefined;
  let runUsage: RunUsage | null = null;
  let context: RunContextUsage | null = null;
  let doneSeen = false;
  let runtimeError: { message: string; reason?: RuntimeErrorReason } | undefined;
  let runtime: PiAgentRuntime | undefined;
  let settlement: ChatTurnSettlement | undefined;

  // The lease and the runtime's run lock guard the same session, so they read
  // the same windows. The lease is keyed by the record directory: without one
  // there is nothing another process could share, so no lease is taken.
  const leaseWiring = piSessionOptions(
    input.engine.durableStore ? sessionId : undefined,
    input.llm.apiKey,
    host.env,
    host.cwd,
  );

  try {
    await runChatAttempt({
      store: sessionId ? store : undefined,
      sessionId,
      projectRoot: input.request.attemptProject,
      piSessionDir: leaseWiring.piSessionDir,
      sessionLock: leaseWiring.sessionLock,
      ...(caps.onBusy ? { onBusy: caps.onBusy } : {}),
    }, async (attempt) => {
      if (attempt.sessionId && attempt.sessionId !== sessionId) {
        // Another process held the lease and the caller chose to fork. The new
        // handle needs its own row before anything writes to it.
        const fork = await registerChatSession(store, {
          ...registerOptions,
          requested: attempt.sessionId,
        });
        if (fork.fault) input.session.onFault?.(fork.fault);
        if (fork.budgetFault) input.session.onBudgetFault?.(fork.budgetFault);
        if (fork.sessionId !== attempt.sessionId) {
          throw new ChatTurnForkError("session row registration failed for the forked handle");
        }
        sessionId = fork.sessionId;
        ledger = fork.ledger;
        if (task?.attachSession) {
          try { task.attachSession(attempt.sessionId); } catch { /* best-effort link */ }
        }
        await emit({ kind: "session-fork", sessionId: attempt.sessionId });
      }

      const sessionWiring = piSessionOptions(
        input.engine.durableStore ? sessionId : undefined,
        input.llm.apiKey,
        host.env,
        host.cwd,
      );
      const human = input.runtime?.human;
      const lock = input.request.scripted
        ? { ...sessionWiring.sessionLock, waitMs: 0 }
        : sessionWiring.sessionLock;
      let sessionPlan: SessionWiring = { kind: "none" };
      if (sessionId) {
        // `piSessionDir` exists only when durableStore produced a session id
        // (see the `piSessionOptions` call above), so the full arm already
        // implies durableStore; no second gate here.
        sessionPlan = sessionWiring.piSessionDir
          ? {
            kind: "full",
            sessionId,
            store,
            piSessionDir: sessionWiring.piSessionDir,
            lock,
            requireRecord: input.request.mustResume === true,
          }
          : { kind: "memory", sessionId, store };
      }
      let budgetPlan: BudgetWiring;
      if (taskBudgetScope) {
        budgetPlan = { kind: "task", scope: taskBudgetScope, enforcePerCall: input.request.scripted === true };
      } else if (taskBudgetFault) {
        budgetPlan = { kind: "fault", reason: taskBudgetFault };
      } else if (ledger && store && sessionId) {
        budgetPlan = { kind: "session", ledger };
      } else {
        const reason = sessionId ? "session has no ledger" : "no billing inputs";
        budgetPlan = { kind: "unmetered", reason };
        if (sessionId && !ledger) {
          try {
            task?.warn?.("session has no ledger; this run is unmetered", "budget:unmetered");
          } catch { /* a host warning sink must not break the turn */ }
        }
      }
      const activeRuntime = new PiAgentRuntime({
        host: { cwd: host.cwd, env: host.env },
        domain: {
          config: input.engine.domain,
          source: {
            file: domainTomlPath(host.cwd, engine.domainName ?? "default", engine.domainsDirs, host.env),
            // Only a domain the engine actually loaded makes a missing TOML a fault.
            declared: engine.domainName !== undefined && engine.domainDeclared === true,
            // #188: the same dirs the engine loaded the domain from.
            dirs: engine.domainsDirs,
          },
        },
        model: {
          model: input.llm.model,
          stream: input.llm.streamFn,
          models: input.llm.models,
          getApiKey: async () => input.llm.apiKey,
          contextWindow: input.llm.contextWindow,
          piCompaction: sessionWiring.piCompaction,
          ...(sessionWiring.apiKey !== undefined ? { apiKey: sessionWiring.apiKey } : {}),
        },
        retrieval: {
          retriever: engine.retriever,
          fetchProviders: engine.fetchProviders,
          ...(input.runtime?.span ? { span: input.runtime.span } : {}),
        },
        session: sessionPlan,
        budget: budgetPlan,
        ...(human ? { human } : {}),
        run: {
          signal,
          onRunStart: () => { attempt.markStarted(); },
          includeAnswer: input.request.scripted === true,
        },
      });
      runtime = activeRuntime;
      await emit({ kind: "start" });

      try {
        for await (const event of activeRuntime.run(input.request.query, attempt)) {
          switch (event.type) {
            case "session_recovery":
              await emit({ kind: "recovery", notice: event.notice });
              break;
            case "text":
              text += event.content;
              await emit({ kind: "text", content: event.content });
              break;
            case "tool_call":
              toolCalls[event.name] = (toolCalls[event.name] ?? 0) + 1;
              await emit({ kind: "tool-call", name: event.name, args: event.args });
              break;
            case "tool_result":
              await emit({ kind: "tool-result", name: event.name });
              break;
            case "search":
              await emit({ kind: "search", query: event.query });
              break;
            case "search_result":
              await emit({ kind: "search-result" });
              break;
            case "done":
              doneSeen = true;
              summary = event.summary;
              recovery = event.recovery;
              runUsage = event.usage ?? null;
              context = event.context ?? null;
              if (input.request.scripted) {
                sources = event.sources;
                answer = event.answer;
              }
              await emit({ kind: "done", summary: event.summary, recovery: event.recovery, usage: runUsage, context });
              break;
            case "error":
              runtimeError = {
                message: event.message,
                ...(event.reason !== undefined ? { reason: event.reason } : {}),
              };
              await emit({ kind: "error", message: event.message });
              break;
          }
          if (runtimeError) break;
        }
      } catch (e) {
        runtimeError = { message: errText(e) };
        await emit({ kind: "error", message: runtimeError.message });
      } finally {
        // Design: drain before reading, and drain on every exit path — an error
        // or a cancellation must not leave real spend unrecorded and later read
        // as free. The order lives in settleChatTurn.
        try {
          settlement = await settleChatTurn(activeRuntime, {
            ...(taskBudgetScope ? { taskBudget: taskBudgetScope } : {}),
            ...(sessionId ? { sessionId } : {}),
            ...(engine.ledger ? { sessionLedger: engine.ledger } : {}),
          }, { drainFailure: input.request.drainFailure ?? "throw" });
        } catch (drainError) {
          throw new ChatTurnDrainError(
            drainError,
            input.request.scripted ? answer : undefined,
          );
        }
      }

      const reachedEnd = doneSeen && !runtimeError;
      return {
        completed: input.request.attemptCompletion === "strict"
          ? reachedEnd && signal?.aborted !== true
          : doneSeen,
      } satisfies ChatAttemptOutcome;
    });
  } catch (error) {
    if (error instanceof ChatAttemptBusyError) {
      return {
        ...empty,
        outcome: "session-busy",
        ...(sessionId ? { sessionId } : {}),
        error: { kind: "busy", detail: error.message, busy: error },
      };
    }
    throw error;
  }

  // One classification, read by both the outcome and the error it carries.
  const failureKind = runtimeError ? failureKindOf(runtimeError.reason) : undefined;
  let outcome: ChatTurnOutcome;
  if (failureKind) outcome = FAILURE_OUTCOME[failureKind];
  else outcome = doneSeen ? "answered" : "interrupted";

  // A stop or a cut-off run can still have a late settlement in flight; the MCP
  // host must not close its task row before that lands (#303).
  let lateSettlement: ChatTurnResult["lateSettlement"];
  if (input.runtime?.awaitLateSettlement && runtime && (outcome === "interrupted" || outcome === "budget-stopped")) {
    lateSettlement = await runtime.drainLateSettlement();
  }

  return {
    ...empty,
    outcome,
    aborted: signal?.aborted === true,
    ...(sessionId ? { sessionId } : {}),
    answer: answer ?? (input.request.scripted ? "" : text),
    ...(sources !== undefined ? { sources } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(recovery !== undefined ? { recovery } : {}),
    usage: { run: runUsage, memorySummary: settlement?.memoryUsage ?? null },
    context,
    toolCalls,
    summaryRebuilds: settlement?.summaryRebuilds ?? [],
    ...(settlement?.researchLedger ? { researchLedger: settlement.researchLedger } : {}),
    taskBudget: settlement?.taskBudget ?? null,
    sessionBudget: settlement?.sessionBudget ?? null,
    ...(lateSettlement !== undefined ? { lateSettlement } : {}),
    ...(runtimeError && failureKind
      ? {
          error: {
            kind: failureKind,
            ...(runtimeError.reason !== undefined ? { reason: runtimeError.reason } : {}),
            detail: runtimeError.message,
          } as ChatTurnError,
        }
      : {}),
  };
}

export interface ChatTurnInput {
  host: HostEnv;
  request: ChatTurnRequest;
  engine: ChatTurnEngine;
  /** The model client, already resolved (and cached, on the MCP side). */
  llm: LlmSession;
  task?: ChatTurnTask;
  session: ChatTurnSessionOptions;
  runtime?: ChatTurnRuntimeOptions;
}
