// scripts/gate-script.mjs: the five outcomes a sibling gate script can produce,
// and what ship-gate should do with each — pass, gate red (drift), or unverifiable
// (the check could not run: spawn error, killed by a signal, or exit 2).
import assert from "node:assert/strict";
import test from "node:test";
import { classifyGateResult } from "../gate-script.mjs";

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

test("a very long child output keeps the head [FAIL] line and the tail summary", () => {
  const v = classifyGateResult(
    { status: 1, stdout: "[FAIL] packages/kernel/package.json drift\n" + "x".repeat(5000) + "TAILMARK", stderr: "" },
    "version lockstep",
    "ok",
  );
  assert.equal(v.kind, "red");
  assert.ok(v.message.length < 600, "message stays bounded");
  assert.match(v.message, /packages\/kernel\/package\.json/, "the leading [FAIL] line names the drifting file");
  assert.match(v.message, /TAILMARK/, "the tail summary is kept");
});
