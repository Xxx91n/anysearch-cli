// @anysearch-cli/plugin barrel export.
export { ProjectIndexStore, type ProjectIndexHit, type ProjectIndexEntry } from "./store/project-index-store.js";
export { isAnsTool, callServer, type HookInput, type HookDecision } from "./hooks/core.js";
export { HOOK_ERROR_PREFIX } from "./hooks/error-prefix.js";
export { resolveHookProject, type HookProject } from "./hooks/project-identity.js";
export { distillOutput, makePostToolUseDecision } from "./hooks/distill.js";
export { makePreToolUseDecision } from "./hooks/preheat.js";
