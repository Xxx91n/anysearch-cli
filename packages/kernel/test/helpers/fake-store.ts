// 假 store：kernel 测试用，不开 SQLite。
//
// Design: 端口收窄的收据就是这些假实现。每个类只写自己那一口的方法；测试要
// 把几口拼成一个 store 时用下面两个组合函数。方法写成箭头函数，展开以后 this
// 仍然指向原来的那个实例，所以数组引用也对得上。

import type {
  ChatSessionEntry,
  FetchHandleRow,
  FetchTicketKind,
  LegacySummaryState,
  MemoryHit,
  ResumeAnchor,
  SavePageInput,
  SavePageResult,
  Session,
  SummarySourceRef,
  T0PreferenceRow,
} from "@anysearch-cli/store";

/** 开会话：test 里只要一个稳定、唯一的 id。 */
export class FakeSessionIds {
  private nextId = 0;

  createSession = async (domain: string): Promise<Session> => {
    const id = "fake-session-" + (++this.nextId);
    return { id, domain, createdAt: "fake" };
  };

  ensureSession = async (_sessionId: string, _domain: string): Promise<void> => {};
}

/** 恢复锚点：写进数组，读出来还是这些。 */
export class FakeAnchors {
  anchors: any[] = [];
  saveAnchorCalls: Array<{ type: string; payload: unknown }> = [];

  getAnchors = async (_sessionId: string): Promise<ResumeAnchor[]> => this.anchors;

  saveAnchor = async (_sessionId: string, anchorType: string, payload: unknown): Promise<void> => {
    this.saveAnchorCalls.push({ type: anchorType, payload });
    this.anchors.push({ anchorType, payload });
  };
}

/** 页与票据：只记住票，不写页。测试用不到真写页时用它。 */
export class FakeFetch {
  tickets = new Set<string>();

  savePage = async (_sessionId: string, _input: SavePageInput): Promise<SavePageResult> =>
    ({ id: null, action: "empty" });

  saveFetchTickets = async (sessionId: string, kind: FetchTicketKind, values: readonly string[]): Promise<void> => {
    for (const value of values) this.tickets.add(ticketKey(sessionId, kind, value));
  };

  hasFetchTicket = (sessionId: string, kind: FetchTicketKind, value: string): boolean =>
    this.tickets.has(ticketKey(sessionId, kind, value));

  searchRowForFetch = (_sessionId: string, _rowId: number): FetchHandleRow | undefined => undefined;
}

function ticketKey(sessionId: string, kind: FetchTicketKind, value: string): string {
  return sessionId + "\0" + kind + "\0" + value;
}

/** 聊天会话行：记在内存里，语义和 store 的那几列一样。 */
export class FakeChatLease {
  rows = new Map<string, ChatSessionEntry>();

  getChatSession = (sessionId: string): ChatSessionEntry | undefined => this.rows.get(sessionId);

  listChatSessions = (projectRoot: string | null): ChatSessionEntry[] =>
    [...this.rows.values()]
      .filter((row) => row.projectRoot === projectRoot)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  recordChatProject = (sessionId: string, projectRoot: string | null, completed = true): void => {
    this.rows.set(sessionId, {
      id: sessionId,
      projectRoot,
      chatTracked: 1,
      isCompleted: completed ? 1 : 0,
      updatedAt: new Date().toISOString(),
    });
  };
}

/** 记忆读：召回和偏好都是可以直接替换的数组。 */
export class FakeRecall {
  memoryHits: any[] = [];
  preferences: any[] = [];

  searchMemory = async (_query: string, _limit?: number): Promise<MemoryHit[]> => this.memoryHits;

  searchMemoryMulti = async (_queries: string[], _limit?: number): Promise<MemoryHit[]> => this.memoryHits;

  listPreferences = async (_projectScope?: string): Promise<T0PreferenceRow[]> => this.preferences;
}

/** 摘要出处的可写缝：默认「不记得任何出处」。 */
export class FakeSummarySeams {
  suspended = new Set<number>();

  suspendedSummaryAnchorIds = (): Set<number> => this.suspended;

  resolveSummarySources = (): SummarySourceRef[] => [];

  resolveSummarySourcesFromReads = (): SummarySourceRef[] => [];

  summarySourcesForAnchor = (): SummarySourceRef[] => [];

  prepareLegacySummary = (): LegacySummaryState | null => null;

  claimLegacySummary = (): boolean => false;

  finishLegacySummary = (): void => {};
}

/** 一份同时满足 memory-pipeline 那几口的假 store。 */
export function fakePipelineStore(): FakeAnchors & FakeRecall {
  return { ...new FakeAnchors(), ...new FakeRecall() };
}

/** 一份满足 PiAgentRuntime 那几口的假 store：运行记录 + 页/票据 + 记忆 + 摘要出处。 */
export function fakeRuntimeStore() {
  return {
    ...new FakeSessionIds(),
    ...new FakeAnchors(),
    ...new FakeFetch(),
    ...new FakeRecall(),
    ...new FakeSummarySeams(),
    append: async () => {},
    saveResults: async () => {},
    close: () => {},
  };
}

/** 一份满足 runChatAttempt 需要的假 store：会话 id + 会话行。 */
export function fakeChatStore() {
  return {
    ...new FakeSessionIds(),
    ...new FakeChatLease(),
    close: () => {},
  };
}
