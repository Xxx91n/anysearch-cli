// Server token, address discovery and MCP daemon discovery are shared with
// the MCP recall fallback, so the implementation lives in
// @anysearch-cli/store/local-service and @anysearch-cli/store/mcp-server-registry
// (node builtins only, safe for the hook bundles). This module keeps the
// plugin-side import path stable.
export {
  DEFAULT_SERVER_URL,
  serverTokenPath,
  serverRegistryPath,
  projectIndexDbPath,
  resolveServerToken,
  readServerToken,
  readMcpBearer,
  hasExplicitMcpBearer,
  readPublishedServerUrl,
  readServerRegistry,
  writeServerRegistry,
  clearServerRegistry,
  resolveServerEndpoint,
  resolveActiveDomain,
  type ActiveDomain,
  type ResolvedToken,
  type ServerRegistryEntry,
  type ServerEndpoint,
} from "@anysearch-cli/store/local-service";

export {
  readMcpServerRegistry,
  type McpServerRegistryEntry,
} from "@anysearch-cli/store/mcp-server-registry";

export { loopbackUrl } from "@anysearch-cli/store/loopback";
