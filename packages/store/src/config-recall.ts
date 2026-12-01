// Reads the user-level `~/.ans/config.toml` `[recall].projects` allowlist.
// Never reads a project's `.ans/config.toml`, and rereads the file on every
// call so an edit takes effect without restarting the MCP server.
//
// A missing file is an empty list. A file that cannot be read or parsed is
// also an empty list, with a note saying why. A bad entry is skipped and named;
// the remaining entries still apply.
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { ansUserConfigPathFor, resolveConfigHome } from "./ans-paths.js";
import { parseTomlRoot, tomlParseDetail } from "./config-toml.js";
import { RECALL_MAX_PROJECT_PATH_LENGTH } from "./expand-limits.js";

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

export interface RecallAllowlist {
  /** Absolute entries as written. Comparison canonicalizes with `samePath`. */
  projects: string[];
  /** Config faults and skipped entries, shown in the tool result's note line. */
  notes: string[];
}

/** Read the user-level `[recall].projects` list. Never caches. */
export function readRecallAllowlist(env: NodeJS.ProcessEnv = process.env): RecallAllowlist {
  const path = ansUserConfigPathFor(resolveConfigHome(undefined, env));
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { projects: [], notes: [] };
    const message = error instanceof Error ? error.message : String(error);
    return {
      projects: [],
      notes: ["[config] " + path + ": could not read the file (" + message
        + "); the cross-project allowlist is empty"],
    };
  }
  if (raw.trim() === "") return { projects: [], notes: [] };

  const parsed = parseTomlRoot(raw);
  if ("error" in parsed) {
    return {
      projects: [],
      notes: ["[config] " + path + ": TOML parse failed (" + tomlParseDetail(parsed.error)
        + "); the cross-project allowlist is empty"],
    };
  }
  const root = parsed.root;

  const section = root["recall"];
  if (section === undefined) return { projects: [], notes: [] };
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
    if (entry.length > RECALL_MAX_PROJECT_PATH_LENGTH) {
      notes.push("[config] " + path + ": skipping [recall].projects entry " + shown
        + " — longer than " + RECALL_MAX_PROJECT_PATH_LENGTH + " characters");
      continue;
    }
    if (CONTROL_CHARACTER.test(entry)) {
      notes.push("[config] " + path + ": skipping [recall].projects entry " + shown
        + " — contains a control character");
      continue;
    }
    projects.push(entry);
  }
  return { projects, notes };
}
