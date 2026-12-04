// #864: research_web's next-question source, built from the host's own model.
//
// A machine with `ANS_LLM_*` set (or the same values in the user/project TOML)
// asks its configured model, once per round, what to search next. The session is
// built once per research call and never enters ans_chat's process cache — this
// call writes one sentence and nothing else.
//
// Every configuration fault reads as "no model": the research call stops after
// round 1 and still returns what it found. A machine with no model at all is the
// ordinary unconfigured case and stays quiet; a HALF configuration leaves one
// redacted line naming the missing piece, once per gap per process.

import { NEXT_QUERY_TIMEOUT_MS, askNextQuery, type HostEnv, type LlmSession, type NextResearchQuery } from "@anysearch-cli/kernel";
import { redactSecrets } from "@anysearch-cli/retriever";
import { formatLlmConfigGap, type ResolvedLlmConfig } from "@anysearch-cli/store";
import { buildLlmSession, llmSessionOptions } from "../llm-session.js";
import { createWarnOnce, writeRedactedDiagnostic, writeStderr } from "../stderr.js";
import type { McpToolState } from "../tool-state.js";

function describe(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** A half configuration is a fault worth one line per process; a long-lived
 * server must not repeat it on every deep call. */
const warnNoModel = createWarnOnce("[anysearch] ", 8);

/**
 * Build a session, but never wait longer than the question's own budget for it.
 *
 * A second 3-second cap, not the question's: the build is local work (dynamic
 * imports, a registry) and normally instant, so the worst first round is 3s of
 * build plus 3s of model, and a later round is 3s. Merging the two into one
 * deadline would be untrue the moment a build took its full cap.
 */
function boundedBuild(work: Promise<LlmSession>): Promise<LlmSession> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<never>((_, reject) => {
    // Not unref'd: while the build is pending this timer IS the wait, so the
    // process must stay alive for it to fire. It is cleared the moment the race
    // settles, either way, so it can never outlive the call.
    timer = setTimeout(
      () => reject(new Error("research next-question session build timed out after " + NEXT_QUERY_TIMEOUT_MS + "ms")),
      NEXT_QUERY_TIMEOUT_MS,
    );
  });
  return Promise.race([work, cap]).finally(() => clearTimeout(timer));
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
    // Config resolution stays here: ans_chat reads the whole resolved config
    // (gap copy, credential fault, failure context); only the options and the
    // build are shared. The resolver's warnings are sanitized at the source and
    // go to stderr like ans_chat's.
    cfg = state.resolveLlmConfig({ ...host, warn: (message) => writeStderr(message) });
  } catch (e) {
    writeRedactedDiagnostic("[anysearch] research_web next-question config: " + describe(e));
    return null;
  }
  // Provider, model and key all have to resolve. An absent key is not a
  // credential pi-ai could fill in later — the resolver already folded the
  // provider's own env and the user credential file into `apiKey`.
  if (!cfg.provider || !cfg.model || !cfg.apiKey) {
    // No model at all is the ordinary unconfigured machine: stay quiet. A half
    // configuration is worth one line: provider/model gaps reuse the store's
    // sentence, and a missing key is named here because it has no file record.
    // The dedupe key is the gap, so fixing one gap into another speaks again.
    if (cfg.provider || cfg.model || cfg.apiKey) {
      const gap = cfg.provider && cfg.model
        ? "no api key configured"
        : formatLlmConfigGap(cfg) ?? "no provider or model configured";
      // createWarnOnce writes straight to stderr, so redact the message itself.
      const line = redactSecrets("research_web next-question cannot ask a model: " + gap, { keepEnvNames: true });
      warnNoModel("research-next-query-no-model:" + gap, line);
    }
    return null;
  }

  let session: LlmSession;
  try {
    // Malformed ANS_LLM_CONTEXT_WINDOW, an endpoint missing its `api`, or a
    // build failure all end here as "no model"; ans_chat refuses the same
    // states loudly, a question-writing side call is not worth failing over.
    session = await boundedBuild(buildLlmSession(state, llmSessionOptions(cfg, host)));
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
