// A leaf module on purpose: the zero-dependency kernel schemas import this
// subpath, so it must not pull in better-sqlite3 through the package barrel.

/** Hard ceiling for one expand read, in code points. */
export const EXPAND_MAX_CHARS = 8000;

// `recall_memory` project scope. The path count is enforced by the model-facing
// schema, the MCP gate, and the plugin server; the length cap is shared by the
// schema and the user config reader.
export const RECALL_MAX_PROJECT_PATHS = 10;
export const RECALL_MAX_PROJECT_PATH_LENGTH = 1024;
