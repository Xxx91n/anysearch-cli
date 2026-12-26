// scripts/sync-version.mjs: write every committed version copy from one value,
// and fail closed when --check finds drift or a target cannot be read.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { makeReadOnly } from "./permissions-fixture.mjs";

const CLI = fileURLToPath(new URL("../sync-version.mjs", import.meta.url));

function write(root, rel, content) {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function json(root, rel, value) {
  write(root, rel, JSON.stringify(value, null, 2) + "\n");
}

function run(root, args) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, ANS_SYNC_VERSION_ROOT: root },
  });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

/** A clean checkout with three manifests, the plugin manifest and the MCP constant. */
function fixture(t, version = "1.2.3") {
  const root = mkdtempSync(path.join(os.tmpdir(), "ans-sync-version-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  json(root, "package.json", { name: "root", private: true, version });
  json(root, "apps/cli/package.json", { name: "@x/cli", private: true, version });
  json(root, "packages/kernel/package.json", { name: "@x/kernel", private: true, version });
  json(root, "apps/plugin/.claude-plugin/plugin.json", { name: "anysearch", version });
  write(root, "packages/retriever/src/providers/provider-facts.ts", `export const MCP_CLIENT_VERSION = "${version}";\n`);
  return root;
}

test("--check delegates to the lockstep check", (t) => {
  const result = run(fixture(t), ["--check"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /3 package\.json files, 1 MCP client version, 1 plugin\.json checked, 0 violations/);
});

test("writing a new version updates every target and the lockstep check passes", (t) => {
  const root = fixture(t);
  const result = run(root, ["9.9.9"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  for (const rel of ["package.json", "apps/cli/package.json", "packages/kernel/package.json", "apps/plugin/.claude-plugin/plugin.json"]) {
    assert.equal(JSON.parse(readFileSync(path.join(root, rel), "utf8")).version, "9.9.9", rel);
  }
  assert.match(readFileSync(path.join(root, "packages/retriever/src/providers/provider-facts.ts"), "utf8"), /MCP_CLIENT_VERSION = "9\.9\.9"/);
  assert.equal(run(root, ["--check"]).status, 0);
});

test("--check exits 1 when the lockstep check finds drift", (t) => {
  const root = fixture(t);
  json(root, "apps/cli/package.json", { name: "@x/cli", private: true, version: "1.2.2" });
  const result = run(root, ["--check"]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /\[FAIL\] apps\/cli\/package\.json: version "1\.2\.2" != "1\.2\.3"/);
});

test("a missing target exits 2 before writing any manifest", (t) => {
  const root = fixture(t);
  rmSync(path.join(root, "apps/plugin/.claude-plugin/plugin.json"));
  const result = run(root, ["9.9.9"]);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /cannot read apps\/plugin\/\.claude-plugin\/plugin\.json/);
  for (const rel of ["package.json", "apps/cli/package.json", "packages/kernel/package.json"]) {
    assert.equal(JSON.parse(readFileSync(path.join(root, rel), "utf8")).version, "1.2.3", rel);
  }
});

test("a manifest with no version exits 2 before writing any other target", (t) => {
  const root = fixture(t);
  json(root, "apps/cli/package.json", { name: "@x/cli", private: true });
  const result = run(root, ["9.9.9"]);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /no version field in apps\/cli\/package\.json/);
  assert.equal(JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version, "1.2.3");
  assert.equal(JSON.parse(readFileSync(path.join(root, "packages/kernel/package.json"), "utf8")).version, "1.2.3");
});

test("a second MCP_CLIENT_VERSION copy exits 2 before writing", (t) => {
  const root = fixture(t);
  write(root, "packages/retriever/src/providers/other.ts", 'export const MCP_CLIENT_VERSION = "1.2.3";\n');
  const result = run(root, ["9.9.9"]);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /second MCP_CLIENT_VERSION copy in packages\/retriever\/src\/providers\/other\.ts/);
  assert.equal(JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version, "1.2.3");
});

test("a write failure names the file and reports what was already written", (t) => {
  const root = fixture(t);
  const file = path.join(root, "apps/cli/package.json");
  const restore = makeReadOnly(t, file);
  if (!restore) return;
  try {
    const result = run(root, ["9.9.9"]);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /cannot write apps\/cli\/package\.json/);
    assert.match(result.stderr, /written: package\.json/);
    const notWritten = result.stderr.split("\n").find((line) => line.includes("not written:"));
    assert.ok(notWritten, result.stderr);
    const pending = notWritten.split("not written: ")[1].split(", ").map((entry) => entry.trim());
    assert.ok(!pending.includes("package.json"), "already written root must not be pending: " + notWritten);
    assert.ok(pending.includes("apps/cli/package.json"), notWritten);
    assert.ok(pending.includes("packages/kernel/package.json"), notWritten);
    assert.ok(pending.includes("packages/retriever/src/providers/provider-facts.ts"), notWritten);
    assert.equal(JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version, "9.9.9");
    assert.equal(JSON.parse(readFileSync(path.join(root, "packages/kernel/package.json"), "utf8")).version, "1.2.3");
    assert.equal(JSON.parse(readFileSync(path.join(root, "apps/plugin/.claude-plugin/plugin.json"), "utf8")).version, "1.2.3");
    assert.match(readFileSync(path.join(root, "packages/retriever/src/providers/provider-facts.ts"), "utf8"), /MCP_CLIENT_VERSION = "1\.2\.3"/);
  } finally {
    restore();
  }
});

test("a write failure on the first target reports written: none", (t) => {
  const root = fixture(t);
  const file = path.join(root, "package.json");
  const restore = makeReadOnly(t, file);
  if (!restore) return;
  try {
    const result = run(root, ["9.9.9"]);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /cannot write package\.json/);
    assert.match(result.stderr, /written: none; not written: package\.json/);
    for (const rel of ["package.json", "apps/cli/package.json", "packages/kernel/package.json", "apps/plugin/.claude-plugin/plugin.json"]) {
      assert.equal(JSON.parse(readFileSync(path.join(root, rel), "utf8")).version, "1.2.3", rel);
    }
    assert.match(readFileSync(path.join(root, "packages/retriever/src/providers/provider-facts.ts"), "utf8"), /MCP_CLIENT_VERSION = "1\.2\.3"/);
  } finally {
    restore();
  }
});

