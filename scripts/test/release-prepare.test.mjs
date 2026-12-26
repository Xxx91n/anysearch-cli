// scripts/release-prepare.mjs: write mode syncs all version targets and checks
// CHANGELOG; read-only mode shares the same checks without touching disk.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { mcpConstants, mcpFile, pluginManifest, relative, versionTargets } from "../version-targets.mjs";

const CLI = fileURLToPath(new URL("../release-prepare.mjs", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

const ALL_TARGETS = versionTargets(REPO_ROOT);
const TARGET_COUNT = ALL_TARGETS.length;
const TARGET_RELS = ALL_TARGETS.map((target) => ({
  kind: target.kind,
  rel: relative(REPO_ROOT, target.file),
}));
const PLUGIN_REL = relative(REPO_ROOT, pluginManifest(REPO_ROOT));
const MCP_REL = relative(REPO_ROOT, mcpFile(REPO_ROOT));
const JSON_TARGETS = TARGET_RELS.filter((target) => target.kind === "json");
const PACKAGE_FILES = JSON_TARGETS.filter((target) => target.rel.endsWith("package.json"));
const VERSION_PATHS = TARGET_RELS.map((target) => target.rel).sort();
const EXPECTED_VERSION_PATHS = [
  "apps/cli/package.json",
  "apps/dsh-plugin/package.json",
  "apps/mcp/package.json",
  "apps/plugin/.claude-plugin/plugin.json",
  "apps/plugin/package.json",
  "package.json",
  "packages/embedding/package.json",
  "packages/kernel/package.json",
  "packages/retriever/package.json",
  "packages/retriever/src/providers/provider-facts.ts",
  "packages/store/package.json",
];

function write(root, rel, content) {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function json(root, rel, value) {
  write(root, rel, JSON.stringify(value, null, 2) + "\n");
}

// Tests run outside GitHub Actions by default; the redirect guard test opts back
// in by passing GITHUB_ACTIONS explicitly.
function childEnv(root, env = {}) {
  const next = { ...process.env };
  delete next.GITHUB_ACTIONS;
  return { ...next, ANS_RELEASE_PREPARE_ROOT: root, ...env };
}

function run(root, args, env = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: childEnv(root, env),
  });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

function changelogWith(version) {
  return [
    "# Changelog",
    "",
    "## Unreleased",
    "",
    "## " + version + " — 2026-12-27（示例主题）",
    "",
    "一句话说清：**这一版改了什么。**",
    "",
  ].join("\n");
}

function fixture(t, { version = "1.2.3", changelog = changelogWith(version) } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "ans-release-prepare-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const target of TARGET_RELS) {
    if (target.kind === "text") {
      write(root, target.rel, 'export const MCP_CLIENT_VERSION = "' + version + '";\n');
    } else if (target.kind === "json") {
      if (target.rel === PLUGIN_REL) {
        json(root, target.rel, { name: "anysearch", version });
      } else if (target.rel.endsWith("package.json")) {
        const name = target.rel === "package.json" ? "root" : "@x/" + path.basename(path.dirname(target.rel));
        json(root, target.rel, { name, private: true, version });
      } else {
        throw new Error("fixture does not know this json version target: " + target.rel);
      }
    } else {
      throw new Error("fixture does not know this version target kind: " + target.kind + " (" + target.rel + ")");
    }
  }
  write(root, "CHANGELOG.md", changelog);
  return root;
}

function versionsOf(root) {
  const found = {};
  const inline = mcpConstants(root);
  for (const { file, message } of inline.unreadable) {
    throw new Error("cannot read " + relative(root, file) + ": " + message);
  }
  const mcpByRel = new Map(inline.found.map(({ file, value }) => [relative(root, file), value]));
  for (const target of TARGET_RELS) {
    if (target.kind === "text") {
      assert.ok(mcpByRel.has(target.rel), "fixture text target has no MCP_CLIENT_VERSION: " + target.rel);
      found[target.rel] = mcpByRel.get(target.rel);
    } else if (target.kind === "json") {
      found[target.rel] = JSON.parse(readFileSync(path.join(root, target.rel), "utf8")).version;
    } else {
      throw new Error("versionsOf does not know this version target kind: " + target.kind + " (" + target.rel + ")");
    }
  }
  return found;
}

test("the repo keeps the accepted version-target layout", () => {
  assert.deepEqual(VERSION_PATHS, EXPECTED_VERSION_PATHS);
  assert.ok(VERSION_PATHS.includes(PLUGIN_REL));
  assert.ok(VERSION_PATHS.includes(MCP_REL));
});

test("root package.json exposes the release:prepare entry", () => {
  const manifest = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(
    manifest.scripts["release:prepare"],
    "node scripts/release-prepare.mjs",
    JSON.stringify(manifest.scripts),
  );
});

test("write mode updates all version targets, passes lockstep, and prints the next steps", (t) => {
  const root = fixture(t, { version: "1.2.3", changelog: changelogWith("1.2.4") });
  const result = run(root, ["1.2.4"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);

  const versions = versionsOf(root);
  assert.equal(Object.keys(versions).length, TARGET_COUNT);
  for (const [rel, version] of Object.entries(versions)) {
    assert.equal(version, "1.2.4", rel);
  }

  const output = result.stdout + result.stderr;
  assert.match(output, new RegExp(TARGET_COUNT + " files updated to 1\\.2\\.4"));
  assert.match(output, /0 violations/);
  assert.match(output, new RegExp(PACKAGE_FILES.length + " package\\.json files"));
  assert.ok(
    result.stdout.includes(
      "git add " + [...VERSION_PATHS, "CHANGELOG.md"].map((rel) => "'" + rel + "'").join(" "),
    ),
    "missing git add command:\n" + result.stdout,
  );
  assert.match(result.stdout, /git commit -m "chore\(release\): 1\.2\.3 → 1\.2\.4"/);
  assert.match(result.stdout, /check-build/);
  assert.match(result.stdout, /ship-gate/);
  assert.match(result.stdout, /pnpm gate/);
  assert.match(result.stdout, /git push origin HEAD/);
  assert.match(result.stdout, /git tag -a v1\.2\.4 && git push origin v1\.2\.4/);
});

test("a missing CHANGELOG section prints the hint and template, leaves CHANGELOG untouched, and exits 1", (t) => {
  const changelog = ["# Changelog", "", "## Unreleased", ""].join("\n");
  const root = fixture(t, { version: "1.2.3", changelog });
  const result = run(root, ["1.2.4"]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), changelog);
  assert.match(result.stderr, /no CHANGELOG section for version 1\.2\.4/);
  assert.match(result.stdout, /CHANGELOG\.md needs a valid section for version 1\.2\.4/);
  assert.match(result.stdout, /## 1\.2\.4 — YYYY-MM-DD（<中文主题>）/);
  assert.match(result.stdout, /一句话说清/);
  // The version bump already happened; the message says so and CHANGELOG was not touched.
  assert.match(result.stderr, /version files were already updated to 1\.2\.4/);
  assert.match(result.stderr, /CHANGELOG\.md was not touched and still needs its section/);
  assert.match(result.stderr, /revert the version files with:/);
  assert.ok(result.stderr.includes("cd '" + root + "' && git checkout -- "), result.stderr);
  assert.ok(
    result.stderr.includes("git checkout -- " + VERSION_PATHS.map((rel) => "'" + rel + "'").join(" ")),
    "missing full rollback command:\n" + result.stderr,
  );
  assert.equal(versionsOf(root)["package.json"], "1.2.4");
  assert.doesNotMatch(result.stdout, /git tag -a/);
});

test("--check is read-only and shares the lockstep and CHANGELOG checks", (t) => {
  const root = fixture(t);
  const before = readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
  const clean = run(root, ["--check"]);
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.match(clean.stdout, /version 1\.2\.3 is ready/);
  assert.equal(readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), before);
  assert.equal(versionsOf(root)["package.json"], "1.2.3");
});

test("--check exits 1 on lockstep drift without rewriting the drifted file", (t) => {
  const root = fixture(t);
  json(root, "apps/cli/package.json", { name: "@x/cli", private: true, version: "1.2.2" });
  const result = run(root, ["--check"]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /\[FAIL\] apps\/cli\/package\.json: version "1\.2\.2" != "1\.2\.3"/);
  assert.equal(JSON.parse(readFileSync(path.join(root, "apps/cli/package.json"), "utf8")).version, "1.2.2");
});

test("--check reports lockstep drift and a missing CHANGELOG section in one run", (t) => {
  const changelog = ["# Changelog", "", "## Unreleased", ""].join("\n");
  const root = fixture(t, { changelog });
  json(root, "apps/cli/package.json", { name: "@x/cli", private: true, version: "1.2.2" });
  const result = run(root, ["--check"]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /\[FAIL\] apps\/cli\/package\.json: version "1\.2\.2" != "1\.2\.3"/);
  assert.match(result.stderr, /no CHANGELOG section for version 1\.2\.3/);
  assert.match(result.stdout, /## 1\.2\.3 — YYYY-MM-DD/);
});

test("--check exits 1 and prints the template when the current version section is missing", (t) => {
  const changelog = ["# Changelog", "", "## Unreleased", ""].join("\n");
  const root = fixture(t, { version: "1.2.3", changelog });
  const result = run(root, ["--check"]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /## 1\.2\.3 — YYYY-MM-DD/);
  assert.equal(readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), changelog);
  assert.equal(versionsOf(root)["package.json"], "1.2.3");
});

test("omitting the version reads the root version and only checks", (t) => {
  const drifted = fixture(t);
  json(drifted, "packages/kernel/package.json", { name: "@x/kernel", private: true, version: "1.2.2" });
  const failed = run(drifted, []);
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.equal(JSON.parse(readFileSync(path.join(drifted, "packages/kernel/package.json"), "utf8")).version, "1.2.2");

  const clean = fixture(t);
  const passed = run(clean, []);
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.match(passed.stdout, /version 1\.2\.3 is ready/);
});

test("strict SemVer rejects bad versions before any write", (t) => {
  const root = fixture(t);
  const changelog = readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
  for (const version of ["01.2.3", "1.2.03", "1.2.3-", "1.2.3-01", "1.2.3+", "1.2", "v1.2.3", "not-a-version"]) {
    const result = run(root, [version]);
    assert.equal(result.status, 2, version + ": " + result.stdout + result.stderr);
    assert.match(result.stderr, /is not a version/);
    assert.deepEqual(Object.values(versionsOf(root)), Array(TARGET_COUNT).fill("1.2.3"), version + " wrote a version target");
    assert.equal(readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), changelog);
  }
  const badRoot = fixture(t, { version: "01.2.3" });
  const rootCheck = run(badRoot, ["--check"]);
  assert.equal(rootCheck.status, 2, rootCheck.stdout + rootCheck.stderr);
  assert.match(rootCheck.stderr, /is not a version/);
});

test("write mode passes through a sync-version failure instead of printing the next steps", (t) => {
  const missing = fixture(t);
  rmSync(path.join(missing, "apps/plugin/.claude-plugin/plugin.json"));
  const failed = run(missing, ["9.9.9"]);
  assert.equal(failed.status, 2, failed.stdout + failed.stderr);
  assert.match(failed.stderr, /cannot read apps\/plugin\/\.claude-plugin\/plugin\.json/);
  assert.doesNotMatch(failed.stdout, /git tag -a/);

  // sync-version writes the versions, then lockstep fails on an unrelated rule;
  // the prepare script forwards the lockstep exit code (1), not 0.
  const drifted = fixture(t);
  json(drifted, "apps/cli/package.json", {
    name: "@x/cli",
    private: false,
    version: "1.2.3",
    engines: { node: ">=20.0.0" },
  });
  const lockstepRed = run(drifted, ["9.9.9"]);
  assert.equal(lockstepRed.status, 1, lockstepRed.stdout + lockstepRed.stderr);
  assert.match(lockstepRed.stdout, /\[FAIL\] apps\/cli\/package\.json: engines\.node/);
  assert.equal(versionsOf(drifted)["package.json"], "9.9.9");
  assert.doesNotMatch(lockstepRed.stdout, /git tag -a/);
});

test("an unreadable CHANGELOG exits 2", (t) => {
  const root = fixture(t);
  rmSync(path.join(root, "CHANGELOG.md"));
  const result = run(root, ["--check"]);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /cannot read CHANGELOG\.md/);
});

