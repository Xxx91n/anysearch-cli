// Required dynamic-import loader: single-flight in-flight loads, resolved
// exports cached, rejected loads retried, missing exports reported clearly.
import assert from "node:assert/strict";
import test from "node:test";
import { loadRequired } from "../src/loader.js";

test("single-flight shares one in-flight load and caches the resolved export", async () => {
  const key = "test:loader/single-flight";
  const deferred = Promise.withResolvers<unknown>();
  let calls = 0;
  const run = () => "ok";
  const load = () => {
    calls += 1;
    return deferred.promise;
  };

  const first = loadRequired<() => string>(key, load, "run");
  const second = loadRequired<() => string>(key, load, "run");
  assert.equal(first, second, "concurrent callers share one in-flight promise");
  assert.equal(calls, 1, "the module loads once");

  deferred.resolve({ run });
  assert.equal(await first, run);
  assert.equal(await second, run);
  assert.equal(await loadRequired<() => string>(key, load, "run"), run);
  assert.equal(calls, 1, "the resolved export is cached");
});

test("a rejected load is not cached and the next call retries", async () => {
  const key = "test:loader/rejected-not-cached";
  let calls = 0;
  const load = () => {
    calls += 1;
    return calls === 1
      ? Promise.reject(new Error("boom"))
      : Promise.resolve({ run: () => "recovered" });
  };

  await assert.rejects(
    loadRequired(key, load, "run"),
    /failed to load test:loader\/rejected-not-cached: boom/,
  );
  assert.equal(calls, 1);

  const recovered = await loadRequired<() => string>(key, load, "run");
  assert.equal(calls, 2, "the rejected promise was not remembered");
  assert.equal(recovered(), "recovered");
});

test("concurrent callers of a rejected load share the failure, then retry", async () => {
  const key = "test:loader/rejected-single-flight";
  const deferred = Promise.withResolvers<unknown>();
  let calls = 0;
  const load = () => {
    calls += 1;
    return Promise.resolve()
      .then(() => (calls === 1 ? deferred.promise : { run: () => "second" }));
  };

  const first = loadRequired<() => string>(key, load, "run");
  const second = loadRequired<() => string>(key, load, "run");
  assert.equal(first, second);

  deferred.reject(new Error("network blip"));
  await assert.rejects(first, /failed to load test:loader\/rejected-single-flight: network blip/);
  await assert.rejects(second, /network blip/);

  const recovered = await loadRequired<() => string>(key, load, "run");
  assert.equal(calls, 2, "only the retry loads again");
  assert.equal(recovered(), "second");
});

test("a synchronous throw from load is wrapped as a rejected load and retried", async () => {
  const key = "test:loader/sync-throw";
  let calls = 0;
  const load = () => {
    calls += 1;
    if (calls === 1) throw new Error("sync boom");
    return Promise.resolve({ run: () => "ok" });
  };

  await assert.rejects(
    loadRequired(key, load, "run"),
    /failed to load test:loader\/sync-throw: sync boom/,
  );
  assert.equal(calls, 1);

  const recovered = await loadRequired<() => string>(key, load, "run");
  assert.equal(calls, 2);
  assert.equal(recovered(), "ok");
});

test("different exports from one module keep separate cache entries", async () => {
  const key = "test:loader/two-exports";
  let calls = 0;
  const load = () => {
    calls += 1;
    return Promise.resolve({ a: () => "a", b: () => "b" });
  };

  const a = await loadRequired<() => string>(key, load, "a");
  const b = await loadRequired<() => string>(key, load, "b");
  assert.equal(a(), "a");
  assert.equal(b(), "b");
  assert.equal(calls, 2);
  assert.equal(await loadRequired<() => string>(key, load, "a"), a);
  assert.equal(calls, 2, "the resolved export is cached per export name");
});

test("a module without the expected entry export fails clearly and is not cached", async () => {
  const key = "test:loader/missing-export";
  let calls = 0;
  const load = () => {
    calls += 1;
    return Promise.resolve({ other: true });
  };

  await assert.rejects(
    loadRequired(key, load, "run"),
    /MCP entry: test:loader\/missing-export does not export run\(\)/,
  );
  await assert.rejects(
    loadRequired(key, load, "run"),
    /MCP entry: test:loader\/missing-export does not export run\(\)/,
  );
  assert.equal(calls, 2, "the validation failure was not cached");
});
