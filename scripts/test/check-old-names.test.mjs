// scripts/check-old-names.mjs: checks the 0/1/2 exit codes, the old-name shapes
// it catches, the out-of-scope names it ignores, and stale allowlist entries.
// Each case builds a throwaway git repository under tmp.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gitEnv } from "../preflight-git.mjs";
import { makeUnreadable } from "./permissions-fixture.mjs";
import { FILE_ALLOWLIST, LINE_ALLOWLIST } from "../check-old-names.mjs";

const CLI = fileURLToPath(new URL("../check-old-names.mjs", import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(CLI), "..");

// Copy of the reviewed allowlist: adding or removing an entry changes both files.
const PINNED_FILES = [
  "CHANGELOG.md",
  "docs/acceptance-267.md",
  "docs/acceptance-312.md",
  "docs/eval/",
  "docs/research/",
  "docs/release-notes/",
  "scripts/test/fixtures/docs-hygiene/readme-en-dirty-ce90ad60.md",
];

const PINNED_LINES = {
  "apps/cli/test/config-env-parity.test.ts": [
    'mkdirSync(join(home, ".anysearch"), { recursive: true });',
    'writeFileSync(join(home, ".anysearch", "config.env"), "ANS_DOMAIN=legacy\\n", "utf8");',
  ],
  "apps/mcp/test/server.test.ts": [
    '!existsSync(join(expectedParent, "anysearch.db")),',
    '"cold-HOME default boot did not create the old ~/.ans/anysearch.db"',
  ],
  "apps/plugin/test/antigravity-contract.test.ts": [
    'assert.ok(!existsSync(join(dir, "anysearch-pending.jsonl")), "legacy pending file must not be written");',
    'testAsync(".mdc fallback: any invocation writes .antigravity/rules/ans.mdc in cwd workspace and leaves legacy anysearch.mdc untouched", async () => {',
    'const legacyMdc = join(dir, ".antigravity", "rules", "anysearch.mdc");',
    'assert.equal(readFileSync(legacyMdc, "utf8"), "legacy mdc content", "legacy anysearch.mdc must not be overwritten or deleted");',
    'testAsync("legacy anysearch-pending.jsonl is not read, written, or deleted", async () => {',
    'const legacyPending = join(dir, "anysearch-pending.jsonl");',
  ],
  "apps/plugin/test/plugin.test.ts": [
    'assert.ok(!existsSync(join(cwd, ".antigravity", "rules", "anysearch.mdc")), "legacy anysearch.mdc should not be written when mdc:false");',
    'writeFileSync(join(cwd, ".antigravity", "rules", "anysearch.mdc"), "legacy user-owned content");',
    'fsReadFileSync(join(cwd, ".antigravity", "rules", "anysearch.mdc"), "utf8"),',
    '"legacy anysearch.mdc must not be touched when mdc:false",',
    'assert.ok(!existsSync(join(cwd, ".antigravity", "rules", "anysearch.mdc")), "legacy anysearch.mdc should not be written");',
    'assert.ok(!existsSync(join(cwd, ".antigravity", "rules", "anysearch.mdc")), "legacy anysearch.mdc should not be written for override body: " + body);',
    'test("ensureMdc: legacy anysearch.mdc exists -> writes ans.mdc and leaves the old file untouched", () => {',
    'const legacyPath = join(cwd, ".antigravity", "rules", "anysearch.mdc");',
    'assert.ok(existsSync(join(cwd, ".antigravity", "rules", "ans.mdc")), "new ans.mdc must be written when legacy anysearch.mdc exists");',
    '"legacy anysearch.mdc must not be overwritten or deleted",',
  ],
  "packages/embedding/test/embedding.test.ts": [
    "//    env var still wins over it; the old ANYSEARCH_MODEL_CACHE name is ignored",
    "delete process.env.ANYSEARCH_MODEL_CACHE;",
    'process.env.ANYSEARCH_MODEL_CACHE = "/old/models";',
    '"ANYSEARCH_MODEL_CACHE must be ignored, with no fallback");',
  ],
  "packages/store/test/ans-home-parity.test.ts": [
    'writeFileSync(join(box.home, ".ans", "anysearch.db"), "old");',
    'mkdirSync(join(box.home, ".anysearch"), { recursive: true });',
    'writeFileSync(join(box.home, ".anysearch", "anysearch.db"), "older");',
    'mkdirSync(join(box.home, ".anysearch", "attribution-gold-revisions"), { recursive: true });',
    'mkdirSync(join(box.home, ".anysearch-cli", "attribution-gold-revisions"), { recursive: true });',
  ],
  "docs/ans-layout.md": [
    "- **No legacy layout compatibility**: `~/.anysearch`, `~/.anysearch-cli`, `<project>/.anysearch`, `<project>/.anysearch-cli`, and `<project>/domains/` are no longer read, migrated, or deleted. Data left there is ignored; move it by hand if you still need it.",
    "- **Renamed data files**: `~/.ans/ans.db` replaces `~/.ans/anysearch.db`, `ans-pending.jsonl` replaces `anysearch-pending.jsonl`, and `ans.mdc` replaces `anysearch.mdc`. Old files are not read, migrated, or deleted.",
    "- **Renamed environment variable**: `ANS_MODEL_CACHE` replaces `ANYSEARCH_MODEL_CACHE` (no fallback). `ANYSEARCH_API_KEY` and `ANYSEARCH_ENDPOINT` are external provider variables and are unchanged.",
    "- **Breaking change for external scripts**: any shell alias, CI job, or script that hard-coded `~/.anysearch`, `~/.anysearch-cli`, `.anysearch`, `.anysearch-cli`, `anysearch.db`, `anysearch-pending.jsonl`, `anysearch.mdc`, or `ANYSEARCH_MODEL_CACHE` must switch to the new names. Other `ANS_*` variables are unchanged.",
  ],
  "packages/store/test/ans-paths.test.ts": [
    'test("an old ~/.ans/anysearch.db does not change the database path", () => {',
    'writeFileSync(join(box.home, ".ans", "anysearch.db"), "old");',
    'mkdirSync(join(box.home, ".anysearch"), { recursive: true });',
    'writeFileSync(join(box.home, ".anysearch", "anysearch.db"), "");',
    'writeFileSync(join(box.home, ".anysearch", "project-index.db"), "");',
    'mkdirSync(join(box.home, ".anysearch", "attribution-gold-revisions"), { recursive: true });',
    'writeFileSync(join(box.home, ".anysearch", "config.env"), "ANS_DOMAIN=research\\n");',
    'mkdirSync(join(box.home, ".anysearch", "pi-sessions"), { recursive: true });',
    'mkdirSync(join(box.home, ".anysearch-cli"), { recursive: true });',
    'writeFileSync(join(box.home, ".anysearch-cli", "config.toml"), "");',
    'writeFileSync(join(box.home, ".anysearch-cli", "credentials.json"), "{}");',
    'writeFileSync(join(box.home, ".anysearch-cli", "server-token"), "old-token\\n");',
    'writeFileSync(join(box.home, ".anysearch-cli", "server.json"), "{}");',
    'writeFileSync(join(box.home, ".anysearch-cli", "session"), "");',
    'mkdirSync(join(box.home, ".anysearch-cli", "skills"), { recursive: true });',
    'mkdirSync(join(box.home, ".anysearch-cli", "host-wiring"), { recursive: true });',
    'mkdirSync(join(box.cwd, ".anysearch"), { recursive: true });',
    'writeFileSync(join(box.cwd, ".anysearch", "config.toml"), "");',
    'mkdirSync(join(box.cwd, ".anysearch", "skills"), { recursive: true });',
    'writeFileSync(join(box.cwd, ".anysearch", "routing-card.json"), "{}");',
    'mkdirSync(join(box.cwd, ".anysearch", "host-wiring"), { recursive: true });',
    'mkdirSync(join(box.cwd, ".anysearch-cli"), { recursive: true });',
    'writeFileSync(join(box.cwd, ".anysearch-cli", "policy.json"), "{}");',
    'writeFileSync(join(box.cwd, ".anysearch-cli", "hitl.pending"), "");',
  ],
};

/** Every full-tree fixture starts with every allowlist entry present and real. */
function scaffold() {
  const files = {};
  for (const entry of FILE_ALLOWLIST) {
    if (entry.endsWith("/")) files[entry + "placeholder.md"] = "historical note\n";
    else files[entry] = "historical note\n";
  }
  for (const [file, lines] of LINE_ALLOWLIST) {
    files[file] = (files[file] ? files[file] + "\n" : "") + lines.join("\n") + "\n";
  }
  return files;
}

function writeFiles(dir, files) {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), body);
  }
}

