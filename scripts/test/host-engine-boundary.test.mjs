// One host-startup assembly for the CLI and MCP.
//
// The two hosts had already drifted on which domain name they pass and on
// teardown when they wired `createEngine` themselves. Reaching it from a host
// entry is the regression this guard stops — through a named import from any
// module, a namespace import, a re-export, or a literal `import()`. Kernel's
// `createHostEngine` and `createEngineForActiveDomain` are the allowed seams;
// CLI commands go through db.ts's `createCliEngineForActiveDomain`, which wraps
// the latter.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { stripComments } from "../../scripts/strip-comments.mjs";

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

function braceBlock(text, open) {
  if (open < 0) return "";
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return "";
}

function functionBody(text, name) {
  const start = text.search(new RegExp(`export\\s+(?:async\\s+)?function\\s+${name}\\b`));
  if (start < 0) return "";
  return braceBlock(text, text.indexOf("{", start));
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

/**
 * A literal `import()` reaches the module without a static import — whether it
 * is awaited at once or stored first. Type-only queries (`import("…").Type`,
 * `typeof import("…")`) are erased at runtime and do not count; a non-literal
 * module string is out of scope.
 */
function dynamicImports(file) {
  const text = readFileSync(file, "utf8");
  const found = [];
  const pattern = /(?<!typeof )\bimport\s*\(\s*["']([^"']+)["']\s*\)(?!\s*\.\s*[A-Z])/g;
  for (const match of text.matchAll(pattern)) {
    if (match[1] === KERNEL) {
      found.push({ file, line: lineAt(text, match.index), name: "import()" });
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
    ...files.flatMap(dynamicImports),
    ...files.flatMap(namespaceUses),
  ].map((entry) =>
    `${repoPath(entry.file)}:${entry.line}: ` +
    (entry.name === "import()"
      ? "dynamically imports @anysearch-cli/kernel; use a static import of the allowed seam"
      : "reaches createEngine; use createHostEngine or createEngineForActiveDomain"),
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

test("a literal kernel import() counts as a way in; type queries do not", () => {
  const dir = mkdtempSync(join(tmpdir(), "host-engine-guard-"));
  try {
    const file = join(dir, "leak.ts");
    writeFileSync(file, 'const p = import("@anysearch-cli/kernel");\n');
    assert.equal(dynamicImports(file).length, 1, "a stored import() is still a way in");
    writeFileSync(file, 'const kernel = await import("@anysearch-cli/kernel");\n');
    assert.equal(dynamicImports(file).length, 1);
    writeFileSync(file, 'type T = import("@anysearch-cli/kernel").RetrievalObservationSink;\n');
    assert.equal(dynamicImports(file).length, 0, "a type-only import() is erased, not a runtime reach");
    writeFileSync(file, 'const m = await import("@anysearch-cli/" + "kernel");\n');
    assert.equal(dynamicImports(file).length, 0, "a non-literal module string is out of scope");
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
  const stripOptions = { maskRegex: true };
  for (const [file, name] of [
    ["apps/mcp/src/entry-server.ts", "runServer"],
    ["apps/mcp/src/entry-http.ts", "runHttp"],
  ]) {
    const text = stripComments(readFileSync(join(repoRoot, file), "utf8"), stripOptions);
    const run = functionBody(text, name);
    assert.notEqual(run, "", name + " exists");
    assert.match(
      run,
      /return\s+runMcpEntry\s*\(\s*\(\)\s*=>\s*processRecord\s*,\s*\(\)\s*=>\s*main\(options\)\s*\)/,
      name + " runs through the shared entry lifecycle",
    );
  }
  const exitDrainText = stripComments(
    readFileSync(join(repoRoot, "apps/mcp/src/exit-drain.ts"), "utf8"),
    stripOptions,
  );
  const runMcpEntry = functionBody(exitDrainText, "runMcpEntry");
  assert.notEqual(runMcpEntry, "", "runMcpEntry exists");
  const entryTryMatch = runMcpEntry.match(/try\s*\{/);
  assert.ok(entryTryMatch, "runMcpEntry has a try block");
  const entryTryBlock = braceBlock(runMcpEntry, runMcpEntry.indexOf("{", entryTryMatch.index));
  assert.notEqual(entryTryBlock, "", "runMcpEntry try block is parseable");
  assert.match(
    entryTryBlock,
    /registerMcpExitDrain\s*\(\s*getRecord\s*\)/,
    "runMcpEntry registers the exit drain inside try",
  );
  assert.match(entryTryBlock, /await\s+main\s*\(\s*\)/, "runMcpEntry awaits main inside try");
  assert.match(
    runMcpEntry,
    /catch\s*\([^)]*\)\s*\{[\s\S]*?exitOnStartupFailure\s*\(\s*getRecord\s*,/,
    "runMcpEntry drains on startup failure",
  );
  const registerMcpExitDrain = functionBody(exitDrainText, "registerMcpExitDrain");
  assert.notEqual(registerMcpExitDrain, "", "registerMcpExitDrain exists");
  assert.match(registerMcpExitDrain, /registerExitDrain\s*\(\s*\{/, "the helper registers the exit drain");
  assert.match(
    registerMcpExitDrain,
    /registerExitDrain\s*\(\s*\{[\s\S]*?\bgetRecord\s*[,}]/,
    "the helper passes the record getter",
  );
  assert.match(
    registerMcpExitDrain,
    /reRaise\s*:\s*\(signal\)\s*=>\s*\{[\s\S]*?process\.kill\(process\.pid,\s*signal\)/,
    "signal re-raising is handed to the exit drain",
  );
  const entryText = stripComments(readFileSync(join(repoRoot, "apps/mcp/src/index.ts"), "utf8"), stripOptions);
  const importPositions = (spec) => {
    const escaped = spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\//g, "\\/");
    return [...entryText.matchAll(new RegExp("import\\s*\\(\\s*[\"']\\.\\/" + escaped + "[\"']\\s*\\)", "g"))]
      .map((match) => match.index);
  };
  const bridgeBranch = entryText.search(/if\s*\(\s*options\.bridge\s*\)/);
  const bridgeOpen = bridgeBranch >= 0 ? entryText.indexOf("{", bridgeBranch) : -1;
  const bridgeBlock = braceBlock(entryText, bridgeOpen);
  assert.notEqual(bridgeBlock, "", "the --bridge branch exists");
  const bridgeImports = importPositions("bridge/index.js");
  assert.equal(bridgeImports.length, 1, "the bridge is imported exactly once");
  assert.ok(
    bridgeImports[0] > bridgeOpen && bridgeImports[0] < bridgeOpen + bridgeBlock.length,
    "the bridge is loaded in the --bridge branch",
  );
  const bridgeReturn = bridgeBlock.search(/^\s*return\b/m);
  assert.ok(
    bridgeReturn > bridgeImports[0] - bridgeOpen,
    "the --bridge branch returns after loading the bridge",
  );
  const httpBranch = entryText.search(/if\s*\(\s*options\.transport\s*===\s*["']http["']\s*\)/);
  assert.ok(httpBranch >= 0, "the HTTP branch checks options.transport === \"http\"");
  const httpOpen = entryText.indexOf("{", httpBranch);
  const httpBlock = braceBlock(entryText, httpOpen);
  assert.notEqual(httpBlock, "", "the HTTP branch exists");
  const httpImports = importPositions("entry-http.js");
  assert.equal(httpImports.length, 1, "entry-http is imported exactly once");
  assert.ok(
    httpImports[0] > httpOpen && httpImports[0] < httpOpen + httpBlock.length,
    "entry-http is imported only inside the HTTP branch",
  );
  const httpReturn = httpBlock.search(/^\s*return\b/m);
  assert.ok(
    httpReturn > httpImports[0] - httpOpen,
    "the HTTP branch returns after loading entry-http",
  );
  assert.match(httpBlock, /await\s+runHttp\s*\(\s*options\s*\)/, "the HTTP branch runs runHttp(options)");
  const stdioImports = importPositions("entry-server.js");
  assert.equal(stdioImports.length, 1, "entry-server is imported exactly once");
  assert.ok(stdioImports[0] > bridgeOpen + bridgeBlock.length, "entry-server is imported after the bridge branch");
  assert.ok(stdioImports[0] > httpOpen + httpBlock.length, "entry-server is imported after the HTTP branch");
  assert.match(
    entryText.slice(httpOpen + httpBlock.length),
    /await\s+runServer\s*\(\s*options\s*\)/,
    "the stdio fallthrough runs runServer(options)",
  );
});
