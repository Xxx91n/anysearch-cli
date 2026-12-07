import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scripts = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(scripts, "..");

// Copy only the top-level scripts/*.mjs, which is what the spawned scripts
// resolve through a relative import. A subdirectory file or a non-.mjs companion
// (scripts/probe-job.ps1) has to be named in `extra`, by repository-relative path.
export function copyScriptsInto(root, { extra = [] } = {}) {
  const modules = readdirSync(scripts).filter((name) => name.endsWith(".mjs"));
  const target = join(root, "scripts");
  mkdirSync(target, { recursive: true });
  for (const name of modules) copyFileSync(join(scripts, name), join(target, name));
  for (const rel of extra) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(join(repoRoot, rel), file);
  }
  return target;
}
