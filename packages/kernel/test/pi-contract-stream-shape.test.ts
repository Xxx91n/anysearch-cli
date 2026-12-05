// PI contract group, boundary 5 of 6 (#910; decision #899).
//
// Locks the provider stream's minimal shape as the real consumer reads it:
//   - PI's lazy wrapper calls the provider stream's `result()` seam after the
//     terminal event, and `done.message.usage` is where usage comes from;
//   - an `error` terminal is a failed turn and must not look like a completion;
//   - a per-call budgeted run settles every provider call from `result()`, so a
//     stream without it fails loudly instead of losing the spend silently.
//
// The collectStream helper and its text_delta / text_end cases belong to #907
// (`stream-collect.test.ts`); this file only locks the stream shape the agent
// loop and the budget settlement consume.
//
// Run: pnpm --filter @anysearch-cli/kernel run test

import { test } from "node:test";
import { makeRuntime } from "./helpers/runtime";
import {
  contractErrorStream,
  contractReply,
  contractStream,
  expectSame,
  expectTrue,
} from "./helpers/pi-contract";

async function drain(iterable: AsyncIterable<any>): Promise<any[]> {
  const events: any[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

test("PI reads result() and the usage on done.message", async () => {
  const message = contractReply("stream contract answer", {
    usage: {
      input: 11,
      output: 7,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 18,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  let resultCalls = 0;
  const stream = {
    ...contractStream(message),
    result: async () => {
      resultCalls++;
      return message;
    },
  };
  const runtime = makeRuntime({ model: { stream: (() => stream) as any } });
  const events = await drain(runtime.run("stream shape probe"));

  expectTrue("PI awaited result() at least once", resultCalls >= 1);
  const done = events.find((event) => event?.type === "done");
  expectSame("the run completed", !!done, true);
  expectSame("the usage came from done.message", done?.usage?.totalTokens, 18);
});

test("an error terminal is consumed as a failure, not a completion", async () => {
  const runtime = makeRuntime({
    model: { stream: (() => contractErrorStream("CONTRACT-STREAM-ERROR")) as any },
  });
  const events = await drain(runtime.run("stream error probe"));

  const error = events.find((event) => event?.type === "error");
  expectTrue("the run reported an error", !!error);
  expectTrue("the provider's error text is carried", String(error?.message ?? "").includes("CONTRACT-STREAM-ERROR"));
  expectTrue("no done was reported", !events.some((event) => event?.type === "done"));
});

test("a per-call budgeted run fails loudly when the stream has no result()", async () => {
  const ledger = {
    reserveCalls: () => true,
    settleCalls: () => {},
    reserveTokens: () => true,
    settleTokens: () => {},
    reserveUsd: () => true,
    settleUsd: () => {},
  };
  const message = contractReply("a reply with no result seam");
  const stream = {
    async *[Symbol.asyncIterator]() {
      yield { type: "done", reason: "stop", message };
    },
  };
  const runtime = makeRuntime({
    model: { stream: (() => stream) as any },
    budget: {
      kind: "task",
      scope: { taskId: "contract-stream-shape", ledger: ledger as any },
      enforcePerCall: true,
    },
  });
  const events = await drain(runtime.run("stream without result probe"));

  const error = events.find((event) => event?.type === "error");
  expectTrue("the run reported an error", !!error);
  expectTrue("the failure names the missing result seam", /result/i.test(String(error?.message ?? "")));
  expectTrue("no done was reported", !events.some((event) => event?.type === "done"));
});
