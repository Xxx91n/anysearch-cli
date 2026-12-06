// scripts/gate-script.mjs: child exit 0 / 1 / 2 -> pass / red / unverifiable,
// and the runGateScript router that maps each outcome onto report / fail / failUnverifiable.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DETAIL_HEAD, DETAIL_TAIL, classifyGateResult, runGateScript } from "../gate-script.mjs";

test("exit 0 is a pass and keeps the child's output in the message", () => {
  const v = classifyGateResult(
    { status: 0, stdout: "9 package.json files, 1 MCP client version, 0 violations\n", stderr: "" },
    "version lockstep",
    "version lockstep: workspace + inline versions match the root package.json",
  );
  assert.equal(v.kind, "pass");
  assert.match(v.message, /9 package\.json files/);
});

test("exit 1 is gate red and names the drifting file from stdout", () => {
  const v = classifyGateResult(
    { status: 1, stdout: '[FAIL] packages/store/package.json: version "0.1.9" != "0.2.0"\n', stderr: "" },
    "version lockstep",
    "ok",
  );
  assert.equal(v.kind, "red");
  assert.match(v.message, /packages\/store\/package\.json/);
});

test("exit 2 means the check could not run, not that it drifted", () => {
  const v = classifyGateResult(
    { status: 2, stdout: "", stderr: "cannot read the root package.json\n" },
    "version lockstep",
    "ok",
  );
  assert.equal(v.kind, "unverifiable");
  assert.match(v.message, /could not run/);
});

test("killed by a signal (status null) is unverifiable, never 'exit null'", () => {
  const v = classifyGateResult({ status: null, signal: "SIGKILL", stdout: "", stderr: "" }, "version lockstep", "ok");
  assert.equal(v.kind, "unverifiable");
  assert.match(v.message, /SIGKILL/);
  assert.doesNotMatch(v.message, /exit null/);
});

test("spawn error is unverifiable, not gate red", () => {
  const v = classifyGateResult(
    { error: new Error("spawn ENOENT"), status: null, stdout: "", stderr: "" },
    "version lockstep",
    "ok",
  );
  assert.equal(v.kind, "unverifiable");
  assert.match(v.message, /ENOENT/);
});

test("ENOBUFS is unverifiable, says truncated, and keeps the partial output", () => {
  const err = Object.assign(new Error("spawnSync ENOBUFS"), { code: "ENOBUFS" });
  const v = classifyGateResult({ error: err, status: null, stdout: "partial-out", stderr: "" }, "version lockstep", "ok");
  assert.equal(v.kind, "unverifiable");
  assert.match(v.message, /truncated/);
  assert.match(v.message, /partial-out/, "the partial output that survived is kept");
});

test("a non-integer status is unverifiable, never 'exit undefined'", () => {
  const v = classifyGateResult({ status: undefined, stdout: "", stderr: "" }, "version lockstep", "ok");
  assert.equal(v.kind, "unverifiable");
  assert.doesNotMatch(v.message, /exit undefined/);
});

test("a very long stdout keeps the head [FAIL] line and the tail summary", () => {
  const v = classifyGateResult(
    { status: 1, stdout: "[FAIL] packages/kernel/package.json drift\n" + "x".repeat(5000) + "TAILMARK", stderr: "" },
    "version lockstep",
    "ok",
  );
  assert.equal(v.kind, "red");
  assert.ok(v.message.length <= DETAIL_HEAD + DETAIL_TAIL + 100, `bounded by head+tail (${DETAIL_HEAD}+${DETAIL_TAIL})`);
  assert.match(v.message, /packages\/kernel\/package\.json/, "the leading [FAIL] line names the drifting file");
  assert.match(v.message, /TAILMARK/, "the tail summary is kept");
});

// runGateScript itself: a real fake script per exit code, so the three routes
// (report / fail / failUnverifiable) are exercised end to end.
function withFakeRoot(name, body, fn) {
  const root = mkdtempSync(path.join(os.tmpdir(), "gate-script-test-"));
  try {
    writeFileSync(path.join(root, name), body);
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runWith(root, scriptRel) {
  const calls = { report: [], fail: [], unverifiable: [], stderr: [] };
  runGateScript(scriptRel, "s", "s: ok", {
    root,
    fail: (m) => calls.fail.push(m),
    failUnverifiable: (m) => calls.unverifiable.push(m),
    report: (kind, m) => calls.report.push([kind, m]),
    stderr: { write: (s) => calls.stderr.push(s) },
  });
  return calls;
}

test("runGateScript: exit 0 -> report pass with the child output", () => {
  withFakeRoot("ok.js", 'process.stdout.write("ok: 9 manifests\\n"); process.exit(0);\n', (root) => {
    const calls = runWith(root, "ok.js");
    assert.equal(calls.report.length, 1);
    assert.deepEqual(calls.report[0][0], "pass");
    assert.match(calls.report[0][1], /ok: 9 manifests/, "the success output is carried into the pass report");
    assert.equal(calls.fail.length, 0);
    assert.equal(calls.unverifiable.length, 0);
  });
});

test("runGateScript: exit 1 -> fail and echoes the full output to stderr", () => {
  withFakeRoot("red.js", 'process.stdout.write("[FAIL] a drift\\n"); process.exit(1);\n', (root) => {
    const calls = runWith(root, "red.js");
    assert.equal(calls.fail.length, 1);
    assert.equal(calls.report.length, 0);
    assert.equal(calls.unverifiable.length, 0);
    assert.ok(calls.stderr.some((s) => s.includes("[FAIL] a drift")), "stderr carries the full failure output");
  });
});

test("runGateScript: exit 2 -> failUnverifiable", () => {
  withFakeRoot("cantrun.js", 'process.stderr.write("boom\\n"); process.exit(2);\n', (root) => {
    const calls = runWith(root, "cantrun.js");
    assert.equal(calls.unverifiable.length, 1);
    assert.equal(calls.report.length, 0);
    assert.equal(calls.fail.length, 0);
  });
});
