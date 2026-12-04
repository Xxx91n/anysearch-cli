// The resolved-config literal every mcp test starts from.
//
// The empty case is not hand-written: it comes from the same resolver every host
// uses, pointed at a home and cwd that hold no config. A field added to
// ResolvedLlmConfig therefore shows up here on its own, and `partial` turns the
// result into a configured machine.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLlmConfig, type ResolvedLlmConfig } from "@anysearch-cli/store";

/** A root that holds no config file, freshly created: a fixed path could be left
 * behind by an earlier run and turn the "no model" fixture into a configured one. */
const NO_CONFIG_ROOT = mkdtempSync(join(tmpdir(), "ans-resolved-config-"));

/** The resolution of a machine with no model anywhere; `partial` configures it. */
export function resolvedConfig(partial: Partial<ResolvedLlmConfig> = {}): ResolvedLlmConfig {
  return {
    ...resolveLlmConfig({ env: {}, cwd: NO_CONFIG_ROOT, home: NO_CONFIG_ROOT, credentials: false, warn: () => {} }),
    ...partial,
  };
}
