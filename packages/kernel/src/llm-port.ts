// The kernel's own LLM vocabulary (#907).
//
// Design: the port describes only what the six consumers read, not all of PI's
// record — a mirror would need upkeep on every PI release and buy nothing.
//
// Everything a consumer needs from a model session lives here, in types the
// product owns. PI's `Model` / `Models` / `streamSimple` stop at `llm-init.ts`,
// the one allowlisted file that turns our port back into a PI call; a host or a
// test can now stand a fake session on this seam without importing PI at all.
//
// The shapes are deliberately narrow: only the fields the current consumers
// read. `ModelDescriptor` is not a mirror of PI's `Model` — a mirror would need
// upkeep on every PI release and would buy nothing.

/**
 * One chat model as this product reads it. Every PI `Model` satisfies it, so
 * the real sessions need no cast; the optional fields are exactly the ones
 * consumers read, not the whole PI record.
 */
export interface ModelDescriptor {
  id: string;
  name: string;
  provider: string;
  api: string;
  baseUrl?: string;
  contextWindow?: number;
  maxTokens?: number;
  cost?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    tiers?: readonly unknown[];
  };
  input?: readonly string[];
  reasoning?: boolean;
  /**
   * Wire-compatibility overrides. `pi-runtime` reads
   * `supportsMidConvoSystemMessages` when it budgets a request; the rest stays
   * in PI's own record (the runtime reads the real model there).
   */
  compat?: { supportsMidConvoSystemMessages?: boolean };
}

/** The one catalog lookup the memory pipeline needs (an independent summary model). */
export interface ModelsPort {
  getModel(provider: string, id: string): ModelDescriptor | undefined;
}

/** What one model call carries. `messages` keeps the provider transcript shape untouched. */
export interface StreamRequest {
  messages: readonly unknown[];
  systemPrompt?: string;
  tools?: readonly unknown[];
}

/** The knobs every call site actually passes. */
export interface StreamOptions {
  apiKey?: string;
  signal?: AbortSignal;
}

/**
 * One event of a model reply. Only the fields the six consumers read: text as
 * it streams, the terminal message (and its spend), and a failed turn. PI sends
 * more (`partial`, `contentIndex`, tool-call events); those pass through
 * untouched and are simply not part of this contract.
 */
export type ModelStreamEvent =
  | { type: "text_delta"; delta: string }
  | { type: "text_end"; content: string }
  /** Defensive: some PI versions emitted the whole text as one event. */
  | { type: "text"; text: string }
  | {
    type: "done";
    reason?: string;
    message?: { usage?: unknown; content?: unknown };
  }
  | {
    type: "error";
    reason?: string;
    error?: { usage?: unknown };
  };

/**
 * A reply stream. `result?()` is PI's convenience seam: the coding agent's
 * summarizer calls it instead of walking the events itself, and `llm-init`
 * keeps the real implementation. A fake stream may omit it; `collectStream`
 * reads events, never `result()`.
 */
export interface ModelStream extends AsyncIterable<ModelStreamEvent> {
  result?(): Promise<unknown>;
}

/** The stream seam: one call, one stream. */
export type StreamPort = (
  model: ModelDescriptor,
  request: StreamRequest,
  options?: StreamOptions,
) => ModelStream;

/**
 * One configured LLM session.
 *
 * `model` and `models` deliberately stay separate: the pipeline may summarize
 * with a different catalog model (`compaction.model`) while every other call
 * uses the main one.
 */
export interface LlmSession {
  model: ModelDescriptor;
  models: ModelsPort;
  streamFn: StreamPort;
  providerName: string;
  modelName: string;
  apiKey?: string;
  /**
   * #113: the REAL context window, or undefined when it is unknown (custom
   * endpoint without LlmSessionOptions.contextWindow). `model.contextWindow`
   * always carries a number for PI's request budgeting, so it cannot tell
   * "known 128000" from "unknown -> 128000 placeholder".
   */
  contextWindow?: number;
}
