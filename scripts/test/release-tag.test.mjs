// The release tag must name the root package.json version.
// Two layers: the comparison itself (scripts/release-tag.mjs, pure) and the wiring in
// scripts/release-gate.mjs --pre-tag / --post-tag (spawned against a throwaway checkout),
// where the exit codes are 0 consistent / 1 divergent / 2 could not check.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  compareSemVer,
  highestPreviousTagVersion,
  isStrictSemVer,
  previousTagVersionRule,
  readRootVersion,
  tagAncestorRule,
  tagTypeRule,
  tagVersionProblem,
} from "../release-tag.mjs";
import { copyScriptsInto } from "./scripts-tree-fixture.mjs";

const GATE = fileURLToPath(new URL("../release-gate.mjs", import.meta.url));
const KEY = "aaaa:bbbb";
const SHA = "0123456789abcdef0123456789abcdef01234567";

function write(root, rel, content) {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function json(root, rel, value) {
  write(root, rel, JSON.stringify(value, null, 2) + "\n");
}

/** One eval-looks row; a test overrides only the fields its assertion reads. */
function lookRow(overrides = {}) {
  return { key: KEY, at: new Date().toISOString(), look: 1, verdict: "warn", exitCode: 0, integrity: "pass", commit: SHA, ...overrides };
}

/** A checkout whose eval ledger already holds one green, fresh row for the current key. */
function fixture(t, { version = "1.2.3", row = true } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "ans-release-tag-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  json(root, "package.json", { name: "root", private: true, version });
  json(root, "packages/store/eval-baseline.json", { fingerprint: "aaaa", holdoutFingerprint: "bbbb" });
  if (row) {
    json(root, "eval-looks.json", { looks: [row === true ? lookRow() : lookRow(row)] });
  }
  return root;
}

/** One spawn shape for every gate run: same binary, encoding, timeout and base env. */
function runNode(script, { cwd, args, env = {} }) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, GITHUB_ACTIONS: "", GITHUB_SHA: "", ...env },
  });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

/** Run the gate against a throwaway checkout. GITHUB_ACTIONS is cleared by default (this
 * file also runs in CI); a test that wants the guard passes its own value to override. */
function runGate(root, args, env = {}) {
  return runNode(GATE, { cwd: root, args, env: { ANS_RELEASE_GATE_ROOT: root, ...env } });
}

/** The gate as it ships, with no ANS_RELEASE_GATE_ROOT: ROOT comes from the script's own
 * location, so copying scripts/ into a throwaway checkout is what puts that branch under test. */
function copyGate(root) {
  return path.join(copyScriptsInto(root), "release-gate.mjs");
}

/** Run a script with no root redirect, the way the release workflow does. */
function runDefaultRoot(script, args, env = {}) {
  return runNode(script, { cwd: path.dirname(path.dirname(script)), args, env: { ANS_RELEASE_GATE_ROOT: "", ...env } });
}

function postTag(root, refType, refName, env = {}) {
  return runGate(root, ["--post-tag"], { GITHUB_REF_TYPE: refType, GITHUB_REF_NAME: refName, GITHUB_SHA: SHA, ...env });
}

// The strict SemVer rule is the one version-format judge: sync-version and
// check-version-rules import this same function instead of writing their own regex.
test("strict SemVer accepts valid SemVer 2.0.0 versions, including pre-release and build metadata", () => {
  for (const version of [
    "0.0.4",
    "1.2.3",
    "10.20.30",
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-0.3.7",
    "1.0.0-x.7.z.92",
    "1.0.0-x-y-z.--",
    "1.0.0-0",
    "1.0.0-0a",
    "1.0.0+20130313144700",
    "1.0.0+001",
    "1.0.0-beta+exp.sha.5114f85",
    "1.0.0+21AF26D3----117B344092BD",
    "0.4.0-rc.1+build.7",
  ]) {
    assert.equal(isStrictSemVer(version), true, version);
  }
});

