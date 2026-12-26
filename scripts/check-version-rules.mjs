#!/usr/bin/env node
// Bump-time version rules: the root version is strict SemVer, and CHANGELOG.md
// has exactly one current-version section whose heading is `## <version> — ...`.
//
// Usage:
//   node scripts/check-version-rules.mjs [--bump]
//
// Exit codes: 0 pass · 1 rule violation · 2 could not read or determine.
//
// `ANS_CHECK_VERSION_RULES_ROOT` retargets the scan at another checkout; only
// the tests use it.
//
// Node stdlib only.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseChangelogSection } from "./changelog-section.mjs";
import { isStrictSemVer, readRootVersion } from "./release-tag.mjs";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = process.env.ANS_CHECK_VERSION_RULES_ROOT
  ? path.resolve(process.env.ANS_CHECK_VERSION_RULES_ROOT)
  : SCRIPT_ROOT;
const CHANGELOG = path.join(ROOT, "CHANGELOG.md");
const CHANGELOG_LABEL = "CHANGELOG.md";

// Design: bump is the default mode so CI and ship-gate run it with no
// arguments; a later tag mode can add its own explicit flag. There is no
// docs-only branch: docs-only PRs are not exempt, the same rule applies.
function checkBump() {
  const root = readRootVersion(ROOT);
  if (root.error) {
    process.stderr.write("check-version-rules: " + root.error + "\n");
    return 2;
  }

  let changelogText;
  try {
    changelogText = fs.readFileSync(CHANGELOG, "utf8");
  } catch (error) {
    process.stderr.write("check-version-rules: cannot read " + CHANGELOG_LABEL + ": " + error.message + "\n");
    return 2;
  }

  const version = root.version;
  const violations = [];

  // Design: the strict SemVer judge lives in release-tag.mjs and is shared with
  // sync-version; this script never owns a second version regex.
  if (!isStrictSemVer(version)) {
    violations.push("root package.json: version " + JSON.stringify(version) + " is not strict SemVer");
  } else {
    // Design: the shared CHANGELOG parser is the one definition of a version
    // section. It fails closed on missing/duplicate/empty sections and enforces
    // the `## <version> — <theme>` heading shape; `## Unreleased` is ignored and
    // the section need not be at the top.
    const section = parseChangelogSection(changelogText, version);
    if (section.error) {
      violations.push(CHANGELOG_LABEL + ": " + section.error);
    }
  }

  if (violations.length > 0) {
    for (const message of violations) process.stdout.write("[FAIL] " + message + "\n");
    process.stdout.write(
      violations.length + " version rule violation" + (violations.length === 1 ? "" : "s") + "\n",
    );
    return 1;
  }

  process.stdout.write(
    "root version " + version + " is strict SemVer and " + CHANGELOG_LABEL +
    " has its version section\n",
  );
  return 0;
}

function usage() {
  return "usage: node scripts/check-version-rules.mjs [--bump]";
}

function run(argv) {
  const bump = argv.length === 0 || (argv.length === 1 && argv[0] === "--bump");
  if (!bump) {
    process.stderr.write("check-version-rules: " + usage() + "\n");
    return 2;
  }
  return checkBump();
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  process.stderr.write("check-version-rules: cannot check the checkout: " + error.message + "\n");
  process.exitCode = 2;
}
