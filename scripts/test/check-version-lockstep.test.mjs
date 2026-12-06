// scripts/check-version-lockstep.mjs: what the exit codes mean (0 clean /
// 1 drift / 2 the check could not run or had nothing to check), which files
// discovery covers, and the drift each target has to catch.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { NODE_FLOOR } from "../runtime-floor.mjs";

const CLI = fileURLToPath(new URL("../check-version-lockstep.mjs", import.meta.url));

function write(root, rel, content) {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function json(root, rel, value) {
  write(root, rel, JSON.stringify(value, null, 2) + "\n");
}

function check(root) {
  const result = spawnSync(process.execPath, [CLI], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, ANS_CHECK_VERSION_LOCKSTEP_ROOT: root },
  });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

/** A clean checkout: root, one published app, one private package, both inline copies. */
function fixture(t, overrides = {}) {
  const {
    version = "1.2.3",
    cliVersion = version,
    cliFloor = NODE_FLOOR,
    kernelFloor = ">=22.0.0",
    mcp = version,
    dsh = version,
  } = overrides;
  const root = mkdtempSync(path.join(os.tmpdir(), "ans-version-lockstep-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  json(root, "package.json", { name: "root", private: true, version });
  json(root, "apps/cli/package.json", { name: "@x/cli", version: cliVersion, engines: { node: cliFloor } });
  json(root, "packages/kernel/package.json", { name: "@x/kernel", private: true, version, engines: { node: kernelFloor } });
  write(root, "packages/retriever/src/providers/provider-facts.ts", `export const MCP_CLIENT_VERSION = "${mcp}";\n`);
  write(root, "apps/dsh-plugin/src/index.ts", `const init = { clientInfo: { name: 'anysearch-dsh-plugin', version: '${dsh}' } };\n`);
  return root;
}

test("every manifest and both inline copies on the same version passes", (t) => {
  const run = check(fixture(t));
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /3 package\.json files, 1 MCP client version, 1 dsh inline version checked, 0 violations/);
});

test("a workspace manifest on another version exits 1 and names the file", (t) => {
  const run = check(fixture(t, { cliVersion: "1.2.2" }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] apps\/cli\/package\.json: version "1\.2\.2" != "1\.2\.3"/);
});

test("the MCP client constant drifting exits 1", (t) => {
  const run = check(fixture(t, { mcp: "1.2.2" }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] packages\/retriever\/src\/providers\/provider-facts\.ts: MCP_CLIENT_VERSION "1\.2\.2" != "1\.2\.3"/);
});

test("the dsh inline client version drifting exits 1", (t) => {
  const run = check(fixture(t, { dsh: "1.2.2" }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] apps\/dsh-plugin\/src\/index\.ts: inline client version "1\.2\.2" != "1\.2\.3"/);
});

test("a publish-ready package must declare the shared Node floor", (t) => {
  const run = check(fixture(t, { cliFloor: ">=22.0.0" }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.ok(
    run.stdout.includes('[FAIL] apps/cli/package.json: engines.node ">=22.0.0" != ' + JSON.stringify(NODE_FLOOR)),
    run.stdout,
  );
});

test("a private package may keep a lower Node floor", (t) => {
  const run = check(fixture(t, { kernelFloor: ">=20.0.0" }));
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.doesNotMatch(run.stdout, /packages\/kernel\/package\.json/);
});

test("a package added later is covered without editing the checker", (t) => {
  const root = fixture(t);
  json(root, "apps/late/package.json", { name: "@x/late", version: "1.2.2", engines: { node: NODE_FLOOR } });
  const run = check(root);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] apps\/late\/package\.json: version "1\.2\.2" != "1\.2\.3"/);
});

test("no workspace manifest exits 2 instead of passing a root-only scan", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ans-version-lockstep-empty-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  json(root, "package.json", { name: "root", private: true, version: "1.2.3" });
  const run = check(root);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /refusing to pass with nothing checked/);
});

test("a checkout with no MCP constant exits 2", (t) => {
  const root = fixture(t);
  write(root, "packages/retriever/src/providers/provider-facts.ts", "export const other = 1;\n");
  const run = check(root);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /no MCP_CLIENT_VERSION export found — refusing to pass with nothing checked/);
});

test("a checkout with no dsh inline version exits 2", (t) => {
  const root = fixture(t);
  write(root, "apps/dsh-plugin/src/index.ts", "export const other = 1;\n");
  const run = check(root);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /no dsh inline client version found — refusing to pass with nothing checked/);
});

test("a checkout the scanner cannot read exits 2 instead of throwing", (t) => {
  const root = fixture(t);
  // A file where the workspace directory should be makes discovery fail with
  // ENOTDIR; an uncaught throw would leave Node's own exit code 1, which the
  // 0/1/2 contract forbids.
  rmSync(path.join(root, "apps"), { recursive: true, force: true });
  write(root, "apps", "not a directory\n");
  const run = check(root);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /cannot read the checkout/);
});

test("an unreadable workspace manifest exits 2", (t) => {
  const root = fixture(t);
  write(root, "apps/cli/package.json", "{ not json");
  const run = check(root);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stdout, /\[ERROR\] apps\/cli\/package\.json/);
});

test("a publish-ready package without engines exits 1", (t) => {
  const root = fixture(t);
  json(root, "apps/cli/package.json", { name: "@x/cli", version: "1.2.3" });
  const run = check(root);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.ok(
    run.stdout.includes('[FAIL] apps/cli/package.json: engines.node undefined != ' + JSON.stringify(NODE_FLOOR)),
    run.stdout,
  );
});

test("an unreadable source file exits 2", (t) => {
  const root = fixture(t);
  const file = path.join(root, "packages/retriever/src/providers/provider-facts.ts");
  try {
    chmodSync(file, 0o000);
  } catch {
    t.skip("cannot change file permissions here");
    return;
  }
  try {
    try {
      readFileSync(file);
    } catch {
      const run = check(root);
      assert.equal(run.status, 2, run.stdout + run.stderr);
      assert.match(run.stdout, /\[ERROR\] packages\/retriever\/src\/providers\/provider-facts\.ts/);
      return;
    }
    t.skip("this machine does not enforce file permissions (Windows)");
  } finally {
    try {
      chmodSync(file, 0o644);
    } catch {
      // The fixture's cleanup may have removed the tree already.
    }
  }
});

test("an unreadable root manifest exits 2", (t) => {
  const root = fixture(t);
  write(root, "package.json", "{ not json");
  const run = check(root);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /cannot read the root package\.json/);
});

test("a root manifest with no version exits 2", (t) => {
  const root = fixture(t);
  json(root, "package.json", { name: "root", private: true });
  const run = check(root);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /the root package\.json .*has no version/);
  assert.ok(run.stderr.includes(path.join(root, "package.json")), run.stderr);
});

test("a root manifest that is JSON null exits 2 instead of crashing", (t) => {
  const root = fixture(t);
  write(root, "package.json", "null\n");
  const run = check(root);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /the root package\.json .*has no version/);
});
