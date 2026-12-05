// What each stream event contributes, what a failure looks like, and what stays
// absent when the provider says nothing. The consumers read this result instead
// of walking PI's protocol, so these are the cases they rely on.
import assert from "node:assert/strict";
import test from "node:test";
import { collectStream } from "../src/stream-collect";
import type { ModelStream, ModelStreamEvent } from "../src/llm-port";

/** A stream over a fixed event list. */
function streamOf(events: ModelStreamEvent[]): ModelStream {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) yield event;
    },
  };
}

/** A stream that throws after the given events. */
function throwingStream(events: ModelStreamEvent[]): ModelStream {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) yield event;
      throw new Error("socket closed");
    },
  };
}

test("text_delta chunks are joined in arrival order", async () => {
  const out = await collectStream(streamOf([
    { type: "text_delta", delta: "hello " },
    { type: "text_delta", delta: "world" },
    { type: "done", reason: "stop", message: { usage: { totalTokens: 3 } } },
  ]));
  assert.equal(out.text, "hello world");
  assert.equal(out.failed, false);
  assert.equal(out.truncated, false);
  assert.deepEqual(out.usage, { totalTokens: 3 });
});

test("text_end is not added on top of the deltas it repeats", async () => {
  // PI sends text_delta events and then the whole text again in text_end. The
  // answer is what streamed, not twice that.
  const out = await collectStream(streamOf([
    { type: "text_delta", delta: "hello" },
    { type: "text_end", content: "hello" },
    { type: "done", reason: "stop" },
  ]));
  assert.equal(out.text, "hello");
});

test("text_end is read when nothing streamed", async () => {
  const out = await collectStream(streamOf([
    { type: "text_end", content: "one piece" },
    { type: "done", reason: "stop" },
  ]));
  assert.equal(out.text, "one piece");
});

test("the legacy monolithic text event is read", async () => {
  const out = await collectStream(streamOf([
    { type: "text", text: "reuse" },
  ]));
  assert.equal(out.text, "reuse");
});

test("a done message supplies the text when no event carried it", async () => {
  const out = await collectStream(streamOf([
    { type: "done", reason: "stop", message: { content: [{ type: "text", text: "from the message" }] } },
  ]));
  assert.equal(out.text, "from the message");
});

test("a done message wins over a streamed placeholder", async () => {
  // A provider may stream a placeholder (whitespace) and put the real reply on
  // the terminal message. Taking only the deltas would return the placeholder.
  const out = await collectStream(streamOf([
    { type: "text_delta", delta: " " },
    { type: "done", reason: "stop", message: { content: [{ type: "text", text: "the whole answer" }] } },
  ]));
  assert.equal(out.text, "the whole answer");
});

test("a text_end after done does not repeat the terminal text", async () => {
  const out = await collectStream(streamOf([
    { type: "done", reason: "stop", message: { content: [{ type: "text", text: "whole" }] } },
    { type: "text_end", content: "whole" },
  ]));
  assert.equal(out.text, "whole");
});

test("usage absent stays absent, not undefined-valued", async () => {
  const out = await collectStream(streamOf([{ type: "text_delta", delta: "x" }]));
  assert.equal("usage" in out, false);
});

test("thinking and tool-call deltas are not answer text", async () => {
  // PI sends thinking_delta / toolcall_delta with a `delta` field too; folding
  // them in would paste reasoning or tool JSON into a summary.
  const events = [
    { type: "thinking_delta", delta: "why I think so" },
    { type: "toolcall_delta", delta: '{"q":' },
    { type: "text_delta", delta: "answer" },
    { type: "done", reason: "stop" },
  ] as unknown as ModelStreamEvent[];
  const out = await collectStream(streamOf(events));
  assert.equal(out.text, "answer");
});

test("a done with a non-stop reason is truncated, not failed", async () => {
  const out = await collectStream(streamOf([
    { type: "text_delta", delta: "half an answer" },
    { type: "done", reason: "length", message: { usage: { totalTokens: 5 } } },
  ]));
  assert.equal(out.failed, false);
  assert.equal(out.truncated, true);
  assert.equal(out.accepted, false, "a cut-off answer is not usable");
  assert.deepEqual(out.usage, { totalTokens: 5 }, "the billed call is still reported");
});

test("an error event is failed, keeps its usage and message, and is not truncated", async () => {
  const out = await collectStream(streamOf([
    { type: "text_delta", delta: "partial" },
    { type: "error", reason: "error", error: { usage: { totalTokens: 7 }, errorMessage: "upstream died" } },
  ]));
  assert.equal(out.failed, true);
  assert.equal(out.truncated, false);
  assert.equal(out.accepted, false);
  assert.equal(out.text, "partial");
  assert.deepEqual(out.usage, { totalTokens: 7 });
  assert.equal(out.errorMessage, "upstream died");
});

test("an error after a done keeps the spend the done reported", async () => {
  // PI can close a turn with `done` and still fail while flushing; the billed
  // call from the earlier terminal must not vanish from the result.
  const out = await collectStream(streamOf([
    { type: "done", reason: "stop", message: { usage: { totalTokens: 5 } } },
    { type: "error", reason: "error" },
  ]));
  assert.equal(out.failed, true);
  assert.deepEqual(out.usage, { totalTokens: 5 }, "the earlier terminal's spend survives");
  assert.equal("errorMessage" in out, false, "an error event with no text adds no message");
});

test("a stream that throws is failed, truncated, and keeps the error", async () => {
  const out = await collectStream(throwingStream([{ type: "text_delta", delta: "partial" }]));
  assert.equal(out.failed, true);
  assert.equal(out.truncated, true);
  assert.equal(out.text, "partial");
  assert.match(out.errorMessage ?? "", /socket closed/);
});

test("a factory that throws before returning a stream is failed and truncated", async () => {
  const out = await collectStream(() => { throw new Error("no stream"); });
  assert.equal(out.failed, true);
  assert.equal(out.truncated, true);
  assert.equal(out.text, "");
  assert.match(out.errorMessage ?? "", /no stream/);
});

test("collectStream reads the stream the factory returns", async () => {
  const out = await collectStream(() => streamOf([
    { type: "text_delta", delta: "ok" },
    { type: "done", reason: "stop" },
  ]));
  assert.equal(out.text, "ok");
  assert.equal(out.failed, false);
  assert.equal(out.accepted, true);
});

test("a stream that ends without a terminal event is truncated, not failed", async () => {
  // A stub or a closed socket: the text arrived, but nothing said the turn ended.
  const out = await collectStream(streamOf([{ type: "text_delta", delta: "half" }]));
  assert.equal(out.text, "half");
  assert.equal(out.failed, false);
  assert.equal(out.truncated, true);
  assert.equal(out.accepted, true, "the legacy text-only shape stays accepted");
});

test("an aborted terminal is a failure, never a finished answer", async () => {
  const out = await collectStream(streamOf([
    { type: "error", reason: "aborted" },
  ]));
  assert.equal(out.failed, true);
  assert.equal(out.truncated, false);
  assert.equal(out.accepted, false);
  assert.equal(out.text, "");
});
