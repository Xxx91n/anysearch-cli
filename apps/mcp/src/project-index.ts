// Project-index recall for the MCP entry.
//
// Design: read through the plugin server instead of opening the index database
// here — the server already owns the writer, so this keeps one writer/reader
// pair and one place that enforces the project condition (S3).
//
// The project index is written by the plugin server, so MCP reads it from that
// same service instead of opening a second database handle. That keeps one
// writer/reader pair and one project condition: the server only answers for
// the project roots this call names, and every root is resolved as a real
// project on this machine first.
//
// Service identity (token file, published address) comes from the shared
// store module, so MCP and the hooks cannot drift on which port or token is
// in use. The client variant only reads; it never creates a token, because
// "no token" means no server has run for this installation.
//
// All of it is optional. No plugin server, no project identity, or a refused
// request means "project index unavailable", said plainly in the tool result;
// the shared research archive in the store is unaffected.
import { isAbsolute } from "node:path";
import { ansUserConfigPathFor, readRecallAllowlist, resolveConfigHome, resolveProjectContext, samePath } from "@anysearch-cli/store";
import { RECALL_ALLOWLIST_SECTION, RECALL_MAX_PROJECT_PATHS } from "@anysearch-cli/store/limits";
import { readPublishedServerUrl, readServerToken } from "@anysearch-cli/store/local-service";
import { hasPerConnectionWorkspace } from "./transport-mode.js";
import { resolveProjectRoot } from "./request-workspace.js";

export interface ProjectIndexHit {
  title: string;
  url: string;
  snippet: string;
  source: string;
  rank: number;
  createdAt?: string;
  projectPath?: string;
}

export interface ProjectIndexRecall {
  hits: ProjectIndexHit[];
  projects: string[];
  note?: string;
  /** One line for the local audit trail when the call named an explicit scope. */
  audit?: ProjectIndexScopeAudit;
}

export interface ProjectIndexScopeAudit {
  decision: "allow" | "deny";
  source: "allowlist" | "current_workspace" | "none";
  /** The paths the model asked for, as written (trimmed). */
  paths: string[];
  /** The resolved roots this call may read; present when allowed. */
  projects?: string[];
  /** The first path that failed the gate; present when denied. */
  failedPath?: string;
  reason?: "project_not_allowlisted" | "too_many_projects";
}

/**
 * Normalize a model-supplied path list: trim, drop empty entries, and collapse
 * duplicate spellings. The wire schema caps the raw count; duplicate spellings
 * collapse here, for the tool call and for direct callers alike.
 */
export function normalizeProjectPaths(explicit: readonly string[]): string[] {
  return [...new Set(
    explicit
      .map((value) => value.trim())
      .filter((value) => value.length > 0),
  )];
}

/**
 * Resolve the projects this recall may read. An explicit list is the whole
 * scope: the caller named exactly the roots it wants, each one must resolve to
 * a project root that is either the current workspace or on the user's
 * `[recall].projects` allowlist, and one failing path rejects the scope whole
 * rather than returning partial results. The allowlist is reread on every
 * call; it lives only in the user-level config, never in a project file.
 * Without a list, stdio uses its host workspace; the HTTP transport uses the
 * workspace its host named in the x-ans-project header (`requestWorkspace`),
 * and reports the index unavailable when that header is missing or unusable —
 * it never borrows the server's cwd. `requestWorkspace` is expected to be a
 * project root already validated by `resolveRequestWorkspace`; this function
 * does not re-resolve it.
 */
