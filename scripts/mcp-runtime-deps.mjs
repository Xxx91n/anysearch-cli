// Third-party runtime deps kept external in the built MCP bundles; the single
// source for both tsup configs and the dist graph guard.
// express and @modelcontextprotocol/node are HTTP-only; server is shared by
// stdio and HTTP; zod is a transitive dependency of the MCP SDK.
export const MCP_HTTP_ONLY_DEPS = ["express", "@modelcontextprotocol/node"];
export const MCP_EXTERNAL_DEPS = [
  ...MCP_HTTP_ONLY_DEPS,
  "@modelcontextprotocol/server",
  "zod",
];
