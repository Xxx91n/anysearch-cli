// scripts/check-version-rules.mjs: the bump-time version gate. One shared strict
// SemVer judge decides the root version, and the shared CHANGELOG parser decides
// the current version section. Exit codes follow gate-script: 0 pass / 1 rule
// violation / 2 unreadable or undecidable.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../check-version-rules.mjs", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

function write(root, rel, content) {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function json(root, rel, value) {
  write(root, rel, JSON.stringify(value, null, 2) + "\n");
}

function changelogFor(version) {
  return [
    "# Changelog",
    "",
    "## Unreleased",
    "",
    "## Unreleased — #999: 旧的未发布条目",
    "",
    "## " + version + " — 2026-01-02（主题）",
    "",
    "这一版改了什么。",
    "",
  ].join("\n");
}

/** A checkout with only the two files the bump check reads. */
function fixture(t, { version = "1.2.3", changelog = changelogFor(version) } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "ans-version-rules-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  json(root, "package.json", { name: "root", private: true, version });
  if (changelog !== null) write(root, "CHANGELOG.md", changelog);
  return root;
}

function run(root, args = []) {
  // Run from the repo root: the test redirect is an environment variable, so a
  // deliberately broken temp package.json is read by the script, not by Node's
  // own startup package lookup.
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, ANS_CHECK_VERSION_RULES_ROOT: root },
  });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

test("passes when the root version is strict SemVer and its section exists", (t) => {
  const result = run(fixture(t));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /root version 1\.2\.3 is strict SemVer/);
  assert.match(result.stdout, /CHANGELOG\.md/);
});

test("--bump is the same bump mode and accepts a pre-release + build version", (t) => {
  const root = fixture(t, { version: "0.4.0-rc.1+build.7" });
  const result = run(root, ["--bump"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /0\.4\.0-rc\.1\+build\.7/);
});

test("Unreleased residue and a version section below it do not block the bump check", (t) => {
  const changelog = [
    "# Changelog",
    "",
    "## Unreleased",
    "",
    "还没发的条目。",
    "",
    "## Unreleased — #1024: 历史条目",
    "",
    "旧格式条目。",
    "",
    "## 1.2.3 — 2026-01-02（主题）",
    "",
    "正文。",
    "",
  ].join("\n");
  const result = run(fixture(t, { changelog }));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stderr, /Unreleased/);
});

test("bad root versions fail the bump check as rule violations", (t) => {
  for (const version of ["01.2.3", "1.2.03", "1.2.3-01", "1.2.3-", "1.2.3+", "1.2"]) {
    const result = run(fixture(t, { version }));
    assert.equal(result.status, 1, version + ": " + result.stdout + result.stderr);
    assert.match(result.stdout, /\[FAIL\] root package\.json: version .* is not strict SemVer/, version);
    assert.doesNotMatch(result.stdout, /no CHANGELOG section/, version);
  }
});

test("a missing current version section fails even when Unreleased exists", (t) => {
  const changelog = "# Changelog\n\n## Unreleased\n\n还没发的条目。\n";
  const result = run(fixture(t, { changelog }));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /\[FAIL\] CHANGELOG\.md: no CHANGELOG section for version 1\.2\.3/);
});

test("duplicate current version sections fail the bump check", (t) => {
  const changelog = [
    "## Unreleased",
    "",
    "## 1.2.3 — 2026-01-02（第一次）",
    "",
    "正文一。",
    "",
    "## 1.2.3 — 2026-01-03（第二次）",
    "",
    "正文二。",
    "",
  ].join("\n");
  const result = run(fixture(t, { changelog }));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /multiple CHANGELOG sections for version 1\.2\.3/);
});

test("a section heading not in `## <version> — <theme>` shape fails the bump check", (t) => {
  for (const heading of ["## 1.2.3", "## 1.2.3 — 2026-01-02", "## 1.2.3 — （）"]) {
    const changelog = heading + "\n\n正文。\n";
    const result = run(fixture(t, { changelog }));
    assert.equal(result.status, 1, heading + ": " + result.stdout + result.stderr);
    assert.match(result.stdout, /no extractable theme/, heading);
  }
});

test("an empty version section body fails the bump check", (t) => {
  const changelog = "## 1.2.3 — 2026-01-02（主题）\n\n## Unreleased\n\n别的。\n";
  const result = run(fixture(t, { changelog }));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /has an empty body/);
});

test("docs-only has no exemption: a checkout with only docs still fails a missing section", (t) => {
  // No workspace package or source file exists at all; the root version moved
  // without its CHANGELOG section, and the check still refuses it.
  const result = run(fixture(t, { changelog: "# Changelog\n\n## Unreleased\n" }));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /no CHANGELOG section for version 1\.2\.3/);
});