/** A throwaway checkout; `git init` + `git add` makes discovery see every file. */
function checkout(files, { git = true } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ans-old-names-"));
  writeFiles(dir, files);
  if (git) {
    // A pre-push hook exports GIT_DIR/GIT_WORK_TREE; clear them so init/add
    // operate on the throwaway directory, not the operator's checkout.
    const init = spawnSync("git", ["init", "--quiet"], { cwd: dir, encoding: "utf8", env: gitEnv() });
    assert.equal(init.status, 0, init.stderr);
    const add = spawnSync("git", ["add", "--", "."], { cwd: dir, encoding: "utf8", env: gitEnv() });
    assert.equal(add.status, 0, add.stderr);
  }
  return dir;
}

function runCli(dir, env = {}) {
  const run = spawnSync(process.execPath, [CLI], {
    cwd: dir,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, ANS_CHECK_OLD_NAMES_ROOT: dir, ...env },
  });
  return { status: run.status, stdout: String(run.stdout), stderr: String(run.stderr) };
}

function check(files, options = {}) {
  const dir = checkout(files, options);
  try {
    return runCli(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the allowlist is exactly the reviewed entries, with no globs", () => {
  assert.deepEqual([...FILE_ALLOWLIST].sort(), [...PINNED_FILES].sort());
  assert.ok(FILE_ALLOWLIST.every((entry) => !/[*?[\]{}]/.test(entry)), "entries are explicit paths, not globs");
  const actual = Object.fromEntries([...LINE_ALLOWLIST].map(([file, lines]) => [file, [...lines].sort()]));
  const pinned = Object.fromEntries(Object.entries(PINNED_LINES).map(([file, lines]) => [file, [...lines].sort()]));
  assert.deepEqual(actual, pinned);
});

// Scans the worktree (tracked files plus untracked non-ignored drafts), not
// only committed content.
test("the current worktree, discovered through Git, passes", () => {
  const env = { ...process.env };
  delete env.ANS_CHECK_OLD_NAMES_ROOT;
  const run = spawnSync(process.execPath, [CLI], { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000, env });
  const output = String(run.stdout) + String(run.stderr);
  assert.equal(run.status, 0, output);
  assert.match(String(run.stdout), /files checked, 0 violations/);
});

test("a hit outside the allowlist exits 1 and names file and line", () => {
  const run = check({
    ...scaffold(),
    "lib/util.ts": 'export const clean = 1;\nexport const db = "anysearch.db";\n',
  });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] lib\/util\.ts:2: anysearch\.db/);
});