export function resolveRecallProjects(
  explicit: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  requestWorkspace?: string,
): { projects: string[]; notes: string[]; audit?: ProjectIndexScopeAudit } {
  // The file in use right now, old layout included; a refusal must name it.
  const configPath = ansUserConfigPathFor(resolveConfigHome(undefined, env));
  const requested = normalizeProjectPaths(explicit);
  if (requested.length > 0) {
    // Reread for every call (no process cache) so an edit takes effect on the
    // next call without restarting MCP. Config notes stay visible even when
    // the path count alone rejects the scope.
    const allow = readRecallAllowlist(env);
    if (requested.length > RECALL_MAX_PROJECT_PATHS) {
      return {
        projects: [],
        notes: [
          ...allow.notes,
          "project index unavailable: too many project paths (max " + RECALL_MAX_PROJECT_PATHS + ")",
        ],
        audit: { decision: "deny", source: "none", paths: requested, reason: "too_many_projects" },
      };
    }
    const deny = (failedPath?: string): { projects: string[]; notes: string[]; audit: ProjectIndexScopeAudit } => ({
      projects: [],
      notes: [...allow.notes, "project index unavailable: project_not_allowlisted "
        + "(add the project to " + RECALL_ALLOWLIST_SECTION + " in " + configPath + ")"],
      audit: {
        decision: "deny", source: "allowlist", paths: requested,
        ...(failedPath ? { failedPath } : {}), reason: "project_not_allowlisted",
      },
    });

    // The current workspace is always allowed and is not a cross-project read.
    let currentRoot: string | undefined;
    if (hasPerConnectionWorkspace()) {
      const current = resolveProjectContext(cwd, env);
      if ("root" in current && current.root) currentRoot = current.root;
    } else if (requestWorkspace) {
      currentRoot = requestWorkspace;
    }

    const projects: string[] = [];
    let usedAllowlist = false;
    for (const candidate of requested) {
      // A relative path can never be on the absolute allowlist, and refusing it
      // here keeps the wording the same as "not listed" — the answer must not
      // reveal whether a candidate exists.
      if (!isAbsolute(candidate)) return deny(candidate);
      const resolved = resolveProjectRoot(candidate, env);
      if ("reason" in resolved) return deny(candidate);
      const root = resolved.root;
      // Every candidate resolves to its nearest project root, so a path inside
      // the current workspace is a current-workspace read, not a new grant.
      // A list entry must itself be a project root; a subdirectory entry does
      // not grant its parent.
      const isCurrent = currentRoot !== undefined && samePath(root, currentRoot);
      const listed = allow.projects.some((entry) => samePath(entry, root));
      if (!isCurrent && !listed) return deny(candidate);
      if (!isCurrent) usedAllowlist = true;
      if (!projects.includes(root)) projects.push(root);
    }
    return {
      projects,
      notes: allow.notes,
      audit: {
        decision: "allow", source: usedAllowlist ? "allowlist" : "current_workspace",
        paths: requested, projects,
      },
    };
  }

  if (!hasPerConnectionWorkspace()) {
    // HTTP: the host's validated x-ans-project header is the only workspace.
    // Missing or unusable means "no workspace", never the server's own cwd.
    if (requestWorkspace && requestWorkspace.length > 0) {
      return { projects: [requestWorkspace], notes: [] };
    }
    return {
      projects: [],
      notes: ["project index unavailable: the HTTP MCP server has no per-request workspace; pass projectPaths only "
        + "for projects the user listed under " + RECALL_ALLOWLIST_SECTION + " in " + configPath],
    };
  }
  const current = resolveProjectContext(cwd, env);
  if ("reason" in current) {
    return { projects: [], notes: ["project index unavailable: " + current.reason] };
  }
  return { projects: [current.root], notes: [] };
}

export async function recallProjectIndex(
  query: string,
  limit: number,
  explicitProjects: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  requestWorkspace?: string,
): Promise<ProjectIndexRecall> {
  const { projects, notes, audit } = resolveRecallProjects(explicitProjects, env, cwd, requestWorkspace);
  const auditField = audit ? { audit } : {};
  if (projects.length === 0) {
    return { hits: [], projects, note: notes.join("; "), ...auditField };
  }
  // Config notes (a skipped entry, a broken file) and the server-side failure
  // both go on the note line; neither erases the other.
  const withNotes = (message: string) => [...notes, message].join("; ");
  const token = readServerToken(env);
  if (!token) {
    return {
      hits: [],
      projects,
      note: withNotes("project index unavailable: the plugin server has not run for this installation"),
      ...auditField,
    };
  }
  try {
    // An explicit list is always sent as a list, so "the current project" and
    // "the projects the caller named" stay distinguishable on the wire.
    const explicitScope = normalizeProjectPaths(explicitProjects).length > 0;
    const body: Record<string, unknown> = explicitScope
      ? { query, projects, limit }
      : { query, projectPath: projects[0], limit };
    const response = await fetch(readPublishedServerUrl(env) + "/recall", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      return {
        hits: [],
        projects,
        note: withNotes("project index unavailable: plugin server returned HTTP " + response.status),
        ...auditField,
      };
    }
    const parsed = await response.json() as { hits?: unknown };
    const hits = Array.isArray(parsed.hits)
      ? (parsed.hits as ProjectIndexHit[]).filter((hit) => hit && typeof hit.title === "string")
      : [];
    return { hits, projects, ...(notes.length ? { note: notes.join("; ") } : {}), ...auditField };
  } catch (error) {
    return {
      hits: [],
      projects,
      note: withNotes("project index unavailable: " + (error instanceof Error ? error.message : String(error))),
      ...auditField,
    };
  }
}
