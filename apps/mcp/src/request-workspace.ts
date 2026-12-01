// x-ans-project: the header a host uses to name its workspace on HTTP MCP
// requests. The value is the project root, percent-encoded (HTTP header values
// are ByteString-only, so a raw non-ASCII path would make fetch throw).
//
// A usable header is an absolute path that resolves to a project root; a
// missing, relative, unrooted, ambiguous (duplicate), or undecodable header all
// mean "no workspace". It never falls back to the server's own cwd.
import { isAbsolute } from "node:path";
import { resolveProjectContext } from "@anysearch-cli/store";

/** Resolve a candidate path to its project root, or why it is not one. */
export function resolveProjectRoot(
  candidate: string,
  env: NodeJS.ProcessEnv,
): { root: string } | { reason: string } {
  if (!isAbsolute(candidate)) return { reason: "must be absolute" };
  const resolved = resolveProjectContext(candidate, env);
  return "reason" in resolved ? { reason: resolved.reason } : { root: resolved.root };
}

/**
 * Decode a project header value back to a filesystem path. Two or more values
 * for one header are ambiguous and count as none; a value that is not valid
 * percent-encoding also counts as none (never used raw, so a bad encoding cannot
 * slip through as a path).
 */
export function decodeProjectHeader(raw: string | string[] | undefined): string | undefined {
  if (Array.isArray(raw) && raw.length !== 1) return undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  const candidate = typeof value === "string" ? value.trim() : "";
  if (candidate.length === 0) return undefined;
  try {
    return decodeURIComponent(candidate);
  } catch {
    return undefined;
  }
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
