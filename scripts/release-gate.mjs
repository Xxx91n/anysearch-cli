#!/usr/bin/env node
// scripts/release-gate.mjs
// the release-grade eval gate.
//
// Regular CI runs the merge gate (scripts/ship-gate.mjs) in observational mode and never spends a
// preregistered OF look. This script is the ONLY place a look is spent, and it is invoked by
// .github/workflows/release.yml:
//
// --pre-tag run the decision-grade eval (spends exactly one OF look and appends one row to the
// git-committed eval-looks.json ledger) and fail unless the verdict is green.
// --post-tag assert the tag names the root package.json version, then that the most recent
// pre-tag verdict for the current fingerprint pair is unexpired; never runs the eval, never
// spends a look (no OF double-spend).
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

// ANS_RELEASE_GATE_ROOT retargets the ledger, baseline and root manifest at another
// checkout; only the tests use it.
const ROOT = process.env.ANS_RELEASE_GATE_ROOT
  ? path.resolve(process.env.ANS_RELEASE_GATE_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LEDGER = path.join(ROOT, "eval-looks.json");
const LEDGER_LABEL = path.relative(ROOT, LEDGER);
const BASELINE = path.join(ROOT, "packages", "store", "eval-baseline.json");
// A pre-tag verdict is a snapshot of the frozen golden set; it stays valid for this many days.
const VERDICT_TTL_DAYS = 30;

function fail(msg) { process.stderr.write("release-gate: FAIL: " + msg + "\n"); process.exit(1); }
// Could not look, which is not the same answer as a red check.
function cannotCheck(msg) { process.stderr.write("release-gate: CANNOT CHECK: " + msg + "\n"); process.exit(2); }
function ok(msg) { process.stdout.write("release-gate: " + msg + "\n"); }
function readJson(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }

// The redirect retargets the ledger, the baseline and the root manifest together, so on a
// runner it would judge one checkout's release against another checkout's numbers. Tests
// clear GITHUB_ACTIONS in the child env; a real run never carries the redirect at all.
if (process.env.ANS_RELEASE_GATE_ROOT && process.env.GITHUB_ACTIONS) {
  cannotCheck("ANS_RELEASE_GATE_ROOT is a test-only redirect and must not be set under GitHub Actions");
}

// The whole row as one JSON line, plus the file it belongs to. Both the success
// and the failure path print it: when the ledger commit cannot land, a person
// opens a PR and adds the row by hand, so they need it whole.
function logRow(row, stream = process.stdout) {
  if (!row) return;
  stream.write("release-gate: ledger row in " + LEDGER_LABEL + ": " + JSON.stringify(row) + "\n");
}

// Said wherever a failure shows a row from the file instead of one this run
// verified. It never claims the row belongs to an earlier peek: a write whose
// log line could not be parsed leaves this run's own row in the file.
const STALE_ROW_NOTE = "the last row for this key in " + LEDGER_LABEL + " may not be this run's — do not copy it by hand";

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

function latestRow(key) {
  if (!fs.existsSync(LEDGER)) return undefined;
  const j = readJson(LEDGER);
  const rows = Array.isArray(j.looks) ? j.looks : [];
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i].key === key) return rows[i];
  return undefined;
}

function preTag() {
  // The redirect exists for the tests, which only exercise --post-tag. A pre-tag run under
  // it would spend the one OF look in a checkout nobody asked to release.
  if (process.env.ANS_RELEASE_GATE_ROOT) {
    cannotCheck("ANS_RELEASE_GATE_ROOT is a test-only redirect and --pre-tag must run in the real checkout");
  }
  ok("pre-tag decision-grade peek (the only place an OF look is spent)");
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
  const key = fingerprintPair();
  // Every check reads the row this run wrote. The file's newest row may be an
  // earlier peek's, and passing or failing on it would grade someone else's run.
  const stale = written ? undefined : latestRow(key);
  if (code !== 0) {
    failWithRow("decision-grade eval exited " + code + " — tagging is not allowed" + (written ? " (ledger row verdict=" + written.verdict + " exit=" + written.exitCode + ")" : ""), written, stale);
  }
  // No row line was readable from the child, so the row shown (if any) comes from
  // the file. failWithRow prints it, together with the note not to copy it.
  if (!written) failWithRow("decision-grade eval exited 0 but no ledger row line was readable for " + key, written, stale);
  // exit 0 covers pass AND warn (unproven-positive is never red and ships with a
  // recorded observation); exit 1 is publish-red, 2 unverifiable, 12 mismatch,
  // and none of those may ship.
  if (written.exitCode !== 0) {
    failWithRow("pre-tag verdict cannot ship: verdict=" + written.verdict + " exit=" + written.exitCode, written, stale);
  }
  if (written.integrity !== "pass") {
    failWithRow("pre-tag integrity verdict is not pass: " + written.integrity, written, stale);
  }
  ok("pre-tag verdict " + String(written.verdict).toUpperCase() + " (exit 0, integrity pass, look " + written.look + " at " + written.at + "); commit eval-looks.json, then push the tag");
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
  const key = fingerprintPair();
  const row = latestRow(key);
  if (!row) fail("no pre-tag verdict for " + key + " — run the release workflow with runPurpose=pre-tag first ");
  if (row.exitCode !== 0 || row.integrity !== "pass") fail("pre-tag verdict is not shippable: " + JSON.stringify(row));
  const ageDays = (Date.now() - Date.parse(row.at)) / 86400000;
  if (!Number.isFinite(ageDays) || ageDays > VERDICT_TTL_DAYS) fail("pre-tag verdict expired: " + row.at + " (" + ageDays.toFixed(1) + "d > TTL " + VERDICT_TTL_DAYS + "d) — re-run pre-tag");
  ok("post-tag verdict unexpired: look " + row.look + " at " + row.at + " (" + ageDays.toFixed(1) + "d <= TTL " + VERDICT_TTL_DAYS + "d), no look spent");
}

const args = process.argv.slice(2);
if (args.includes("--pre-tag")) preTag();
else if (args.includes("--post-tag")) postTag();
else { process.stderr.write("release-gate: usage: node scripts/release-gate.mjs --pre-tag | --post-tag\n"); process.exit(2); }
