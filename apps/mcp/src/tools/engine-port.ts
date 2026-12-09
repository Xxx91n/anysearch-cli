// The engine fields MCP tools read directly. Lives in a leaf module so the
// tool registry barrel (index.ts) is not also the type hub for every tool:
// tools and helpers import this port; index.ts re-exports it for callers of
// the registry. Tools may still hand the full engine to a kernel helper that
// owns the rest (chat turns, research rounds); this view only controls what a
// tool reads itself.
import type { CompositionResult } from "@anysearch-cli/kernel";

export type ToolEngine = Pick<CompositionResult,
  "retriever" | "store" | "config" | "observation" | "ledger" | "host" |
  "requestTimeoutMs" | "providerBuildErrors" | "credentialSources" | "domainsDirs">;