test("every old name shape and old directory path is caught", () => {
  const lines = [
    'const a = "anysearch.db";',
    'const b = "anysearch-pending.jsonl";',
    'const c = "anysearch.mdc";',
    "process.env.ANYSEARCH_MODEL_CACHE = '/x';",
    "const d = process.env.ANYSEARCH_FAIL_OPEN;",
    'const e = "~/.anysearch";',
    'const f = "~\\.anysearch";',
    'const g = "/.anysearch";',
    'const h = "\\.anysearch";',
    'const i = ".anysearch";',
    "const j = '.anysearch';",
    'const k = ".anysearch/";',
    'const l = ".anysearch-cli";',
    'const m = "`.anysearch`";',
    'const n = "old .anysearch here";',
    'const o = "(.anysearch)";',
    'const p = "x=.anysearch;";',
    'const q = join(h, ".anysearch\\config");',
    'const r = "say .anysearch. Done";',
  ];
  const run = check({ ...scaffold(), "src/old.ts": lines.join("\n") + "\n" });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  const expected = [
    "src/old.ts:1: anysearch.db",
    "src/old.ts:2: anysearch-pending.jsonl",
    "src/old.ts:3: anysearch.mdc",
    "src/old.ts:4: ANYSEARCH_MODEL_CACHE",
    "src/old.ts:5: ANYSEARCH_FAIL_OPEN",
    "src/old.ts:6: ~/.anysearch",
    "src/old.ts:7: ~\\.anysearch",
    "src/old.ts:8: /.anysearch",
    "src/old.ts:9: \\.anysearch",
    'src/old.ts:10: ".anysearch"',
    "src/old.ts:11: '.anysearch'",
    "src/old.ts:12: .anysearch/",
    "src/old.ts:13: .anysearch-cli",
    "src/old.ts:14: `.anysearch`",
    "src/old.ts:15: .anysearch",
    "src/old.ts:16: .anysearch",
    "src/old.ts:17: .anysearch",
    "src/old.ts:18: .anysearch",
    "src/old.ts:19: .anysearch",
  ];
  for (const snippet of expected) assert.ok(run.stdout.includes(snippet), run.stdout);
});

