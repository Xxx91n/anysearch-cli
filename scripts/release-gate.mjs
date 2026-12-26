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
// ledger from the release-ledger branch. A fresh, shippable row for the same commit is reused
// (no second look); a non-shippable row is recorded but not reused, so a deliberate rerun spends
// a look — a commit gets at most two non-shippable looks, then a new commit is required.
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
import { isStrictSemVer, readRootVersion, tagVersionProblem } from "./release-tag.mjs";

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
// A commit gets one deliberate retry after a non-shippable look: two such rows
// for the same key+commit are enough; a third rerun would spend another look on
// the same code. The row can be non-shippable for a code, environment, or
// baseline reason; the failure names the last one.
const MAX_UNSHIPPABLE_LOOKS = 2;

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
function rowsFor(key, commit) {
  if (!commit || !fs.existsSync(LEDGER)) return [];
  const j = readJson(LEDGER);
  const rows = Array.isArray(j.looks) ? j.looks : [];
  return rows.filter((row) => row.key === key && row.commit === commit);
}

function latestRow(key, commit) {
  const rows = rowsFor(key, commit);
  return rows.length ? rows[rows.length - 1] : undefined;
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

// Design: --pre-tag/--post-tag run on the tag push; a branch run cannot publish
// and must not read a verdict. The tag must name the root version, and the run
// must know its commit.
function requireTagContext() {
  const refType = process.env.GITHUB_REF_TYPE || "";
  if (!refType) {
    cannotCheck("GITHUB_REF_TYPE is empty — cannot tell whether this run is a tag push (run it under GitHub Actions)");
  }
  if (refType !== "tag") {
    cannotCheck("release-gate --pre-tag/--post-tag run on the tag push; this run is on a " + refType + " ref (" + (process.env.GITHUB_REF_NAME || "<empty>") + ")");
  }
  const commit = requireCommit();
  assertTagNamesRootVersion();
  return commit;
}

// Design: a rerun of the same tag reuses a fresh, shippable row for its commit,
// so it does not spend a second look. A non-shippable row is recorded (it is a
// spent look) but not reused: a deliberate rerun can spend one more look.
function reusableRow(key, commit) {
  const row = latestRow(key, commit);
  if (!row || !isFresh(row) || !shippable(row)) return undefined;
  return row;
}

function preTag() {
  // The tag is checked before the eval so a divergent tag never spends a look.
  const commit = requireTagContext();
  const key = fingerprintPair();
  const reused = reusableRow(key, commit);
  if (reused) {
    ok("reusing the verdict this tag already recorded: look " + reused.look + " at " + reused.at + " (no look spent)");
    logRow(reused);
    return;
  }
  const unshippableRows = rowsFor(key, commit).filter((row) => !shippable(row));
  if (unshippableRows.length >= MAX_UNSHIPPABLE_LOOKS) {
    const last = unshippableRows[unshippableRows.length - 1];
    // Point at the right fix from the exit code the eval actually recorded. Guessing from the
    // verdict alone sends a missing baseline (verdict "fail", exit 12) to "fix the code".
    // exit 2 and the final fallback are not states today's eval writes: a row carries the gate's
    // exit code, never the process exit code, and today's return points are only 0, 1, and 12
    // (the GateResult type still allows 2). They stay for hand-edited rows and older ledgers,
    // where exit 2 or a missing verdict is still possible.
    let remedy;
    if (last.integrity === "failed") {
      remedy = "fix the environment/ledger integrity";
    } else if (last.exitCode === 12) {
      remedy = "rebuild the baseline or fingerprints (pnpm -C packages/store eval --calibrate)";
    } else if (last.exitCode === 2) {
      remedy = "fix the environment";
    } else if (last.exitCode === 1) {
      remedy = "fix the code";
    } else {
      remedy = "inspect the last row before spending another look";
    }
    failWithRow("two non-shippable looks are already recorded for this commit (last: verdict=" + last.verdict + " exit=" + last.exitCode + " integrity=" + last.integrity + "); " + remedy + ", then tag a new commit — no more looks for this commit", undefined, last);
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
    failWithRow("tag verdict is not shippable: verdict=" + written.verdict + " exit=" + written.exitCode + " integrity=" + written.integrity, written, stale);
  }
  ok("tag verdict " + String(written.verdict).toUpperCase() + " (exit 0, integrity pass, look " + written.look + " at " + written.at + "); the workflow persists eval-looks.json and then publishes");
  logRow(written);
}

function assertTagNamesRootVersion() {
  const refName = process.env.GITHUB_REF_NAME || "";
  const root = readRootVersion(ROOT);
  if (root.error) cannotCheck(root.error);
  // Design: share release-tag's strict SemVer judge with check-version-rules --tag — a padded or malformed root version must fail here before an eval look is spent.
  if (!isStrictSemVer(root.version)) {
    fail("root package.json version " + JSON.stringify(root.version) + " is not strict SemVer — fix the root version before tagging");
  }
  const problem = tagVersionProblem({ refName, rootVersion: root.version });
  if (problem) fail(problem);
  ok("tag " + refName + " names root package.json version " + root.version);
}

function postTag() {
  const commit = requireTagContext();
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
