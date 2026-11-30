// The HTTP MCP transport has no per-connection workspace. The host that drives
// the tools there (the dsh adapter) names its project out of band in the
// x-ans-project request header, so it never has to pose as a model argument.
//
// Only a header that points at a real project root counts:
//   - missing or empty                              -> no workspace
//   - a relative path                               -> no workspace
//   - a directory with no .git and no .ans/config.toml anywhere above it -> no workspace
//
// "No workspace" is a plain answer, not a quiet fallback to the server's own
// cwd: a long-running server serves many callers, so its start directory is
// nobody's project.
import { isAbsolute } from "node:path";
import { resolveProjectContext } from "@anysearch-cli/store";

/**
 * Validate the x-ans-project header and return the project root it names, or
 * undefined when the header is absent, relative, or does not resolve to a
 * project root. Never falls back to a default directory.
 *
 * `resolveProjectContext` climbs from the given path to the nearest ancestor
 * with a `.git` or `.ans/config.toml`, so a header naming a directory inside a
 * project maps to that project's root. That is the rule #702/#727 state for this
 * header ("absolute and `resolveProjectContext` succeeds"); a plain directory
 * with no such marker anywhere above it fails and counts as no workspace.
 */
export function resolveRequestWorkspace(
  raw: string | string[] | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  const candidate = typeof value === "string" ? value.trim() : "";
  if (candidate.length === 0 || !isAbsolute(candidate)) return undefined;
  const resolved = resolveProjectContext(candidate, env);
  return "reason" in resolved ? undefined : resolved.root;
}
