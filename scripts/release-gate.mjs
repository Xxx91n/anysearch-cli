#!/usr/bin/env node
// scripts/release-gate.mjs
// the release-grade eval gate.
//
// Regular CI runs the merge gate (scripts/ship-gate.mjs) in observational mode and never spends a
// preregistered OF look. This script is the ONLY place a look is spent, and it is invoked by
// .github/workflows/release.yml:
//
// --pre-tag assert the tag names the root package.json version, then run the decision-grade
// eval (spends exactly one OF look and appends one row to eval-looks.json) and fail unless the
// verdict is green. The release workflow runs this on the tag push, after restoring the live
// ledger from the release-ledger branch.
// --post-tag assert the tag names the root package.json version, then that the verdict this
// run just wrote is present and unexpired; never runs the eval, never spends a look.
//
// Exit codes: 0 green · 1 a release assertion failed · 2 could not check (no
// GITHUB_REF_TYPE, an unreadable root manifest) or bad usage.
//
// Node stdlib only.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { readRootVersion, tagVersionProblem } from "./release-tag.mjs";

// One argv read for the whole file: the test-only redirect guard below and the
// dispatch at the end both ask the same question of the same list.
const args = process.argv.slice(2);

// ANS_RELEASE_GATE_ROOT (tests only) retargets the checkout behind ROOT.
const ROOT = process.env.ANS_RELEASE_GATE_ROOT
  ? path.resolve(process.env.ANS_RELEASE_GATE_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LEDGER = path.join(ROOT, "eval-looks.json");
const LEDGER_LABEL = path.relative(ROOT, LEDGER);
const BASELINE = path.join(ROOT, "packages", "store", "eval-baseline.json");
// A tag verdict is a snapshot of the frozen golden set; it stays valid for this many days.
const VERDICT_TTL_DAYS = 30;
// exit 0 is pass or warn; any other verdict beside exit 0 is a ledger state the
// eval cannot produce, and it must not ship.
const SHIPPABLE_VERDICTS = new Set(["pass", "warn"]);

function fail(msg) { process.stderr.write("release-gate: FAIL: " + msg + "\n"); process.exit(1); }
// Could not look, which is not the same answer as a red check.
function cannotCheck(msg) { process.stderr.write("release-gate: CANNOT CHECK: " + msg + "\n"); process.exit(2); }
function ok(msg) { process.stdout.write("release-gate: " + msg + "\n"); }
function readJson(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }

// The redirect is tests-only (see ROOT above). It is refused under GitHub Actions and for
// --pre-tag: both would read another checkout's numbers, and --pre-tag would spend the OF
// look there too.
if (process.env.ANS_RELEASE_GATE_ROOT && (process.env.GITHUB_ACTIONS || args.includes("--pre-tag"))) {
  cannotCheck("ANS_RELEASE_GATE_ROOT is a test-only redirect — unset it for a real release");
}

// The whole row as one JSON line, plus the file it belongs to. Both the success
// and the failure path print it: when the release-ledger push cannot land, the
// row is still in this log, and a person can push it to that branch before a
// rerun — otherwise the rerun would spend the look twice.
function logRow(row, stream = process.stdout) {
  if (!row) return;
  stream.write("release-gate: ledger row in " + LEDGER_LABEL + ": " + JSON.stringify(row) + "\n");
}

// Said wherever a failure shows a row from the file instead of one this run
// verified. It never claims the row belongs to an earlier peek: a write whose
// log line could not be parsed leaves this run's own row in the file.
const STALE_ROW_NOTE = "the last row for this key in " + LEDGER_LABEL + " may not be this run's — do not treat it as this run's verdict";

// Print the row a failing check found, then fail. `written` is the row this run
// actually appended, read from the child's own log line; `fallback` is whatever
// row already sat in the file for this key.
function failWithRow(msg, written, fallback) {
  if (written) {
    logRow(written, process.stderr);
  } else if (fallback) {
    process.stderr.write("release-gate: no verifiable row from this run; " + STALE_ROW_NOTE + "\n");
    logRow(fallback, process.stderr);
  }
  fail(msg);
}

// The child prints its appended row as one fixed-prefix line. Taking the last
// match keeps the newest if it ever prints more than one. A malformed line is
// treated as "no row written", never as a row.
const WRITTEN_ROW_PREFIX = "[eval] ledger row ";
function writtenRow(stdout) {
  let found;
  for (const line of stdout.split("\n")) {
    const at = line.indexOf(WRITTEN_ROW_PREFIX);
    if (at < 0) continue;
    try {
      found = JSON.parse(line.slice(at + WRITTEN_ROW_PREFIX.length));
    } catch {
      // not ours; keep looking
    }
  }
  return found;
}

// The row line is printed once, by logRow below; drop the child's copy so the
// log does not show the same row twice.
function withoutRowLine(text) {
  return text.split("\n").filter((line) => !line.includes(WRITTEN_ROW_PREFIX)).join("\n");
}

function fingerprintPair() {
  const b = readJson(BASELINE);
  return b.fingerprint + ":" + b.holdoutFingerprint;
}

// A row without a commit predates the trace field; it cannot be this tag's row.
// An empty commit is refused too: "any commit" is exactly the cross-use this
// filter exists to stop.
function latestRow(key, commit) {
  if (!commit || !fs.existsSync(LEDGER)) return undefined;
  const j = readJson(LEDGER);
  const rows = Array.isArray(j.looks) ? j.looks : [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.key !== key) continue;
    if (row.commit !== commit) continue;
    return row;
  }
  return undefined;
}

