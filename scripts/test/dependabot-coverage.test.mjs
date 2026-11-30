// Dependabot directory coverage: every workspace package must have an npm
// entry. dependabot reads only the directory an entry names — it does not
// follow pnpm-workspace.yaml globs — so a newly added package silently loses
// update coverage unless someone remembers to add a matching entry here. This
// check expands the workspace globs and diffs them against the entry list, the
// same fail-loud style as ship-gate's E6 invariants.
//
// Run by check-build (node --test scripts/test/dependabot-coverage.test.mjs).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Expand pnpm-workspace.yaml's `packages:` globs (only `dir/*` shapes) to directories. */
export function workspacePackageDirs(root) {
  const yaml = fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8");
  const inPackages = yaml
    .split("\n")
    .map((l) => l.replace(/(^|\s)#.*$/, ""))
    .filter((l) => l.trim().length > 0)
    .reduce((acc, line) => {
      if (/^packages\s*:/.test(line)) return { on: true, globs: acc.globs };
      if (acc.on && /^\S/.test(line)) return { on: false, globs: acc.globs };
      if (acc.on) {
        const m = /^-\s*"?([^"\s]+)"?/.exec(line.trim());
        if (m) acc.globs.push(m[1]);
      }
      return acc;
    }, { on: false, globs: [] });
  const dirs = [];
  for (const glob of inPackages.globs) {
    const star = glob.indexOf("*");
    if (star === -1) {
      if (fs.existsSync(path.join(root, glob, "package.json"))) dirs.push(glob);
      continue;
    }
    const base = glob.slice(0, star - 1); // keep the separator before *
    const baseDir = path.join(root, base);
    if (!fs.existsSync(baseDir)) continue;
    for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const rel = path.posix.join(base, entry.name);
      if (fs.existsSync(path.join(root, rel, "package.json"))) dirs.push(rel);
    }
  }
  return dirs.sort();
}

/** The `directory:` values of every npm entry in .github/dependabot.yml. */
export function dependabotNpmDirectories(root) {
  const yaml = fs.readFileSync(path.join(root, ".github", "dependabot.yml"), "utf8");
  const lines = yaml.split("\n").map((l) => l.replace(/(^|\s)#.*$/, ""));
  const dirs = [];
  let ecosystem = "";
  for (const line of lines) {
    const eco = /package-ecosystem\s*:\s*"?([^"\s]+)"?/.exec(line);
    if (eco && /^\s*-\s*package-ecosystem/.test(line)) ecosystem = eco[1];
    const dir = /^\s*directory\s*:\s*"?([^"\s]+)"?/.exec(line);
    if (dir && ecosystem === "npm") dirs.push(dir[1].replace(/\/+$/, "") || "/");
  }
  return dirs.sort();
}

test("every workspace package has a dependabot npm entry", () => {
  const want = workspacePackageDirs(ROOT);
  // dependabot writes "/apps/cli"; the workspace walk yields "apps/cli".
  const got = new Set(dependabotNpmDirectories(ROOT).map((d) => d.replace(/^\/+/, "")));
  assert.ok(want.length > 0, "workspace globs resolved to nothing — the check itself is broken");
  const missing = want.filter((d) => !got.has(d));
  assert.deepEqual(missing, [],
    "packages without a dependabot npm entry (add one to .github/dependabot.yml): " + missing.join(", "));
});
