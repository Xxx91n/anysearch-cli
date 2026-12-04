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

import { NEXT_QUERY_TIMEOUT_MS, askNextQuery, type HostEnv, type LlmSession, type NextResearchQuery } from "@anysearch-cli/kernel";
import type { ResolvedLlmConfig } from "@anysearch-cli/store";
import { createOneShotLlmSession } from "../llm-session.js";
import { writeRedactedDiagnostic, writeStderr } from "../stderr.js";
import type { McpToolState } from "../tool-state.js";

function describe(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Build a session, but never wait longer than the question's own budget for it.
 *
 * Design: this is a SECOND 3-second cap, not the question's. The build is local
 * work (dynamic imports, a registry) and normally instant, so the two caps are
 * not merged into one deadline: the worst first round is 3s of build plus 3s of
 * model, and a later round is 3s. Claiming one shared budget here would be
 * untrue the moment a build took its full cap.
 */
function boundedBuild(work: Promise<LlmSession>): Promise<LlmSession> {
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(
        () => reject(new Error("research next-question session build timed out after " + NEXT_QUERY_TIMEOUT_MS + "ms")),
        NEXT_QUERY_TIMEOUT_MS,
      );
      // A pending timer must not hold the process open on its own.
      timer.unref?.();
    }),
  ]);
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
    // Design: config resolution stays at the caller rather than inside the
    // shared session module. ans_chat reads the WHOLE resolved config (config
    // gap copy, credential fault, failure context); only the options and the
    // build are common, and those are what llm-session.ts owns.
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

  let session: LlmSession;
  try {
    // Malformed ANS_LLM_CONTEXT_WINDOW, an endpoint missing its `api`, or a
    // build failure all end here as "no model"; ans_chat refuses the same
    // states loudly, a question-writing side call is not worth failing over.
    session = await boundedBuild(createOneShotLlmSession(state, cfg, host));
  } catch (e) {
    writeRedactedDiagnostic("[anysearch] research_web next-question session: " + describe(e));
    return null;
  }

  return async (round) => {
    try {
      return await askNextQuery(session, round);
    } catch (e) {
      // A timeout or an upstream failure is worth a line; a caller who left
      // stopped this call on purpose, and the old path stayed quiet for that.
      if (!round.signal?.aborted) {
        writeRedactedDiagnostic("[anysearch] research_web next question: " + describe(e));
      }
      // Either way the round loop reads null as "no next question" and keeps
      // the material it merged.
      return null;
    }
  };
}