test("the test-only ROOT redirect is refused under GitHub Actions", (t) => {
  const root = fixture(t);
  const result = run(root, ["--check"], { GITHUB_ACTIONS: "true" });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /ANS_RELEASE_PREPARE_ROOT is a test-only redirect/);
  assert.match(result.stderr, /unset it, check git status, then rerun pnpm release:prepare/);
});

test("an empty CHANGELOG section fails closed and still prints the template", (t) => {
  const changelog = ["# Changelog", "", "## 1.2.3 — 2026-12-27（示例主题）", ""].join("\n");
  const root = fixture(t, { version: "1.2.3", changelog });
  const result = run(root, ["--check"]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /CHANGELOG\.md: CHANGELOG section for version 1\.2\.3 has an empty body/);
  assert.match(result.stdout, /## 1\.2\.3 — YYYY-MM-DD/);
});

test("the script still runs when invoked through a symlink", (t) => {
  const root = fixture(t);
  const link = path.join(root, "release-prepare-link.mjs");
  try {
    symlinkSync(CLI, link);
  } catch (error) {
    if (process.platform === "win32" && (error.code === "EPERM" || error.code === "EACCES")) {
      t.skip("Windows symlink needs developer mode or privileges");
      return;
    }
    throw error;
  }
  const result = spawnSync(process.execPath, [link, "--check"], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: childEnv(root),
  });
  assert.equal(result.status, 0, String(result.stdout) + String(result.stderr));
  assert.match(String(result.stdout), /version 1\.2\.3 is ready/);
});

