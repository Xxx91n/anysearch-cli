// Codex CLI hooks adapter.
// Verified on codex-cli 0.142.5: Codex only honors the
// hookSpecificOutput envelope — bare top-level { additionalContext } is dropped
// ~80% of the time, bare { permissionDecision } never blocks, and exit code 2
// does NOT block tool calls. Deny must go through the envelope.
// PreToolUse and PostToolUse supported; SessionStart is session-start.ts with
// the --envelope flag (generated codex config passes it).
//
// The pipeline (stdin, parse, project, gate, decisions, index, output, error)
// lives in ../adapter-runner.ts. This file keeps only Codex's shapes.

import { asRecord, asText, runHookProcess, type HookAdapter } from "../adapter-runner.js";

const codexAdapter: HookAdapter = {
  readEvent(stdin) {
    // prefer the real host field hook_event_name; event kept as fallback.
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
  onToolUse(inv, decision) {
    if (inv.event === "PreToolUse") {
      // single envelope carrying every PreToolUse key — Codex honors
      // hookSpecificOutput.{additionalContext, permissionDecision,
      // permissionDecisionReason}; bare top-level fields are ignored.
      const hookSpecificOutput: Record<string, unknown> = { hookEventName: "PreToolUse" };
      if (decision.additionalContext) hookSpecificOutput.additionalContext = decision.additionalContext;
      if (decision.permission) {
        // Envelope deny verified on codex 0.142.5 (T1-B); bare fields and
        // exit code 2 do not block. ask passes through; codex resolves it.
        hookSpecificOutput.permissionDecision = decision.permission;
        if (decision.permissionReason) hookSpecificOutput.permissionDecisionReason = decision.permissionReason;
      }
      return decision.additionalContext || decision.permission ? { hookSpecificOutput } : undefined;
    }
    // PostToolUse context injection requires the envelope too —
    // bare { additionalContext } was dropped on the real host.
    return decision.distilledOutput
      ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: decision.distilledOutput } }
      : undefined;
  },
};

void runHookProcess(codexAdapter);
