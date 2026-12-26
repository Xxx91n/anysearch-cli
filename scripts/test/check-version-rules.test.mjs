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
import { resolveYaml } from "../check-workflows.mjs";
import { FAMILY_PATTERN } from "../check-runs-verdict.mjs";
import { fetchTagFacts } from "../tag-gate-facts.mjs";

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

function run(root) {
  // Run from the repo root: the test redirect is an environment variable, so a
  // deliberately broken temp package.json is read by the script, not by Node's
  // own startup package lookup.
  const result = spawnSync(process.execPath, [SCRIPT], {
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

test("accepts a pre-release + build version in the root manifest", (t) => {
  const root = fixture(t, { version: "0.4.0-rc.1+build.7" });
  const result = run(root);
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
  for (const version of ["01.2.3", "1.2", "1.2.3-", "1.2.3+"]) {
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

test("unreadable inputs exit 2", (t) => {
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
});

// The CI mount is a static contract: the check-version-rules step runs right
// after lockstep in check-build and has no `if:`, so a docs-only PR runs it too.
test("ci.yml mounts check-version-rules unconditionally right after lockstep in check-build", () => {
  const lines = readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8").split(/\r?\n/);
  const jobStart = lines.findIndex((line) => /^  check-build:\s*$/.test(line));
  assert.ok(jobStart >= 0, "ci.yml must have a check-build job");
  const jobEnd = lines.findIndex((line, i) => i > jobStart && /^  [A-Za-z0-9_-]+:\s*$/.test(line));
  const jobLines = lines.slice(jobStart, jobEnd < 0 ? lines.length : jobEnd);

  const indentOf = (line) => line.match(/^\s*/)[0].length;
  const stepForRun = (pattern, label) => {
    const runAt = jobLines.findIndex((line) => pattern.test(line));
    assert.ok(runAt >= 0, "ci.yml must run " + label);
    let start = runAt;
    while (start > 0 && !/^\s*-\s/.test(jobLines[start])) start -= 1;
    const stepIndent = indentOf(jobLines[start]);
    let end = runAt + 1;
    while (end < jobLines.length) {
      const line = jobLines[end];
      if (line.trim() !== "" && !line.trim().startsWith("#") && indentOf(line) <= stepIndent) break;
      end += 1;
    }
    return { start, end, block: jobLines.slice(start, end).join("\n") };
  };

  const lockstep = stepForRun(
    /^\s*(?:-\s+)?run:\s*['"]?node\s+scripts\/check-version-lockstep\.mjs['"]?\s*$/,
    "scripts/check-version-lockstep.mjs",
  );
  const rules = stepForRun(
    /^\s*(?:-\s+)?run:\s*['"]?node\s+scripts\/check-version-rules\.mjs['"]?\s*$/,
    "scripts/check-version-rules.mjs",
  );
  assert.equal(rules.start, lockstep.end, "check-version-rules step must immediately follow lockstep");
  assert.doesNotMatch(rules.block, /^\s*if:/m, "the check-version-rules step must have no if: (docs-only PRs run it too)");
});

// The release smoke gate mounts the same check beside lockstep inside step 1a.
test("ship-gate calls check-version-rules beside check-version-lockstep", () => {
  const lines = readFileSync(path.join(REPO_ROOT, "scripts/ship-gate.mjs"), "utf8").split(/\r?\n/);
  const fnStart = lines.findIndex((line) => /^function stepStaticAssertions\(\)/.test(line));
  assert.ok(fnStart >= 0, "ship-gate must define stepStaticAssertions");

  const lockstepAt = lines.findIndex((line, i) => i > fnStart && line.includes('runGateScript("scripts/check-version-lockstep.mjs"'));
  assert.ok(lockstepAt > fnStart, "step 1a must call check-version-lockstep");
  const nextFnAt = lines.findIndex((line, i) => i > lockstepAt && /^(?:async\s+)?function\s+/.test(line));
  const fnLimit = nextFnAt < 0 ? lines.length : nextFnAt;
  const nextCallAt = lines.findIndex((line, i) => i > lockstepAt && i < fnLimit && line.includes("runGateScript("));
  assert.ok(
    nextCallAt > lockstepAt && nextCallAt < fnLimit && lines[nextCallAt].includes('runGateScript("scripts/check-version-rules.mjs"'),
    "check-version-rules must be the next runGateScript call beside lockstep inside stepStaticAssertions",
  );
});

// ---- tag mode (--tag): the five tag-time rules --------------------------------

const SHA = "0123456789abcdef0123456789abcdef01234567";

function tagFacts({ tags, status = "ahead" } = {}) {
  return {
    tags: tags ?? [
      { ref: "refs/tags/v1.2.2", object: { type: "commit" } },
      { ref: "refs/tags/v1.2.3", object: { type: "tag" } },
    ],
    compare: { status },
  };
}

/** Run `--tag` against a throwaway checkout with injected gh facts. */
function runTag(root, facts, env = {}) {
  const factsPath = path.join(root, "tag-facts.json");
  if (facts !== null) {
    writeFileSync(factsPath, typeof facts === "string" ? facts : JSON.stringify(facts) + "\n");
  }
  const result = spawnSync(process.execPath, [SCRIPT, "--tag"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      ANS_CHECK_VERSION_RULES_ROOT: root,
      ANS_CHECK_VERSION_RULES_FACTS: facts === null ? "" : factsPath,
      GITHUB_REF_NAME: "v1.2.3",
      GITHUB_SHA: SHA,
      GITHUB_REPOSITORY: "Xxx91n/anysearch-cli",
      ...env,
    },
  });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

test("tag mode passes when all five rules hold", (t) => {
  const result = runTag(fixture(t), tagFacts());
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /tag v1\.2\.3 passes the five tag version rules/);
  assert.match(result.stdout, /root version 1\.2\.3/);
});

test("tag mode rule 1 rejects a root version that is not strict SemVer", (t) => {
  const result = runTag(fixture(t, { version: "01.2.3" }), tagFacts());
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /\[FAIL\] root package\.json: version "01\.2\.3" is not strict SemVer/);
  assert.doesNotMatch(result.stdout, /no CHANGELOG section/);
});

test("tag mode rule 2 rejects a root version not greater than an earlier v* tag", (t) => {
  const facts = tagFacts({
    tags: [
      { ref: "refs/tags/v1.3.0", object: { type: "tag" } },
      { ref: "refs/tags/v1.2.3", object: { type: "tag" } },
    ],
  });
  const result = runTag(fixture(t), facts);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(
    result.stdout,
    /\[FAIL\] root version 1\.2\.3 is not greater than the previous v\* tag version 1\.3\.0/,
  );
});

test("tag mode rule 3 rejects a tag commit that is not an ancestor of main", (t) => {
  for (const status of ["behind", "diverged"]) {
    const result = runTag(fixture(t), tagFacts({ status }));
    assert.equal(result.status, 1, status + ": " + result.stdout + result.stderr);
    assert.match(
      result.stdout,
      new RegExp("\\[FAIL\\] tag v1\\.2\\.3 commit is not an ancestor of main \\(compare status " + status + "\\)"),
      status,
    );
  }
});

test("tag mode rule 4 rejects a lightweight tag", (t) => {
  const facts = tagFacts({
    tags: [
      { ref: "refs/tags/v1.2.2", object: { type: "tag" } },
      { ref: "refs/tags/v1.2.3", object: { type: "commit" } },
    ],
  });
  const result = runTag(fixture(t), facts);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(
    result.stdout,
    /\[FAIL\] tag v1\.2\.3 is a lightweight tag \(object\.type commit\); release tags must be annotated/,
  );
});

test("tag mode rule 5 rejects a missing CHANGELOG section for the root version", (t) => {
  const result = runTag(fixture(t, { changelog: "# Changelog\n\n## Unreleased\n\n还没发的条目。\n" }), tagFacts());
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /\[FAIL\] CHANGELOG\.md: no CHANGELOG section for version 1\.2\.3/);
});

test("tag mode passes a rerun of the same tag because the current tag is excluded", (t) => {
  // v1.2.3 equals the root version and would fail the comparison if it were not excluded.
  const facts = tagFacts({
    tags: [
      { ref: "refs/tags/v1.2.2", object: { type: "tag" } },
      { ref: "refs/tags/v1.2.3", object: { type: "tag" } },
    ],
  });
  const result = runTag(fixture(t), facts);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /passes the five tag version rules/);
});

test("tag mode passes a tag placed several commits after the bump commit", (t) => {
  // No bump-commit diff check: the root version is 1.2.3 and the tag merely
  // points at a later commit on main (compare ahead), so the tag passes.
  const result = runTag(fixture(t), tagFacts({ status: "ahead" }));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /passes the five tag version rules/);
});

test("tag mode passes identical compare status and a first release with no earlier v* tag", (t) => {
  const facts = tagFacts({
    tags: [{ ref: "refs/tags/v1.2.3", object: { type: "tag" } }],
    status: "identical",
  });
  const result = runTag(fixture(t), facts);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /passes the five tag version rules/);
});

test("tag mode leaves Unreleased residue alone", (t) => {
  const result = runTag(fixture(t), tagFacts());
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /Unreleased/);
});

test("tag mode exits 2 when a rule cannot be determined", (t) => {
  const noCompare = runTag(fixture(t), tagFacts({ status: "mystery" }));
  assert.equal(noCompare.status, 2, noCompare.stdout + noCompare.stderr);
  assert.match(noCompare.stderr, /compare status for tag v1\.2\.3 is "mystery"; cannot tell whether the tag commit is on main/);

  const noCurrentRef = runTag(fixture(t), tagFacts({
    tags: [{ ref: "refs/tags/v1.2.2", object: { type: "tag" } }],
  }));
  assert.equal(noCurrentRef.status, 2, noCurrentRef.stdout + noCurrentRef.stderr);
  assert.match(noCurrentRef.stderr, /the repository tag list has no ref for v1\.2\.3/);

});

test("tag mode exits 2 when a v* tag is not strict SemVer and the previous version cannot be determined", (t) => {
  const facts = tagFacts({
    tags: [
      { ref: "refs/tags/vnext", object: { type: "tag" } },
      { ref: "refs/tags/v1.2.2", object: { type: "tag" } },
      { ref: "refs/tags/v1.2.3", object: { type: "tag" } },
    ],
  });
  const result = runTag(fixture(t), facts);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /tag vnext is not v<strict SemVer> — cannot tell which tag version came before v1\.2\.3/);
});