test("strict SemVer rejects leading zeros, missing or empty parts, and illegal characters", () => {
  for (const version of [
    "01.2.3",
    "1.02.3",
    "1.2.03",
    "1.2.3-01",
    "1.2.3-alpha.01",
    "",
    "1",
    "1.2",
    "1.2.3.4",
    "v1.2.3",
    " 1.2.3",
    "1.2.3 ",
    "1.2.3-",
    "1.2.3-alpha..1",
    "1.2.3-.alpha",
    "1.2.3-alpha.",
    "1.2.3+",
    "1.2.3+build..1",
    "1.2.3+build.",
    "1.2.3+build_1",
    "1.2.3-alpha_beta",
    "1.2.3-α",
    "1.2.3+foo+bar",
    "-1.2.3",
    "1.-2.3",
    "1.2.-3",
  ]) {
    assert.equal(isStrictSemVer(version), false, version);
  }
  assert.equal(isStrictSemVer(undefined), false);
  assert.equal(isStrictSemVer(null), false);
  assert.equal(isStrictSemVer(123), false);
});

test("a tag naming the root version has no problem to report", () => {
  assert.equal(tagVersionProblem({ refName: "v1.2.3", rootVersion: "1.2.3" }), null);
});

test("a tag ahead of the root version: align the root to the tag, or bump patch from the tag and push a new tag", () => {
  const problem = tagVersionProblem({ refName: "v1.2.3", rootVersion: "1.2.2" });
  assert.match(problem, /already created and immutable, so it cannot be moved/);
  assert.match(problem, /set the root version to 1\.2\.3/);
  assert.match(problem, /bump patch from 1\.2\.3 and push a new tag/);
  assert.doesNotMatch(problem, /keep the root version/);
  assert.doesNotMatch(problem, /move the tag/);
});

test("a root version ahead of the tag: keep the root and push its new tag, or bump patch from it", () => {
  const problem = tagVersionProblem({ refName: "v1.2.3", rootVersion: "1.2.4" });
  assert.match(problem, /tag v1\.2\.3/);
  assert.match(problem, /tag version 1\.2\.3/);
  assert.match(problem, /root package\.json version 1\.2\.4/);
  assert.match(problem, /refusing to publish a divergent release/);
  assert.match(problem, /already created and immutable, so it cannot be moved/);
  assert.match(problem, /keep the root version and push a new tag v1\.2\.4/);
  assert.match(problem, /bump patch from 1\.2\.4 and push that new tag/);
  assert.doesNotMatch(problem, /set the root version to 1\.2\.3/);
  assert.doesNotMatch(problem, /bump patch from 1\.2\.3/);
  assert.doesNotMatch(problem, /move the tag/);
});

test("build metadata ties and non-strict values get neutral wording instead of a direction", () => {
  const tied = tagVersionProblem({ refName: "v1.2.3+a", rootVersion: "1.2.3+b" });
  assert.match(tied, /equal by SemVer precedence, so no direction applies/);
  assert.match(tied, /make the root version exactly 1\.2\.3\+a/);
  assert.match(tied, /bump patch from 1\.2\.3\+a and push a new tag/);
  assert.doesNotMatch(tied, /keep the root version/);
  assert.doesNotMatch(tied, /set the root version to/);

  const unparsed = tagVersionProblem({ refName: "v1.2.3+build_1", rootVersion: "01.2.3" });
  assert.match(unparsed, /not both strict SemVer, so no direction applies/);
  assert.match(unparsed, /fix the root version and tag to the same strict SemVer version/);
  assert.doesNotMatch(unparsed, /make the root version exactly/);
  assert.doesNotMatch(unparsed, /keep the root version/);
  assert.doesNotMatch(unparsed, /set the root version to/);

  const badTag = tagVersionProblem({ refName: "v1.2.3+build_1", rootVersion: "1.2.3" });
  assert.match(badTag, /not both strict SemVer, so no direction applies/);
  assert.match(badTag, /fix the root version and tag to the same strict SemVer version/);
  assert.doesNotMatch(badTag, /make the root version exactly/);
});

