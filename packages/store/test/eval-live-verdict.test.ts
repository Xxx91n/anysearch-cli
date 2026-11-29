import { test } from "node:test";
import assert from "node:assert/strict";
import {
  unmeasuredReason,
  roundInconclusive,
  roundEmpty,
  type LiveSearchJson,
} from "../src/eval/live-verdict";

const answered: LiveSearchJson = {
  providersQueried: ["exa"],
  providersFailed: [],
  providersCancelled: [],
  outcome: "answer",
};

test("全失败记没测到，原因点名哪一家和错误类", () => {
  const why = unmeasuredReason(
    {
      providersQueried: ["exa", "tavily"],
      providersFailed: ["exa", "tavily"],
      providersCancelled: [],
      providerErrorClasses: { tavily: "rate-limit" },
    },
    false,
  );
  assert.ok(why !== null);
  assert.match(why, /exa:failed/);
  assert.match(why, /tavily:failed\/rate-limit/);
});

test("全被掐记没测到", () => {
  const why = unmeasuredReason(
    { providersQueried: ["anysearch"], providersFailed: [], providersCancelled: ["anysearch"] },
    false,
  );
  assert.ok(why !== null);
  assert.match(why, /anysearch:cancelled/);
});

test("失败和被掐混在一起也算都没回来", () => {
  const why = unmeasuredReason(
    {
      providersQueried: ["exa", "tavily"],
      providersFailed: ["exa"],
      providersCancelled: ["tavily"],
    },
    false,
  );
  assert.ok(why !== null);
  assert.match(why, /exa:failed/);
  assert.match(why, /tavily:cancelled/);
});

test("有源回来就交给检索期望判", () => {
  assert.equal(unmeasuredReason(answered, false), null);
});

test("abstain 题碰上臂被掐，池子不完整 → 没测到", () => {
  const why = unmeasuredReason(
    { ...answered, providersQueried: ["exa", "tavily"], providersCancelled: ["tavily"], outcome: "cancelled" },
    true,
  );
  assert.ok(why !== null);
  assert.match(why, /pool cut short/);
});

test("有源回来、abstain 也成立 → 照常判", () => {
  assert.equal(unmeasuredReason({ ...answered, outcome: "abstain" }, true), null);
});

test("providersQueried 缺失不算没测到，交给执行器的契约断言判红", () => {
  assert.equal(unmeasuredReason({}, false), null);
  assert.equal(unmeasuredReason({ providersQueried: "exa" }, false), null);
});

test("空数组或坏元素是信封坏了，也不判没测到", () => {
  assert.equal(unmeasuredReason({ providersQueried: [] }, false), null);
  assert.equal(unmeasuredReason({ providersQueried: [null] }, false), null);
  assert.equal(unmeasuredReason({ providersQueried: [""] }, false), null);
});

test("引擎没源就抛的那句记没测到，并把 stderr 第一行带出来", () => {
  const why = unmeasuredReason(
    {
      __error:
        "unparseable stdout exit=1 stderr=ans search error: No providers registered Providers absent (build failure): exa — permanent: missing/invalid credential",
    },
    false,
  );
  assert.ok(why !== null);
  assert.match(why, /No providers registered/);
  assert.match(why, /build failure/);
});

test("别的 __error 是真坏了，不记没测到", () => {
  assert.equal(unmeasuredReason({ __error: "spawn ENOENT" }, false), null);
});

test("CLI 一直没回话（超时被信号杀掉），也算没测到", () => {
  const why = unmeasuredReason(
    { __noAnswer: true, __timeoutMs: 60000, __error: "Error: spawnSync ETIMEDOUT" },
    false,
  );
  assert.ok(why !== null);
  assert.match(why, /60000 ms/);
});

test("过半没测到才 INCONCLUSIVE，正好一半不算", () => {
  assert.equal(roundInconclusive({ pass: 0, fail: 5, unmeasured: 5 }), false);
  assert.equal(roundInconclusive({ pass: 0, fail: 4, unmeasured: 6 }), true);
  assert.equal(roundInconclusive({ pass: 0, fail: 0, unmeasured: 10 }), true);
});

test("一条都没跑单独判空，不靠一半规则", () => {
  assert.equal(roundEmpty({ pass: 0, fail: 0, unmeasured: 0 }), true);
  assert.equal(roundEmpty({ pass: 1, fail: 0, unmeasured: 0 }), false);
});
