// A zero-dependency leaf: the kernel schemas, config-recall, and
// retrieval-expand import this subpath, so it must not import anything (and
// must not pull better-sqlite3 in through the package barrel).

/** Hard ceiling for one expand read, in code points. */
export const EXPAND_MAX_CHARS = 8000;

// `recall_memory` project scope. The path count is enforced by the model-facing
// schema, the MCP gate, and the plugin server; the length cap is shared by the
// schema and the user config reader.
export const RECALL_MAX_PROJECT_PATHS = 10;
export const RECALL_MAX_PROJECT_PATH_LENGTH = 1024;