function rowAgeDays(row) {
  return (Date.now() - Date.parse(row.at)) / 86400000;
}

function isFresh(row) {
  const ageDays = rowAgeDays(row);
  return Number.isFinite(ageDays) && ageDays <= VERDICT_TTL_DAYS;
}

function shippable(row) {
  return row.exitCode === 0 && row.integrity === "pass" && SHIPPABLE_VERDICTS.has(row.verdict);
}

// Design: a tag run must know which commit it names; an empty GITHUB_SHA is
// cannot-check, never an any-commit match.
function requireCommit() {
  const commit = process.env.GITHUB_SHA || "";
  if (!commit) cannotCheck("GITHUB_SHA is empty — cannot tell which commit this tag names (run it under GitHub Actions)");
  return commit;
}

// Design: --pre-tag spends a look, so it must run on the tag push; a branch run
// cannot publish and must not spend one.
function requireTagPush() {
  const refType = process.env.GITHUB_REF_TYPE || "";
  if (!refType) {
    cannotCheck("GITHUB_REF_TYPE is empty — cannot tell whether this run is a tag push (run it under GitHub Actions)");
  }
  if (refType !== "tag") {
    cannotCheck("--pre-tag runs on the tag push; this run is on a " + refType + " ref (" + (process.env.GITHUB_REF_NAME || "<empty>") + ")");
  }
  const commit = requireCommit();
  assertTagNamesRootVersion();
  return commit;
}

// Design: a rerun of the same tag reuses the fresh row recorded for its commit,
// so it does not spend a second look. A red row is reused too: re-running the
// eval on the same code would only spend another look on the same answer.
function reusableRow(key, commit) {
  const row = latestRow(key, commit);
  if (!row || !isFresh(row)) return undefined;
  return row;
}

