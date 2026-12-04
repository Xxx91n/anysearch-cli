// research_web asks the host's configured model for each next question. A suite
// that registers it without a state would resolve the operator's REAL config —
// HOME and the TOML files under it, plus ANS_LLM_* — and a one-round assertion
// would quietly become a paid round 2 on a developer machine that has a model
// configured.
//
// So every suite that registers research_web passes this state instead. A suite
// that wants a model injects its own (see research-next-query.test.ts).

import { createMcpToolState, type McpToolState } from "../../src/tool-state.js";
import { resolvedConfig } from "./resolved-config.js";

/** A process state whose model resolution always says "no model": the same
 * shape an unconfigured machine resolves to. */
export function noModelState(): McpToolState {
  return createMcpToolState({ resolveLlmConfig: () => resolvedConfig() });
}
