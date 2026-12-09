// Per-tool modules: every tool registers itself against the given McpServer.
// cyanheads/obsidian canonical pattern — one file per tool,
// tools/index.ts aggregates, server.ts forEaches in order. Handler logic unchanged.
import type { McpServer } from "@modelcontextprotocol/server";
import type { CompositionResult, KernelToolName } from "@anysearch-cli/kernel";
import type { McpToolState } from "../tool-state.js";
import { registerSearchWeb } from "./search-web.tool.js";
import { registerResearchWeb } from "./research-web.tool.js";
import { registerRecallMemory } from "./recall-memory.tool.js";
import { registerQueryKnowledge } from "./query-knowledge.tool.js";
import { registerAnsChat } from "./ans-chat.tool.js";

// The tool surface reads only this slice of the engine. Narrowing it keeps a
// test double honest: no tool can quietly start depending on a composition
// field that the MCP registration never received.
export type ToolEngine = Pick<CompositionResult,
  "retriever" | "store" | "config" | "observation" | "ledger" | "host" |
  "requestTimeoutMs" | "providerBuildErrors" | "credentialSources" | "domainsDirs">;

export interface ToolRegistry {
  name: KernelToolName;
  // #210: the third argument carries the process-level state the transport
  // entry created once. Every tool is handed it; the two that need it
  // (`ans_chat`'s cache, `research_web`'s next-question session) declare it
  // required, every other tool keeps its two-argument registration.
  register: (server: McpServer, eng: ToolEngine, state: McpToolState) => void;
}

export const TOOL_REGISTRY: ToolRegistry[] = [
  { name: "search_web", register: registerSearchWeb },
  { name: "research_web", register: registerResearchWeb },
  { name: "recall_memory", register: registerRecallMemory },
  { name: "query_knowledge", register: registerQueryKnowledge },
  { name: "ans_chat", register: registerAnsChat },
];
