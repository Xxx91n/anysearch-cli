// Shared bounds for the `recall_memory` project scope. The model-facing
// schema, the MCP gate, the config reader, and the plugin server all enforce
// the path count; the schema and the config reader share the length cap.
export const RECALL_MAX_PROJECT_PATHS = 10;
export const RECALL_MAX_PROJECT_PATH_LENGTH = 1024;
