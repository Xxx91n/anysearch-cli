// #975: one host-startup assembly for the CLI and MCP.
//
// The two hosts had already drifted on which domain name they pass and on
// teardown when they wired `createEngine` themselves. Reaching it from a host
// entry is the regression this guard stops — through the kernel import, through
// a local re-export, or through a namespace import. The only allowed startup
// seams are kernel's `createHostEngine` and `createEngineForActiveDomain`.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOST_ROOTS = ["apps/cli/src", "apps/mcp/src"];
const KERNEL = "@anysearch-cli/kernel";

function sourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(path);
  }
  return out;
}

function repoPath(file) {
  return relative(repoRoot, file).split(sep).join("/");
}

/** Every named import a file takes, with its module and 1-based line. */
function namedImports(file) {
  const text = readFileSync(file, "utf8");
  const found = [];
  // `[^}]*` keeps one import clause from swallowing the next one: a type-only
  // import above a kernel import must not lend its specifiers to this check.
  const pattern = /\bimport\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["']/g;
  for (const match of text.matchAll(pattern)) {
    const line = text.slice(0, match.index).split("\n").length;
    for (const raw of match[1].split(",")) {
      const name = raw.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
      if (name) found.push({ file, line, module: match[2], name });
    }
  }
  return found;
}

/** Namespace imports of the kernel plus any `alias.createEngine` use. */
function namespaceUses(file) {
  const text = readFileSync(file, "utf8");
  const found = [];
  const pattern = /\bimport\s+\*\s+as\s+(\w+)\s+from\s+["']@anysearch-cli\/kernel["']/g;
  for (const match of text.matchAll(pattern)) {
    // Word boundary after `createEngine`: `createEngineForActiveDomain` is the
    // allowed seam, not a hit.
    const at = text.search(new RegExp("\\b" + match[1] + "\\.createEngine\\b"));
    if (at >= 0) {
      found.push({ file, line: text.slice(0, at).split("\n").length, name: match[1] + ".createEngine" });
    }
  }
  return found;
}

test("no host entry reaches createEngine directly", () => {
  const files = HOST_ROOTS.flatMap((root) => sourceFiles(join(repoRoot, root)));
  const violations = [
    ...files.flatMap(namedImports).filter((entry) => entry.name === "createEngine"),
    ...files.flatMap(namespaceUses),
  ].map(
    (entry) =>
      `${repoPath(entry.file)}:${entry.line}: reaches createEngine; use createHostEngine or createEngineForActiveDomain`,
  );
  assert.deepEqual(violations, [], "host entries must use the shared startup assembly");
});

test("the scan really sees both host trees and their allowed imports", () => {
  const files = HOST_ROOTS.flatMap((root) => sourceFiles(join(repoRoot, root)));
  assert.ok(files.length > 20, "the scan found the host source trees (got " + files.length + " files)");
  const kernelImports = new Map();
  for (const file of files) {
    const names = namedImports(file)
      .filter((entry) => entry.module === KERNEL)
      .map((entry) => entry.name);
    kernelImports.set(repoPath(file), names);
  }
  assert.ok(
    kernelImports.get("apps/cli/src/commands/chat.ts")?.includes("createHostEngine"),
    "ans chat builds through createHostEngine",
  );
  assert.ok(
    kernelImports.get("apps/cli/src/commands/search.ts")?.includes("createEngineForActiveDomain"),
    "ans search builds through createEngineForActiveDomain",
  );
  assert.ok(
    kernelImports.get("apps/mcp/src/server.ts")?.includes("createEngineForActiveDomain"),
    "the MCP default engine builds through createEngineForActiveDomain",
  );
  assert.deepEqual(
    kernelImports.get("apps/cli/src/db.ts"),
    [],
    "the CLI's db.ts is only the domains-dir chain now",
  );
});