function preTag() {
  // The tag is checked before the eval so a divergent tag never spends a look.
  const commit = requireTagPush();
  const key = fingerprintPair();
  const reused = reusableRow(key, commit);
  if (reused) {
    if (!shippable(reused)) {
      failWithRow("tag verdict cannot ship: verdict=" + reused.verdict + " exit=" + reused.exitCode, reused);
    }
    ok("reusing the verdict this tag already recorded: look " + reused.look + " at " + reused.at + " (no look spent)");
    logRow(reused);
    return;
  }
  ok("tag release decision-grade peek (the only place an OF look is spent)");
  // resolved as an explicit, rationale-backed waiver - NOT a code change:
  // this release peek INTENTIONALLY runs the FULL golden set (no --offline). The offline boundary
  // governs the merge/default suites; narrowing the release
  // decision to the offline slice would be exactly the coverage downgrade this waiver's
  // rationale forbids. release.yml runs on a network-enabled runner, so the vector arm
  // resolves here; its offline-scoped coverage is exercised by the ci.yml `test-online` job.
  const res = spawnSync(
    process.execPath,
    ["--import", "tsx", path.join("src", "eval", "cli.ts"), "--out", path.join(ROOT, ".ship-gate"), "--decision"],
    {
      cwd: path.join(ROOT, "packages", "store"),
      // Piped so the appended-row line can be picked out; the rest of the
      // child's output is forwarded below once it exits.
      stdio: ["ignore", "pipe", "pipe"],
      // The peek prints hundreds of lines; the default 1 MB cap would kill it
      // with a truncated buffer and look like a failed child.
      maxBuffer: 16 * 1024 * 1024,
      // this is the release peek, so it is the ONE run allowed to append a look row.
      env: { ...process.env, ANS_EVAL_NO_LOOK: "0", ANS_EVAL_LOOKS_WRITE: "1" },
    }
  );
  const out = res.stdout ? res.stdout.toString("utf8") : "";
  const errText = res.stderr ? res.stderr.toString("utf8") : "";
  // Read the row before any early failure: a peek that appended and verified its
  // row can still be killed right after, and this log line is then the only
  // place that row exists (the ledger commit never happens).
  const written = writtenRow(out);
  if (out) process.stdout.write(withoutRowLine(out));
  if (errText) process.stderr.write(errText);
  // A child that never ran (no tsx, a signal, a full buffer) has a null status,
  // which would otherwise read as exit -1 and get reported as a red verdict.
  if (res.error) failWithRow("could not run the decision-grade eval: " + res.error.message, written);
  if (res.status === null && res.signal) failWithRow("the decision-grade eval was killed by " + res.signal, written);
  const code = res.status ?? -1;
  // Every check reads the row this run wrote. The file's newest row may be an
  // earlier peek's, and passing or failing on it would grade someone else's run.
  const stale = written ? undefined : latestRow(key, commit);
  if (code !== 0) {
    failWithRow("decision-grade eval exited " + code + " — publishing is not allowed" + (written ? " (ledger row verdict=" + written.verdict + " exit=" + written.exitCode + ")" : ""), written, stale);
  }
  // No row line was readable from the child, so the row shown (if any) comes from
  // the file. failWithRow prints it, together with the note not to copy it.
  if (!written) failWithRow("decision-grade eval exited 0 but no ledger row line was readable for " + key, written, stale);
  // exit 0 covers pass AND warn (unproven-positive is never red and ships with a
  // recorded observation); exit 1 is publish-red, 2 unverifiable, 12 mismatch,
  // and none of those may ship.
  if (!shippable(written)) {
    if (written.exitCode !== 0) {
      failWithRow("tag verdict cannot ship: verdict=" + written.verdict + " exit=" + written.exitCode, written, stale);
    }
    if (written.integrity !== "pass") {
      failWithRow("tag integrity verdict is not pass: " + written.integrity, written, stale);
    }
    failWithRow("tag verdict is not shippable: " + written.verdict, written, stale);
  }
  ok("tag verdict " + String(written.verdict).toUpperCase() + " (exit 0, integrity pass, look " + written.look + " at " + written.at + "); the workflow persists eval-looks.json and then publishes");
  logRow(written);
}

// An empty GITHUB_REF_TYPE is "could not check", never a pass: nothing else says whether
// this run is a tag push, and release-tag.mjs only compares names.
function assertTagNamesRootVersion() {
  const refType = process.env.GITHUB_REF_TYPE || "";
  const refName = process.env.GITHUB_REF_NAME || "";
  if (!refType) {
    cannotCheck("GITHUB_REF_TYPE is empty — cannot tell whether this run is a tag push (run it under GitHub Actions)");
  }
  if (refType !== "tag") {
    ok(
      "tag/version identity not checked: this run is on a " + refType + " ref (" + (refName || "<empty>") +
      "), not a tag push — a tag push is the release workflow's only automated path to publish, and that is where this is enforced"
    );
    return;
  }
  const root = readRootVersion(ROOT);
  if (root.error) cannotCheck(root.error);
  const problem = tagVersionProblem({ refName, rootVersion: root.version });
  if (problem) fail(problem);
  ok("tag " + refName + " names root package.json version " + root.version);
}

function postTag() {
  assertTagNamesRootVersion();
  const commit = requireCommit();
  const key = fingerprintPair();
  const row = latestRow(key, commit);
  if (!row) fail("no decision-grade verdict for " + key + " — the tag run must record one before this check");
  if (!shippable(row)) fail("tag verdict is not shippable: " + JSON.stringify(row));
  const ageDays = rowAgeDays(row);
  if (!isFresh(row)) fail("tag verdict expired: " + row.at + " (" + ageDays.toFixed(1) + "d > TTL " + VERDICT_TTL_DAYS + "d) — re-run the tag");
  ok("tag verdict unexpired: look " + row.look + " at " + row.at + " (" + ageDays.toFixed(1) + "d <= TTL " + VERDICT_TTL_DAYS + "d), no look spent");
}

if (args.includes("--pre-tag")) preTag();
else if (args.includes("--post-tag")) postTag();
else { process.stderr.write("release-gate: usage: node scripts/release-gate.mjs --pre-tag | --post-tag\n"); process.exit(2); }
