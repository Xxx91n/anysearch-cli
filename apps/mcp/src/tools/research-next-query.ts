// #864: research_web's next-question source, built from the host's own model.
//
// A machine with `ANS_LLM_*` set (or the same values in the user/project TOML)
// asks its configured model, once per round, what to search next. The config
// resolution is the same one `ans_chat` uses; the session is a one-shot build
// that deliberately does NOT enter ans_chat's process cache — this call writes
// one sentence and nothing else.
//
// Everything that can go wrong with that configuration reads as "no model":
// no provider/model/key, a custom endpoint without its wire protocol, a
// session that fails to build. The research call then stops after round 1 and
// still returns what it found — a side call must never be the reason a
// research call fails.

import { askNextQuery, type HostEnv, type LlmSession, type LlmSessionOptions, type NextResearchQuery } from "@anysearch-cli/kernel";
import type { ResolvedLlmConfig } from "@anysearch-cli/store";
import { hasCompleteEndpoint, llmSessionOptions } from "../llm-session.js";
import { writeRedactedDiagnostic, writeStderr } from "../stderr.js";
import type { McpToolState } from "../tool-state.js";

function describe(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Build the source the round loop calls, or null when this host has no model
 * to ask. Resolving and building happen once per research call; the returned
 * function then asks the same session each round.
 */
export async function createResearchNextQuerySource(
  state: McpToolState,
  host: HostEnv,
): Promise<NextResearchQuery | null> {
  let cfg: ResolvedLlmConfig;
  try {
    // The resolver's own warnings are already sanitized at the source (the
    // store never quotes a key); they go to stderr like ans_chat's do.
    cfg = state.resolveLlmConfig({ ...host, warn: (message) => writeStderr(message) });
  } catch (e) {
    writeRedactedDiagnostic("[anysearch] research_web next-question config: " + describe(e));
    return null;
  }
  // The ticket's rule: provider, model and key all have to resolve. An absent
  // key is not a credential pi-ai could fill in later — the resolver already
  // folded the provider's own env and the user credential file into `apiKey`.
  if (!cfg.provider || !cfg.model || !cfg.apiKey) return null;

  let opts: LlmSessionOptions;
  try {
    // A malformed ANS_LLM_CONTEXT_WINDOW fails here; ans_chat fails the call
    // for it, but a question-writing side call is not worth that.
    opts = llmSessionOptions(cfg, host);
  } catch (e) {
    writeRedactedDiagnostic("[anysearch] research_web next-question config: " + describe(e));
    return null;
  }
  if (!hasCompleteEndpoint(opts)) return null;

  let session: LlmSession;
  try {
    session = await state.createAnsChatSession(opts);
  } catch (e) {
    writeRedactedDiagnostic("[anysearch] research_web next-question session: " + describe(e));
    return null;
  }

  return async (round) => {
    try {
      return await askNextQuery(session, round);
    } catch (e) {
      // A timeout, a cancelled call or an upstream failure: the round loop
      // reads null as "no next question" and keeps the material it merged.
      writeRedactedDiagnostic("[anysearch] research_web next question: " + describe(e));
      return null;
    }
  };
}
