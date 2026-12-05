// The LlmSession port (#907) is implementable without pi-ai: this file builds a
// session from the product's own types and drives it through the stream reader.
// If the port ever grows a PI type again, this test stops compiling — which is
// the point.
import assert from "node:assert/strict";
import test from "node:test";
import type { LlmSession, ModelDescriptor, ModelsPort, StreamRequest } from "../src/llm-port";
import { collectStream } from "../src/stream-collect";

const MODEL: ModelDescriptor = {
  id: "fake-model",
  name: "fake model",
  provider: "fake",
  api: "openai-completions",
  contextWindow: 8_000,
  maxTokens: 1_000,
};

/** A catalog with exactly one model, so `getModel` is exercised without PI. */
const MODELS: ModelsPort = {
  getModel(provider: string, id: string) {
    return provider === MODEL.provider && id === MODEL.id ? MODEL : undefined;
  },
};

test("a session can be built from the port types alone and still streams", async () => {
  const seen: StreamRequest[] = [];
  const session: LlmSession = {
    model: MODEL,
    models: MODELS,
    providerName: MODEL.provider,
    modelName: MODEL.id,
    streamFn: (model, request) => {
      assert.equal(model.id, MODEL.id);
      seen.push(request);
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "text_delta", delta: "ok" };
          yield { type: "done", reason: "stop", message: { usage: { totalTokens: 1 } } };
        },
      };
    },
  };

  const collected = await collectStream(session.streamFn(session.model, { messages: [{ role: "user", content: "hi" }] }));
  assert.equal(collected.text, "ok");
  assert.equal(collected.failed, false);
  assert.equal(seen.length, 1);
});

test("the catalog lookup is the only Models method the port promises", () => {
  assert.equal(MODELS.getModel("fake", "fake-model")?.id, "fake-model");
  assert.equal(MODELS.getModel("other", "fake-model"), undefined);
});
