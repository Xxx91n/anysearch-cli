#!/usr/bin/env node
// One file decides which hosts the URL gate judges.
//
// The gate had three copies of the same rule and they drifted: the hook compared
// policy entries with a literal `host === entry || host.endsWith("." + entry)`,
// the in-process gate read only `http(s)://` URLs, and each matched entries its
// own way. This check is the tripwire that keeps a fourth copy from appearing.
//
// Design: scan three gate directories instead of asserting "this pattern appears
// exactly once in the repo" — the online eval harnesses and the Tavily probe
// compare hosts for their own reasons, and a plain-JS probe cannot import the
// TypeScript module anyway. The trade is that a gate grown outside these
// directories is not seen; the alternative was a check with five standing
// exceptions, which stops being read.
//
// Usage:
//   node scripts/check-url-policy.mjs                    # this checkout
//   node scripts/check-url-policy.mjs <file> [<file>...] # only these gate files; others are skipped
//
// Exit codes: 0 clean · 1 a gate file carries its own copy · 2 the check could
// not run (no Git, an unreadable file, a path argument that does not exist).
//
// It is a tripwire, not a proof: a copy written in a shape these two patterns do
// not match still passes. What it does catch is the shape people actually copy.
import { spawnSync } from "node:child_process";
import { gitEnv } from "./preflight-git.mjs";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Which checkout to scan. Tests point this at a throwaway repo. */
const ROOT = process.env.ANS_CHECK_URL_POLICY_ROOT ? path.resolve(process.env.ANS_CHECK_URL_POLICY_ROOT) : SCRIPT_ROOT;
/** The one module allowed to hold either rule. */
const OWNER = "packages/retriever/src/url-decision.ts";
/** Directories that hold gates. Every file in them is scanned; a gate grown elsewhere is not seen. */
const SCANNED_DIRS = ["apps/plugin/src/hooks", "packages/kernel/src", "packages/retriever/src"];
const SCANNED_EXTENSIONS = new Set([".ts", ".mts"]);

// Rule 1: comparing a policy entry against a host by suffix. `.` + entry is the
// shape; writing it anywhere else means a second matcher exists.
const SUFFIX_COMPARISON = /endsWith\(\s*["'`]\.\s*["'`]\s*\+/;
// Rule 2: a regex literal that finds `http(s)://` in text — the scan that starts
// a candidate off its scheme. Built-from-strings patterns (fetch-admission's
// handle ticket parser uses one) do not match this and are a different concern:
// they read what the user typed, they do not decide whether a host is allowed.
const SCHEME_SCAN = /\/[^/\n]*https\?:\\\/\\\/\[\^/;

function gitListed() {
  // Design: `gitEnv()` clears GIT_DIR and friends — a hook exports them, and git
  // would then list another repository no matter what `cwd` says, so the check
  // would pass while looking at someone else's tree.
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
    env: gitEnv(),
  });
  if (listed.error) throw new Error("cannot run git ls-files: " + listed.error.message);
  if (listed.status !== 0) {
    throw new Error("git ls-files failed in " + ROOT + " (exit " + listed.status + ")");
  }
  return String(listed.stdout).split("\0").filter(Boolean);
}

/** A file the discovery path would scan: inside a gate directory, TypeScript, not the owner. */
function isGateFile(file) {
  return SCANNED_DIRS.some((dir) => file.startsWith(dir + "/"))
    && SCANNED_EXTENSIONS.has(path.posix.extname(file))
    && file !== OWNER;
}

/** Every gate file Git can see, minus the one allowed to own the rules. */
function gateFiles() {
  return gitListed()
    .map((file) => file.split(path.sep).join("/"))
    .filter(isGateFile)
    .sort();
}

/** Paths from the command line, as repo-relative names; the caller filters them like discovery. */
function argumentFiles(args) {
  return args.map((arg) => {
    // ROOT, not the process cwd: tests point ROOT at a throwaway checkout while
    // running from somewhere else, and a relative argument names a file in that checkout.
    const absolute = path.resolve(ROOT, arg);
    if (!fs.existsSync(absolute)) throw new Error("no such file: " + absolute);
    return path.relative(ROOT, absolute).split(path.sep).join("/");
  });
}

/**
 * The rule a line breaks, or null. Comments are scanned too: a commented-out copy
 * is the copy someone pastes back in, and there is no comment syntax this check
 * would have to know to see it.
 */
function brokenRule(line) {
  if (SUFFIX_COMPARISON.test(line)) return "entry-to-host suffix comparison";
  if (SCHEME_SCAN.test(line)) return "http(s) scan over free text";
  return null;
}

function run() {
  const args = process.argv.slice(2);
  let named = null;
  let files;
  try {
    named = args.length > 0 ? argumentFiles(args) : null;
    // A named file outside the gate directories is skipped exactly as discovery
    // would skip it; judging it here made the same file red or green depending on
    // how it was invoked.
    files = named ? named.filter(isGateFile) : gateFiles();
  } catch (error) {
    process.stderr.write("check-url-policy: " + error.message + "\n");
    return 2;
  }
  // The owner file is the one place both rules are allowed, so asking about it by
  // name is a question with a known answer, not an empty run.
  if (named) {
    if (files.length === 0 && named.every((file) => file === OWNER)) {
      process.stdout.write(OWNER + " owns both rules — nothing else to check\n");
      return 0;
    }
    if (files.length === 0) {
      process.stdout.write("check-url-policy: no gate files among the named paths — nothing to check\n");
      return 0;
    }
  }
  if (files.length === 0) {
    process.stderr.write("check-url-policy: no gate files found — refusing to pass with nothing checked\n");
    return 2;
  }
  let violations = 0;
  let unreadable = 0;
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(ROOT, file), "utf8");
    } catch (error) {
      unreadable += 1;
      process.stdout.write("[ERROR] " + file + ": " + error.message + "\n");
      continue;
    }
    text.split("\n").forEach((line, index) => {
      const rule = brokenRule(line);
      if (!rule) return;
      violations += 1;
      process.stdout.write("[FAIL] " + file + ":" + (index + 1) + ": " + rule + " belongs in " + OWNER + "\n");
    });
  }
  process.stdout.write(
    (files.length - unreadable) + " gate files checked, " + violations + " violation" +
    (violations === 1 ? "" : "s") + (unreadable > 0 ? ", " + unreadable + " unreadable" : "") + "\n",
  );
  if (unreadable > 0) return 2;
  return violations === 0 ? 0 : 1;
}

process.exitCode = run();
