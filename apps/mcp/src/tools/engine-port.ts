import type { CompositionResult } from "@anysearch-cli/kernel";

// The engine view MCP tools are typed against. A leaf module keeps the tool
// registry barrel (tools/index.ts) from also being their type hub.
// Fields only kernel orchestration reads; the tool surface must not.
// Keep the literal keys: a wide `keyof` annotation would erase every field.
const KERNEL_ONLY_FIELDS = [
  "fetchProviders",
  "calibration",
  "domainName",
  "domainDeclared",
] as const satisfies ReadonlyArray<keyof CompositionResult>;
export type ToolEngine = Omit<CompositionResult, (typeof KERNEL_ONLY_FIELDS)[number]>;