test("tag mode exits 2 when gh facts or required inputs cannot be read", (t) => {
  const missingFile = runTag(fixture(t), tagFacts(), { ANS_CHECK_VERSION_RULES_FACTS: path.join(os.tmpdir(), "does-not-exist-facts.json") });
  assert.equal(missingFile.status, 2, missingFile.stdout + missingFile.stderr);
  assert.match(missingFile.stderr, /cannot read tag facts file/);

  const badJson = runTag(fixture(t), "{ not json\n");
  assert.equal(badJson.status, 2, badJson.stdout + badJson.stderr);
  assert.match(badJson.stderr, /is not JSON/);

  const badShape = runTag(fixture(t), { tags: "nope" });
  assert.equal(badShape.status, 2, badShape.stdout + badShape.stderr);
  assert.match(badShape.stderr, /must hold \{ tags: \[\.\.\.\], compare: \{ status \} \}/);

  const noRef = runTag(fixture(t), tagFacts(), { GITHUB_REF_NAME: "" });
  assert.equal(noRef.status, 2, noRef.stdout + noRef.stderr);
  assert.match(noRef.stderr, /GITHUB_REF_NAME is empty/);

  const noSha = runTag(fixture(t), tagFacts(), { GITHUB_SHA: "" });
  assert.equal(noSha.status, 2, noSha.stdout + noSha.stderr);
  assert.match(noSha.stderr, /GITHUB_SHA is empty/);

  const noChangelog = runTag(fixture(t, { changelog: null }), tagFacts());
  assert.equal(noChangelog.status, 2, noChangelog.stdout + noChangelog.stderr);
  assert.match(noChangelog.stderr, /cannot read CHANGELOG\.md/);

  const brokenRoot = fixture(t);
  write(brokenRoot, "package.json", "{ not json\n");
  const badManifest = runTag(brokenRoot, tagFacts());
  assert.equal(badManifest.status, 2, badManifest.stdout + badManifest.stderr);
  assert.match(badManifest.stderr, /cannot read the root package\.json/);
});

