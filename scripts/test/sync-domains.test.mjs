// scripts/sync-domains.mjs: copy root domains/*.toml into one package's
// domains/ dir, and refuse every target that the destructive rmSync must not
// touch. Each case copies the script into a temp checkout, so the real
// "root = one level above the script" path is the one under test.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../sync-domains.mjs", import.meta.url));

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "ans-sync-domains-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "domains"));
  writeFileSync(path.join(root, "domains", "default.toml"), '[domain]\nname = "default"\n');
  writeFileSync(path.join(root, "domains", "docs.toml"), '[domain]\nname = "docs"\n');
  writeFileSync(path.join(root, "domains", "notes.txt"), "not a toml");
  mkdirSync(path.join(root, "apps", "cli"), { recursive: true });
  writeFileSync(path.join(root, "apps", "cli", "package.json"), '{"name":"@x/cli"}\n');
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  copyFileSync(CLI, path.join(root, "scripts", "sync-domains.mjs"));
  return root;
}

function run(root, args) {
  const script = path.join(root, "scripts", "sync-domains.mjs");
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

test("copies only .toml and clears the target's stale files", (t) => {
  const root = fixture(t);
  const dst = path.join(root, "apps", "cli", "domains");
  mkdirSync(dst, { recursive: true });
  writeFileSync(path.join(dst, "stale.txt"), "old");

  const result = run(root, ["apps/cli/domains"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /2 toml\(s\)/);
  assert.deepEqual(readdirSync(dst).sort(), ["default.toml", "docs.toml"]);
});

test("rejects a missing target", (t) => {
  const root = fixture(t);
  const result = run(root, []);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing target dir/);
});

test("rejects the repo root, the source dir, and a target without a package", (t) => {
  const root = fixture(t);
  mkdirSync(path.join(root, "apps", "nope"), { recursive: true });
  for (const target of [".", "apps/cli/..", "domains", "apps/cli", "apps/nope/domains"]) {
    const result = run(root, [target]);
    assert.equal(result.status, 1, target + " should be refused");
    assert.match(result.stderr, /refusing target/, target);
  }
  assert.equal(readdirSync(path.join(root, "domains")).length, 3, "the source dir survives");
});

test("rejects a target outside the repo root", (t) => {
  const root = fixture(t);
  const outside = mkdtempSync(path.join(os.tmpdir(), "ans-sync-domains-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const result = run(root, [path.join(outside, "domains")]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /refusing target/);
});
