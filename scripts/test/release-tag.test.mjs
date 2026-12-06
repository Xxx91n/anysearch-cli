// The release tag must name the root package.json version.
// Two layers: the comparison itself (scripts/release-tag.mjs, pure) and the wiring in
// scripts/release-gate.mjs --post-tag (spawned against a throwaway checkout), where the
// exit codes are 0 consistent / 1 divergent / 2 could not check.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readRootVersion, tagVersionProblem } from "../release-tag.mjs";

const GATE = fileURLToPath(new URL("../release-gate.mjs", import.meta.url));
const KEY = "aaaa:bbbb";

function write(root, rel, content) {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function json(root, rel, value) {
  write(root, rel, JSON.stringify(value, null, 2) + "\n");
}

/** A checkout whose eval ledger already holds one green, fresh row for the current key. */
function fixture(t, { version = "1.2.3", row = true } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "ans-release-tag-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  json(root, "package.json", { name: "root", private: true, version });
  json(root, "packages/store/eval-baseline.json", { fingerprint: "aaaa", holdoutFingerprint: "bbbb" });
  if (row) {
    json(root, "eval-looks.json", {
      looks: [{ key: KEY, at: new Date().toISOString(), look: 1, verdict: "warn", exitCode: 0, integrity: "pass" }],
    });
  }
  return root;
}

function postTag(root, refType, refName) {
  const result = spawnSync(process.execPath, [GATE, "--post-tag"], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    // The redirect is refused under GitHub Actions, and this file runs in CI too.
    env: { ...process.env, ANS_RELEASE_GATE_ROOT: root, GITHUB_ACTIONS: "", GITHUB_REF_TYPE: refType, GITHUB_REF_NAME: refName },
  });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

test("a tag naming the root version has no problem to report", () => {
  assert.equal(tagVersionProblem({ refName: "v1.2.3", rootVersion: "1.2.3" }), null);
});

test("a tag behind the root version names the tag, its version and the root version", () => {
  const problem = tagVersionProblem({ refName: "v1.2.3", rootVersion: "1.2.4" });
  assert.match(problem, /tag v1\.2\.3/);
  assert.match(problem, /tag version 1\.2\.3/);
  assert.match(problem, /root package\.json version 1\.2\.4/);
  assert.match(problem, /refusing to publish a divergent release/);
});

test("the fixes follow the direction: ship the tag's version, or move the tag to the root's", () => {
  const tagAhead = tagVersionProblem({ refName: "v1.2.3", rootVersion: "1.2.2" });
  assert.match(tagAhead, /set the root version to 1\.2\.3/);
  assert.match(tagAhead, /move the tag onto that commit as v1\.2\.2/);

  const tagBehind = tagVersionProblem({ refName: "v1.2.3", rootVersion: "1.2.4" });
  assert.match(tagBehind, /set the root version to 1\.2\.3/);
  assert.match(tagBehind, /move the tag onto that commit as v1\.2\.4/);
});

test("a tag with no v prefix names no version, even when the digits match", () => {
  const problem = tagVersionProblem({ refName: "1.2.3", rootVersion: "1.2.3" });
  assert.match(problem, /tag 1\.2\.3 names no version/);
  assert.match(problem, /push v1\.2\.3 \(only a v<version> tag starts the release workflow\)/);
});

test("a padded root version does not match — the comparison reads the field as written", () => {
  assert.match(tagVersionProblem({ refName: "v1.2.3", rootVersion: "1.2.3 " }), /root package\.json version 1\.2\.3 /);
});

test("a bare v names no version rather than claiming a missing prefix", () => {
  const problem = tagVersionProblem({ refName: "v", rootVersion: "1.2.3" });
  assert.match(problem, /tag v names no version/);
  assert.match(problem, /push v1\.2\.3 \(only a v<version> tag starts the release workflow\)/);
});

test("an empty tag name on a tag ref is a problem, not a pass", () => {
  assert.match(tagVersionProblem({ refName: "", rootVersion: "1.2.3" }), /tag <empty> names no version/);
});

test("--pre-tag refuses the test-only root redirect instead of spending a look elsewhere", (t) => {
  const root = fixture(t);
  const result = spawnSync(process.execPath, [GATE, "--pre-tag"], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, ANS_RELEASE_GATE_ROOT: root, GITHUB_ACTIONS: "" },
  });
  assert.equal(result.status, 2, String(result.stdout) + String(result.stderr));
  assert.match(String(result.stderr), /ANS_RELEASE_GATE_ROOT is a test-only redirect and --pre-tag must run in the real checkout/);
});

test("the test-only root redirect is refused under GitHub Actions", (t) => {
  const root = fixture(t);
  const result = spawnSync(process.execPath, [GATE, "--post-tag"], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, ANS_RELEASE_GATE_ROOT: root, GITHUB_ACTIONS: "true", GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v1.2.3" },
  });
  assert.equal(result.status, 2, String(result.stdout) + String(result.stderr));
  assert.match(String(result.stderr), /ANS_RELEASE_GATE_ROOT is a test-only redirect and must not be set under GitHub Actions/);
});

test("readRootVersion reads the version exactly, and says why when it cannot", (t) => {
  const root = fixture(t);
  assert.deepEqual(readRootVersion(root), { version: "1.2.3" });

  const bare = mkdtempSync(path.join(os.tmpdir(), "ans-release-tag-bare-"));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  json(bare, "package.json", { name: "root" });
  assert.match(readRootVersion(bare).error, /has no version/);
  assert.match(readRootVersion(path.join(bare, "nowhere")).error, /cannot read the root package\.json/);
});

test("post-tag passes when the tag and the root version agree", (t) => {
  const run = postTag(fixture(t), "tag", "v1.2.3");
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /tag v1\.2\.3 names root package\.json version 1\.2\.3/);
});

test("post-tag fails before publishing when the tag and the root version disagree", (t) => {
  const run = postTag(fixture(t, { version: "1.2.2" }), "tag", "v1.2.3");
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /release-gate: FAIL: tag v1\.2\.3 \(tag version 1\.2\.3\) != root package\.json version 1\.2\.2/);
  assert.match(run.stderr, /set the root version to 1\.2\.3/);
});

test("the version check runs before the verdict check, so a bad tag fails without a ledger", (t) => {
  const run = postTag(fixture(t, { version: "1.2.2", row: false }), "tag", "v1.2.3");
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /tag v1\.2\.3/);
  assert.doesNotMatch(run.stderr, /no pre-tag verdict/, "a divergent tag must be named first");
});

test("a post-tag dispatch on a branch says it did not check, and still checks the verdict", (t) => {
  const run = postTag(fixture(t), "branch", "main");
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /tag\/version identity not checked: this run is on a branch ref \(main\)/);
  assert.match(run.stdout, /post-tag verdict unexpired/);
});

test("no GITHUB_REF_TYPE at all exits 2 — could not tell is not a pass", (t) => {
  const run = postTag(fixture(t), "", "v1.2.3");
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /release-gate: CANNOT CHECK: GITHUB_REF_TYPE is empty/);
});

test("an unreadable root manifest exits 2 — could not check is not a pass", (t) => {
  const root = fixture(t);
  write(root, "package.json", "{ not json\n");
  const run = postTag(root, "tag", "v1.2.3");
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /release-gate: CANNOT CHECK: cannot read the root package\.json/);
});
