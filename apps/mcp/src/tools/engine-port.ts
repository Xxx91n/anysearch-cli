// The engine view MCP tools are typed against. A leaf module keeps the tool
// registry barrel (tools/index.ts) from also being their type hub.
import type { CompositionResult } from "@anysearch-cli/kernel";

// The engine view MCP tools are typed against. A leaf module keeps the tool
// registry barrel (tools/index.ts) from also being their type hub.
// Fields only kernel orchestration reads; the tool surface must not. Typed as
// keys so a rename upstream fails here instead of silently widening the view.
const KERNEL_ONLY_FIELDS: ReadonlyArray<keyof CompositionResult> = [
  "fetchProviders",
  "calibration",
  "domainName",
  "domainDeclared",
];
export type ToolEngine = Omit<CompositionResult, (typeof KERNEL_ONLY_FIELDS)[number]>;
