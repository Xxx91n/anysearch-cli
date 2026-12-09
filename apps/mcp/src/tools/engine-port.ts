// The engine view MCP tools are typed against. A leaf module keeps the tool
// registry barrel (tools/index.ts) from also being their type hub.
import type { CompositionResult } from "@anysearch-cli/kernel";

export type ToolEngine = Pick<CompositionResult,
  "retriever" | "store" | "config" | "observation" | "ledger" | "host" |
  "requestTimeoutMs" | "providerBuildErrors" | "credentialSources" | "domainsDirs">;
