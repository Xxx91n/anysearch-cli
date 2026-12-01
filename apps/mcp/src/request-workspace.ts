// The HTTP MCP transport has no per-connection workspace. The host driving the
// tools there (the dsh adapter) names its project in the x-ans-project request
// header, so it never has to pose as a model argument.
//
// A usable header is an absolute path that resolves to a project root; a
// missing, relative, or unrooted header means "no workspace". "No workspace"
// is a plain answer, not a quiet fallback to the server's own cwd: a
// long-running server serves many callers, so its start directory is nobody's
// project.
import { isAbsolute } from "node:path";
import { resolveProjectContext } from "@anysearch-cli/store";

/**
 * Resolve a candidate path to the project root it names, or the reason it does
 * not resolve to one. Shared by the x-ans-project validator and the explicit
 * projectPaths check so the two cannot drift.
 */
export function resolveProjectRoot(
  candidate: string,
  env: NodeJS.ProcessEnv,
): { root: string } | { reason: string } {
  if (!isAbsolute(candidate)) return { reason: "must be absolute" };
  const resolved = resolveProjectContext(candidate, env);
  return "reason" in resolved ? { reason: resolved.reason } : { root: resolved.root };
}

/**
 * Decode a project header value back to a filesystem path. The dsh adapter
 * percent-encodes the path so a non-ASCII project root survives HTTP headers
 * (header values are ByteString-only, and a raw non-ASCII value makes fetch
 * throw). Falls back to the raw value when it is not valid percent-encoding.
 */
export function decodeProjectHeader(raw: string | string[] | undefined): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  const candidate = typeof value === "string" ? value.trim() : "";
  if (candidate.length === 0) return undefined;
  try {
    return decodeURIComponent(candidate);
  } catch {
    return candidate;
  }
}

/**
 * Validate the x-ans-project header and return the project root it names, or
 * undefined when it is absent, relative, or does not resolve to a project root.
 * Never falls back to a default directory.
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
