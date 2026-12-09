// CodeBuddy PostToolUse return value.
//
// Design: one typed function with a test on the JSON we send — the host drops a
// key it does not know without an error, so a wrong name has to fail at
// typecheck or in the test, not silently in the host.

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
