import type { ModelDescriptor } from "../../src/llm-port";

/** The default model descriptor for tests; a test overrides it only when it must. */
export const TEST_MODEL_DESCRIPTOR: ModelDescriptor = {
  id: "test",
  name: "test",
  provider: "test",
  api: "openai-completions",
};
