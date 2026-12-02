// Reads the user-level `config.toml` `[recall].projects` allowlist. The path is
// the current layout or the legacy one, whichever `ansUserConfigPathFor` finds.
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
import { RECALL_ALLOWLIST_SECTION, RECALL_MAX_ALLOWLIST_ENTRIES, RECALL_MAX_PROJECT_PATH_LENGTH } from "./limits.js";

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

export interface RecallAllowlist {
  /** The config file this call read (or tried to read); notes and the MCP refusal name it. */
  path: string;
  /** Absolute entries as written. Comparison canonicalizes with `samePath`. */
  projects: string[];
  /** Config faults and skipped entries, shown in the tool result's note line. */
  notes: string[];
}

/** The user config file this allowlist lives in; the MCP refusal note names the same file. */
export function recallAllowlistPath(env: NodeJS.ProcessEnv = process.env): string {
  return ansUserConfigPathFor(resolveConfigHome(undefined, env));
}

/** Read the user-level `[recall].projects` list. Never caches. */
export function readRecallAllowlist(env: NodeJS.ProcessEnv = process.env): RecallAllowlist {
  const path = recallAllowlistPath(env);
  /** Every note names the file once; the prefix lives here, not at each branch. */
  const note = (msg: string) => "[config] " + path + ": " + msg;
  /** One wording for every skipped entry; only the reason changes. */
  const skip = (shown: string, why: string) =>
    note("skipping " + RECALL_ALLOWLIST_SECTION + " entry " + shown + " — " + why);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { path, projects: [], notes: [] };
    const message = error instanceof Error ? error.message : String(error);
    return {
      path,
      projects: [],
      notes: [note("could not read the file (" + message + "); the cross-project allowlist is empty")],
    };
  }
  if (raw.trim() === "") return { path, projects: [], notes: [] };

  const parsed = parseTomlRoot(raw);
  if ("error" in parsed) {
    return {
      path,
      projects: [],
      notes: [note("TOML parse failed (" + tomlParseDetail(parsed.error)
        + "); the cross-project allowlist is empty")],
    };
  }
  const root = parsed.root;

  const section = root["recall"];
  if (section === undefined) return { path, projects: [], notes: [] };
  // Arrays and datetimes are objects too; a non-table `[recall]` is not a list.
  if (typeof section !== "object" || Array.isArray(section) || section instanceof Date) {
    return {
      path,
      projects: [],
      notes: [note("[recall] must be a table; the cross-project allowlist is empty")],
    };
  }
  const value = (section as Record<string, unknown>)["projects"];
  if (value === undefined) return { path, projects: [], notes: [] };
  if (!Array.isArray(value)) {
    return {
      path,
      projects: [],
      notes: [note(RECALL_ALLOWLIST_SECTION + " must be an array of absolute paths; "
        + "the cross-project allowlist is empty")],
    };
  }

  const projects: string[] = [];
  const notes: string[] = [];
  let overCap = 0;
  for (const entry of value) {
    // JSON.stringify names the entry and escapes control characters; a quoted
    // TOML key or value can carry ESC, and this note reaches a terminal.
    const shown = JSON.stringify(entry);
    if (typeof entry !== "string") {
      notes.push(skip(shown, "entries must be strings"));
      continue;
    }
    if (!isAbsolute(entry)) {
      notes.push(skip(shown, "not an absolute path"));
      continue;
    }
    if (entry.length > RECALL_MAX_PROJECT_PATH_LENGTH) {
      notes.push(skip(shown, "longer than " + RECALL_MAX_PROJECT_PATH_LENGTH + " characters"));
      continue;
    }
    if (CONTROL_CHARACTER.test(entry)) {
      notes.push(skip(shown, "contains a control character"));
      continue;
    }
    if (projects.length >= RECALL_MAX_ALLOWLIST_ENTRIES) {
      overCap++;
      continue;
    }
    projects.push(entry);
  }
  if (overCap > 0) {
    // One line, never one note per dropped path: a large file must not flood
    // the model's note line with paths.
    notes.push(note(overCap + (overCap === 1 ? " entry was" : " entries were")
      + " over the " + RECALL_MAX_ALLOWLIST_ENTRIES + "-entry cap and ignored; the allowlist keeps the first "
      + RECALL_MAX_ALLOWLIST_ENTRIES));
  }
  return { path, projects, notes };
}