test("tag mode reports a definite violation as exit 1 even when another rule is undecidable", (t) => {
  const facts = tagFacts({
    tags: [
      { ref: "refs/tags/v1.2.2", object: { type: "tag" } },
      { ref: "refs/tags/v1.2.3", object: { type: "commit" } },
    ],
    status: "mystery",
  });
  const result = runTag(fixture(t), facts);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /\[FAIL\] tag v1\.2\.3 is a lightweight tag/);
  assert.match(result.stderr, /compare status for tag v1\.2\.3 is "mystery"/);
});

test("tag mode rejects unknown arguments as unable to determine", (t) => {
  const result = spawnSync(process.execPath, [SCRIPT, "--bogus"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, ANS_CHECK_VERSION_RULES_ROOT: fixture(t) },
  });
  assert.equal(result.status, 2, String(result.stdout) + String(result.stderr));
  assert.match(String(result.stderr), /usage: node scripts\/check-version-rules\.mjs \[--tag\]/);
});

test("fetchTagFacts asks gh api for v* tag refs and <sha>...main, flattening pages", () => {
  const calls = [];
  const runGh = (args) => {
    calls.push(args);
    if (args[0].includes("matching-refs")) {
      return {
        status: 0,
        stdout: JSON.stringify([
          [{ ref: "refs/tags/v1.2.2", object: { type: "commit" } }],
          [{ ref: "refs/tags/v1.2.3", object: { type: "tag" } }],
        ]),
        stderr: "",
      };
    }
    return { status: 0, stdout: JSON.stringify({ status: "ahead", ahead_by: 4 }), stderr: "" };
  };
  const result = fetchTagFacts({ repo: "Xxx91n/anysearch-cli", sha: SHA, runGh });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.facts.tags.map((entry) => entry.ref), ["refs/tags/v1.2.2", "refs/tags/v1.2.3"]);
  assert.deepEqual(result.facts.compare, { status: "ahead" });
  assert.deepEqual(calls, [
    ["repos/Xxx91n/anysearch-cli/git/matching-refs/tags/v", "--paginate", "--slurp"],
    ["repos/Xxx91n/anysearch-cli/compare/" + SHA + "...main", "--jq", "{status: .status}"],
  ]);
});

