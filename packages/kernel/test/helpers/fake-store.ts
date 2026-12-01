// 假 store：kernel 测试用，不开 SQLite。
//
// 组合函数把原型方法绑到拼出来的对象上，所以测试替换 `anchors` / `memoryHits`
// 这类字段后，读方法立刻看到新值。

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
  SummaryRead,
  SummarySourceRef,
  T0PreferenceRow,
} from "@anysearch-cli/store";

/** 开会话：test 里只要一个稳定、唯一的 id。 */
export class FakeSessionIds {
  private nextId = 0;

  async createSession(domain: string): Promise<Session> {
    const id = "fake-session-" + (++this.nextId);
    return { id, domain, createdAt: "fake" };
  }

  async ensureSession(_sessionId: string, _domain: string): Promise<void> {}
}

let anchorSeq = 0;

let hitSeq = 0;

/** 一条完整的召回命中行；半截对象在真 store 里不存在。 */
export function memoryHit(content: string, sessionId = "fake-session"): MemoryHit {
  return { rowid: ++hitSeq, sessionId, role: "user", content };
}

/** 一条完整的锚点行：测试直接铺锚点时用它，别塞半个对象。 */
export function anchorRow(anchorType: string, payload: unknown, sessionId = "fake-session"): ResumeAnchor {
  return { id: ++anchorSeq, sessionId, anchorType, payload, createdAt: "fake" };
}

/** 恢复锚点：写进数组，读出来还是这些。 */
export class FakeAnchors {
  anchors: ResumeAnchor[] = [];
  saveAnchorCalls: Array<{ type: string; payload: unknown }> = [];

  async getAnchors(_sessionId: string): Promise<ResumeAnchor[]> {
    return [...this.anchors];
  }

  async saveAnchor(sessionId: string, anchorType: string, payload: unknown): Promise<void> {
    this.saveAnchorCalls.push({ type: anchorType, payload });
    this.anchors.push(anchorRow(anchorType, payload, sessionId));
  }
}

/** 页与票据：只记住票，不写页。测试用不到真写页时用它。 */
export class FakeFetch {
  tickets = new Set<string>();

  async savePage(_sessionId: string, _input: SavePageInput): Promise<SavePageResult> {
    // 空实现会让「读页永远失败」看起来像成功；没实现就炸在明显的地方。
    throw new Error("FakeFetch.savePage is not implemented");
  }

  async saveFetchTickets(sessionId: string, kind: FetchTicketKind, values: readonly string[]): Promise<void> {
    for (const value of values) this.tickets.add(ticketKey(sessionId, kind, value));
  }

  hasFetchTicket(sessionId: string, kind: FetchTicketKind, value: string): boolean {
    return this.tickets.has(ticketKey(sessionId, kind, value));
  }

  searchRowForFetch(_sessionId: string, _rowId: number): FetchHandleRow | undefined {
    return undefined;
  }
}

function ticketKey(sessionId: string, kind: FetchTicketKind, value: string): string {
  return sessionId + "\0" + kind + "\0" + value;
}

/** 聊天会话行：记在内存里，语义和 store 的那几列一样。 */
export class FakeChatLease {
  rows = new Map<string, ChatSessionEntry>();

  getChatSession(sessionId: string): ChatSessionEntry | undefined {
    return this.rows.get(sessionId);
  }

  listChatSessions(projectRoot: string | null): ChatSessionEntry[] {
    return [...this.rows.values()]
      .filter((row) => row.projectRoot === projectRoot)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  recordChatProject(sessionId: string, projectRoot: string | null, completed = true): void {
    this.rows.set(sessionId, {
      id: sessionId,
      projectRoot,
      chatTracked: 1,
      isCompleted: completed ? 1 : 0,
      updatedAt: new Date().toISOString(),
    });
  }
}

/** 记忆读：召回和偏好都是可以直接替换的数组。 */
export class FakeRecall {
  memoryHits: MemoryHit[] = [];
  preferences: T0PreferenceRow[] = [];
  /** 每次多查询召回收到的查询组，供断言「variants 真的传下去了」。 */
  multiQueries: string[][] = [];

