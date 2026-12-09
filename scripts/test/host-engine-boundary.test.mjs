// One host-startup assembly for the CLI and MCP.
//
// The two hosts had already drifted on which domain name they pass and on
// teardown when they wired `createEngine` themselves. Reaching it from a host
// entry is the regression this guard stops — through a named import from any
// module, a namespace import, a re-export, or an awaited `import()`. The only
// allowed startup seams are kernel's `createHostEngine` and
// `createEngineForActiveDomain`.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

/** Named specifiers as strings (`type`/`as` stripped), shared by imports and re-exports. */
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

/**
 * `export { … } from "…"` and `export * from "…"` also create a new way in, so
 * both count; the star form is checked against the kernel, the one module known
 * to expose `createEngine` wholesale.
 */
function createEngineReExports(file) {
  const text = readFileSync(file, "utf8");
  const found = [];
  const named = /\bexport\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["']/g;
  for (const match of text.matchAll(named)) {
    if (specifiers(match[1]).includes("createEngine")) {
      found.push({ file, line: lineAt(text, match.index), name: "createEngine" });
    }
  }
  const star = /\bexport\s+\*\s+(?:as\s+\w+\s+)?from\s+["']([^"']+)["']/g;
  for (const match of text.matchAll(star)) {
    if (match[1] === KERNEL) {
      found.push({ file, line: lineAt(text, match.index), name: "export *" });
    }
  }
  return found;
}

/** An awaited `import("@anysearch-cli/kernel")` reaches the module like a static import. */
function awaitedKernelImports(file) {
  const text = readFileSync(file, "utf8");
  const found = [];
  const pattern = /\bawait\s+import\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of text.matchAll(pattern)) {
    if (match[1] === KERNEL) {
      found.push({ file, line: lineAt(text, match.index), name: "await import()" });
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
    ...files.flatMap(awaitedKernelImports),
    ...files.flatMap(namespaceUses),
  ].map(
    (entry) =>
      `${repoPath(entry.file)}:${entry.line}: reaches createEngine; use createHostEngine or createEngineForActiveDomain`,
  );
  assert.deepEqual(violations, [], "host entries must use the shared startup assembly");
});

test("a star export of the kernel counts as a way in", () => {
  const dir = mkdtempSync(join(tmpdir(), "host-engine-guard-"));
  try {
    const file = join(dir, "leak.ts");
    writeFileSync(file, 'export * from "@anysearch-cli/kernel";\n');
    assert.equal(createEngineReExports(file).length, 1);
    writeFileSync(file, 'export * as kernel from "@anysearch-cli/kernel";\n');
    assert.equal(createEngineReExports(file).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an awaited kernel import counts as a way in; a type-only one does not", () => {
  const dir = mkdtempSync(join(tmpdir(), "host-engine-guard-"));
  try {
    const file = join(dir, "leak.ts");
    writeFileSync(file, 'const kernel = await import("@anysearch-cli/kernel");\n');
    assert.equal(awaitedKernelImports(file).length, 1);
    writeFileSync(file, 'type T = import("@anysearch-cli/kernel").RetrievalObservationSink;\n');
    assert.equal(awaitedKernelImports(file).length, 0, "a type-only import() is erased, not a runtime reach");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
  for (const file of [
    "apps/cli/src/commands/entity.ts",
    "apps/cli/src/commands/memory.ts",
    "apps/cli/src/commands/relation.ts",
    "apps/cli/src/commands/memory-preference.ts",
    "apps/cli/src/commands/search.ts",
  ]) {
    assert.ok(
      namedImports(join(repoRoot, file)).some(
        (entry) => entry.module === "../db" && entry.name === "createCliEngineForActiveDomain",
      ),
      file + " builds through the CLI engine shell",
    );
  }
  assert.ok(
    kernelImports.get("apps/mcp/src/server.ts")?.includes("createEngineForActiveDomain"),
    "the MCP default engine builds through createEngineForActiveDomain",
  );
  assert.ok(
    kernelImports.get("apps/cli/src/db.ts")?.includes("createEngineForActiveDomain"),
    "the CLI engine shell wraps createEngineForActiveDomain",
  );
});
