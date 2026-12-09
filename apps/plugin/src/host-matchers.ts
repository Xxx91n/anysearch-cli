// Tool matchers for the four wired hosts, derived from the kernel tool-name
// table.
// Design: one small function per host, each writing only that host's real
// matcher shape — a single generic matcher would branch on the host name and
// hide the protocol differences (Codex full-match anchors, Antigravity's
// call_mcp_tool prefix).

import { KERNEL_TOOL_NAMES } from "@anysearch-cli/kernel/tool-json-schemas";

/**
 * Claude Code applies the hook to every tool and the hook itself filters with
 * isAnsTool, so its matcher stays a catch-all independent of the tool list.
 */
export function claudeToolMatcher(): string {
  return ".*";
}

/**
 * Codex matches the whole tool name, so the pattern needs a leading `.*` and
 * a suffix anchor. A bare alternation never matches `mcp__anysearch__search_web`.
 */
export function codexToolMatcher(): string {
  return ".*(" + KERNEL_TOOL_NAMES.join("|") + ")$";
}

/** CodeBuddy takes the bare alternation, with no prefix or anchor. */
export function codebuddyToolMatcher(): string {
  return KERNEL_TOOL_NAMES.join("|");
}

/**
 * Antigravity always reports MCP calls as `call_mcp_tool` and exposes native
 * tools under `ans_`, so `.*ans_.*` already covers ans_chat. The remaining
 * names do not carry that prefix and need their own suffix patterns.
 */
export function antigravityToolMatcher(): string {
  const names = KERNEL_TOOL_NAMES.filter((name) => !name.startsWith("ans_"));
  return ["call_mcp_tool", ".*ans_.*", ...names.map((name) => ".*" + name)].join("|");
}
