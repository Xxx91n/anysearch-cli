#!/usr/bin/env node
// Version lockstep: one version, everywhere.
//
// The expected value is the root package.json version. Every workspace manifest
// discovered under `apps/*` and `packages/*`, the retriever's
// `MCP_CLIENT_VERSION` constant, and the dsh plugin's inline `clientInfo.version`
// must match it. A publish-ready package must also declare the same
// `engines.node` floor; private packages are allowed a lower one.
//
// Usage:
//   node scripts/check-version-lockstep.mjs
//
// Exit codes: 0 clean · 1 drift · 2 the check could not run, or found nothing
// to check.
//
// `ANS_CHECK_VERSION_LOCKSTEP_ROOT` retargets the scan at another checkout;
// only the tests use it.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { NODE_FLOOR } from "./runtime-floor.mjs";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = process.env.ANS_CHECK_VERSION_LOCKSTEP_ROOT
  ? path.resolve(process.env.ANS_CHECK_VERSION_LOCKSTEP_ROOT)
  : SCRIPT_ROOT;

const WORKSPACE_DIRS = ["apps", "packages"];
const MCP_CONSTANT = /^\s*export const MCP_CLIENT_VERSION\s*=\s*["']([^"']+)["']\s*;?\s*$/m;
const DSH_INLINE = /name:\s*["']anysearch-dsh-plugin["'][^}]*?version:\s*["']([^"']+)["']/;
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".git"]);

function relative(file) {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

function isFile(file) {
  return Boolean(fs.statSync(file, { throwIfNoEntry: false })?.isFile());
}

/** Root first, then every apps/* and packages/* directory that holds a manifest. */
function workspaceManifests() {
  const manifests = [path.join(ROOT, "package.json")];
  for (const group of WORKSPACE_DIRS) {
    const dir = path.join(ROOT, group);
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

/** The inline copies under apps/* and packages/*: every .ts file is scanned, build output and .d.ts excluded, so test fixtures count too. */
function inlineVersions() {
  const mcp = [];
  const dsh = [];
  const unreadable = [];
  for (const group of WORKSPACE_DIRS) {
    for (const file of typeScriptFiles(path.join(ROOT, group))) {
      let text;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch (error) {
        unreadable.push({ file, message: error.message });
        continue;
      }
      const mcpMatch = text.match(MCP_CONSTANT);
      if (mcpMatch) mcp.push({ file, value: mcpMatch[1] });
      const dshMatch = text.match(DSH_INLINE);
      if (dshMatch) dsh.push({ file, value: dshMatch[1] });
    }
  }
  return { mcp, dsh, unreadable };
}

function check() {
  let expected;
  try {
    expected = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  } catch (error) {
    process.stderr.write("check-version-lockstep: cannot read the root package.json: " + error.message + "\n");
    return 2;
  }
  if (typeof expected !== "string" || expected.length === 0) {
    process.stderr.write("check-version-lockstep: the root package.json has no version\n");
    return 2;
  }

  const manifests = workspaceManifests();
  if (manifests.length < 2) {
    process.stderr.write(
      "check-version-lockstep: no workspace package.json under " + WORKSPACE_DIRS.join(" or ") +
      " — refusing to pass with nothing checked\n",
    );
    return 2;
  }

  const inline = inlineVersions();
  for (const { file, message } of inline.unreadable) {
    process.stdout.write("[ERROR] " + relative(file) + ": " + message + "\n");
  }
  if (inline.unreadable.length > 0) {
    process.stderr.write(
      "check-version-lockstep: cannot read " + inline.unreadable.length + " source file" +
      (inline.unreadable.length === 1 ? "" : "s") + " — refusing to pass\n",
    );
    return 2;
  }
  if (inline.mcp.length === 0) {
    process.stderr.write("check-version-lockstep: no MCP_CLIENT_VERSION export found — refusing to pass with nothing checked\n");
    return 2;
  }
  if (inline.dsh.length === 0) {
    process.stderr.write("check-version-lockstep: no dsh inline client version found — refusing to pass with nothing checked\n");
    return 2;
  }

  let violations = 0;
  let unreadable = 0;
  const fail = (file, message) => {
    violations += 1;
    process.stdout.write("[FAIL] " + relative(file) + ": " + message + "\n");
  };

  for (const file of manifests) {
    let pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      unreadable += 1;
      process.stdout.write("[ERROR] " + relative(file) + ": " + error.message + "\n");
      continue;
    }
    if (pkg.version !== expected) {
      fail(file, "version " + JSON.stringify(pkg.version) + " != " + JSON.stringify(expected));
    }
    if (pkg.private !== true && pkg.engines?.node !== NODE_FLOOR) {
      fail(file, "engines.node " + JSON.stringify(pkg.engines?.node) + " != " + JSON.stringify(NODE_FLOOR));
    }
  }

  for (const { file, value } of inline.mcp) {
    if (value !== expected) fail(file, "MCP_CLIENT_VERSION " + JSON.stringify(value) + " != " + JSON.stringify(expected));
  }
  for (const { file, value } of inline.dsh) {
    if (value !== expected) fail(file, "inline client version " + JSON.stringify(value) + " != " + JSON.stringify(expected));
  }

  process.stdout.write(
    manifests.length + " package.json files, " +
    inline.mcp.length + " MCP client version" + (inline.mcp.length === 1 ? "" : "s") + ", " +
    inline.dsh.length + " dsh inline version" + (inline.dsh.length === 1 ? "" : "s") + " checked, " +
    violations + " violation" + (violations === 1 ? "" : "s") +
    (unreadable > 0 ? ", " + unreadable + " unreadable" : "") + "\n",
  );
  if (unreadable > 0) return 2;
  return violations === 0 ? 0 : 1;
}

function run() {
  try {
    return check();
  } catch (error) {
    process.stderr.write("check-version-lockstep: cannot read the checkout: " + error.message + "\n");
    return 2;
  }
}

process.exitCode = run();
