// CodeBuddy PostToolUse return value: updatedToolOutput and no hookEventName,
// unlike Claude/Codex (additionalContext + hookEventName), so it stays its own
// function. The key name is the host's; a wrong one is dropped silently.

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
