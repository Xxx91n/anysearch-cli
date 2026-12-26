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
// Design: never commit, tag, or create a Release — those stay maintainer-authorized actions.
// Design: reuse the gate modules (release-tag, changelog-section) and print a
// CHANGELOG template instead of editing Chinese text — prepare cannot approve
// what the gates reject.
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
  // pnpm forwards standalone "--" separators as literal leading arguments.
  let start = 0;
  while (argv[start] === "--") start += 1;
  for (const arg of argv.slice(start)) {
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
    if (arg === "") return { error: "empty version argument" };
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

/** Shell-quote one path so the printed git command survives spaces and quotes. */
function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** Stage list: every version target plus CHANGELOG.md, the exact files the bump changed. */
function stageCommand(versionPaths) {
  return "git add " + [...versionPaths, "CHANGELOG.md"].map(shellQuote).join(" ");
}

// Mirrors docs/publishing.md (Sequence) plus the rebase and gate steps from
// AGENTS.md (Merge discipline); keep both in sync when the release flow changes.
function printNextSteps(fromVersion, version, versionPaths) {
  process.stdout.write(
    [
      "",
      "Next steps:",
      "",
      "1. Stage the version files and CHANGELOG.md:",
      "   " + stageCommand(versionPaths),
      "2. Commit the bump:",
      '   git commit -m "chore(release): ' + fromVersion + " → " + version + '"',
      "3. Rebase onto origin/main, run pnpm gate, push the branch, and wait for check-build and ship-gate to pass, then merge:",
      "   git fetch origin && git rebase origin/main",
      "   pnpm gate",
      "   git push origin HEAD",
      "4. After the merge, tag the merged commit (a maintainer-authorized manual step):",
      "   git tag -a v" + version + " && git push origin v" + version,
      "",
    ].join("\n"),
  );
}

function run(argv) {
  // Design: the ROOT redirect is tests-only — refuse it under GitHub Actions so a
  // stale env var in CI cannot rewrite another checkout.
  if (process.env.ANS_RELEASE_PREPARE_ROOT && process.env.GITHUB_ACTIONS) {
    process.stderr.write(
      "release:prepare: ANS_RELEASE_PREPARE_ROOT is a test-only redirect — unset it, " +
      "check git status, then rerun pnpm release:prepare <version>\n",
    );
    return 2;
  }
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
  const rootInfo = readRootOrReport();
  if (rootInfo.error) return 2;
  const version = writeMode ? args.version : rootInfo.version;
  // Design: reject a bad version before sync-version touches disk — using the
  // gate's strict SemVer judge means prepare cannot approve a version that CI
  // would later reject.
  if (rejectBadVersion(version)) return 2;

  if (writeMode) {
    const status = runSyncVersion([version]);
    if (status !== 0) return status;

    // List the version targets sync-version writes, for the git add and revert commands.
    const versionPaths = versionTargets(ROOT)
      .map((target) => relative(ROOT, target.file))
      .sort();
    const sectionStatus = checkSection(version);
    if (sectionStatus !== 0) {
      process.stderr.write(
        "release:prepare: version files were already updated to " + version +
        "; CHANGELOG.md was not touched and still needs its section\n" +
        "release:prepare: keep the edits or revert the version files with:\n" +
        "release:prepare:   cd " + shellQuote(ROOT) + " && git checkout -- " +
        versionPaths.map(shellQuote).join(" ") + "\n",
      );
      return sectionStatus;
    }
    printNextSteps(rootInfo.version, version, versionPaths);
    return 0;
  }

  // Design: check mode delegates to sync-version --check — read-only and write
  // mode share the same lockstep path, and no file is written. Both checks run
  // so one invocation reports every failure; 2 (unreadable) outranks 1 (violation).
  const syncStatus = runSyncVersion(["--check"]);
  const sectionStatus = checkSection(version);
  const status = Math.max(syncStatus, sectionStatus);
  if (status !== 0) return status;
  process.stdout.write(
    "release:prepare: version " + version +
    " is ready — lockstep is clean and CHANGELOG.md has its section\n",
  );
  return 0;
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    const self = fs.realpathSync.native(fileURLToPath(import.meta.url));
    const entry = fs.realpathSync.native(path.resolve(process.argv[1]));
    return process.platform === "win32" ? self.toLowerCase() === entry.toLowerCase() : self === entry;
  } catch (error) {
    process.stderr.write("release:prepare: cannot resolve entry paths: " + error.message + "\n");
    return false;
  }
}

if (isEntryPoint()) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (error) {
    process.stderr.write("release:prepare: cannot prepare the checkout: " + error.message + "\n");
    process.exitCode = 2;
  }
}
