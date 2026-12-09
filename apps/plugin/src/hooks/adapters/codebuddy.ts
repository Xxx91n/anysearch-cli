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

import { asRecord, asText, runHookProcess, type HookAdapter } from "../adapter-runner.js";
// routing card imported from the shared module (one source, two outputs).
import { DEFAULT_ROUTING_CARD as ROUTING_CARD } from "../routing-card.js";

const codebuddyAdapter: HookAdapter = {
  readEvent(stdin) {
    const event = stdin.hook_event_name ?? stdin.event;
    return typeof event === "string" ? event : "";
  },
  readTool(stdin) {
    return {
      name: asText(stdin.tool_name),
      input: asRecord(stdin.tool_input),
      response: stdin.tool_response,
    };
  },
  readContext(stdin, io) {
    const cwd = asText(stdin.cwd) || io.cwd;
    return { cwd, sessionId: asText(stdin.session_id), projectPath: cwd };
  },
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
      const hookSpecificOutput: Record<string, unknown> = {};
      if (decision.additionalContext) hookSpecificOutput.additionalContext = decision.additionalContext;
      if (decision.permission) {
        hookSpecificOutput.permissionDecision = decision.permission;
        if (decision.permissionReason) hookSpecificOutput.permissionDecisionReason = decision.permissionReason;
      }
      return Object.keys(hookSpecificOutput).length > 0 ? { hookSpecificOutput } : undefined;
    }
    return decision.distilledOutput
      ? { hookSpecificOutput: { updatedToolOutput: decision.distilledOutput } }
      : undefined;
  },
};

void runHookProcess(codebuddyAdapter);