test("fetchTagFacts reports gh failures, unexpected shapes and missing inputs as errors", () => {
  const tagsFail = fetchTagFacts({
    repo: "o/r",
    sha: SHA,
    runGh: () => ({ status: 1, stdout: "", stderr: "HTTP 502: bad gateway", error: undefined }),
  });
  assert.match(tagsFail.error, /gh api git\/matching-refs\/tags\/v exited 1: HTTP 502/);

  const compareFail = fetchTagFacts({
    repo: "o/r",
    sha: SHA,
    runGh: (args) => (args[0].includes("matching-refs")
      ? { status: 0, stdout: "[]", stderr: "" }
      : { status: 0, stdout: "{ not json", stderr: "" }),
  });
  assert.match(compareFail.error, /compare\/<sha>\.\.\.main did not return JSON/);

  const badShape = fetchTagFacts({
    repo: "o/r",
    sha: SHA,
    runGh: () => ({ status: 0, stdout: JSON.stringify({ message: "Not Found" }), stderr: "" }),
  });
  assert.match(badShape.error, /matching-refs\/tags\/v returned an unexpected shape/);

  const noStart = fetchTagFacts({
    repo: "o/r",
    sha: SHA,
    runGh: () => ({ status: null, stdout: "", stderr: "", error: new Error("spawn gh ENOENT") }),
  });
  assert.match(noStart.error, /could not run: spawn gh ENOENT/);

  assert.match(fetchTagFacts({ repo: "", sha: SHA, runGh: () => ({}) }).error, /GITHUB_REPOSITORY is empty/);
  assert.match(fetchTagFacts({ repo: "o/r", sha: "", runGh: () => ({}) }).error, /GITHUB_SHA is empty/);
});

