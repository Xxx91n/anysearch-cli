// #975: one host-startup assembly for the CLI and MCP.
//
// The two hosts had already drifted on which domain name they pass and on
// teardown when they wired `createEngine` themselves. Reaching it from a host
// entry is the regression this guard stops — through a named import from any
// module, a local re-export, or a namespace import. The only allowed startup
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

function lineAt(text, index) {
  return text.slice(0, index).split("\n").length;
}

/** Named import specifiers as `{ number, name }`, shared by imports and re-exports. */
function specifiers(clause) {
  return clause
    .split(",")
    .map((raw) => raw.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim())
    .filter(Boolean);
}

/**
 * Every named import a file takes, with its module and 1-based line. Reaching
 * `createEngine` through any module counts (a local forwarding module is still
 * a way in); the allowed seams have different names, so the match is exact.
 */
function namedImports(file) {
  const text = readFileSync(file, "utf8");
  const found = [];
  // `[^}]*` keeps one import clause from swallowing the next one: a type-only
  // import above a kernel import must not lend its specifiers to this check.
  const pattern = /\bimport\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["']/g;
  for (const match of text.matchAll(pattern)) {
    for (const name of specifiers(match[1])) {
      found.push({ file, line: lineAt(text, match.index), module: match[2], name });
    }
  }
  return found;
}

/** `export { … } from "…"` also creates a new way in, so it counts. */
function createEngineReExports(file) {
  const text = readFileSync(file, "utf8");
  const found = [];
  const pattern = /\bexport\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["']/g;
  for (const match of text.matchAll(pattern)) {
    if (specifiers(match[1]).includes("createEngine")) {
      found.push({ file, line: lineAt(text, match.index), name: "createEngine" });
    }
  }
  return found;
}

/** Any `alias.createEngine` use behind a namespace import, whatever the module. */
function namespaceUses(file) {
  const text = readFileSync(file, "utf8");
  const found = [];
  const pattern = /\bimport\s+\*\s+as\s+(\w+)\s+from\s+["']([^"']+)["']/g;
  for (const match of text.matchAll(pattern)) {
    // Word boundary after `createEngine`: `createEngineForActiveDomain` is the
    // allowed seam, not a hit. `g` reports every use, not just the first.
    const use = new RegExp("\\b" + match[1] + "\\.createEngine\\b", "g");
    for (const hit of text.matchAll(use)) {
      found.push({ file, line: lineAt(text, hit.index), name: match[1] + ".createEngine" });
    }
  }
  return found;
}

test("no host entry reaches createEngine directly", () => {
  const files = HOST_ROOTS.flatMap((root) => sourceFiles(join(repoRoot, root)));
  const violations = [
    ...files.flatMap(namedImports).filter((entry) => entry.name === "createEngine"),
    ...files.flatMap(createEngineReExports),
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
  assert.ok(
    !(kernelImports.get("apps/cli/src/db.ts") ?? []).includes("createEngine"),
    "the CLI's db.ts is only the domains-dir chain now",
  );
});
