// CodeBuddy Code hooks adapter.
// CodeBuddy hook contract (live-verified at 2.151.0 — docs/codebuddy-integration.md):
// stdin: hook_event_name (NOT event) + tool_name/tool_input/tool_response/session_id/cwd
// stdout: decisions via hookSpecificOutput envelope
// { permissionDecision | additionalContext | updatedToolOutput }
// SessionStart: raw stdout text is injected into context verbatim (no envelope).
// settings schema: { matcher, hooks: [{ type: "command", command: <bash string> }] }
// Windows: hook commands are forced through Git Bash.
// Q5: only intercept the ans tools; fail-open — exit 0 on any error.
// `hook_event_name ?? event` fallback so a legacy `event`-shaped host still works.
//
// The pipeline (stdin, parse, project, gate, decisions, index, output, error)
// lives in ../adapter-runner.ts. This file keeps only CodeBuddy's shapes.

import { runHookProcess, STANDARD_READERS, type HookAdapter } from "../adapter-runner.js";
import type { HookDecision } from "../core.js";
// routing card imported from the shared module (one source, two outputs).
import { DEFAULT_ROUTING_CARD as ROUTING_CARD } from "../routing-card.js";

// CodeBuddy PreToolUse envelope: no hookEventName field, and updatedInput is
// never sent — neither is in the documented shape.
type CodeBuddyHookSpecificOutput = {
  additionalContext?: string;
  permissionDecision?: HookDecision["permission"];
  permissionDecisionReason?: string;
};

// PostToolUse rewrites the tool result through this literal key; a typo would be
// dropped by the host without an error.
type CodeBuddyPostToolUseOutput = {
  hookSpecificOutput: { updatedToolOutput: string };
};

function codebuddyPostToolUseOutput(decision: HookDecision): CodeBuddyPostToolUseOutput | null {
  return decision.distilledOutput
    ? { hookSpecificOutput: { updatedToolOutput: decision.distilledOutput } }
    : null;
}

const codebuddyAdapter: HookAdapter = {
  ...STANDARD_READERS,
  // Raw stdout goes straight into the host context (no envelope).
  // ponytail: no .mdc fallback here — CodeBuddy reads CODEBUDDY.md, and
  // forbids writing host rule files; the routing card text is the injection channel.
  sessionStart() {
    return ROUTING_CARD;
  },
  onToolUse(inv, decision) {
    if (inv.event === "PreToolUse") {
      // The envelope carries only the CodeBuddy-documented keys; live probe
      // confirmed no hookEventName field is required. updatedInput is
      // deliberately NOT emitted — not in the documented shape.
      const hookSpecificOutput: CodeBuddyHookSpecificOutput = {};
      if (decision.additionalContext) hookSpecificOutput.additionalContext = decision.additionalContext;
      if (decision.permission) {
        hookSpecificOutput.permissionDecision = decision.permission;
        if (decision.permissionReason) hookSpecificOutput.permissionDecisionReason = decision.permissionReason;
      }
      return Object.keys(hookSpecificOutput).length > 0 ? { hookSpecificOutput } : undefined;
    }
    return codebuddyPostToolUseOutput(decision);
  },
};

void runHookProcess(codebuddyAdapter);
