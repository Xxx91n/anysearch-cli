// Hook core handler: platform-agnostic. Does 3 things only:
// 1. Read-only project感知 (project path from cwd/env)
// 2. IPC to the long-running plugin server (HTTP 127.0.0.1 + Bearer token)
// 3. Decision output JSON to host
// No SQLite, no file write, no network (except server IPC), no spawn.
//
// outbound HTTP injects traceparent + x-anysearch-session-id so
// the plugin server can extract (server path) the same IDs the host
// intent produced. trace_id is per-hook-process; session_id is host stdin.
import { KERNEL_TOOL_NAMES } from "@anysearch-cli/kernel/tool-json-schemas";
import { buildPropagationHeaders } from "./propagation.js";

export interface HookInput {
  event: "PreToolUse" | "PostToolUse";
  toolName: string;
  toolInput: Record<string, unknown>;
  toolOutput?: Record<string, unknown>;
  projectPath: string;
  sessionId: string;
}

export interface HookDecision {
  permission?: "allow" | "deny" | "ask";
  // reason text for Claude hookSpecificOutput.permissionDecisionReason.
  permissionReason?: string;
  updatedInput?: Record<string, unknown>;
  additionalContext?: string;
  // PostToolUse: distilled summary for host agent
  distilledOutput?: string;
  // Whether to index this tool output to project index
  shouldIndex?: boolean;
  indexEntries?: Array<{
    title: string;
    url: string;
    snippet: string;
    source: string;
    contentHash: string;
  }>;
}

// Pattern: matches any tool name ending with one of the kernel tool names.
// A single `_` covers host prefixes like `mcp__anysearch__search_web`; tool
// names are plain identifiers, so the alternation needs no escaping.
const ANS_TOOL_PATTERN = new RegExp(`(?:^|_)(?:${KERNEL_TOOL_NAMES.join("|")})$`);

export function isAnsTool(toolName: string): boolean {
  return ANS_TOOL_PATTERN.test(toolName);
}

// callServer now carries the propagation trio on every outbound
// request. sessionId may be empty (host did not provide one); buildPropagationHeaders
// omits x-anysearch-session-id in that case so the server sees no session.
export async function callServer(
  serverUrl: string,
  bearerToken: string,
  payload: Record<string, unknown>,
  opts?: {
    sessionId?: string;
    traceId?: string;
    spanId?: string;
    /** Extra outbound headers merged after the propagation trio (: MCP
     * transport needs Accept: application/json, text/event-stream). */
    headers?: Record<string, string>;
    /** Override the 5s default IPC budget (tool executions can run minutes). */
    timeoutMs?: number;
    /** Caller cancellation forwarded into the fetch signal. */
    signal?: AbortSignal;
    /** Called with the HTTP status when the response is not 2xx (still returns null). */
    onHttpStatus?: (status: number) => void;
    /** Called when a 2xx response body is not a JSON object (still returns null). */
    onMalformedBody?: () => void;
  },
): Promise<Record<string, unknown> | null> {
  // single narrow IPC channel to the long-running plugin server.
  // Fail-open: server unreachable = return null, caller放行 raw output.
  try {
    const headers = buildPropagationHeaders(opts ?? {});
    const timeout = AbortSignal.timeout(opts?.timeoutMs ?? 5000);
    const response = await fetch(serverUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + bearerToken,
        ...headers,
        ...(opts?.headers ?? {}),
      },
      body: JSON.stringify(payload),
      signal: opts?.signal ? AbortSignal.any([timeout, opts.signal]) : timeout,
    });
    if (!response.ok) {
      opts?.onHttpStatus?.(response.status);
      return null;
    }
    // bodyless 2xx (e.g. MCP notifications/initialized 202) yields {} —
    // the JSON.parse throw used to collapse that success into null.
    const text = await response.text();
    try {
      const value: unknown = text ? JSON.parse(text) : {};
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        opts?.onMalformedBody?.();
        return null;
      }
      return value as Record<string, unknown>;
    } catch {
      opts?.onMalformedBody?.();
      return null;
    }
  } catch {
    return null;
  }
}

export { ANS_TOOL_PATTERN };

// Hosts wrap MCP tool output differently: CodeBuddy sends an ARRAY of content
// blocks [{type:"text",text:"<json>"}] (verified live in — see defect
// ledger ), Claude Code sends {content:[{type:"text",text}]} or a raw
// object/string. Unwrap to the innermost text payload so adapters can
// JSON.parse the real tool output instead of distilling an empty result set.
export function unwrapToolResponse(
  tr: unknown,
): { kind: "string" | "object" | "none"; text?: string; object?: Record<string, unknown> } {
  if (typeof tr === "string") return { kind: "string", text: tr };
  const blocks = Array.isArray(tr)
    ? tr
    : (tr as { content?: unknown } | null)?.content;
  if (Array.isArray(blocks)) {
    const hit = blocks.find(
      b => b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string",
    ) as { text: string } | undefined;
    if (hit) return { kind: "string", text: hit.text };
  }
  if (tr && typeof tr === "object" && !Array.isArray(tr)) {
    return { kind: "object", object: tr as Record<string, unknown> };
  }
  return { kind: "none" };
}
