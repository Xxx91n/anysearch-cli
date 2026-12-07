// The one discovery of every committed version target, shared by the lockstep
// check (reads) and sync-version (writes). Keeping it in one module is the point:
// adding a workspace directory or moving a constant must not need two edits.
import fs from "node:fs";
import path from "node:path";

export const WORKSPACE_DIRS = ["apps", "packages"];
/** Three groups: prefix, value, suffix. Writes keep prefix/suffix, reads take group 2. */
export const MCP_CONSTANT = /^([ \t]*export const MCP_CLIENT_VERSION\s*=\s*["'])([^"']+)(["']\s*;?[ \t]*)$/m;
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".git"]);

export function relative(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

export function isFile(file) {
  return Boolean(fs.statSync(file, { throwIfNoEntry: false })?.isFile());
}

/** Root first, then every apps/* and packages/* directory that holds a manifest. */
export function workspaceManifests(root) {
  const manifests = [path.join(root, "package.json")];
  for (const group of WORKSPACE_DIRS) {
    const dir = path.join(root, group);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = path.join(dir, entry.name, "package.json");
      if (isFile(file)) manifests.push(file);
    }
  }
  return manifests;
}

export function pluginManifest(root) {
  return path.join(root, "apps", "plugin", ".claude-plugin", "plugin.json");
}

export function mcpFile(root) {
  return path.join(root, "packages", "retriever", "src", "providers", "provider-facts.ts");
}

/** The files sync-version writes, in the same shape the lockstep check reads. */
export function versionTargets(root) {
  const list = workspaceManifests(root).map((file) => ({ file, kind: "json" }));
  list.push({ file: pluginManifest(root), kind: "json" });
  list.push({ file: mcpFile(root), kind: "text" });
  return list;
}

function typeScriptFiles(dir, found = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return found;
    throw error;
  }
  for (const entry of entries) {
    if (SKIPPED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) typeScriptFiles(full, found);
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) found.push(full);
  }
  return found;
}

/** Every MCP_CLIENT_VERSION export under apps/* and packages/*, plus files that could not be read. */
export function mcpConstants(root) {
  const found = [];
  const unreadable = [];
  for (const group of WORKSPACE_DIRS) {
    for (const file of typeScriptFiles(path.join(root, group))) {
      let text;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch (error) {
        unreadable.push({ file, message: error.message });
        continue;
      }
      const match = text.match(MCP_CONSTANT);
      if (match) found.push({ file, value: match[2] });
    }
  }
  return { found, unreadable };
}
