// PI contract group, boundary 4 of 6 (#910; decision #899).
//
// Locks the synthetic provider's auth bridge:
//   - PI resolves the registered provider key and hands it to `streamSimple`;
//   - anysearch's placeholder key must never reach the caller's streamFn, or
//     pi-ai would treat it as explicit auth and shadow the provider's own env
//     fallback (`getClientApiKey` returns a non-empty key as-is);
//   - a real configured key must be preserved unchanged.
//
// This is the auth boundary, not a general chat behaviour: the only assertion
// is what the caller's streamFn receives. Keys are never printed; a failure
// says "the real key" / "the placeholder" / "undefined".
//
// Run: pnpm --filter @anysearch-cli/kernel run test

import { test } from "node:test";
import { PLACEHOLDER_API_KEY } from "../src/pi-runtime";
import { makeRuntime } from "./helpers/runtime";
import {
  contractReply,
  contractStream,
  drainEvents,
  expectSame,
  expectTrue,
} from "./helpers/pi-contract";

function capturingStream() {
  const calls: any[] = [];
  return {
    calls,
    stream: (_model: any, _context: any, options: any) => {
      calls.push(options);
      return contractStream(contractReply("auth bridge answer"));
    },
  };
}

function describeKey(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === PLACEHOLDER_API_KEY) return "the placeholder";
  return "another key";
}

test("the placeholder key is stripped when no real key is configured", async () => {
  const captured = capturingStream();
  const runtime = makeRuntime({ model: { stream: captured.stream as any } });
  await drainEvents(runtime.run("placeholder auth probe"));

  expectSame("the provider was called once", captured.calls.length, 1);
  expectSame("the streamFn received no API key", describeKey(captured.calls[0]?.apiKey), "undefined");
});

test("a real configured key is preserved", async () => {
  const realKey = "sk-contract-real-key";
  const captured = capturingStream();
  const runtime = makeRuntime({
    model: { stream: captured.stream as any, apiKey: realKey },
  });
  await drainEvents(runtime.run("real key auth probe"));

  expectSame("the provider was called once", captured.calls.length, 1);
  expectSame("the streamFn received the real key",
    captured.calls[0]?.apiKey === realKey ? "the real key" : describeKey(captured.calls[0]?.apiKey),
    "the real key");
});

test("the placeholder is a distinct non-empty sentinel", () => {
  expectTrue("the placeholder is a non-empty string",
    typeof PLACEHOLDER_API_KEY === "string" && PLACEHOLDER_API_KEY.length > 0);
});
