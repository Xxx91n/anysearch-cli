import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scripts = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(scripts, "..");
const modules = readdirSync(scripts).filter((name) => name.endsWith(".mjs"));

// The ./specifiers the top-level modules reach that a flat copy cannot carry:
// today none, because every one of them names another top-level .mjs. A new
// import into a subdirectory lands here and fails the copy instead of the child.
const nested = modules.flatMap((name) => {
  const source = readFileSync(join(scripts, name), "utf8");
  return [...source.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["'](\.[^"'\n]+)["']/g)]
    .map(([, specifier]) => specifier)
    .filter((specifier) => specifier.startsWith("./") && existsSync(join(scripts, specifier)))
    .filter((specifier) => !modules.includes(specifier.slice(2)))
    .map((specifier) => ({ name, specifier }));
});

// Copy every top-level scripts/*.mjs, so a new relative import never needs this
// list edited; `extra` names non-.mjs companions by repository-relative path.
export function copyScriptsInto(root, { extra = [] } = {}) {
  const target = join(root, "scripts");
  mkdirSync(target, { recursive: true });
  for (const name of modules) copyFileSync(join(scripts, name), join(target, name));
  for (const rel of extra) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(join(repoRoot, rel), file);
  }
  assert.deepEqual(
    readdirSync(target).filter((name) => name.endsWith(".mjs")).sort(),
    [...modules].sort(),
    `copyScriptsInto: ${target} does not hold the same modules as ${scripts}`,
  );
  for (const { name, specifier } of nested) {
    assert.ok(
      existsSync(join(target, specifier)),
      `${name} imports ${specifier}, which the fixture did not copy`,
    );
  }
  return target;
}