test("release.yml runs check-version-rules --tag as a plain step before wait-on-check-action and keeps the locked shape", () => {
  const YAML = resolveYaml(REPO_ROOT);
  assert.ok(YAML, "yaml parser missing; release workflow assertions cannot run");
  const doc = YAML.parse(readFileSync(path.join(REPO_ROOT, ".github/workflows/release.yml"), "utf8"));
  const job = doc.jobs["release-gate"];
  const steps = job.steps;

  const rulesAt = steps.findIndex(
    (step) => typeof step?.run === "string" && step.run.trim() === "node scripts/check-version-rules.mjs --tag",
  );
  assert.ok(rulesAt >= 0, "release-gate must run check-version-rules --tag");
  assert.equal(steps[rulesAt].uses, undefined, "the tag rules step is a plain run: step");
  assert.equal(steps[rulesAt].if, undefined, "the tag rules step must be unconditional");
  assert.equal(steps[rulesAt].env?.GH_TOKEN, "${{ secrets.GITHUB_TOKEN }}");

  const waitAt = steps.findIndex(
    (step) => typeof step?.uses === "string" && step.uses.includes("wait-on-check-action"),
  );
  assert.ok(waitAt > rulesAt, "the tag rules step must run before wait-on-check-action");

  // Locked shapes stay untouched: shallow checkout, one check-regexp step on the
  // Release workflow, tag-push-only trigger, the same job permissions, and the
  // ledger/eval legs still present after the wait.
  const checkout = steps.find((step) => typeof step?.uses === "string" && step.uses.startsWith("actions/checkout@"));
  assert.ok(checkout, "release-gate still checks out the tagged tree");
  assert.equal(checkout.with?.["fetch-depth"], undefined, "checkout fetch-depth must not change");
  assert.deepEqual(doc.on?.push?.tags, ["v*"]);
  assert.equal(doc.on?.workflow_dispatch, undefined);
  assert.deepEqual(job.permissions, { contents: "write", checks: "read", issues: "write" });
  assert.deepEqual(doc.jobs.publish.permissions, { "id-token": "write", contents: "read" });
  assert.equal(doc.jobs.publish.needs, "release-gate");

  const regexpSteps = steps.filter((step) => typeof step?.with?.["check-regexp"] === "string");
  assert.equal(regexpSteps.length, 1, "release-gate keeps exactly one check-regexp wait step");
  assert.equal(regexpSteps[0].with["check-regexp"], FAMILY_PATTERN, "check-regexp stays locked to the five families");
  assert.equal(regexpSteps[0].with["running-workflow-name"], "Release");
  assert.ok(waitAt > rulesAt);
  const runText = steps.map((step) => step?.run ?? "").join("\n");
  assert.ok(runText.includes("node scripts/release-gate.mjs --pre-tag"));
  assert.ok(runText.includes("node scripts/release-gate.mjs --post-tag"));
  assert.ok(runText.includes("git push origin HEAD:refs/heads/release-ledger"));
});
