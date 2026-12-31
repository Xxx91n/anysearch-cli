// Third-party runtime deps kept external in the built MCP bundles.
// express and @modelcontextprotocol/node are HTTP-only; server is shared by
// stdio and HTTP; zod is a direct dependency in apps/mcp/package.json.
// Both tsup configs use MCP_EXTERNAL_DEPS; the dist graph guard reads
// MCP_HTTP_ONLY_DEPS.
export const MCP_HTTP_ONLY_DEPS = ["express", "@modelcontextprotocol/node"];
export const MCP_EXTERNAL_DEPS = [
  ...MCP_HTTP_ONLY_DEPS,
  "@modelcontextprotocol/server",
  "zod",
];
