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
//   node scripts/check-version-rules.mjs [--root <dir>]
//   node scripts/check-version-rules.mjs --tag [--root <dir>] [--facts <file>]
//
// `--root` retargets the scan at another checkout and `--facts` supplies the gh
// facts JSON in tag mode; both exist only for tests. CI runs pass no flags, so
// the production gate always reads the checkout it sits in and asks `gh api`
// for live facts.
//
// Exit codes: 0 pass · 1 rule violation · 2 could not read or determine.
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
  tagNameOf,
  tagTypeRule,
} from "./release-tag.mjs";
import { fetchTagFacts, readTagFactsFile } from "./tag-gate-facts.mjs";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHANGELOG_LABEL = "CHANGELOG.md";
const USAGE =
  "usage: node scripts/check-version-rules.mjs [--tag] [--root <dir>] [--facts <file>]";

function parseArgs(argv) {
  let tag = false;
  let root;
  let facts;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--tag") {
      tag = true;
    } else if (arg === "--root" || arg === "--facts") {
      const value = argv[i + 1];
      // Design: a value starting with -- is a flag, not a path — rejecting it stops `--root --tag` from silently switching tag mode back to bump mode.
      if (value === undefined || value.startsWith("--")) {
        return { error: "--" + arg.slice(2) + " needs a value" };
      }
      if (arg === "--root") root = value;
      else facts = value;
      i += 1;
    } else {
      return { error: "unknown argument " + JSON.stringify(arg) };
    }
  }
  if (facts !== undefined && !tag) return { error: "--facts is only valid with --tag" };
  return { tag, root, facts };
}

const options = parseArgs(process.argv.slice(2));
const ROOT = options.root ? path.resolve(options.root) : SCRIPT_ROOT;
const CHANGELOG = path.join(ROOT, CHANGELOG_LABEL);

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
  if (options.facts) return readTagFactsFile(path.resolve(options.facts));
  return fetchTagFacts({ repo: process.env.GITHUB_REPOSITORY || "", sha });
}

function checkTag() {
  // Design: normalize GITHUB_REF_NAME once to the bare tag name — rules compare it against matching-refs names, so a full refs/tags/ input must not stop the current tag from being excluded.
  const refName = tagNameOf(process.env.GITHUB_REF_NAME || "");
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
    // Design: rules 2 and 5 need a parseable version — one strict SemVer violation is already the actionable root cause, matching bump mode's short-circuit.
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

  for (const message of undecidable) {
    process.stderr.write("check-version-rules: CANNOT CHECK: " + message + "\n");
  }

  // Design: a definite violation outranks an undecidable rule — exit 1 names what to fix, while undecidable rules are listed on stderr and counted in the summary (rules skipped because the root version itself is invalid are covered by the rule 1 failure).
  if (violations.length > 0) {
    for (const message of violations) process.stdout.write("[FAIL] " + message + "\n");
    process.stdout.write(
      violations.length + " tag version rule violation" + (violations.length === 1 ? "" : "s") +
      (undecidable.length > 0
        ? " and " + undecidable.length + " rule" + (undecidable.length === 1 ? "" : "s") + " could not be checked"
        : "") + "\n",
    );
    return 1;
  }
  if (undecidable.length > 0) return 2;

  process.stdout.write(
    "tag " + refName + " passes the tag version rules (root version " + version +
    ", " + CHANGELOG_LABEL + " section present)\n",
  );
  return 0;
}

try {
  if (options.error) {
    process.stderr.write("check-version-rules: " + options.error + "\n" + USAGE + "\n");
    process.exitCode = 2;
  } else if (options.tag) {
    process.exitCode = checkTag();
  } else {
    process.exitCode = checkBump();
  }
} catch (error) {
  process.stderr.write("check-version-rules: cannot check the checkout: " + error.message + "\n");
  process.exitCode = 2;
}
