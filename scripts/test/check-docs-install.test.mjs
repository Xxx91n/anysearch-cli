// scripts/check-docs-install.mjs: what the exit codes mean (0 clean / 1 a
// documented install names another package / 2 the check could not run or had
// nothing to check), which docs discovery covers, and the command shapes it has
// to read.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../check-docs-install.mjs", import.meta.url));

function write(root, rel, content) {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function check(root) {
  const result = spawnSync(process.execPath, [CLI], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, ANS_CHECK_DOCS_INSTALL_ROOT: root },
  });
  return { status: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

/** A clean checkout: one integration doc and both READMEs, all on the single package. */
function fixture(t, files = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "ans-docs-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, "docs/claude-integration.md", "# Install\n\n```bash\nnpm i -g @anysearch-cli/cli\nans doctor\n```\n");
  write(root, "README.md", "```bash\nnpm i -g @anysearch-cli/cli\n\nnpm i -g @anysearch-cli/embedding\n```\n");
  write(root, "README.zh-CN.md", "```bash\nnpm i -g @anysearch-cli/cli\n\nnpm i -g @anysearch-cli/embedding\n```\n");
  for (const [rel, body] of Object.entries(files)) write(root, rel, body);
  return root;
}

test("only the single package (and the embedding exception) passes", (t) => {
  const run = check(fixture(t));
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /3 docs checked, 5 global install commands, 5 targets, 0 violations/);
});

test("an integration doc installing three packages exits 1 and names the package", (t) => {
  const run = check(fixture(t, {
    "docs/codex-integration.md": "```bash\nnpm i -g @anysearch-cli/cli @anysearch-cli/mcp @anysearch-cli/plugin\n```\n",
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] docs\/codex-integration\.md:2: npm i -g names @anysearch-cli\/mcp/);
  assert.match(run.stdout, /\[FAIL\] docs\/codex-integration\.md:2: npm i -g names @anysearch-cli\/plugin/);
});

test("a README prose command is judged too", (t) => {
  const run = check(fixture(t, {
    "README.md": "Install the plugin with `npm i -g @anysearch-cli/plugin` first.\n",
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] README\.md:1: npm i -g names @anysearch-cli\/plugin/);
});

test("an integration doc added later is covered without editing the checker", (t) => {
  const run = check(fixture(t, {
    "docs/cursor-integration.md": "```bash\nnpm i -g @anysearch-cli/cli @anysearch-cli/mcp\n```\n",
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] docs\/cursor-integration\.md:2: npm i -g names @anysearch-cli\/mcp/);
});

test("a versioned single package passes, a versioned other package does not", (t) => {
  const passing = check(fixture(t, {
    "docs/versioned-integration.md": "```bash\nnpm i -g @anysearch-cli/cli@0.2.0\n```\n",
  }));
  assert.equal(passing.status, 0, passing.stdout + passing.stderr);
  const failing = check(fixture(t, {
    "docs/versioned-integration.md": "```bash\nnpm i -g @anysearch-cli/mcp@0.2.0\n```\n",
  }));
  assert.equal(failing.status, 1, failing.stdout + failing.stderr);
  assert.match(failing.stdout, /\[FAIL\] docs\/versioned-integration\.md:2: npm i -g names @anysearch-cli\/mcp/);
});

test("npm install --global is read the same way as npm i -g", (t) => {
  const run = check(fixture(t, {
    "docs/global-integration.md": "```bash\nnpm install --global @anysearch-cli/plugin\n```\n",
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] docs\/global-integration\.md:2: npm i -g names @anysearch-cli\/plugin/);
});

test("a backslash-continued install is read as one command", (t) => {
  const run = check(fixture(t, {
    "docs/continued-integration.md": "```bash\nnpm install -g \\\n  @anysearch-cli/mcp\n```\n",
  }));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] docs\/continued-integration\.md:2: npm i -g names @anysearch-cli\/mcp/);
});

test("a clean backslash-continued install passes", (t) => {
  const run = check(fixture(t, {
    "docs/continued-integration.md": "```bash\nnpm install -g \\\n  @anysearch-cli/cli\n```\n",
  }));
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("a non-global install is not judged", (t) => {
  const run = check(fixture(t, {
    "docs/local-integration.md": "```bash\nnpm i @anysearch-cli/mcp\n```\n",
  }));
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("no docs at all exits 2 instead of passing", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ans-docs-install-empty-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = check(root);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /refusing to pass with nothing checked/);
});

test("docs without any global install command exit 2", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ans-docs-install-nocmd-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, "docs/claude-integration.md", "# Install\n\nRun `ans doctor`.\n");
  write(root, "README.md", "# anysearch\n");
  const run = check(root);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /no `npm i -g` command found — refusing to pass with nothing checked/);
});
