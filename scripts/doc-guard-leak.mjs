// scripts/doc-guard-leak.mjs
// Checks that published product directories and unpacked npm tarballs never
// ship the contributor-only `doc-guard.mjs` script or any reference to it.
//
// Design: flat module in `scripts/` — matches `packed-manifest.mjs` and
// `entry-targets.mjs` so `scripts-tree-fixture.mjs` copies it cleanly and both
// `ship-gate.mjs` Step 5 and standalone unit tests share one check.

import fs from "node:fs";
import path from "node:path";

const TEXT_EXT = /\.(?:[cm]?js|ts|json|md|txt|ya?ml|toml|sh|ps1|map)$/i;
const MAX_TEXT_SCAN_BYTES = 2 * 1024 * 1024;
const FORBIDDEN_PATH_RE = /(?:^|[/\\])doc-guard(?:\.mjs)?$|(?:^|[/\\])\.agents[/\\]hooks\.json$|(?:^|[/\\])\.claude[/\\]settings\.json$/i;
const FORBIDDEN_CONTENT_RE = /\bdoc-guard\.mjs\b|\brepo-doc-guard\b|scripts[/\\]hooks[/\\]doc-guard/i;

export const PRODUCT_PACKAGE_DIRS = [
  "apps/cli",
  "apps/mcp",
  "apps/plugin",
  "apps/dsh-plugin",
  "packages/embedding",
];

function isScannableTextFile(filePath, fileName) {
  const ext = path.extname(fileName);
  if (ext && !TEXT_EXT.test(fileName)) return false;
  const stat = fs.statSync(filePath);
  if (stat.size > MAX_TEXT_SCAN_BYTES) return false;
  return true;
}

/**
 * Scan a directory tree for leaked repo doc-guard files or references.
 *
 * @param {string} rootDir directory to scan (e.g. an unpacked tarball or app package dir)
 * @param {{ skipDirs?: string[] }} [options]
 * @returns {string[]} one human-readable problem per leak; empty when clean
 */
export function findDocGuardLeaks(rootDir, options = {}) {
  const skipDirs = new Set(options.skipDirs ?? ["node_modules", ".git"]);
  const problems = [];
  if (!fs.existsSync(rootDir)) {
    return [`${rootDir}: directory does not exist (cannot verify zero doc-guard leaks)`];
  }

  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) stack.push(full);
        continue;
      }
      if (FORBIDDEN_PATH_RE.test(rel)) {
        problems.push(`${rel}: forbidden repo doc-guard asset leaked into product package`);
        continue;
      }
      if (!isScannableTextFile(full, entry.name)) continue;
      const buf = fs.readFileSync(full);
      if (buf.includes(0)) continue;
      const content = buf.toString("utf8");
      const match = content.match(FORBIDDEN_CONTENT_RE);
      if (match) {
        problems.push(`${rel}: contains forbidden repo doc-guard reference (${match[0]})`);
      }
    }
  }

  return problems.sort();
}