test("unreadable inputs and undecidable command lines exit 2", (t) => {
  const missingRoot = mkdtempSync(path.join(os.tmpdir(), "ans-version-rules-no-root-"));
  t.after(() => rmSync(missingRoot, { recursive: true, force: true }));
  write(missingRoot, "CHANGELOG.md", changelogFor("1.2.3"));
  const noRoot = run(missingRoot);
  assert.equal(noRoot.status, 2, noRoot.stdout + noRoot.stderr);
  assert.match(noRoot.stderr, /cannot read the root package\.json/);

  const invalidRoot = fixture(t);
  write(invalidRoot, "package.json", "{ not json\n");
  const badJson = run(invalidRoot);
  assert.equal(badJson.status, 2, badJson.stdout + badJson.stderr);
  assert.match(badJson.stderr, /cannot read the root package\.json/);

  const noVersion = fixture(t);
  json(noVersion, "package.json", { name: "root", private: true });
  const missingVersion = run(noVersion);
  assert.equal(missingVersion.status, 2, missingVersion.stdout + missingVersion.stderr);
  assert.match(missingVersion.stderr, /has no version/);

  const noChangelog = fixture(t, { changelog: null });
  const missingChangelog = run(noChangelog);
  assert.equal(missingChangelog.status, 2, missingChangelog.stdout + missingChangelog.stderr);
  assert.match(missingChangelog.stderr, /cannot read CHANGELOG\.md/);

  const badArgs = run(fixture(t), ["--bogus"]);
  assert.equal(badArgs.status, 2, badArgs.stdout + badArgs.stderr);
  assert.match(badArgs.stderr, /usage: node scripts\/check-version-rules\.mjs/);
});

// The CI mount is a static contract: the check-version-rules step runs right
// after lockstep in check-build and has no `if:`, so a docs-only PR runs it too.
test("ci.yml mounts check-version-rules unconditionally right after lockstep in check-build", () => {
  const lines = readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8").split(/\r?\n/);
  const jobStart = lines.findIndex((line) => /^  check-build:\s*$/.test(line));
  assert.ok(jobStart >= 0, "ci.yml must have a check-build job");
  const jobEnd = lines.findIndex((line, i) => i > jobStart && /^  [A-Za-z0-9_-]+:\s*$/.test(line));
  const jobLines = lines.slice(jobStart, jobEnd < 0 ? lines.length : jobEnd);

  const stepStart = (from, needle) => {
    const at = jobLines.findIndex((line, i) => i >= from && line.trim() === needle);
    assert.ok(at >= 0, "missing ci.yml line: " + needle);
    let start = at;
    while (start > 0 && !/^\s*- /.test(jobLines[start])) start -= 1;
    const indent = jobLines[start].match(/^\s*/)[0];
    let end = start + 1;
    while (end < jobLines.length && !jobLines[end].startsWith(indent + "- ")) end += 1;
    return { start, end, block: jobLines.slice(start, end).join("\n") };
  };

  const lockstep = stepStart(0, "run: node scripts/check-version-lockstep.mjs");
  assert.match(lockstep.block, /Version lockstep check/);

  let rulesStart = lockstep.end;
  const rulesIndent = jobLines[lockstep.start].match(/^\s*/)[0];
  let rulesEnd = rulesStart + 1;
  while (rulesEnd < jobLines.length && !jobLines[rulesEnd].startsWith(rulesIndent + "- ")) rulesEnd += 1;
  const rulesBlock = jobLines.slice(rulesStart, rulesEnd).join("\n");
  assert.match(rulesBlock, /- name: .*Version rules check/, "the check-version-rules step must immediately follow lockstep");
  assert.match(rulesBlock, /run: node scripts\/check-version-rules\.mjs/);
  assert.doesNotMatch(rulesBlock, /^\s*if:/m, "the check-version-rules step must have no if: (docs-only PRs run it too)");
});

// The release smoke gate mounts the same check in step 1a, beside lockstep.
test("ship-gate step 1a calls check-version-rules beside check-version-lockstep", () => {
  const ship = readFileSync(path.join(REPO_ROOT, "scripts/ship-gate.mjs"), "utf8");
  const stepStart = ship.indexOf("function stepStaticAssertions()");
  const step1b = ship.indexOf("// 1b.", stepStart);
  assert.ok(stepStart >= 0 && step1b > stepStart, "ship-gate step 1a block not found");
  const step1a = ship.slice(stepStart, step1b);
  const lockstepAt = step1a.indexOf('runGateScript("scripts/check-version-lockstep.mjs"');
  const rulesAt = step1a.indexOf('runGateScript("scripts/check-version-rules.mjs"');
  assert.ok(lockstepAt >= 0, "ship-gate step 1a must call check-version-lockstep");
  assert.ok(rulesAt > lockstepAt, "ship-gate step 1a must call check-version-rules beside lockstep");
  assert.doesNotMatch(step1a.slice(lockstepAt, rulesAt), /\/\/ 1b/, "check-version-rules must sit in step 1a, not after step 1b");
});
