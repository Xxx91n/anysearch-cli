// x-ans-project: the host's workspace on HTTP MCP requests. The value is the
// project root, percent-encoded. A missing, relative, unrooted, ambiguous, or
// undecodable header means "no workspace"; it never falls back to the server
// cwd.
import { isAbsolute } from "node:path";
import { decodeProjectHeader } from "@anysearch-cli/kernel/wire-headers";
import { resolveProjectContext } from "@anysearch-cli/store";

/** Resolve a candidate path to its project root, or a message saying why not. */
export function resolveProjectRoot(
  candidate: string,
  env: NodeJS.ProcessEnv,
): { root: string } | { reason: string } {
  if (!isAbsolute(candidate)) return { reason: "project path must be absolute: " + candidate };
  const resolved = resolveProjectContext(candidate, env);
  return "reason" in resolved ? { reason: candidate + ": " + resolved.reason } : { root: resolved.root };
}

/**
 * Validate the x-ans-project header and return the project root it names, or
 * undefined when it is absent or unusable. The reason is not surfaced: a
 * rejected header always reads as "no per-request workspace", so a local path
 * is never echoed back through it.
 */
export function resolveRequestWorkspace(
  raw: string | string[] | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const candidate = decodeProjectHeader(raw);
  if (!candidate) return undefined;
  const resolved = resolveProjectRoot(candidate, env);
  return "root" in resolved ? resolved.root : undefined;
}
