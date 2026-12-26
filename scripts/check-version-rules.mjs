#!/usr/bin/env node
// Version rules at both release moments.
//
// Bump mode (default): the root version is strict SemVer, and CHANGELOG.md has
// exactly one current-version section whose heading is `## <version> — ...`.
//
// Tag mode (`--tag`): all five tag-time rules in one pass, before any OS leg or
// eval look runs:
//   1. the root version is strict SemVer;
//   2. it is strictly greater than every other `v*` tag version (the current
//      tag is excluded, so rerunning the same tag passes);
//   3. the tagged commit is an ancestor of `main` (compare status ahead or
//      identical);
//   4. the tag is annotated (`object.type` tag, not lightweight `commit`);
//   5. CHANGELOG.md has the current root version section (same rule as bump).
//
// Usage:
//   node scripts/check-version-rules.mjs
//   node scripts/check-version-rules.mjs --tag
//
// Exit codes: 0 pass · 1 rule violation · 2 could not read or determine.
//
// `ANS_CHECK_VERSION_RULES_ROOT` retargets the scan at another checkout and
// `ANS_CHECK_VERSION_RULES_FACTS` injects the gh facts JSON in tag mode; only
// the tests use them.
//
// Node stdlib only.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseChangelogSection } from "./changelog-section.mjs";
import {
  isStrictSemVer,
  previousTagVersionRule,
  readRootVersion,
  tagAncestorRule,
  tagTypeRule,
} from "./release-tag.mjs";
import { fetchTagFacts, readTagFactsFile } from "./tag-gate-facts.mjs";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = process.env.ANS_CHECK_VERSION_RULES_ROOT
  ? path.resolve(process.env.ANS_CHECK_VERSION_RULES_ROOT)
  : SCRIPT_ROOT;
const CHANGELOG = path.join(ROOT, "CHANGELOG.md");
const CHANGELOG_LABEL = "CHANGELOG.md";
const args = process.argv.slice(2);

function readChangelog() {
  try {
    return { text: fs.readFileSync(CHANGELOG, "utf8") };
  } catch (error) {
    return { error: "cannot read " + CHANGELOG_LABEL + ": " + error.message };
  }
}

// Design: no docs-only exemption — the rule checks repository state, not the diff lane.
function checkBump() {
  const root = readRootVersion(ROOT);
  if (root.error) {
    process.stderr.write("check-version-rules: " + root.error + "\n");
    return 2;
  }

  const changelog = readChangelog();
  if (changelog.error) {
    process.stderr.write("check-version-rules: " + changelog.error + "\n");
    return 2;
  }

  const version = root.version;
  const violations = [];

  // Design: reuse release-tag's strict SemVer judge — one version regex for sync-version and this gate.
  if (!isStrictSemVer(version)) {
    violations.push("root package.json: version " + JSON.stringify(version) + " is not strict SemVer");
  } else {
    // Design: reuse changelog-section's parser — one fail-closed definition of a version section.
    const section = parseChangelogSection(changelog.text, version);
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

function loadTagFacts(sha) {
  const file = process.env.ANS_CHECK_VERSION_RULES_FACTS || "";
  if (file) return readTagFactsFile(path.resolve(file));
  return fetchTagFacts({ repo: process.env.GITHUB_REPOSITORY || "", sha });
}

function checkTag() {
  const refName = process.env.GITHUB_REF_NAME || "";
  if (!refName) {
    process.stderr.write("check-version-rules: CANNOT CHECK: GITHUB_REF_NAME is empty — --tag runs on a tag push\n");
    return 2;
  }
  const sha = process.env.GITHUB_SHA || "";
  if (!sha) {
    process.stderr.write("check-version-rules: CANNOT CHECK: GITHUB_SHA is empty — cannot tell which commit the tag names\n");
    return 2;
  }

  const root = readRootVersion(ROOT);
  if (root.error) {
    process.stderr.write("check-version-rules: " + root.error + "\n");
    return 2;
  }
  const changelog = readChangelog();
  if (changelog.error) {
    process.stderr.write("check-version-rules: " + changelog.error + "\n");
    return 2;
  }

  const loaded = loadTagFacts(sha);
  if (loaded.error) {
    process.stderr.write("check-version-rules: CANNOT CHECK: " + loaded.error + "\n");
    return 2;
  }
  const facts = loaded.facts;

  const version = root.version;
  const violations = [];
  const undecidable = [];
  const collectRuleResult = (rule) => {
    if (!rule) return;
    if (rule.violation) violations.push(rule.violation);
    else if (rule.error) undecidable.push(rule.error);
  };

  // Rule 1: root version strict SemVer.
  if (!isStrictSemVer(version)) {
    violations.push("root package.json: version " + JSON.stringify(version) + " is not strict SemVer");
  } else {
    // Rule 2: strictly greater than the previous v* tag version (current tag excluded).
    collectRuleResult(previousTagVersionRule({ rootVersion: version, refs: facts.tags, currentTag: refName }));
    // Rule 5: CHANGELOG has the current root version section (same rule as bump mode).
    const section = parseChangelogSection(changelog.text, version);
    if (section.error) violations.push(CHANGELOG_LABEL + ": " + section.error);
  }
  // Rule 3: tagged commit is an ancestor of main.
  collectRuleResult(tagAncestorRule({ status: facts.compare?.status, currentTag: refName }));
  // Rule 4: annotated tag.
  collectRuleResult(tagTypeRule({ refs: facts.tags, currentTag: refName }));

  // Design: a definite violation outranks an undecidable rule — exit 1 tells the maintainer what to fix even if another fact could not be read.
  if (violations.length > 0) {
    for (const message of violations) process.stdout.write("[FAIL] " + message + "\n");
    for (const message of undecidable) process.stderr.write("check-version-rules: CANNOT CHECK: " + message + "\n");
    process.stdout.write(
      violations.length + " tag version rule violation" + (violations.length === 1 ? "" : "s") + "\n",
    );
    return 1;
  }
  if (undecidable.length > 0) {
    for (const message of undecidable) process.stderr.write("check-version-rules: CANNOT CHECK: " + message + "\n");
    return 2;
  }

  process.stdout.write(
    "tag " + refName + " passes the five tag version rules (root version " + version +
    ", " + CHANGELOG_LABEL + " section present)\n",
  );
  return 0;
}

try {
  if (args.length === 0) {
    process.exitCode = checkBump();
  } else if (args.length === 1 && args[0] === "--tag") {
    process.exitCode = checkTag();
  } else {
    process.stderr.write("check-version-rules: usage: node scripts/check-version-rules.mjs [--tag]\n");
    process.exitCode = 2;
  }
} catch (error) {
  process.stderr.write("check-version-rules: cannot check the checkout: " + error.message + "\n");
  process.exitCode = 2;
}
