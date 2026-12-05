// A fake LLM session for tests that do not wire a real provider.
//
// Pass PI's `streamSimple` or a hand-written async generator as `streamFn`;
// the helper owns the one cast the port requires. `ModelDescriptor` and
// `ModelsPort` are the port's own types, so callers stay free of PI imports.
import type { LlmSession, ModelDescriptor, ModelsPort, StreamPort } from "@anysearch-cli/kernel";

/**
 * PI's `streamSimple` and a hand-written async generator do not share one
 * structural signature; both shapes are named here, and the helper casts once.
 */
export type FakeStreamFn =
  | StreamPort
  | ((model: unknown, request: unknown, options?: unknown) => AsyncIterable<unknown>);

export interface FakeLlmSessionOptions {
  /** Identity fields default to a harmless fake; callers usually pass a PI record. */
  model?: Partial<ModelDescriptor> & { id: string };
  streamFn?: FakeStreamFn;
  models?: ModelsPort;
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
    streamFn: (options.streamFn ?? (() => emptyStream())) as unknown as StreamPort,
    // The default lookup answers exactly the model this session carries, so a
    // test that asks for an unknown summary model gets "not found" instead of
    // the main model by accident.
    models: options.models ?? {
      getModel: (provider, id) => (provider === model.provider && id === model.id ? model : undefined),
    },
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
