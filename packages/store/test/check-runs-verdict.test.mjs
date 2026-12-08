// The release gate's verdict, fed a list of check-runs. No YAML, no source
// text, no gh: the point of the #406 split is that the contract is a function,
// so these tests call it. Why skipped stopped counting is told once, in
// scripts/check-runs-verdict.mjs; the case that matters most here is "a blocking
// leg that only registered as skipped", which used to read as GREEN.
import assert from "node:assert/strict";
import test from "node:test";
import { FAMILIES, REQUIRED_LEGS, gateAction, judgeCheckRuns } from "../../../scripts/check-runs-verdict.mjs";

const AT = "2026-11-22T00:00:00Z";
const run = (name, conclusion, status = "completed", startedAt = AT) => ({ name, status, conclusion, started_at: startedAt });

// One passing run per family and per blocking leg: what a healthy release sees.
// Every case below starts here and breaks exactly one thing.
const healthy = () => [
  run("Build and test all packages (ubuntu-latest)", "success"),
  run("Build and test all packages (windows-latest)", "success"),
  run("Smoke test the installed CLI (ubuntu-latest)", "success"),
  run("Smoke test the installed CLI (windows-latest)", "success"),
  run("Run the network-gated tests", "success"),
  run("Evaluate memory", "success"),
  run("Run the release smoke test (ubuntu-latest)", "success"),
  run("Run the release smoke test (macos-latest)", "success"),
  run("Run the release smoke test (windows-latest)", "success"),
];

test("every check ran and passed: green", () => {
  const verdict = judgeCheckRuns(healthy());
  assert.equal(verdict.verdict, "green");
  assert.equal(verdict.exitCode, 0);
  assert.equal(verdict.counts.matched, healthy().length);
  assert.equal(verdict.counts.ran, healthy().length);
  assert.equal(verdict.counts.skipped, 0);
});

test("neutral counts as ran, next to success", () => {
  const runs = healthy().map((r) => (r.name.startsWith("Evaluate memory") ? run(r.name, "neutral") : r));
  assert.equal(judgeCheckRuns(runs).verdict, "green");
});

test("one failing check: red, and the reason names it", () => {
  const runs = healthy().map((r) => (r.name === "Run the release smoke test (windows-latest)" ? run(r.name, "failure") : r));
  const verdict = judgeCheckRuns(runs);
  assert.equal(verdict.verdict, "red");
  assert.equal(verdict.exitCode, 1);
  assert.match(verdict.reason, /Run the release smoke test \(windows-latest\)=failure/);
});

test("a blocking leg that only registered as skipped: red in the discovery phase", () => {
  const runs = healthy().map((r) => (r.name === "Run the release smoke test (macos-latest)" ? run(r.name, "skipped") : r));
  const verdict = judgeCheckRuns(runs);
  assert.equal(verdict.verdict, "red");
  assert.equal(verdict.exitCode, 2);
  assert.equal(verdict.phase, "discovery");
  assert.equal(verdict.counts.skipped, 1);
  assert.match(verdict.reason, /never ran \(skipped\): Run the release smoke test \(macos-latest\)/);
});

test("a family whose every check-run was skipped: red, never green", () => {
  const runs = healthy().map((r) => (r.name.startsWith("Evaluate memory") ? run(r.name, "skipped") : r));
  const verdict = judgeCheckRuns(runs);
  assert.equal(verdict.verdict, "red");
  assert.equal(verdict.phase, "discovery");
  assert.equal(verdict.counts.skipped, 1);
  assert.match(verdict.reason, /never ran \(skipped\): Evaluate memory/);
});

test("all five families are required", () => {
  assert.deepEqual(FAMILIES, [
    "Build and test all packages",
    "Smoke test the installed CLI",
    "Run the network-gated tests",
    "Run the release smoke test",
    "Evaluate memory",
  ]);
  for (const family of FAMILIES) {
    const runs = healthy().filter((r) => !r.name.startsWith(family));
    const verdict = judgeCheckRuns(runs);
    assert.equal(verdict.verdict, "wait", family + " must be required");
    assert.deepEqual(verdict.missingFamilies, [family], family + " must be named as missing");
  }
});

test("all seven blocking legs are required by name", () => {
  // Every OS leg of the full build, the installed-CLI smoke and the release
  // smoke. Six green legs out of seven is not green, and a trimmed matrix must
  // not ship: this pins the list; the mirroring against ci.yml's and
  // ship-gate.yml's matrices is manual, by the ticket's order — the test that
  // read both files with regexes is gone (#406).
  assert.deepEqual(REQUIRED_LEGS, [
    "Build and test all packages (ubuntu-latest)",
    "Build and test all packages (windows-latest)",
    "Smoke test the installed CLI (ubuntu-latest)",
    "Smoke test the installed CLI (windows-latest)",
    "Run the release smoke test (ubuntu-latest)",
    "Run the release smoke test (macos-latest)",
    "Run the release smoke test (windows-latest)",
  ]);

  // Drop one leg at a time, with its siblings still green and its family still
  // present: only the named leg can answer, so the family check cannot hide it.
  for (const leg of REQUIRED_LEGS) {
    const runs = healthy().filter((r) => r.name !== leg);

    const waiting = judgeCheckRuns(runs);
    assert.equal(waiting.verdict, "wait", leg);
    assert.equal(waiting.phase, "discovery", leg);
    assert.deepEqual(waiting.missingLegs, [leg], leg);

    const closed = judgeCheckRuns(runs, { discoveryExpired: true });
    assert.equal(closed.verdict, "red", leg);
    assert.equal(closed.exitCode, 2, leg);
    assert.equal(closed.phase, "discovery", leg);
    assert.match(closed.reason, /discovery window closed/, leg);
    assert.ok(closed.reason.includes(leg), leg);
  }
});

