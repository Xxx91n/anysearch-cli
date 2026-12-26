// Exa free-quota transport: one stateless tools/call to mcp.exa.ai.
// Search and page-read adapters share this; each parses the text itself.

import { createParser, type EventSourceMessage } from "eventsource-parser";
import { waitSecondsFromHeader } from "../http-headers";
import { PROVIDER_FACTS } from "./provider-facts";

const FREE_ARM = PROVIDER_FACTS.exa.freeArm;

interface JsonRpcMessage {
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string };
}

// 这个端点从没回过 structuredContent；真出现了也不猜它的形状。
interface McpToolResult {
  content?: Array<{ type?: string; text?: string }>;
  isError?: boolean;
}

// 非 2xx：状态码和正文前 300 字进错误串。
function httpFailure(resp: Response, body: string): Error {
  const detail = body.trim().slice(0, 300);
  const error = new Error(
    "Exa MCP tools/call HTTP " + resp.status + (resp.statusText ? " " + resp.statusText : "") +
    (detail ? ": " + detail : ""),
  );
  const retryAfter = waitSecondsFromHeader(resp);
  if (retryAfter !== undefined) Object.assign(error, { retryAfter });
  return error;
}

// SSE 可能一次带好几帧，JSON 也可能回批量数组；都按请求 id 取那一条，别拿第一帧充数。
// id 按文本比：服务端回数字还是字符串都认。
function isReplyFor(message: JsonRpcMessage, id: number): boolean {
  return message.id !== undefined && message.id !== null && String(message.id) === String(id);
}

function jsonRpcError(message: JsonRpcMessage): Error {
  return new Error(
    "Exa MCP tools/call JSON-RPC error " + (message.error?.code ?? "?") + ": " + (message.error?.message ?? "?"),
  );
}

function isIdlessError(message: JsonRpcMessage): boolean {
  return !!message.error && (message.id === null || message.id === undefined);
}

async function readSseJsonRpc(resp: Response, id: number): Promise<JsonRpcMessage> {
  const events: EventSourceMessage[] = [];
  const parser = createParser({ onEvent: (e) => events.push(e) });
  parser.feed(await resp.text());
  let match: JsonRpcMessage | undefined;
  let failed: JsonRpcMessage | undefined;
  for (const ev of events) {
    if (!ev.data) continue;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(ev.data) as JsonRpcMessage;
    } catch {
      continue;
    }
    if (isReplyFor(message, id)) match = message;
    else if (isIdlessError(message)) failed = message;
  }
  if (match) return match;
  if (failed) throw jsonRpcError(failed);
  throw new Error("Exa MCP tools/call SSE stream carried no reply for id " + id);
}

function readJsonReply(body: string, id: number): JsonRpcMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    throw new Error("Exa MCP tools/call malformed reply (body is not JSON)");
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const message = messages.find((item): item is JsonRpcMessage =>
    !!item && typeof item === "object" && isReplyFor(item as JsonRpcMessage, id));
  if (message) return message;
  const failed = messages.find((item): item is JsonRpcMessage =>
    !!item && typeof item === "object" && isIdlessError(item as JsonRpcMessage));
  if (failed) throw jsonRpcError(failed);
  const seen = messages.map((item) => {
    const id = (item as JsonRpcMessage | null)?.id;
    return id === undefined || id === null ? "(no id)" : String(id);
  }).join(", ");
  throw new Error("Exa MCP tools/call reply id mismatch (expected " + id + ", got " + seen + ")");
}

function textOf(result: McpToolResult | undefined): string {
  if (!Array.isArray(result?.content)) return "";
  return result.content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
}

export interface ExaMcpReply {
  text: string;
  isError: boolean;
}

// Design: 传输层把 isError 文本交回调用方，不在这里抛 — 搜索仍抛原来的
// `Exa MCP tools/call isError: …`，读页把全失败形状交给 parser 拆成逐 URL 失败。
// isError 是 HTTP 200 回的，只带裸文本，没有 status / retryAfter。
export function exaMcpError(text: string): Error {
  return new Error("Exa MCP tools/call isError: " + (text.trim() || "(no text)"));
}

let nextId = 1;

export async function callExaMcpTool(tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ExaMcpReply> {
  const id = nextId++;
  // 无状态：不握手、不发 MCP-Protocol-Version、不带任何凭据。Accept 必须同时带
  // application/json 和 text/event-stream，少了后者上游回 406。
  const resp = await fetch(FREE_ARM.endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: tool, arguments: args },
    }),
    signal,
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw httpFailure(resp, body);
  }

  const contentType = (resp.headers.get("content-type") ?? "").toLowerCase();
  let message: JsonRpcMessage;
  if (contentType.includes("text/event-stream")) {
    message = await readSseJsonRpc(resp, id);
  } else if (contentType.includes("application/json")) {
    message = readJsonReply(await resp.text(), id);
  } else {
    throw new Error("Exa MCP tools/call unexpected Content-Type: " + (contentType || "(none)"));
  }
  if (message.error) throw jsonRpcError(message);
  if (!message.result || typeof message.result !== "object") {
    throw new Error("Exa MCP tools/call malformed reply (no result object)");
  }

  const result = message.result as McpToolResult;
  const text = textOf(result);
  if (result.isError) return { text, isError: true };
  if (!text.trim()) throw new Error("Exa MCP tools/call returned no text content");
  return { text, isError: false };
}
