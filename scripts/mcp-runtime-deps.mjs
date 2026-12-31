// Third-party runtime deps that stay external in the built MCP bundles.
// express and @modelcontextprotocol/node are HTTP-only; server and zod are
// shared with the stdio and HTTP chunks.
export const MCP_HTTP_ONLY_DEPS = ["express", "@modelcontextprotocol/node"];
export const MCP_EXTERNAL_DEPS = [
  ...MCP_HTTP_ONLY_DEPS,
  "@modelcontextprotocol/server",
  "zod",
];
