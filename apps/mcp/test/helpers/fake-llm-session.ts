// One fake LLM session for tests that drive a host, not the provider (#907).
//
// Before the LlmSession port these tests had to spell PI's `Model` / `Models` /
// `streamSimple` and then cast the whole object with `as unknown as LlmSession`.
// The port is the shape a fake can honestly implement, so this helper does the
// one cast that remains (a test stream is not PI's class) and every caller just
// passes the parts it cares about.
import type { LlmSession, ModelDescriptor, StreamPort } from "@anysearch-cli/kernel";

/** Loose on purpose: callers pass a PI `streamSimple` or a hand-written async generator. */
export type FakeStreamFn = unknown;

export interface FakeLlmSessionOptions {
  /** Identity fields default to a harmless fake; callers usually pass a PI record. */
  model?: Partial<ModelDescriptor> & { id: string };
  streamFn?: FakeStreamFn;
  models?: unknown;
  apiKey?: string | undefined;
  contextWindow?: number | undefined;
  providerName?: string;
  modelName?: string;
}

/** A session that answers nothing unless the test supplies a stream. */
export function fakeLlmSession(options: FakeLlmSessionOptions = {}): LlmSession {
  const model: ModelDescriptor = {
    name: options.model?.id ?? "fake-model",
    provider: "fake",
    api: "openai-completions",
    ...options.model,
  };
  return {
    model,
    // The fake stream is an async iterable of our events; PI's class is not
    // involved, and that is exactly what the port exists to allow.
    streamFn: (options.streamFn ?? (() => emptyStream())) as unknown as StreamPort,
    models: (options.models ?? { getModel: () => model }) as LlmSession["models"],
    providerName: options.providerName ?? model.provider,
    modelName: options.modelName ?? model.id,
    ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
    ...(options.contextWindow === undefined ? {} : { contextWindow: options.contextWindow }),
  };
}

/** A stream that ends without an event. */
async function* emptyStream(): AsyncGenerator<never> {
  // no events
}
