// Antigravity CLI (agy) hooks adapter.
// Antigravity has no SessionStart equivalent; .mdc rule file
// fallback still runs on every invocation.
//
// contract verified live against agy 1.2.5 headless:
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
import {
  asRecord,
  asText,
  runHookProcess,
  type HookAdapter,
  type HookInvocation,
} from "../adapter-runner.js";
// routing card + MDC content imported from shared routing-card.ts module.
import { DEFAULT_ROUTING_CARD as ROUTING_CARD, ensureMdc } from "../routing-card.js";

// The agy stdin fields this adapter reads (verified 1.2.5 camelCase) plus the
// snake_case fallbacks other harnesses inject. Typed so a misspelled field is a
// compile error instead of a silently empty read.
interface AntigravityStdin {
  conversationId?: string;
  toolCall?: { name?: string; args?: Record<string, unknown> };
  invocationNum?: number;
  workspacePaths?: string[];
  artifactDirectoryPath?: string;
  cwd?: string;
  tool_output?: unknown;
  hook_event_name?: string;
  event?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  session_id?: string;
}

// Pending-context staging: tool-event hooks cannot inject context on this
// host (PreToolUse {} = deny; PostToolUse allows only {}), so preheat/distill
// output is staged per-conversation and flushed by the next invocation hook
// as ephemeralMessage injectSteps.
function pendingPath(stdin: AntigravityStdin, cwd: string): string {
  const dir = asText(stdin.artifactDirectoryPath) || join(cwd, ".antigravity");
  return join(dir, "anysearch-pending.jsonl");
}

function stagePending(stdin: AntigravityStdin, cwd: string, text: string): void {
  try {
    const p = pendingPath(stdin, cwd);
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, JSON.stringify({ text }) + "\n", "utf8");
  } catch {
    // Fail-open.
  }
}

function flushPending(stdin: AntigravityStdin, cwd: string): string[] {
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

/** The only shapes Antigravity's tool events may print (strict protojson). */
type AntigravityToolOutput = { decision: "allow" } | Record<string, never>;

// Antigravity reads an empty PreToolUse as DENY, so every non-decision path
// answers with an explicit allow there and {} elsewhere.
function allowUnlessOtherEvent(inv: HookInvocation): AntigravityToolOutput {
  return inv.event === "PreToolUse" ? { decision: "allow" } : {};
}

const antigravityAdapter: HookAdapter = {
  readEvent(stdin, argv) {
    const s = stdin as AntigravityStdin;
    // Event via argv on the real host (stdin carries no hook_event_name).
    return argv[0] || asText(s.hook_event_name) || asText(s.event);
  },
  readTool(stdin) {
    const s = stdin as AntigravityStdin;
    const call = asRecord(s.toolCall);
    const input = asRecord(call.args || s.tool_input);
    const name = effectiveToolName(asText(call.name) || asText(s.tool_name), input);
    // The real host sends no tool output on PostToolUse; tool_output is the
    // legacy/cross-host fallback.
    return { name, input, response: s.tool_output };
  },
  readContext(stdin, io) {
    const s = stdin as AntigravityStdin;
    const workspaces = Array.isArray(s.workspacePaths)
      ? s.workspacePaths.filter((p): p is string => typeof p === "string")
      : [];
    const cwd = asText(s.cwd) || workspaces[0] || io.cwd;
    // Several workspaces and no explicit cwd means the project is not
    // identifiable; the first one must not stand for all of them.
    const projectPath = asText(s.cwd) || (workspaces.length === 1 ? workspaces[0] : "");
    return { cwd, sessionId: asText(s.conversationId) || asText(s.session_id), projectPath };
  },
  onStart(inv) {
    // generate .mdc on any hook invocation as fallback
    // (SessionStart does not exist on this host). Antigravity rules live under
    // .antigravity/rules/.
    ensureMdc(inv.ctx.cwd, ".antigravity");
  },
  onToolUse(inv, decision) {
    const s = inv.stdin as AntigravityStdin;
    if (inv.event === "PreToolUse") {
      // Verified: {} = deny, empty = allow, {decision:"allow"} = allow.
      // Always emit an explicit allow — this adapter never gates tools.
      if (decision.additionalContext) stagePending(s, inv.ctx.cwd, decision.additionalContext);
      return allowUnlessOtherEvent(inv);
    }
    // Verified: PostToolUse stdin carries toolCall{name,args}+error but NO
    // tool output — distill/index run on args only. Only compliant shape is {}.
    if (decision.distilledOutput) stagePending(s, inv.ctx.cwd, decision.distilledOutput);
    return allowUnlessOtherEvent(inv);
  },
  whenNotAnsTool(inv) {
    return allowUnlessOtherEvent(inv);
  },
  onUnknownEvent(inv) {
    if (inv.event !== "PreInvocation" && inv.event !== "PostInvocation") return {};
    // Context-injection channel: injectSteps.ephemeralMessage reaches the
    // model (verified). Routing card rides the first invocation only —
    // session-start equivalent on a host with no SessionStart event.
    const s = inv.stdin as AntigravityStdin;
    const steps: Array<{ ephemeralMessage: string }> = [];
    if (inv.event === "PreInvocation" && s.invocationNum === 0) {
      steps.push({ ephemeralMessage: ROUTING_CARD });
    }
    for (const text of flushPending(s, inv.ctx.cwd)) steps.push({ ephemeralMessage: text });
    return steps.length ? { injectSteps: steps } : {};
  },
  onError(inv) {
    // Fail-open must not block a tool call: PreToolUse {} would deny, so the
    // error path emits an explicit allow there and {} elsewhere.
    return allowUnlessOtherEvent(inv);
  },
};

void runHookProcess(antigravityAdapter);
