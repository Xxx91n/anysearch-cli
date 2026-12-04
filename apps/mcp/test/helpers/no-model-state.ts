// #864: research_web now asks the host's configured model for each next
// question. A suite that registers it without a state would resolve the
// operator's REAL config — HOME and the TOML files under it, plus ANS_LLM_* —
// and a one-round assertion would quietly become a paid round 2 on a developer
// machine that has a model configured.
//
// So every suite that registers research_web passes this state instead. A suite
// that wants a model injects its own (see research-next-query.test.ts). The
// resolver returns a config with no provider/model/key, which is the same shape
// an unconfigured machine resolves to.

import type { ResolvedLlmConfig } from "@anysearch-cli/store";
import { createMcpToolState, type McpToolState } from "../../src/tool-state.js";

/** The config a machine with no model anywhere resolves to. */
export const NO_MODEL_CONFIG: ResolvedLlmConfig = {
  sources: {},
  configFiles: {
    user: { layer: "user", status: "missing", present: [], diagnostics: [], displayPath: "~/.ans/config.toml" },
    project: { layer: "project", status: "missing", present: [], diagnostics: [], displayPath: ".ans/config.toml" },
  },
  valueDiagnostics: [],
};

/** A process state whose model resolution always says "no model". */
export function noModelState(): McpToolState {
  return createMcpToolState({ resolveLlmConfig: () => NO_MODEL_CONFIG });
}