test("out-of-scope anysearch names are not flagged", () => {
  const body = [
    'const host = "api.anysearch.com";',
    'const www = "https://www.anysearch.com/docs";',
    'import { x } from "@anysearch-cli/store";',
    'const pkg = "anysearch-cli";',
    'const servers = "mcpServers.anysearch";',
    'const snake = "mcp_servers.anysearch";',
    'const hook = "anysearch": { hooks: {} };',
    'const tool = "mcp__anysearch__search_web";',
    'const creds = creds.anysearch;',
    'const facts = PROVIDER_FACTS.anysearch;',
    'const opt = mcpServers?.anysearch;',
    'console.log("[anysearch] ready");',
    'const schema = "anysearch/fact-coverage@2";',
    'const uri = "anysearch://schemas/x";',
    'const otel = "anysearch.duration_ms";',
    'const header = "x-anysearch-session-id";',
    'const provider = "providers/anysearch/client.ts";',
    "const key = process.env.ANYSEARCH_API_KEY;",
    "const endpoint = process.env.ANYSEARCH_ENDPOINT;",
    "const endpointUrl = process.env.ANYSEARCH_ENDPOINT_URL;",
    'const dotted = "https://ex.com/.anysearch.com/x";',
  ].join("\n") + "\n";
  const run = check({ ...scaffold(), "src/scope.ts": body });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /0 violations/);
});

test("a clean tree exits 0", () => {
  const run = check({ ...scaffold(), "src/clean.ts": "export const x = 1;\n" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /0 violations/);
});

test("allowlisted files may carry old names", () => {
  for (const entry of FILE_ALLOWLIST) {
    const files = scaffold();
    if (entry.endsWith("/")) files[entry + "legacy.md"] = "old anysearch.db and ANYSEARCH_MODEL_CACHE\n";
    else files[entry] = "old anysearch.db and ANYSEARCH_MODEL_CACHE\n";
    const run = check(files);
    assert.equal(run.status, 0, entry + ": " + run.stdout + run.stderr);
  }
});

test("line rules allow only their documented shapes", () => {
  const allowed = check({
    ...scaffold(),
    "GLOSSARY.md": "  _Avoid_: `.anysearch`、`.anysearch-cli`\n",
    "scripts/installed-acceptance.mjs": 'const strayLegacyNames = { db: "anysearch.db" };\n',
    "packages/x/src/a.ts": "// Design: old anysearch.db\n * Design: old .anysearch/\n/* Design: old ANYSEARCH_MODEL_CACHE */\n",
  });
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);

  const denied = [
    { "GLOSSARY.md": "plain anysearch.db\n" },
    { "scripts/installed-acceptance.mjs": 'const other = "anysearch.db";\n' },
    { "docs/ans-layout.md": scaffold()["docs/ans-layout.md"] + "- **New note**: old anysearch.db\n" },
    { "packages/x/src/a.ts": '/* Design: note */ const db = "anysearch.db";\n' },
    { "packages/x/src/a.ts": 'export const db = "anysearch.db";\n' },
  ];
  for (const files of denied) {
    const run = check({ ...scaffold(), ...files });
    assert.equal(run.status, 1, Object.keys(files)[0] + ": " + run.stdout + run.stderr);
    if (files["docs/ans-layout.md"]) {
      assert.match(run.stdout, /\[FAIL\] docs\/ans-layout\.md:5: anysearch\.db/);
    }
  }
});

test("an old name in a file or directory path exits 1, even for binary content", () => {
  const run = check({
    ...scaffold(),
    "src/anysearch.db": "clean\n",
    "src/anysearch-pending.jsonl": Buffer.from([0, 1]),
    "src/.anysearch/old.md": "clean\n",
    "src/anysearch.mdc": "clean\n",
    "docs/eval/anysearch.db": "clean\n",
  });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] src\/anysearch\.db:0: anysearch\.db \(old path\)/);
  assert.match(run.stdout, /\[FAIL\] src\/anysearch-pending\.jsonl:0: anysearch-pending\.jsonl \(old path\)/);
  assert.match(run.stdout, /\[FAIL\] src\/\.anysearch\/old\.md:0: \/\.anysearch \(old path\)/);
  assert.match(run.stdout, /\[FAIL\] src\/anysearch\.mdc:0: anysearch\.mdc \(old path\)/);
  assert.match(run.stdout, /\[FAIL\] docs\/eval\/anysearch\.db:0: anysearch\.db \(old path\)/);
});

test("binary files, lockfiles, build dirs, and the scanner files are skipped", () => {
  const run = check({
    ...scaffold(),
    "src/clean.ts": "export const x = 1;\n",
    "assets/blob.bin": Buffer.concat([Buffer.from([0x89, 0x50, 0x00]), Buffer.from("anysearch.db")]),
    "pnpm-lock.yaml": "name: anysearch.db\n",
    "scripts/check-old-names.mjs": 'const old = "anysearch.db";\n',
    "scripts/test/check-old-names.test.mjs": 'const old = "ANYSEARCH_MODEL_CACHE";\n',
    "node_modules/pkg/index.js": 'module.exports = "anysearch.db";\n',
    "apps/cli/dist/index.js": 'export const db = "anysearch.db";\n',
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /0 violations/);
  assert.match(run.stdout, /1 binary skipped/);
});

test("discovery with no Git exits 2 and says so", () => {
  const run = check({ ...scaffold(), "src/a.ts": "export const x = 1;\n" }, { git: false });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /check-old-names: /);
});