test("pending checks wait, and the absolute deadline turns them red", () => {
  const runs = healthy().map((r) => (r.name === "Build and test all packages (windows-latest)" ? run(r.name, null, "in_progress") : r));

  const waiting = judgeCheckRuns(runs);
  assert.equal(waiting.verdict, "wait");
  assert.equal(waiting.phase, "completion");
  assert.match(waiting.reason, /Build and test all packages \(windows-latest\) \(running\)/);

  const late = judgeCheckRuns(runs, { completionExpired: true });
  assert.equal(late.verdict, "red");
  assert.equal(late.exitCode, 2);
  assert.match(late.reason, /absolute deadline reached, still not done/);
});

test("the absolute deadline also closes a family that never registered", () => {
  const runs = healthy().filter((r) => !r.name.startsWith("Evaluate memory"));
  const late = judgeCheckRuns(runs, { completionExpired: true });
  assert.equal(late.verdict, "red");
  assert.equal(late.exitCode, 2);
  assert.match(late.reason, /absolute deadline reached with no check-run for: Evaluate memory family/);
});

test("a completed check with a conclusion the gate does not model is never green", () => {
  const runs = healthy().map((r) => (r.name.startsWith("Smoke test the installed CLI") ? run(r.name, "stale") : r));
  const waiting = judgeCheckRuns(runs);
  assert.equal(waiting.verdict, "wait");
  // Both install-smoke legs carry the unmodelled conclusion; each is its own
  // check, so both land in the unknown bucket.
  assert.equal(waiting.counts.unknown, 2);

  const late = judgeCheckRuns(runs, { completionExpired: true });
  assert.equal(late.verdict, "red");
  assert.match(late.reason, /Smoke test the installed CLI .*=stale/);
});

test("the newest run per name wins, so a re-run replaces its first attempt", () => {
  const rerun = [
    ...healthy(),
    run("Run the release smoke test (windows-latest)", "failure", "completed", "2026-11-21T00:00:00Z"),
    run("Run the release smoke test (windows-latest)", "success", "completed", "2026-11-22T06:00:00Z"),
  ];
  assert.equal(judgeCheckRuns(rerun).verdict, "green");

  // A re-run that came back skipped is not covered by the older pass.
  const skippedRerun = healthy().map((r) =>
    r.name === "Run the release smoke test (windows-latest)" ? run(r.name, "skipped", "completed", "2026-11-22T06:00:00Z") : r,
  );
  assert.equal(judgeCheckRuns(skippedRerun).verdict, "red");
});

test("checks outside the five families never move the verdict", () => {
  // None of these gates a release: spaced-path is advisory (see
  // docs/agents/gate-rules.md, ## Advisory lane (`spaced-path`)), the
  // macOS spillover probe and the AnySearch live probe stay outside the five
  // families, and CodeRabbit's own skip must not be read as a skipped lane.
  const runs = [
    ...healthy(),
    run("Build from a path with spaces and Chinese characters", "failure"),
    run("Probe macOS spillover", "failure"),
    run("Probe AnySearch MCP (advisory)", "failure"),
    run("CodeRabbit", "skipped"),
  ];
  const verdict = judgeCheckRuns(runs);
  assert.equal(verdict.verdict, "green");
  assert.equal(verdict.counts.matched, healthy().length);
});

test("no check-runs at all: waits in discovery, red once the window closes", () => {
  assert.equal(judgeCheckRuns([]).verdict, "wait");
  const closed = judgeCheckRuns([], { discoveryExpired: true });
  assert.equal(closed.verdict, "red");
  assert.equal(closed.exitCode, 2);
});

test("a probe reports a decided verdict, and exits 10 only while the gate is still waiting", () => {
  const failing = healthy().map((r) => (r.name === "Build and test all packages (ubuntu-latest)" ? run(r.name, "failure") : r));
  const skippedLeg = healthy().map((r) => (r.name === "Run the release smoke test (macos-latest)" ? run(r.name, "skipped") : r));
  const pending = healthy().map((r) => (r.name === "Build and test all packages (windows-latest)" ? run(r.name, null, "in_progress") : r));

  assert.deepEqual(gateAction(judgeCheckRuns(healthy()), { once: true }), { action: "exit", kind: "green", exitCode: 0 });
  assert.deepEqual(gateAction(judgeCheckRuns(failing), { once: true }), { action: "exit", kind: "failed", exitCode: 1 });
  assert.deepEqual(gateAction(judgeCheckRuns(skippedLeg), { once: true }), { action: "exit", kind: "no-signal", exitCode: 2 });
  assert.deepEqual(gateAction(judgeCheckRuns(pending), { once: true }), { action: "exit", kind: "probe", exitCode: 10 });
  assert.deepEqual(gateAction(judgeCheckRuns(pending)), { action: "poll" });
});

test("a red verdict without an exit code still fails closed", () => {
  // process.exit(null) counts as 0, so a code-less red must never reach it.
  assert.deepEqual(gateAction({ verdict: "red", exitCode: null }), { action: "exit", kind: "no-signal", exitCode: 2 });
});
