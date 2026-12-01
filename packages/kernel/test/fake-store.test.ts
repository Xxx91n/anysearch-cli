// 假 store 的自检：composeFakes 的方法绑定是这份辅助文件里唯一的真逻辑。
// 上一轮 CI 红在「替换数组对读方法不生效」，这里留一条直接断言守住它。

import assert from "node:assert/strict";
import test from "node:test";
import { anchorRow, fakePipelineStore, fakeRuntimeStore, memoryHit } from "./helpers/fake-store";

test("a replaced anchors array is what getAnchors reads", async () => {
  const store = fakePipelineStore();
  store.anchors = [anchorRow("rolling_summary", { summary: "first" }, "s")];
  assert.equal((await store.getAnchors("s")).length, 1);
  store.anchors = [anchorRow("rolling_summary", { summary: "second" }, "s")];
  const [row] = await store.getAnchors("s");
  assert.deepEqual(row?.payload, { summary: "second" });
});

test("a replaced memoryHits array is what searchMemory reads", async () => {
  const store = fakePipelineStore();
  store.memoryHits = [memoryHit("hit one")];
  assert.equal((await store.searchMemory("q"))[0]?.content, "hit one");
  store.memoryHits = [memoryHit("hit two")];
  assert.equal((await store.searchMemory("q"))[0]?.content, "hit two");
});

test("saveAnchor stores a complete ResumeAnchor row", async () => {
  const store = fakePipelineStore();
  await store.saveAnchor("session-1", "rolling_summary", { summary: "x" });
  const [row] = await store.getAnchors("session-1");
  assert.ok(row);
  assert.equal(row.sessionId, "session-1");
  assert.equal(row.anchorType, "rolling_summary");
  assert.ok(Number.isInteger(row.id) && row.id > 0, "the anchor carries a real id");
});

test("fakeRuntimeStore carries the run-record seams the runtime calls", async () => {
  const store = fakeRuntimeStore();
  await store.append("s", { role: "user", content: "x" });
  await store.saveResults("s", []);
});

test("suspended anchors are scoped to their session", () => {
  const store = fakeRuntimeStore();
  store.suspendedBySession.set("a", new Set([1, 2]));
  assert.deepEqual([...store.suspendedSummaryAnchorIds("a")].sort(), [1, 2]);
  assert.equal(store.suspendedSummaryAnchorIds("b").size, 0);
});

test("searchMemoryMulti keeps the query variants and returns a copy", async () => {
  const store = fakePipelineStore();
  store.memoryHits = [memoryHit("hit")];
  const hits = await store.searchMemoryMulti(["a", "b"]);
  hits.length = 0;
  assert.equal(store.memoryHits.length, 1, "a mutated result must not change the fake's state");
  assert.deepEqual(store.multiQueries, [["a", "b"]]);
});