test("an empty tree exits 2 instead of passing with nothing checked", () => {
  const run = check({});
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /nothing checked/);
});

test("a tree with only skipped files exits 2 instead of passing", () => {
  const run = check({
    "pnpm-lock.yaml": "name: anysearch.db\n",
    "assets/blob.bin": Buffer.from([0, 1, 2]),
  });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /nothing checked/);
});

test("an unreadable file exits 2", (t) => {
  const dir = checkout({ ...scaffold(), "src/secret.ts": "export const x = 1;\n" });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const restore = makeUnreadable(t, path.join(dir, "src/secret.ts"));
  if (!restore) return;
  t.after(restore);
  const run = runCli(dir);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stdout, /\[ERROR\] src\/secret\.ts/);
});

test("a listed file missing from the worktree exits 2", () => {
  const dir = checkout({ ...scaffold(), "src/gone.ts": "export const x = 1;\n" });
  try {
    rmSync(path.join(dir, "src/gone.ts"));
    const run = runCli(dir);
    assert.equal(run.status, 2, run.stdout + run.stderr);
    assert.match(run.stdout, /\[ERROR\] src\/gone\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stale file-allowlist entry exits 1", () => {
  const files = scaffold();
  delete files["CHANGELOG.md"];
  const run = check(files);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] CHANGELOG\.md: stale allowlist entry/);
});

test("a stale line-allowlist entry exits 1", () => {
  const files = scaffold();
  const kept = PINNED_LINES["apps/cli/test/config-env-parity.test.ts"][0];
  files["apps/cli/test/config-env-parity.test.ts"] = kept + "\n";
  const run = check(files);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /\[FAIL\] apps\/cli\/test\/config-env-parity\.test\.ts: stale allowlist line/);
});

test("an inherited GIT_DIR does not decide which repository is scanned", (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), "ans-old-names-gitdir-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "root");
  const decoy = path.join(base, "decoy");
  for (const [dir, files] of [
    [root, { ...scaffold(), "src/bad.ts": 'export const db = "anysearch.db";\n' }],
    [decoy, scaffold()],
  ]) {
    mkdirSync(dir, { recursive: true });
    writeFiles(dir, files);
    const init = spawnSync("git", ["init", "--quiet"], { cwd: dir, encoding: "utf8", env: gitEnv() });
    assert.equal(init.status, 0, init.stderr);
    const add = spawnSync("git", ["add", "--", "."], { cwd: dir, encoding: "utf8", env: gitEnv() });
    assert.equal(add.status, 0, add.stderr);
  }
  const run = runCli(root, { GIT_DIR: path.join(decoy, ".git"), GIT_WORK_TREE: decoy });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /src\/bad\.ts:1: anysearch\.db/);
});

test("ci.yml always runs the old-names check in check-build", () => {
  const lines = readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8").split(/\r?\n/);
  const jobStart = lines.findIndex((line) => /^  check-build:\s*$/.test(line));
  assert.ok(jobStart >= 0, "ci.yml must have a check-build job");
  const jobEnd = lines.findIndex((line, i) => i > jobStart && /^  [A-Za-z0-9_-]+:\s*$/.test(line));
  const jobLines = lines.slice(jobStart, jobEnd < 0 ? lines.length : jobEnd);
  const runAt = jobLines.findIndex((line) => /^\s*run:\s*node scripts\/check-old-names\.mjs\s*$/.test(line));
  assert.ok(runAt >= 0, "check-build must run scripts/check-old-names.mjs");
  let start = runAt;
  while (start > 0 && !/^\s*-\s/.test(jobLines[start])) start -= 1;
  const indent = jobLines[start].match(/^\s*/)[0].length;
  let end = runAt + 1;
  while (end < jobLines.length) {
    const line = jobLines[end];
    if (line.trim() !== "" && !line.trim().startsWith("#") && line.match(/^\s*/)[0].length <= indent) break;
    end += 1;
  }
  const block = jobLines.slice(start, end).join("\n");
  assert.match(block, /name: Old names check/);
  assert.ok(!/^\s*if:/m.test(block), "must run on docs-only PRs too");
  assert.match(block, /ANS_CHECK_OLD_NAMES_ROOT: ""/);
});
