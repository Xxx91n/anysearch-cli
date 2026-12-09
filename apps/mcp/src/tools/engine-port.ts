// The engine view MCP tools are typed against. A leaf module keeps the tool
// registry barrel (tools/index.ts) from also being their type hub.
import type { CompositionResult } from "@anysearch-cli/kernel";

// Everything except the assembly fields. Written as Omit so a new required
// CompositionResult field joins automatically; all required fields stay, which
// keeps this assignable back to CompositionResult for runChatTurn/research.
export type ToolEngine = Omit<CompositionResult,
  "fetchProviders" | "calibration" | "domainName" | "domainDeclared">;
