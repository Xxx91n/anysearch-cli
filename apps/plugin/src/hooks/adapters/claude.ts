// Claude Code hooks adapter.
// Claude Code hooks: stdin JSON, stdout JSON, exit 0/2/other.
// PreToolUse: hook_event_name=PreToolUse, tool_name, tool_input, cwd, session_id
// PostToolUse: hook_event_name=PostToolUse, tool_name, tool_input, tool_response, cwd, session_id
// JSON output (verified on Claude Code 2.1.251): ALL decision keys
// must sit inside the hookSpecificOutput envelope — bare top-level
// additionalContext/updatedToolOutput/permissionDecision are silently dropped
// by the host (proven by deny-sentinels: envelope + legacy decision:block both
// block, top-level permissionDecision executes anyway).
// Q5: only intercept ans_* tools.
//
// The pipeline (stdin, parse, project, gate, decisions, index, output, error)
// lives in ../adapter-runner.ts. This file keeps only Claude's shapes.

import {
  postToolUseContext,
  runHookProcess,
  STANDARD_READERS,
  type HookAdapter,
} from "../adapter-runner.js";
import { claudePreToolUseOutput } from "./claude-envelope.js";

const claudeAdapter: HookAdapter = {
  ...STANDARD_READERS,
  onToolUse(inv, decision) {
    if (inv.event === "PreToolUse") {
      return claudePreToolUseOutput(decision);
    }
    // PostToolUse can rewrite the result through hookSpecificOutput.updatedToolOutput;
    // this adapter only injects context, so the distilled summary goes to
    // hookSpecificOutput.additionalContext. Top-level keys are silently dropped.
    return postToolUseContext(decision);
  },
};

void runHookProcess(claudeAdapter);