test("a tag naming no version is a problem in every shape it can take", () => {
  const digits = tagVersionProblem({ refName: "1.2.3", rootVersion: "1.2.3" });
  assert.match(digits, /tag 1\.2\.3 names no version/);
  assert.match(digits, /push v1\.2\.3 \(only a v<version> tag starts the release workflow\)/);
  assert.match(tagVersionProblem({ refName: "v", rootVersion: "1.2.3" }), /tag v names no version/);
  assert.match(tagVersionProblem({ refName: "", rootVersion: "1.2.3" }), /tag <empty> names no version/);
});

test("a padded root version does not match — the comparison reads the field as written", () => {
  assert.match(tagVersionProblem({ refName: "v1.2.3", rootVersion: "1.2.3 " }), /root package\.json version 1\.2\.3 /);
});

test("--pre-tag refuses the test-only root redirect instead of spending a look elsewhere", (t) => {
  const run = runGate(fixture(t), ["--pre-tag"]);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /ANS_RELEASE_GATE_ROOT is a test-only redirect/);
});

test("--pre-tag checks the tag before it spends a look", (t) => {
  const gate = copyGate(fixture(t, { version: "1.2.2" }));
  const run = runDefaultRoot(gate, ["--pre-tag"], { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v1.2.3", GITHUB_SHA: SHA });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /release-gate: FAIL: tag v1\.2\.3 \(tag version 1\.2\.3\) != root package\.json version 1\.2\.2/);
  assert.doesNotMatch(run.stderr, /could not run the decision-grade eval|no decision-grade verdict/, "a divergent tag must fail before the eval");
});

test("--pre-tag refuses a root version that is not strict SemVer before spending a look", (t) => {
  const gate = copyGate(fixture(t, { version: "01.2.3" }));
  const run = runDefaultRoot(gate, ["--pre-tag"], { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v01.2.3", GITHUB_SHA: SHA });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /release-gate: FAIL: root package\.json version "01\.2\.3" is not strict SemVer/);
  assert.doesNotMatch(run.stderr, /could not run the decision-grade eval|no decision-grade verdict/, "an invalid root version must fail before the eval");
});

test("--pre-tag refuses a branch ref before spending a look", (t) => {
  const gate = copyGate(fixture(t));
  const run = runDefaultRoot(gate, ["--pre-tag"], { GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "main" });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /run on the tag push/);
});

test("--pre-tag reuses a fresh row for the same tag commit instead of spending a look", (t) => {
  const gate = copyGate(fixture(t));
  const run = runDefaultRoot(gate, ["--pre-tag"], { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v1.2.3", GITHUB_SHA: SHA });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /reusing the verdict this tag already recorded/);
  assert.doesNotMatch(run.stderr, /could not run the decision-grade eval/);
});

test("--pre-tag does not reuse a row that is not shippable", (t) => {
  const gate = copyGate(fixture(t, { row: { verdict: "fingerprint_mismatch", exitCode: 0, integrity: "pass" } }));
  const run = runDefaultRoot(gate, ["--pre-tag"], { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v1.2.3", GITHUB_SHA: SHA });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.doesNotMatch(run.stdout, /reusing the verdict/);
  assert.match(run.stderr, /could not run the decision-grade eval|decision-grade eval exited/);
});

function runTwoLooks(t, overrides) {
  const row = lookRow(overrides);
  const root = fixture(t, { row: false });
  json(root, "eval-looks.json", { looks: [row, { ...row, look: 2 }] });
  return runDefaultRoot(copyGate(root), ["--pre-tag"], { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v1.2.3", GITHUB_SHA: SHA });
}

test("--pre-tag refuses a third look after two non-shippable rows for the same commit", (t) => {
  const run = runTwoLooks(t, { verdict: "fail", exitCode: 1 });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /two non-shippable looks/);
  assert.match(run.stderr, /fix the code/);
  assert.doesNotMatch(run.stdout, /reusing the verdict/);
});

test("--pre-tag points at the environment when the last look failed ledger integrity", (t) => {
  const run = runTwoLooks(t, { integrity: "failed" });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /fix the environment\/ledger integrity/);
  assert.doesNotMatch(run.stderr, /fix the code/);
});

test("--pre-tag points at the baseline when the last look is a fingerprint mismatch", (t) => {
  const run = runTwoLooks(t, { verdict: "fingerprint_mismatch", exitCode: 12 });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /rebuild the baseline or fingerprints/);
  assert.doesNotMatch(run.stderr, /fix the code/);
});

test("--pre-tag points at the environment for a hand-edited exit 2 row", (t) => {
  const run = runTwoLooks(t, { verdict: "fail", exitCode: 2 });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /fix the environment/);
  assert.doesNotMatch(run.stderr, /fix the code/);
});

test("--pre-tag refuses to guess when the last row has no known exit code", (t) => {
  const run = runTwoLooks(t, { verdict: "fail", exitCode: undefined });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /inspect the last row before spending another look/);
  assert.doesNotMatch(run.stderr, /fix the code/);
});

test("--pre-tag with no GITHUB_SHA is cannot-check, not a look", (t) => {
  const gate = copyGate(fixture(t));
  const run = runDefaultRoot(gate, ["--pre-tag"], { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v1.2.3", GITHUB_SHA: "" });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /GITHUB_SHA is empty/);
});

test("the test-only root redirect is refused under GitHub Actions", (t) => {
  const run = runGate(fixture(t), ["--post-tag"], { GITHUB_ACTIONS: "true", GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v1.2.3" });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /ANS_RELEASE_GATE_ROOT is a test-only redirect/);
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

test("post-tag refuses a fresh row recorded for another commit", (t) => {
  const run = postTag(fixture(t), "tag", "v1.2.3", { GITHUB_SHA: "fedcba9876543210fedcba9876543210fedcba98" });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /release-gate: FAIL: no decision-grade verdict for aaaa:bbbb/);
});

test("post-tag with no GITHUB_SHA is cannot-check, not any row", (t) => {
  const run = postTag(fixture(t), "tag", "v1.2.3", { GITHUB_SHA: "" });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /GITHUB_SHA is empty/);
});

test("post-tag refuses a row whose verdict cannot ship", (t) => {
  const run = postTag(fixture(t, { row: { verdict: "fingerprint_mismatch", exitCode: 0, integrity: "pass" } }), "tag", "v1.2.3");
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /tag verdict is not shippable/);
});

test("post-tag refuses an expired verdict", (t) => {
  const at = new Date(Date.now() - 31 * 86400000).toISOString();
  const run = postTag(fixture(t, { row: { at } }), "tag", "v1.2.3");
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /tag verdict expired/);
});

test("post-tag fails before publishing when the tag and the root version disagree", (t) => {
  const run = postTag(fixture(t, { version: "1.2.2" }), "tag", "v1.2.3");
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /release-gate: FAIL: tag v1\.2\.3 \(tag version 1\.2\.3\) != root package\.json version 1\.2\.2/);
  assert.match(run.stderr, /already created and immutable, so it cannot be moved/);
  assert.match(run.stderr, /set the root version to 1\.2\.3/);
  assert.doesNotMatch(run.stderr, /move the tag/);
});

test("the version check runs before the verdict check, so a bad tag fails without a ledger", (t) => {
  const run = postTag(fixture(t, { version: "1.2.2", row: false }), "tag", "v1.2.3");
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /tag v1\.2\.3/);
  assert.doesNotMatch(run.stderr, /no decision-grade verdict/, "a divergent tag must be named first");
});

test("post-tag refuses a branch ref", (t) => {
  const run = postTag(fixture(t), "branch", "main");
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /run on the tag push/);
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

test("the default root is the checkout the gate sits in, and a tag naming its version passes", (t) => {
  const root = fixture(t);
  const gate = copyGate(root);
  const { version } = readRootVersion(root);
  const run = runDefaultRoot(gate, ["--post-tag"], { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v" + version, GITHUB_SHA: SHA });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.ok(run.stdout.includes("tag v" + version + " names root package.json version " + version), run.stdout);
  assert.match(run.stdout, /tag verdict unexpired/);
});

test("the default root against a checkout whose version the tag does not name fails", (t) => {
  const gate = copyGate(fixture(t, { version: "1.2.2" }));
  const run = runDefaultRoot(gate, ["--post-tag"], { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v1.2.3", GITHUB_SHA: SHA });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.ok(
    run.stderr.includes("release-gate: FAIL: tag v1.2.3 (tag version 1.2.3) != root package.json version 1.2.2"),
    run.stderr,
  );
});

test("a root manifest that is JSON null exits 2 instead of crashing", (t) => {
  const root = fixture(t);
  write(root, "package.json", "null\n");
  assert.match(readRootVersion(root).error, /has no version/);
  const run = postTag(root, "tag", "v1.2.3");
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /release-gate: CANNOT CHECK: the root package\.json .*has no version/);
});

test("compareSemVer orders versions by SemVer 2.0.0 precedence", () => {
  assert.equal(compareSemVer("1.2.3", "1.2.4"), -1);
  assert.equal(compareSemVer("1.2.4", "1.2.3"), 1);
  assert.equal(compareSemVer("1.2.3", "1.2.3"), 0);
  assert.equal(compareSemVer("1.2.9", "1.2.10"), -1);
  assert.equal(compareSemVer("1.9.0", "1.10.0"), -1);
  assert.equal(compareSemVer("2.0.0", "1.99.99"), 1);
  assert.equal(compareSemVer("1.0.0-alpha", "1.0.0"), -1);
  assert.equal(compareSemVer("1.0.0-alpha", "1.0.0-alpha.1"), -1);
  assert.equal(compareSemVer("1.0.0-alpha.1", "1.0.0-alpha.beta"), -1);
  assert.equal(compareSemVer("1.0.0-alpha.1", "1.0.0-alpha.1.1"), -1);
  assert.equal(compareSemVer("1.0.0-alpha.1.beta", "1.0.0-alpha.1.gamma"), -1);
  assert.equal(compareSemVer("1.0.0-beta", "1.0.0-beta.2"), -1);
  assert.equal(compareSemVer("1.0.0-beta.11", "1.0.0-rc.1"), -1);
  assert.equal(compareSemVer("1.0.0+left", "1.0.0+right"), 0, "build metadata is ignored");
  assert.equal(compareSemVer("1.0.0-1", "1.0.0-alpha"), -1, "numeric pre-release is lower than alphanumeric");
  assert.equal(compareSemVer("99999999999999999999.0.0", "99999999999999999998.0.0"), 1);
  assert.equal(compareSemVer("1.2.3", "01.2.3"), null);
  assert.equal(compareSemVer(undefined, "1.2.3"), null);
});

test("highestPreviousTagVersion picks the max other v* tag and excludes the current tag", () => {
  const refs = [
    { ref: "refs/tags/v0.9.0", object: { type: "commit" } },
    { ref: "refs/tags/v0.10.0", object: { type: "commit" } },
    { ref: "refs/tags/v0.4.0", object: { type: "tag" } },
    { ref: "refs/tags/other", object: { type: "commit" } },
  ];
  assert.deepEqual(highestPreviousTagVersion(refs, "v0.10.0"), { version: "0.9.0" });
  assert.deepEqual(highestPreviousTagVersion(refs, "refs/tags/v0.10.0"), { version: "0.9.0" });
  assert.deepEqual(highestPreviousTagVersion(refs, "v9.9.9"), { version: "0.10.0" });
  assert.deepEqual(highestPreviousTagVersion([], "v1.0.0"), { version: null });
  assert.deepEqual(highestPreviousTagVersion(refs.slice(0, 1), "v0.9.0"), { version: null });

  const bad = highestPreviousTagVersion([{ ref: "refs/tags/vnext", object: { type: "commit" } }], "v1.0.0");
  assert.match(bad.error, /tag vnext is not v<strict SemVer>/);
  assert.match(highestPreviousTagVersion(null, "v1.0.0").error, /not an array/);
});

test("previousTagVersionRule rejects equal or lower versions and passes only a strict increase", () => {
  const refs = [{ ref: "refs/tags/v1.2.2", object: { type: "tag" } }];
  assert.equal(previousTagVersionRule({ rootVersion: "1.2.3", refs, currentTag: "v1.2.3" }), null);
  assert.equal(previousTagVersionRule({ rootVersion: "1.3.0", refs, currentTag: "v1.3.0" }), null);
  assert.match(
    previousTagVersionRule({ rootVersion: "1.2.2", refs, currentTag: "v1.2.3" }).violation,
    /root version 1\.2\.2 is not greater than the previous v\* tag version 1\.2\.2/,
  );
  assert.match(
    previousTagVersionRule({ rootVersion: "1.2.1", refs, currentTag: "v1.2.3" }).violation,
    /not greater than the previous v\* tag version 1\.2\.2/,
  );
  // Rerunning the current tag excludes it: without exclusion 1.2.3 would not beat itself.
  const withCurrent = [...refs, { ref: "refs/tags/v1.2.3", object: { type: "tag" } }];
  assert.equal(previousTagVersionRule({ rootVersion: "1.2.3", refs: withCurrent, currentTag: "v1.2.3" }), null);
  // No earlier tag at all: the first release passes.
  assert.equal(previousTagVersionRule({ rootVersion: "1.0.0", refs: [], currentTag: "v1.0.0" }), null);
  assert.match(
    previousTagVersionRule({ rootVersion: "1.2.3", refs: null, currentTag: "v1.2.3" }).error,
    /not an array/,
  );
  assert.match(
    previousTagVersionRule({ rootVersion: "01.2.3", refs, currentTag: "v01.2.3" }).error,
    /not strict SemVer/,
  );
});

test("tagAncestorRule accepts ahead/identical and rejects behind/diverged", () => {
  assert.equal(tagAncestorRule({ status: "ahead", currentTag: "v1.2.3" }), null);
  assert.equal(tagAncestorRule({ status: "identical", currentTag: "v1.2.3" }), null);
  for (const status of ["behind", "diverged"]) {
    const rule = tagAncestorRule({ status, currentTag: "v1.2.3" });
    assert.match(rule.violation, /tag v1\.2\.3 commit is not an ancestor of main \(compare status /, status);
    assert.equal(rule.error, undefined, status);
  }
  for (const status of [undefined, "", "mystery"]) {
    const rule = tagAncestorRule({ status, currentTag: "v1.2.3" });
    assert.match(rule.error, /cannot tell whether the tag commit is on main/, String(status));
    assert.equal(rule.violation, undefined, String(status));
  }
});

test("tagTypeRule accepts annotated tags, rejects lightweight tags, and flags unknown types", () => {
  const annotated = [{ ref: "refs/tags/v1.2.3", object: { type: "tag" } }];
  const lightweight = [{ ref: "refs/tags/v1.2.3", object: { type: "commit" } }];
  assert.equal(tagTypeRule({ refs: annotated, currentTag: "v1.2.3" }), null);
  assert.equal(tagTypeRule({ refs: annotated, currentTag: "refs/tags/v1.2.3" }), null);
  assert.match(
    tagTypeRule({ refs: lightweight, currentTag: "v1.2.3" }).violation,
    /tag v1\.2\.3 is a lightweight tag \(object\.type commit\); release tags must be annotated/,
  );
  assert.match(
    tagTypeRule({ refs: [{ ref: "refs/tags/v1.2.3", object: { type: "blob" } }], currentTag: "v1.2.3" }).error,
    /has object\.type "blob"; cannot tell whether it is annotated/,
  );
  assert.match(tagTypeRule({ refs: annotated, currentTag: "v9.9.9" }).error, /no ref for v9\.9\.9/);
  assert.match(tagTypeRule({ refs: annotated, currentTag: "" }).error, /no tag name given/);
});
