// The resolved-config literal every mcp test starts from.
//
// Extracted from no-model-state.ts so a suite that wants a MODEL
// (research-next-query.test.ts) does not import a "no model" helper to build
// one, and so the empty-layer shape exists in exactly one place.

import type { ResolvedLlmConfig } from "@anysearch-cli/store";

/** The resolution of a machine with no model anywhere: no layer present, no
 * values, no diagnostics. `partial` turns it into a configured one. */
export function resolvedConfig(partial: Partial<ResolvedLlmConfig> = {}): ResolvedLlmConfig {
  return {
    sources: {},
    configFiles: {
      user: { layer: "user", status: "missing", present: [], diagnostics: [], displayPath: "~/.ans/config.toml" },
      project: { layer: "project", status: "missing", present: [], diagnostics: [], displayPath: ".ans/config.toml" },
    },
    valueDiagnostics: [],
    ...partial,
  };
}
