#!/usr/bin/env node
// Version lockstep: one version, everywhere.
//
// The expected value is the root package.json version. Every workspace manifest
// discovered under `apps/*` and `packages/*`, the retriever's
// `MCP_CLIENT_VERSION` constant, and the committed Claude plugin manifest must
// match it (the dsh plugin reads its own package.json at runtime, so it has no
// inline copy left). A publish-ready package must also declare the same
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
import { readRootVersion } from "./release-tag.mjs";
import { NODE_FLOOR } from "./runtime-floor.mjs";
import { WORKSPACE_DIRS, mcpConstants, pluginManifest, relative, workspaceManifests } from "./version-targets.mjs";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = process.env.ANS_CHECK_VERSION_LOCKSTEP_ROOT
  ? path.resolve(process.env.ANS_CHECK_VERSION_LOCKSTEP_ROOT)
  : SCRIPT_ROOT;



function check() {
  // The root version has one reader for the whole repo (release-tag.mjs); this check
  // adds only its own prefix and exit code on top of the reason that reader returns.
  const root = readRootVersion(ROOT);
  if (root.error) {
    process.stderr.write("check-version-lockstep: " + root.error + "\n");
    return 2;
  }
  const expected = root.version;

  const manifests = workspaceManifests(ROOT);
  if (manifests.length < 2) {
    process.stderr.write(
      "check-version-lockstep: no workspace package.json under " + WORKSPACE_DIRS.join(" or ") +
      " — refusing to pass with nothing checked\n",
    );
    return 2;
  }

  const inline = mcpConstants(ROOT);
  for (const { file, message } of inline.unreadable) {
    process.stdout.write("[ERROR] " + relative(ROOT, file) + ": " + message + "\n");
  }
  if (inline.unreadable.length > 0) {
    process.stderr.write(
      "check-version-lockstep: cannot read " + inline.unreadable.length + " source file" +
      (inline.unreadable.length === 1 ? "" : "s") + " — refusing to pass\n",
    );
    return 2;
  }
  if (inline.found.length === 0) {
    process.stderr.write("check-version-lockstep: no MCP_CLIENT_VERSION export found — refusing to pass with nothing checked\n");
    return 2;
  }
  const pluginFile = pluginManifest(ROOT);
  let plugin;
  try {
    plugin = JSON.parse(fs.readFileSync(pluginFile, "utf8"));
  } catch (error) {
    process.stderr.write(
      "check-version-lockstep: cannot read apps/plugin/.claude-plugin/plugin.json: " + error.message +
      " — refusing to pass\n",
    );
    return 2;
  }

  let violations = 0;
  let unreadable = 0;
  const fail = (file, message) => {
    violations += 1;
    process.stdout.write("[FAIL] " + relative(ROOT, file) + ": " + message + "\n");
  };

  for (const file of manifests) {
    let pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      unreadable += 1;
      process.stdout.write("[ERROR] " + relative(ROOT, file) + ": " + error.message + "\n");
      continue;
    }
    if (pkg.version !== expected) {
      fail(file, "version " + JSON.stringify(pkg.version) + " != " + JSON.stringify(expected));
    }
    if (pkg.private !== true && pkg.engines?.node !== NODE_FLOOR) {
      fail(file, "engines.node " + JSON.stringify(pkg.engines?.node) + " != " + JSON.stringify(NODE_FLOOR));
    }
  }

  for (const { file, value } of inline.found) {
    if (value !== expected) fail(file, "MCP_CLIENT_VERSION " + JSON.stringify(value) + " != " + JSON.stringify(expected));
  }
  if (plugin.version !== expected) {
    fail(pluginFile, "version " + JSON.stringify(plugin.version) + " != " + JSON.stringify(expected));
  }

  process.stdout.write(
    manifests.length + " package.json files, " +
    inline.found.length + " MCP client version" + (inline.found.length === 1 ? "" : "s") + ", " +
    "1 plugin.json checked, " +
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
