// CodeBuddy PostToolUse return value.
//
// Design: kept separate from the Claude/Codex postToolUseContext helper — this
// host rewrites the result through its own literal key (updatedToolOutput), and
// the two shapes must be able to diverge. The key names are the host's, not
// ours; a wrong one is dropped without an error, so it fails at typecheck or in
// the test instead.

import type { HookDecision } from "../core.js";

type PostToolUseOutput = {
  hookSpecificOutput: { updatedToolOutput: string };
};

/** What the adapter prints for PostToolUse, or null when there is no summary. */
export function codebuddyPostToolUseOutput(decision: HookDecision): PostToolUseOutput | null {
  return decision.distilledOutput
    ? { hookSpecificOutput: { updatedToolOutput: decision.distilledOutput } }
    : null;
}
