// #731: the user's cross-project allowlist for `recall_memory`.
//
// One reader, one file: `[recall].projects` in the user-level `~/.ans/config.toml`.
// A project's own `.ans/config.toml` is never consulted — a repository can be
// committed by someone else, and it must not hand itself a read pass. The
// reader is deliberately uncached: every recall call rereads the file, so an
// edit takes effect on the next call without restarting the MCP server.
//
// Fail closed: a missing file is an empty list (the ordinary "no cross-project
// reads" state). A file that cannot be read or parsed is also an empty list,
// and the note says why, so the tool result can explain the refusal instead of
// silently granting nothing. A single bad entry is skipped and named; the
// remaining entries still apply. Skipping an entry never allows it.
//
// This is not the plugin server's token boundary: the token still isolates the
// local service. This list only says which projects the user has let a model
// name; an allowlisted path is not a sandbox grant.

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { parse as tomlParse } from "smol-toml";
import { ansUserConfigPathFor, resolveConfigHome } from "./ans-paths.js";
import { tomlParseDetail } from "./config-llm.js";

export interface RecallAllowlist {
  /** Absolute entries as written. Comparison canonicalizes with `samePath`. */
  projects: string[];
  /** Config faults and skipped entries, phrased for `projectIndexNote`. */
  notes: string[];
}

/** Read the user-level `[recall].projects` list. Never caches. */
export function readRecallAllowlist(env: NodeJS.ProcessEnv = process.env): RecallAllowlist {
  const path = ansUserConfigPathFor(resolveConfigHome(undefined, env));
  if (!existsSync(path)) return { projects: [], notes: [] };

  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    return {
      projects: [],
      notes: ["[config] " + path + ": could not read the file (" + (e as Error).message
        + "); the cross-project allowlist is empty"],
    };
  }
  if (raw.trim() === "") return { projects: [], notes: [] };

  let root: Record<string, unknown>;
  try {
    root = tomlParse(raw) as Record<string, unknown>;
  } catch (e) {
    return {
      projects: [],
      notes: ["[config] " + path + ": TOML parse failed (" + tomlParseDetail(e)
        + "); the cross-project allowlist is empty"],
    };
  }

  const section = root["recall"];
  if (section === undefined || section === null) return { projects: [], notes: [] };
  // Arrays and datetimes are objects too; a non-table `[recall]` is not a list.
  if (typeof section !== "object" || Array.isArray(section) || section instanceof Date) {
    return {
      projects: [],
      notes: ["[config] " + path + ": [recall] must be a table; the cross-project allowlist is empty"],
    };
  }
  const value = (section as Record<string, unknown>)["projects"];
  if (value === undefined) return { projects: [], notes: [] };
  if (!Array.isArray(value)) {
    return {
      projects: [],
      notes: ["[config] " + path + ": [recall].projects must be an array of absolute paths; "
        + "the cross-project allowlist is empty"],
    };
  }

  const projects: string[] = [];
  const notes: string[] = [];
  for (const entry of value) {
    // JSON.stringify names the entry and escapes control characters; a quoted
    // TOML key or value can carry ESC, and this note reaches a terminal.
    const shown = JSON.stringify(entry);
    if (typeof entry !== "string") {
      notes.push("[config] " + path + ": skipping [recall].projects entry " + shown
        + " — entries must be strings");
      continue;
    }
    if (!isAbsolute(entry)) {
      notes.push("[config] " + path + ": skipping [recall].projects entry " + shown
        + " — not an absolute path");
      continue;
    }
    projects.push(entry);
  }
  return { projects, notes };
}
