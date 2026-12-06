// #930: the release tag names the root package.json version.
// Two layers: the comparison itself (scripts/release-tag.mjs, pure) and the wiring in
// scripts/release-gate.mjs --post-tag (spawned against a throwaway checkout), where the
// exit codes are 0 consistent / 1 divergent / 2 could not read the root manifest.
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
    env: { ...process.env, ANS_RELEASE_GATE_ROOT: root, GITHUB_REF_TYPE: refType, GITHUB_REF_NAME: refName },
  });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

test("a tag naming the root version has no problem to report", () => {
  assert.equal(tagVersionProblem({ refType: "tag", refName: "v1.2.3", rootVersion: "1.2.3" }), null);
});

test("a tag behind the root version is a problem naming tag, tag version and root version", () => {
  const problem = tagVersionProblem({ refType: "tag", refName: "v1.2.3", rootVersion: "1.2.4" });
  assert.match(problem, /tag v1\.2\.3/);
  assert.match(problem, /tag version 1\.2\.3/);
  assert.match(problem, /root package\.json version 1\.2\.4/);
  assert.match(problem, /refusing to publish a divergent release/);
});

test("a tag ahead of the root version is a problem too — both directions are wrong", () => {
  const problem = tagVersionProblem({ refType: "tag", refName: "v1.2.3", rootVersion: "1.2.2" });
  assert.match(problem, /tag v1\.2\.3/);
  assert.match(problem, /root package\.json version 1\.2\.2/);
});

test("a tag with no v prefix is not a version match", () => {
  const problem = tagVersionProblem({ refType: "tag", refName: "1.2.3", rootVersion: "1.2.3" });
  assert.match(problem, /tag 1\.2\.3/);
  assert.match(problem, /no v prefix/);
});

test("an empty tag name on a tag ref is a problem, not a pass", () => {
  assert.match(tagVersionProblem({ refType: "tag", refName: "", rootVersion: "1.2.3" }), /<empty>/);
});

test("a branch ref has nothing to compare", () => {
  assert.equal(tagVersionProblem({ refType: "branch", refName: "main", rootVersion: "1.2.3" }), null);
});

test("readRootVersion reads the version, and says why when it cannot", (t) => {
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

test("an unreadable root manifest exits 2 — could not check is not a pass", (t) => {
  const root = fixture(t);
  write(root, "package.json", "{ not json\n");
  const run = postTag(root, "tag", "v1.2.3");
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /release-gate: CANNOT CHECK: cannot read the root package\.json/);
});
