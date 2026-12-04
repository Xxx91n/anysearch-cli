// The host-side mapping from a resolved LLM config to session options.
//
// #864: `ans_chat` and `research_web` read the SAME layered config (flag > env
// > project > user, #300) and must build the same session shape from it.
// `ans_chat` adds its process cache on top, `research_web` builds one throwaway
// session per call — neither difference belongs here. What lives here is the
// mapping alone, so a field added to one caller cannot silently miss the other.
//
// The kernel stays env-free: the window value (#113) is read from the host
// snapshot here and passed in.

import { parseContextWindow, type HostEnv, type LlmSessionOptions } from "@anysearch-cli/kernel";
import type { ResolvedLlmConfig } from "@anysearch-cli/store";

/** ans_chat's refusal when a custom endpoint has no wire protocol. A caller
 * that treats the same state as "no model" (research_web) reads
 * `hasCompleteEndpoint` instead of matching this text. */
export const LLM_ENDPOINT_MISSING_API = "ANS_LLM_BASE_URL requires ANS_LLM_API=chat|messages|responses";

/**
 * Map a resolved config onto the options a session is built from.
 *
 * Throws only for a malformed `ANS_LLM_CONTEXT_WINDOW` (#113) — the same
 * failure the caller had before this was shared. A custom endpoint without its
 * `api` is NOT thrown here: `ans_chat` refuses it loudly, `research_web` reads
 * it as "no model", and each can only make that call itself.
 */
export function llmSessionOptions(cfg: ResolvedLlmConfig, host: HostEnv): LlmSessionOptions {
  return {
    provider: cfg.provider ?? "",
    model: cfg.model ?? "",
    baseUrl: cfg.baseUrl,
    api: cfg.api,
    apiKey: cfg.apiKey,
    // Custom endpoints carry no catalog window; catalog models get theirs from
    // the model table unless this overrides it.
    contextWindow: parseContextWindow(host.env.ANS_LLM_CONTEXT_WINDOW),
  };
}

/** A configured endpoint is usable: either there is none, or it declares how
 * to speak to it. */
export function hasCompleteEndpoint(opts: LlmSessionOptions): boolean {
  return !opts.baseUrl || Boolean(opts.api);
}
