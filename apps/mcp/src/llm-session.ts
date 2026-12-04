// #864: the one mapping from a resolved LLM config to session options, shared by
// `ans_chat` (which caches the session) and `research_web` (which builds one per
// call). The kernel stays env-free: the window value (#113) is read from the
// host snapshot here and passed in.

import { parseContextWindow, type HostEnv, type LlmSession, type LlmSessionOptions } from "@anysearch-cli/kernel";
import type { ResolvedLlmConfig } from "@anysearch-cli/store";
import type { McpToolState } from "./tool-state.js";

/** ans_chat's refusal when a custom endpoint has no wire protocol. */
const LLM_ENDPOINT_MISSING_API = "ANS_LLM_BASE_URL requires ANS_LLM_API=chat|messages|responses";

/** Map a resolved config onto the options a session is built from. Throws only
 * for a malformed `ANS_LLM_CONTEXT_WINDOW` (#113), as before this was shared. */
export function llmSessionOptions(cfg: ResolvedLlmConfig, host: HostEnv): LlmSessionOptions {
  return {
    provider: cfg.provider ?? "",
    model: cfg.model ?? "",
    baseUrl: cfg.baseUrl,
    api: cfg.api,
    // Whatever source the resolver accepted is provider-appropriate: an explicit
    // ANS_LLM_API_KEY, a user-file env_key indirection, or the user credential
    // file (#300, #301). pi-ai's `options.apiKey ?? auth.apiKey` then uses it
    // instead of the provider's own env; gating it on baseUrl would make a
    // working CLI config fail auth only on the MCP path.
    apiKey: cfg.apiKey,
    // Custom endpoints carry no catalog window; catalog models get theirs from
    // the model table unless this overrides it.
    contextWindow: parseContextWindow(host.env.ANS_LLM_CONTEXT_WINDOW),
  };
}

/** A configured endpoint is usable: either there is none, or it says how to
 * speak to it. */
function hasCompleteEndpoint(opts: LlmSessionOptions): boolean {
  return !opts.baseUrl || Boolean(opts.api);
}

/** Build one session from options. Not `async` on purpose: `ans_chat` must
 * refuse an incomplete endpoint before it touches its cache, and a rejected
 * promise cached even for one turn is state the old path never wrote. */
export function buildLlmSession(state: McpToolState, opts: LlmSessionOptions): Promise<LlmSession> {
  if (!hasCompleteEndpoint(opts)) throw new Error(LLM_ENDPOINT_MISSING_API);
  return state.createAnsChatSession(opts);
}
