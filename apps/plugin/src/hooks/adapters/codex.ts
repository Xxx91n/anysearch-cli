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

import {
  postToolUseContext,
  runHookProcess,
  STANDARD_READERS,
  type HookAdapter,
} from "../adapter-runner.js";
import type { HookDecision } from "../core.js";

// Codex PreToolUse envelope: hookEventName is required and updatedInput is
// never sent — the host has no such field.
type CodexHookSpecificOutput = {
  hookEventName: "PreToolUse";
  additionalContext?: string;
  permissionDecision?: HookDecision["permission"];
  permissionDecisionReason?: string;
};

const codexAdapter: HookAdapter = {
  ...STANDARD_READERS,
  onToolUse(inv, decision) {
    if (inv.event === "PreToolUse") {
      // single envelope carrying every PreToolUse key — Codex honors
      // hookSpecificOutput.{additionalContext, permissionDecision,
      // permissionDecisionReason}; bare top-level fields are ignored.
      const hookSpecificOutput: CodexHookSpecificOutput = { hookEventName: "PreToolUse" };
      if (decision.additionalContext) hookSpecificOutput.additionalContext = decision.additionalContext;
      if (decision.permission) {
        // Envelope deny verified on codex 0.142.5; bare fields and exit code 2
        // do not block. ask passes through; codex resolves it.
        hookSpecificOutput.permissionDecision = decision.permission;
        if (decision.permissionReason) hookSpecificOutput.permissionDecisionReason = decision.permissionReason;
      }
      return decision.additionalContext || decision.permission ? { hookSpecificOutput } : undefined;
    }
    // PostToolUse context injection requires the envelope too —
    // bare { additionalContext } was dropped on the real host.
    return postToolUseContext(decision);
  },
};

void runHookProcess(codexAdapter);
