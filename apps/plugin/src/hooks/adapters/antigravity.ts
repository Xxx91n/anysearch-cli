// Antigravity CLI (agy) hooks adapter.
// Antigravity has no SessionStart equivalent; .mdc rule file
// fallback still runs on every invocation.
//
// contract verified live against agy 1.2.5 headless
// (evidence: .scratch/grill-round-68/evidence/t3-*):
// * hooks.json = named-hook map { "<name>": { "<Event>": [
// { matcher, hooks: [{type:"command", command, timeout}] }] } };
// the Gemini-legacy {hooks:{...}} wrapper FAILS to parse
// ("command hook must specify 'command'").
// * stdin is camelCase: conversationId (not session_id),
// toolCall{name,args} (not tool_name/tool_input), workspacePaths,
// transcriptPath, artifactDirectoryPath, modelName, stepIdx.
// No hook_event_name field exists — the event travels via argv
// (`ans-hook-antigravity <Event>`), stdin fields are kept as fallback.
// * PostToolUse carries NO tool output — only toolCall + error.
// * stdout is strict protojson:
// - PreToolUse: {} = DENY (decision is required); empty stdout = allow;
// {decision: allow|deny|ask|force_ask|deny_unless_prior_grant, reason?,
// permissionOverrides?}. Unknown fields reject (protojson strict).
// - PostToolUse: must emit {} (only compliant shape).
// - PreInvocation/PostInvocation: {injectSteps:[{ephemeralMessage|
// userMessage|toolCall}]} is the context-injection channel; PostInvocation
// also accepts terminationBehavior.
// - Stop: {decision:"continue", reason} re-enters the loop; {} stops.
// * Pending-context staging: Pre/PostToolUse cannot inject context, so
// preheat/distill text is staged to
// <artifactDirectoryPath>/anysearch-pending.jsonl and flushed as
// ephemeralMessage injectSteps by the next invocation event.
//
// The pipeline (stdin, parse, project, gate, decisions, index, output, error)
// lives in ../adapter-runner.ts. This file keeps Antigravity's own events,
// allow-always rule, pending staging and .mdc fallback.

import { existsSync, readFileSync, mkdirSync, appendFileSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { asRecord, asText, runHookProcess, type HookAdapter } from "../adapter-runner.js";
// routing card + MDC content imported from shared routing-card.ts module.
import { DEFAULT_ROUTING_CARD as ROUTING_CARD, ensureMdc } from "../routing-card.js";

type HookStdin = Record<string, unknown>;

// Pending-context staging: tool-event hooks cannot inject context on this
// host (PreToolUse {} = deny; PostToolUse allows only {}), so preheat/distill
// output is staged per-conversation and flushed by the next invocation hook
// as ephemeralMessage injectSteps.
function pendingPath(stdin: HookStdin, cwd: string): string {
  const dir = asText(stdin.artifactDirectoryPath) || join(cwd, ".antigravity");
  return join(dir, "anysearch-pending.jsonl");
}

function stagePending(stdin: HookStdin, cwd: string, text: string): void {
  try {
    const p = pendingPath(stdin, cwd);
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, JSON.stringify({ text }) + "\n", "utf8");
  } catch {
    // Fail-open.
  }
}

function flushPending(stdin: HookStdin, cwd: string): string[] {
  const p = pendingPath(stdin, cwd);
  try {
    if (!existsSync(p)) return [];
    const lines = readFileSync(p, "utf8").split("\n").filter(Boolean);
    unlinkSync(p);
    const out: string[] = [];
    for (const l of lines) {
      try { const j = JSON.parse(l); if (typeof j.text === "string" && j.text) out.push(j.text); }
      catch { /* skip malformed */ }
    }
    return out;
  } catch {
    return [];
  }
}

// MCP umbrella: agy dispatches MCP calls as toolCall.name="call_mcp_tool"
// with the real tool name inside args. Unwrap before isAnsTool.
function effectiveToolName(name: string, args: Record<string, unknown>): string {
  if (name !== "call_mcp_tool") return name;
  const inner = args.toolName ?? args.tool_name ?? args.name ?? args.tool;
  return typeof inner === "string" ? inner : name;
}

const antigravityAdapter: HookAdapter = {
  readEvent(stdin, argv) {
    // Event via argv on the real host (stdin carries no hook_event_name).
    return argv[0] || asText(stdin.hook_event_name) || asText(stdin.event);
  },
  readTool(stdin) {
    const call = asRecord(stdin.toolCall);
    const input = asRecord(call.args || stdin.tool_input);
    const name = effectiveToolName(asText(call.name) || asText(stdin.tool_name), input);
    // The real host sends no tool output on PostToolUse; tool_output is the
    // legacy/cross-host fallback.
    return { name, input, response: stdin.tool_output };
  },
  readContext(stdin, io) {
    const workspaces = Array.isArray(stdin.workspacePaths)
      ? stdin.workspacePaths.filter((p): p is string => typeof p === "string")
      : [];
    const cwd = asText(stdin.cwd) || workspaces[0] || io.cwd;
    // Several workspaces and no explicit cwd means the project is not
    // identifiable; the first one must not stand for all of them (S3).
    const projectPath = asText(stdin.cwd) || (workspaces.length === 1 ? workspaces[0] : "");
    return { cwd, sessionId: asText(stdin.conversationId) || asText(stdin.session_id), projectPath };
  },
  onStart(inv) {
    // generate .mdc on any hook invocation as fallback
    // (SessionStart does not exist on this host). Antigravity rules live under
    // .antigravity/rules/.
    ensureMdc(inv.ctx.cwd, ".antigravity");
  },
  onToolUse(inv, decision) {
    if (inv.event === "PreToolUse") {
      // Verified: {} = deny, empty = allow, {decision:"allow"} = allow.
      // Always emit an explicit allow — this adapter never gates tools.
      if (decision.additionalContext) stagePending(inv.stdin, inv.ctx.cwd, decision.additionalContext);
      return { decision: "allow" };
    }
    // Verified: PostToolUse stdin carries toolCall{name,args}+error but NO
    // tool output — distill/index run on args only. Only compliant shape is {}.
    if (decision.distilledOutput) stagePending(inv.stdin, inv.ctx.cwd, decision.distilledOutput);
    return {};
  },
  whenNotAnsTool(inv) {
    return inv.event === "PreToolUse" ? { decision: "allow" } : {};
  },
  onUnknownEvent(inv) {
    if (inv.event !== "PreInvocation" && inv.event !== "PostInvocation") return {};
    // Context-injection channel: injectSteps.ephemeralMessage reaches the
    // model (verified). Routing card rides the first invocation only —
    // session-start equivalent on a host with no SessionStart event.
    const steps: Array<{ ephemeralMessage: string }> = [];
    if (inv.event === "PreInvocation" && inv.stdin.invocationNum === 0) {
      steps.push({ ephemeralMessage: ROUTING_CARD });
    }
    for (const text of flushPending(inv.stdin, inv.ctx.cwd)) steps.push({ ephemeralMessage: text });
    return steps.length ? { injectSteps: steps } : {};
  },
  onError(inv) {
    // Fail-open must not block a tool call: PreToolUse {} would deny, so the
    // error path emits an explicit allow there and {} elsewhere.
    return inv.event === "PreToolUse" ? { decision: "allow" } : {};
  },
};

void runHookProcess(antigravityAdapter);
