// 假 store：kernel 测试用，不开 SQLite。
//
// Design: 端口收窄的收据就是这些假实现。每个类只写自己那一口的方法；测试要
// 把几口拼成一个 store 时就展开实例。方法写成箭头函数，展开以后 this 仍然
// 指向原来的那个实例，所以数组引用也对得上。

export class FakeAnchors {
  anchors: any[] = [];
  saveAnchorCalls: Array<{ type: string; payload: unknown }> = [];

  getAnchors = async (_sessionId: string): Promise<any[]> => this.anchors;

  saveAnchor = async (_sessionId: string, anchorType: string, payload: unknown): Promise<void> => {
    this.saveAnchorCalls.push({ type: anchorType, payload });
    this.anchors.push({ anchorType, payload });
  };
}

export class FakeRecall {
  memoryHits: any[] = [];
  preferences: any[] = [];

  searchMemory = async (_query: string, _limit?: number): Promise<any[]> => this.memoryHits;

  searchMemoryMulti = async (_queries: string[], _limit?: number): Promise<any[]> => this.memoryHits;

  listPreferences = async (_projectScope?: string): Promise<any[]> => this.preferences;
}

/** 一份同时满足 memory-pipeline 那几口的假 store。 */
export function fakePipelineStore(): FakeAnchors & FakeRecall {
  return { ...new FakeAnchors(), ...new FakeRecall() };
}