test("bad arguments exit 2 and --help exits 0", (t) => {
  const root = fixture(t);
  const unknown = run(root, ["--bogus"]);
  assert.equal(unknown.status, 2, unknown.stdout + unknown.stderr);
  assert.match(unknown.stderr, /unknown option --bogus/);
  const extra = run(root, ["1.2.4", "1.2.5"]);
  assert.equal(extra.status, 2, extra.stdout + extra.stderr);
  assert.match(extra.stderr, /unexpected argument 1\.2\.5/);
  const checkWithVersion = run(root, ["--check", "1.2.4"]);
  assert.equal(checkWithVersion.status, 2, checkWithVersion.stdout + checkWithVersion.stderr);
  assert.match(checkWithVersion.stderr, /--check takes no version/);
  const empty = run(root, [""]);
  assert.equal(empty.status, 2, empty.stdout + empty.stderr);
  assert.match(empty.stderr, /empty version argument/);
  const unknownBeforeHelp = run(root, ["--bogus", "--help"]);
  assert.equal(unknownBeforeHelp.status, 2, unknownBeforeHelp.stdout + unknownBeforeHelp.stderr);
  assert.match(unknownBeforeHelp.stderr, /unknown option --bogus/);
  const help = run(root, ["--help"]);
  assert.equal(help.status, 0, help.stdout + help.stderr);
  assert.match(help.stdout, /pnpm release:prepare \[version\]/);
});

test("leading pnpm -- separators are stripped before flags", (t) => {
  const root = fixture(t);
  for (const args of [["--", "--help"], ["--", "--check"], ["--", "--", "--help"]]) {
    const result = run(root, args);
    assert.equal(result.status, 0, JSON.stringify(args) + ": " + result.stdout + result.stderr);
  }
});
