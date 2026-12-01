// A zero-dependency leaf: the kernel schemas, config-recall, and
// retrieval-expand import this subpath, so it must not import anything (and
// must not pull better-sqlite3 in through the package barrel).

/** Hard ceiling for one expand read, in code points. */
export const EXPAND_MAX_CHARS = 8000;

/** `recall_memory` project scope: the most roots one accepted list may name. */
export const RECALL_MAX_PROJECT_PATHS = 10;
/** `recall_memory` project scope: the most characters one root may have. */
export const RECALL_MAX_PROJECT_PATH_LENGTH = 1024;

/** The user-config section that holds the cross-project recall allowlist. */
export const RECALL_ALLOWLIST_SECTION = "[recall].projects";
