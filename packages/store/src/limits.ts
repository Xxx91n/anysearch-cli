// A zero-dependency leaf: the kernel schemas, config-recall, and
// retrieval-expand import this subpath, so it must not import anything (and
// must not pull better-sqlite3 in through the package barrel).

/** Hard ceiling for one expand read, in code points. */
export const EXPAND_MAX_CHARS = 8000;

/** The per-call `recall_memory` scope: the most roots one accepted call may
 * name. Every project-list validator enforces it — currently the wire schema,
 * the MCP gate, and the plugin server; grep RECALL_MAX_PROJECT_PATHS for the
 * exact sites. */
export const RECALL_MAX_PROJECT_PATHS = 10;
/** The user config's `[recall].projects` registry: deliberately separate from
 * the per-call limit, because a user may register more projects than one call
 * may name. Overflow is reported once, not per entry. */
export const RECALL_MAX_ALLOWLIST_ENTRIES = 200;
/** `recall_memory` project scope: the most characters one root may have. */
export const RECALL_MAX_PROJECT_PATH_LENGTH = 1024;

/** The user-config section that holds the cross-project recall allowlist. */
export const RECALL_ALLOWLIST_SECTION = "[recall].projects";
