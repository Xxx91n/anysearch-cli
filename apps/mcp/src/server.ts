// MCP Server factory: buildServer() registers 5 tools via per-tool modules.
// context-management mental model (context-mode style).
// 5 MCP tools — search_web / research_web / recall_memory / query_knowledge / ans_chat.
// factory pattern, era-agnostic, entry selects transport.
// createEngine from @anysearch-cli/kernel.
// inputSchema wrapped via fromJsonSchema(KernelToolSchemas[name]) — SDK v2 path.
// tools live in apps/mcp/src/tools/*, aggregated by tools/index.ts.

import { McpServer } from "@modelcontextprotocol/server";
import { captureHostEnv, createEngine, PROGRAM_REQUEST_TIMEOUT_MS, resolveDbPath, type CompositionResult } from "@anysearch-cli/kernel";
import { hostDomainsDirs, ensureOwnerOnlyDb, resolveSearchCredentials } from "@anysearch-cli/store";
import { resolveActiveDomain } from "@anysearch-cli/store/local-service";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createMcpToolState, type McpToolState } from "./tool-state.js";
import { TOOL_REGISTRY } from "./tools/index.js";

// ponytail: single source of truth for server version. Tsup substitutes
// __PACKAGE_VERSION__ at build time (see tsup.config.ts `define`); a dev-mode
// tsx run has no substitution and reports "0.0.0".
declare const __PACKAGE_VERSION__: string | undefined;
export const PKG_VERSION: string =
  typeof __PACKAGE_VERSION__ !== "undefined" && __PACKAGE_VERSION__
    ? __PACKAGE_VERSION__
    : "0.0.0";

// Design: the engine is built once at startup and shared by every request — not
// one per request. Before #112, every HTTP request reached
// buildServer() -> createEngine() and opened two fresh better-sqlite3 handles
// (SessionStore + ObservationStore), so the open-connection count grew with the
// request count; stdio stays process-wide, unchanged.
// createDefaultEngine: wraps the createEngine wiring (GLOSSARY) with
// the MCP-side env/db/domainsDirs resolution, split out of buildServer so a
// long-lived transport can run it ONCE and reuse the result (#112).
//
// KNOWN LIMITATION (accepted with #112, not a regression fixed here):
// createEngine resolves ANS_DOMAIN at construction time, so this composition is
// fixed for the process lifetime. A domain TOML that already exists keeps
// hot-reloading on edit (the kernel reloader refreshes the schema), but one
// created AFTER startup is never picked up: providers are selected from
// sources.enabled and their weights are built once, so re-resolving the domain
// would have to rebuild the provider list and the source weights too. Before
// #112 the per-request createEngine retried that load implicitly. Until that
// lifecycle work lands, a late-arriving domain needs a process restart.
// Half-fixing it (refreshing the URL policy alone) would apply the domain
// filter only partially, which is worse than the current state.
export function createDefaultEngine(): CompositionResult {
  // #710: the server's startup environment is one frozen snapshot. A later
  // process.env write must not leak into a long-lived assembly; the credential
  // file itself is still reread before every search (#715).
  const host = captureHostEnv();
  // a cold HOME has no ~/.ans dir yet; tighten permissions before
  // better-sqlite3 opens it (CWE-732, same as apps/cli/src/db.ts).
  const dbPath = resolveDbPath(host.env);
  ensureOwnerOnlyDb(dbPath);
  // #306: the Active Domain is resolved the same way the CLI resolves it, so
  // the domain post-filter + abstain contract is reachable on MCP. Reading
  // ANS_DOMAIN alone was a fail-open: this server is long-lived and outlives
  // the shell it was started from, so after `ans domain research` it kept
  // fanning out with no allowlist while claiming nobody had declared a domain.
  // Nobody declaring at all is still the legal no-filtering default; a declared
  // name that cannot be established stops the build.
  const active = resolveActiveDomain(host.env);
  // Shared CLI/MCP chain: a source checkout reads the committed repo-root
  // TOMLs; an installed ans-mcp uses the copy shipped inside its own package.
  const self = typeof __dirname !== "undefined" ? __dirname : dirname(fileURLToPath(import.meta.url));
  const domainsDirs = hostDomainsDirs(self, host.env, host.cwd);
  // #301: the same user credential file the CLI reads, so a GUI host that
  // starts this server without a shell env still authenticates its search arms.
  // #654: MCP tools use the shared 8s program budget.
  return createEngine(active.declaredName, {
    host,
    dbPath,
    domainsDirs,
    domainDeclared: active.declared,
    searchCredentials: resolveSearchCredentials,
    requestTimeoutMs: PROGRAM_REQUEST_TIMEOUT_MS,
  });
}

// buildServer: factory function. Each connection gets a fresh server instance.
// factory pattern, era-agnostic, entry selects transport.
// #112: an injected engine is reused exactly as given — the HTTP transport
// passes its one startup engine on every request. Omitting it keeps stdio and
// the cold-HOME boot path on a freshly built default wiring.
// #210: an injected tool state is likewise reused across the transport's
// per-request servers, so the ans_chat LLM client stays process-level. Omitting
// it builds a fresh state per server, which keeps direct registrations and tests
// isolated.
export function buildServer(engine?: CompositionResult, state?: McpToolState): McpServer {
  const eng: CompositionResult = engine ?? createDefaultEngine();
  const toolState = state ?? createMcpToolState();
  const server = new McpServer(
    { name: "anysearch", version: PKG_VERSION },
    { capabilities: { tools: {} } }
  );

  for (const tool of TOOL_REGISTRY) {
    tool.register(server, eng, toolState);
  }

  return server;
}