test("an invalid version and --check with a version both exit 2", (t) => {
  const root = fixture(t);
  assert.equal(run(root, ["not-a-version"]).status, 2);
  assert.equal(run(root, ["--check", "9.9.9"]).status, 2);
});

test("--check rejects a consistently bad root version instead of passing lockstep alone", (t) => {
  const root = fixture(t, "01.2.3");
  const result = run(root, ["--check"]);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /"01\.2\.3" is not a version/);
});

test("strict SemVer rejects bad versions before writing any file", (t) => {
  const root = fixture(t);
  for (const version of ["01.2.3", "1.2.03", "1.2.3-", "1.2.3-01", "1.2.3+", "1.2", "v1.2.3"]) {
    const result = run(root, [version]);
    assert.equal(result.status, 2, version + ": " + result.stdout + result.stderr);
    assert.match(result.stderr, /is not a version/);
    for (const rel of ["package.json", "apps/cli/package.json", "packages/kernel/package.json", "apps/plugin/.claude-plugin/plugin.json"]) {
      assert.equal(JSON.parse(readFileSync(path.join(root, rel), "utf8")).version, "1.2.3", version + " wrote " + rel);
    }
    assert.match(
      readFileSync(path.join(root, "packages/retriever/src/providers/provider-facts.ts"), "utf8"),
      /MCP_CLIENT_VERSION = "1\.2\.3"/,
      version + " wrote the MCP constant",
    );
  }
});