  async searchMemory(_query: string, _limit?: number): Promise<MemoryHit[]> {
    return [...this.memoryHits];
  }

  async searchMemoryMulti(queries: string[], _limit?: number): Promise<MemoryHit[]> {
    this.multiQueries.push([...queries]);
    return [...this.memoryHits];
  }

  async listPreferences(_projectScope?: string): Promise<T0PreferenceRow[]> {
    return [...this.preferences];
  }
}

/** 摘要出处的可写缝：默认「不记得任何出处」。 */
export class FakeSummarySeams {
  suspended = new Set<number>();

  suspendedSummaryAnchorIds(_sessionId: string): Set<number> {
    return new Set(this.suspended);
  }

  resolveSummarySources(_urls: string[]): SummarySourceRef[] {
    return [];
  }

  resolveSummarySourcesFromReads(_reads: SummaryRead[]): SummarySourceRef[] {
    return [];
  }

  summarySourcesForAnchor(_anchorId: number): SummarySourceRef[] {
    return [];
  }

  prepareLegacySummary(_sessionId: string, _anchorId: number): LegacySummaryState | null {
    return null;
  }

  claimLegacySummary(_sessionId: string, _anchorId: number, _evidenceKey: string): boolean {
    return false;
  }

  finishLegacySummary(
    _sessionId: string,
    _anchorId: number,
    _evidenceKey: string,
    _result: { outcome: string; reasons: string[]; newAnchorId: number | null; usage?: unknown },
  ): void {}
}

/**
 * 把几个假类拼成一个对象：自有字段浅拷贝，原型上的方法绑到这个新对象上。
 * 这样测试替换 `anchors` / `memoryHits` 时，读方法看到的是新数组。
 */
function composeFakes<A extends object>(a: A): A;
function composeFakes<A extends object, B extends object>(a: A, b: B): A & B;
function composeFakes<A extends object, B extends object, C extends object>(a: A, b: B, c: C): A & B & C;
function composeFakes<A extends object, B extends object, C extends object, D extends object>(
  a: A, b: B, c: C, d: D,
): A & B & C & D;
function composeFakes<A extends object, B extends object, C extends object, D extends object, E extends object>(
  a: A, b: B, c: C, d: D, e: E,
): A & B & C & D & E;
function composeFakes(...parts: object[]): any {
  const out: any = {};
  for (const part of parts) {
    for (const key of Object.keys(part)) out[key] = (part as any)[key];
    let proto = Object.getPrototypeOf(part);
    while (proto && proto !== Object.prototype) {
      for (const key of Object.getOwnPropertyNames(proto)) {
        if (key === "constructor" || key in out) continue;
        out[key] = (part as any)[key].bind(out);
      }
      proto = Object.getPrototypeOf(proto);
    }
  }
  return out;
}

/** 一份同时满足 memory-pipeline 那几口的假 store。 */
export function fakePipelineStore(): FakeAnchors & FakeRecall {
  return composeFakes(new FakeAnchors(), new FakeRecall());
}

/** 一份满足 PiAgentRuntime 那几口的假 store：运行记录 + 页/票据 + 记忆 + 摘要出处。 */
export function fakeRuntimeStore(): FakeSessionIds & FakeAnchors & FakeFetch & FakeRecall & FakeSummarySeams & {
  append: (sessionId: string, message: unknown) => Promise<void>;
  saveResults: (sessionId: string, results: unknown[]) => Promise<void>;
  close: () => void;
} {
  const store = composeFakes(
    new FakeSessionIds(), new FakeAnchors(), new FakeFetch(), new FakeRecall(), new FakeSummarySeams(),
  );
  return Object.assign(store, {
    // 运行记录目前没有断言需要：只占位，别把「跑过」当成「验过」。
    append: async (_sessionId: string, _message: unknown) => {},
    saveResults: async (_sessionId: string, _results: unknown[]) => {},
    close: () => {},
  });
}

/** 一份满足 runChatAttempt 需要的假 store：会话 id + 会话行。 */
export function fakeChatStore(): FakeSessionIds & FakeChatLease & { close: () => void } {
  return Object.assign(composeFakes(new FakeSessionIds(), new FakeChatLease()), { close: () => {} });
}
