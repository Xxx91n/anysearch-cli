// CodeBuddy PostToolUse return value.
//
// Separate from the Claude/Codex postToolUseContext helper on purpose: this host
// rewrites the result through updatedToolOutput and sends no hookEventName. The
// key name is the host's, not ours; a wrong one is dropped without an error, so
// it fails at typecheck or in the test.

import type { HookDecision } from "../core.js";

type CodeBuddyPostToolUseOutput = {
  hookSpecificOutput: { updatedToolOutput: string };
};

/** What the adapter prints for PostToolUse, or null when there is no summary. */
export function codebuddyPostToolUseOutput(decision: HookDecision): CodeBuddyPostToolUseOutput | null {
  return decision.distilledOutput
    ? { hookSpecificOutput: { updatedToolOutput: decision.distilledOutput } }
    : null;
}
