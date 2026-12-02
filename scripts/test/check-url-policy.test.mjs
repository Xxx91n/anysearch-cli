// scripts/check-url-policy.mjs: what the exit codes mean (0 one rule / 1 a gate
// wrote its own copy / 2 the check could not run), and the shapes it has to
// catch. The discovery path needs Git; the file-argument path does not, so the
// rules are tested against a throwaway directory without building a repo.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gitEnv } from "../preflight-git.mjs";

const CLI = fileURLToPath(new URL("../check-url-policy.mjs", import.meta.url));

/** Run the guard against one throwaway checkout, by repo-relative file name. */
function check(files, { args = Object.keys(files) } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ans-url-policy-check-"));
  try {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(path.join(dir, path.dirname(name)), { recursive: true });
      writeFileSync(path.join(dir, name), body, "utf8");
    }
    const env = { ...process.env, ANS_CHECK_URL_POLICY_ROOT: dir };
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8", timeout: 60_000 });
    return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const GATE = "apps/plugin/src/hooks/gate.ts";

/** A throwaway git repository with one gate file already staged. */
function repoWith(dir, name, body) {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  writeFileSync(path.join(dir, name), body, "utf8");
  // A pre-push hook exports GIT_DIR/GIT_WORK_TREE; without clearing them `git
  // init` ignores `cwd` and `git add` stages the operator's real checkout.
  const init = spawnSync("git", ["init", "--quiet"], { cwd: dir, encoding: "utf8", env: gitEnv() });
  assert.equal(init.status, 0, init.stderr);
  const add = spawnSync("git", ["add", "--", "."], { cwd: dir, encoding: "utf8", env: gitEnv() });
  assert.equal(add.status, 0, add.stderr);
}

test("a second suffix comparison exits 1 and names the line", () => {
  const run = check({ [GATE]: 'const hit = host === entry || host.endsWith("." + entry);\n' });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /gate\.ts:1: entry-to-host suffix comparison/);
});

test("a second http(s) scan over free text exits 1", () => {
  const run = check({ [GATE]: 'const urls = text.match(/https?:\\/\\/[^\\s"\'<>]+/g) ?? [];\n' });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /gate\.ts:1: http\(s\) scan over free text/);
});

test("a gate that delegates to url-decision passes", () => {
  const run = check({ [GATE]: 'import { decideHost } from "@anysearch-cli/retriever/url-decision";\n' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /1 gate files checked, 0 violations/);
});

test("the owning module may hold both rules, named or discovered", () => {
  const run = check({ "packages/retriever/src/url-decision.ts": 'x.endsWith("." + entry);\n' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /owns both rules/);
});

test("discovery with no Git cannot run, and says so instead of passing", () => {
  const run = check({ [GATE]: "export const x = 1;\n" }, { args: [] });
  assert.equal(run.status, 2, run.stdout + run.stderr);
});

test("an inherited GIT_DIR does not decide which repository is scanned", (t) => {
  // The push gate exports GIT_DIR/GIT_WORK_TREE; a guard that honoured them would
  // list the decoy repository and never see the copy staged in this one.
  const base = mkdtempSync(path.join(os.tmpdir(), "ans-url-policy-gitdir-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "root");
  const decoy = path.join(base, "decoy");
  mkdirSync(root, { recursive: true });
  mkdirSync(decoy, { recursive: true });
  repoWith(root, GATE, 'const hit = host === entry || host.endsWith("." + entry);\n');
  // The decoy holds a clean gate at a path this checkout does not have: listing it
  // instead of the real tree is how a run reports zero violations on the wrong repo.
  repoWith(decoy, "packages/retriever/src/clean.ts", "export const nothing = true;\n");
  const run = spawnSync(process.execPath, [CLI], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      ANS_CHECK_URL_POLICY_ROOT: root,
      GIT_DIR: path.join(decoy, ".git"),
      GIT_WORK_TREE: decoy,
    },
  });
  assert.equal(run.status, 1, String(run.stderr) + String(run.stdout));
  assert.match(String(run.stdout), /gate\.ts:1: entry-to-host suffix comparison/);
});

test("a named file outside the gate directories is skipped, not judged", () => {
  // Discovery never scans this file, so naming it explicitly must not turn it
  // into a violation; the same rule has to answer the same way on both paths.
  const run = check({ "packages/store/src/entity.ts": 'x.endsWith("." + entry);\n' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /no gate files among the named paths/);
});

test("a named file that is not there exits 2", () => {
  const run = check({ [GATE]: "export const x = 1;\n" }, { args: ["apps/plugin/src/hooks/missing.ts"] });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /no such file/);
});
