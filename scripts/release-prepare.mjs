#!/usr/bin/env node
// Prepare a release without committing, tagging, or touching GitHub Releases.
//
// Usage:
//   pnpm release:prepare <version>      # sync all version targets, verify lockstep, check CHANGELOG
//   pnpm release:prepare                # read the root version and only check
//   pnpm release:prepare --check        # same read-only checks as omitting the version
//
// Exit codes: 0 ready (in write mode: written and ready) · 1 rule violation
// (lockstep drift or a missing/invalid CHANGELOG version section) · 2 could not
// run (bad input, unreadable file, or a child script that could not run).
//
// `ANS_RELEASE_PREPARE_ROOT` retargets the checks at another checkout; only
// the tests use it.
//
// Design: this script only prepares — it never commits, tags, writes Release
// Notes, or creates a Release; those stay maintainer-authorized actions.
// Design: reuse the gate modules for version validation and the CHANGELOG
// section lookup — prepare cannot pass a version or a section that the gates reject.
// Design: CHANGELOG.md is hand-written Chinese text — a missing section prints
// a fill-in template and exits 1 instead of editing the file.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseChangelogSection } from "./changelog-section.mjs";
import { isStrictSemVer, readRootVersion } from "./release-tag.mjs";
import { relative, versionTargets } from "./version-targets.mjs";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = process.env.ANS_RELEASE_PREPARE_ROOT
  ? path.resolve(process.env.ANS_RELEASE_PREPARE_ROOT)
  : SCRIPT_ROOT;
const CHANGELOG = path.join(ROOT, "CHANGELOG.md");
const SYNC_VERSION = path.join(SCRIPT_ROOT, "scripts", "sync-version.mjs");

function usage() {
  return [
    "usage: pnpm release:prepare [version]",
    "       pnpm release:prepare --check",
    "       pnpm release:prepare --help",
  ].join("\n");
}

function parseArgs(argv) {
  const args = { check: false, version: undefined, help: false };
  for (const arg of argv) {
    if (arg === "--check") {
      args.check = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      args.help = true;
      continue;
    }
    if (arg.startsWith("-")) return { error: "unknown option " + arg };
    if (args.version !== undefined) return { error: "unexpected argument " + arg };
    if (arg === "") return { error: "missing version" };
    args.version = arg;
  }
  if (args.check && args.version !== undefined) {
    return { error: "--check takes no version" };
  }
  return args;
}

/** Run the shared sync-version CLI against this checkout; write mode passes the target version. */
function runSyncVersion(argv) {
  const result = spawnSync(process.execPath, [SYNC_VERSION, ...argv], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, ANS_SYNC_VERSION_ROOT: ROOT },
  });
  if (result.error) {
    process.stderr.write("release:prepare: cannot run sync-version: " + result.error.message + "\n");
    return 2;
  }
  return result.status ?? 2;
}

/** Report a non-strict SemVer value on stderr; true means the caller must stop. */
function rejectBadVersion(version) {
  if (isStrictSemVer(version)) return false;
  process.stderr.write("release:prepare: " + JSON.stringify(version) + " is not a version\n");
  return true;
}

/** Read the root version, reporting the read error on stderr so the caller only returns 2. */
function readRootOrReport() {
  const root = readRootVersion(ROOT);
  if (root.error) process.stderr.write("release:prepare: " + root.error + "\n");
  return root;
}

/** Read CHANGELOG.md and parse one version section with the shared parser. */
function readSection(version) {
  let text;
  try {
    text = fs.readFileSync(CHANGELOG, "utf8");
  } catch (error) {
    return { unreadable: true, error: "cannot read CHANGELOG.md: " + error.message };
  }
  return parseChangelogSection(text, version);
}

/** A copy-ready template; printed only, never written into CHANGELOG.md. */
function changelogTemplate(version) {
  return [
    "## " + version + " — YYYY-MM-DD（<中文主题>）",
    "",
    "一句话说清：**<这一版改了什么>**",
    "",
    "### Changed",
    "",
    "- <...>",
    "",
    "### Fixed",
    "",
    "- <...>",
  ].join("\n");
}

function reportSectionProblem(version, error) {
  process.stderr.write("release:prepare: CHANGELOG.md: " + error + "\n");
  process.stdout.write(
    "CHANGELOG.md needs a valid section for version " + version +
    ". Add or fix it by hand; the script does not edit the file.\n" +
    "Template:\n\n" + changelogTemplate(version) + "\n",
  );
}

/** Shared section check for both modes: 0 valid, 1 invalid/missing content, 2 unreadable. */
function checkSection(version) {
  const section = readSection(version);
  if (section.unreadable) {
    process.stderr.write("release:prepare: " + section.error + "\n");
    return 2;
  }
  if (section.error) {
    reportSectionProblem(version, section.error);
    return 1;
  }
  return 0;
}

/** Stage list: every version target plus CHANGELOG.md, the exact files the bump changed. */
function stageCommand() {
  const files = versionTargets(ROOT).map((target) => relative(ROOT, target.file));
  files.push("CHANGELOG.md");
  return "git add " + files.join(" ");
}

function printNextSteps(fromVersion, version) {
  process.stdout.write(
    [
      "",
      "Next steps:",
      "",
      "1. Stage the version files and CHANGELOG.md:",
      "   " + stageCommand(),
      "2. Commit the bump:",
      '   git commit -m "chore(release): ' + fromVersion + " → " + version + '"',
      "3. Push the branch and wait for check-build and ship-gate to pass, then merge:",
      "   git push origin HEAD",
      "4. After the merge, tag the merged commit (a maintainer-authorized manual step):",
      "   git tag -a v" + version + " && git push origin v" + version,
      "",
    ].join("\n"),
  );
}

function run(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(usage() + "\n");
    return 0;
  }
  if (args.error) {
    process.stderr.write("release:prepare: " + args.error + "\n" + usage() + "\n");
    return 2;
  }

  const writeMode = !args.check && args.version !== undefined;

  if (writeMode) {
    // Design: reject a bad target before sync-version touches disk — using the
    // gate's strict SemVer judge means prepare cannot approve a version that CI
    // would later reject.
    if (rejectBadVersion(args.version)) return 2;
    const rootInfo = readRootOrReport();
    if (rootInfo.error) return 2;
    const status = runSyncVersion([args.version]);
    if (status !== 0) return status;

    const sectionStatus = checkSection(args.version);
    if (sectionStatus !== 0) return sectionStatus;
    printNextSteps(rootInfo.version, args.version);
    return 0;
  }

  const rootInfo = readRootOrReport();
  if (rootInfo.error) return 2;
  const version = rootInfo.version;
  // Design: reject a bad root version before spawning sync-version — the same
  // strict SemVer judge the gates use catches it before any child runs.
  if (rejectBadVersion(version)) return 2;

  // Design: check mode delegates to sync-version --check — read-only and write
  // mode share the same lockstep path, and no file is written.
  const status = runSyncVersion(["--check"]);
  if (status !== 0) return status;

  const sectionStatus = checkSection(version);
  if (sectionStatus !== 0) return sectionStatus;
  process.stdout.write(
    "release:prepare: version " + version +
    " is ready — lockstep is clean and CHANGELOG.md has its section\n",
  );
  return 0;
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  process.stderr.write("release:prepare: cannot prepare the checkout: " + error.message + "\n");
  process.exitCode = 2;
}
