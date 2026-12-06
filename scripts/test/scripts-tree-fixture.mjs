import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scripts = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(scripts, "..");

// A spawned gate resolves its relative imports against the fixture it sits in, so
// the fixture must hold every module those imports reach. Copying the whole
// top-level set -- rather than a list someone has to remember to extend -- is
// what keeps a new relative import from leaving a fixture short of a file.
// `extra` names files outside scripts/ by their repository-relative path (for
// example "package.json" or "scripts/hooks/pre-push-user") and copies each to
// the same path under the fixture root.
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
  const copied = readdirSync(target).filter((name) => name.endsWith(".mjs"));
  assert.deepEqual(
    copied.sort(),
    [...modules].sort(),
    `copyScriptsInto: ${target} does not hold the same modules as ${scripts}`,
  );
  return target;
}
