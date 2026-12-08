import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gitIn } from "../preflight-git.mjs";
import { makeUnreadable } from "./permissions-fixture.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "check-docs-hygiene.mjs");
const FIXTURES = path.join(REPO_ROOT, "scripts", "test", "fixtures", "docs-hygiene");

function runCheck({ root, args = [], env = {} } = {}) {
  const childEnv = { ...process.env, ...env };
  if (root !== undefined) {
    childEnv.ANS_CHECK_DOCS_HYGIENE_ROOT = root;
  } else {
    delete childEnv.ANS_CHECK_DOCS_HYGIENE_ROOT;
  }
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    env: childEnv,
    encoding: "utf8",
  });
}

function makeTempDir(t, prefix = "ans-docs-hygiene-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function fixture(name) {
  return fs.readFileSync(path.join(FIXTURES, name), "utf8");
}

function initGitRepo(root) {
  const run = (args) => {
    const res = gitIn(root, args);
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  run(["init"]);
  run(["config", "user.email", "test@example.com"]);
  run(["config", "user.name", "Test"]);
  run(["config", "commit.gpgsign", "false"]);
  return run;
}

const VALID_README_EN = [
  "# Demo",
  "",
  "**English** | [简体中文](README.zh-CN.md)",
  "",
  '<img src="./docs/hero.svg" alt="hero">',
  "",
  "## Quickstart",
  "",
  "Run on `127.0.0.1:3001` at 12:30. See [Tips & Tricks](#tips--tricks) and [Extra](#extra-1).",
  "",
  "### Tips & Tricks",
  "",
  "Use [guide](docs/guide.md#usage).",
  "",
  "### Extra",
  "",
  "First extra.",
  "",
  "### Extra",
  "",
  "Second extra.",
  "",
].join("\r\n");

const VALID_README_ZH = [
  "# Demo",
  "",
  "[English](README.md) | **简体中文**",
  "",
  '<img src="./docs/hero.svg" alt="hero">',
  "",
  "## 快速上手",
  "",
  "见 [技巧、说明](#技巧说明) 与 [补充](#补充-1)。",
  "",
  "### 技巧、说明",
  "",
  "见 [guide](docs/guide.md#usage)。",
  "",
  "### 补充",
  "",
  "第一条。",
  "",
  "### 补充",
  "",
  "第二条。",
  "",
].join("\r\n");

test("real repository passes check-docs-hygiene cleanly", () => {
  const res = runCheck();
  assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  const match = /\b(\d+) files checked, 0 violations\b/.exec(res.stdout);
  assert.ok(match, `expected summary line in stdout:\n${res.stdout}`);
  assert.ok(Number(match[1]) >= 26, `expected at least 26 files checked, got ${match[1]}`);
});

test("exits 2 when no target docs exist", (t) => {
  const root = makeTempDir(t);
  const res = runCheck({ root });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /refusing to pass with nothing checked/);
});

test("exits 2 on invalid CLI arguments or invalid --base SHA", (t) => {
  const root = makeTempDir(t);
  writeTree(root, { "docs/guide.md": "# Guide\n\nClean English.\n" });

  assert.equal(runCheck({ root, args: ["--unknown"] }).status, 2);
  assert.equal(runCheck({ root, args: ["--base"] }).status, 2);
  assert.equal(runCheck({ root, args: ["--base="] }).status, 2);

  const runGit = initGitRepo(root);
  runGit(["add", "."]);
  runGit(["commit", "-m", "init"]);

  const badBase = runCheck({ root, args: ["--base", "deadbeefdeadbeefdeadbeef"] });
  assert.equal(badBase.status, 2);
  assert.match(badBase.stderr, /invalid --base/);
});

test("exits 2 when a target file is unreadable", (t) => {
  const root = makeTempDir(t);
  const docFile = path.join(root, "docs", "guide.md");
  writeTree(root, { "docs/guide.md": "# Guide\n\nClean English.\n" });

  const restore = makeUnreadable(t, docFile);
  if (!restore) return;
  t.after(restore);

  const res = runCheck({ root });
  assert.equal(res.status, 2);
  assert.match(res.stdout, /\[ERROR\] docs\/guide\.md:/);
});

test("AGENTS.md: historical clean fixture (cbe923e4) passes including #58/#59/#67", (t) => {
  const root = makeTempDir(t);
  writeTree(root, {
    "AGENTS.md": fixture("agents-clean-cbe923e4.md"),
    "GLOSSARY.md": "# GLOSSARY\n",
    "docs/agents/issue-tracker.md": "# Issue tracker\n",
    "docs/agents/triage-labels.md": "# Triage labels\n",
    "docs/agents/domain.md": "# Domain\n",
    "packages/kernel/index.ts": "",
    "packages/store/index.ts": "",
    "packages/retriever/index.ts": "",
    "packages/embedding/index.ts": "",
    "apps/cli/index.ts": "",
    "apps/mcp/index.ts": "",
    "apps/plugin/src/hooks/adapters/index.ts": "",
    "apps/dsh-plugin/index.ts": "",
    "scripts/ship-gate.mjs": "",
    "pnpm-workspace.yaml": "",
  });

  const res = runCheck({ root });
  assert.equal(res.status, 0, res.stdout + res.stderr);
});

test("AGENTS.md: historical dirty fixture (ce90ad60) fails on CJK and >500B lines", (t) => {
  const root = makeTempDir(t);
  writeTree(root, { "AGENTS.md": fixture("agents-dirty-ce90ad60.md") });

  const res = runCheck({ root });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /\[FAIL\] AGENTS\.md:\d+: line exceeds 500 bytes/);
  assert.match(res.stdout, /\[FAIL\] AGENTS\.md:\d+: non-English CJK/);
});

test("AGENTS.md: enforces line/byte limits and repo path existence without limiting sub-package AGENTS.md", (t) => {
  const root = makeTempDir(t);
  const over100 = Array.from({ length: 101 }, (_, i) => `Line ${i + 1}`).join("\n") + "\n";
  writeTree(root, {
    "AGENTS.md": over100 + "Missing path: `scripts/does-not-exist.mjs`.\n",
    // Sub-package AGENTS.md should be ignored by root AGENTS.md rules.
    "packages/kernel/AGENTS.md": "中文\n".repeat(120),
  });

  const res = runCheck({ root });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /\[FAIL\] AGENTS\.md:101: AGENTS\.md exceeds 100 lines/);
  assert.match(res.stdout, /\[FAIL\] AGENTS\.md:102: referenced repo path "scripts\/does-not-exist\.mjs" does not exist/);
  assert.doesNotMatch(res.stdout, /packages\/kernel\/AGENTS\.md/);

  // <= 100 lines and <= 500 bytes/line, but total > 8192 UTF-8 bytes.
  const byteRoot = makeTempDir(t);
  const bigAgents = Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: ` + "a".repeat(220)).join("\n") + "\n";
  writeTree(byteRoot, { "AGENTS.md": bigAgents });
  const byteRes = runCheck({ root: byteRoot });
  assert.equal(byteRes.status, 1);
  assert.match(byteRes.stdout, /\[FAIL\] AGENTS\.md:1: AGENTS\.md exceeds 8192 UTF-8 bytes/);
  assert.doesNotMatch(byteRes.stdout, /exceeds 100 lines|exceeds 500 bytes/);
});

test("GLOSSARY.md: historical clean fixture (cbe923e4) passes with mini fake source tree", (t) => {
  const root = makeTempDir(t);
  writeTree(root, {
    "GLOSSARY.md": fixture("glossary-clean-cbe923e4.md"),
    "packages/kernel/src/index.ts": [
      "export const verticalDomain = 1;",
      "export interface SearchProvider {}",
      "export interface RagAdapterPort {}",
      "export function createEngine() {}",
      "export class RetroaererdEngine {}",
      "export type FusedEnvelope = {};",
      "export function fanout() {}",
    ].join("\n"),
    "apps/plugin/package.json": '{"name":"@anysearch-cli/plugin"}',
    "packages/store/src/skill-store.ts": "export const store = 1;\n",
  });

  const res = runCheck({ root });
  assert.equal(res.status, 0, res.stdout + res.stderr);
});

test("GLOSSARY.md: historical dirty fixture (ce90ad60) catches #279 and D1", (t) => {
  const root = makeTempDir(t);
  writeTree(root, { "GLOSSARY.md": fixture("glossary-dirty-ce90ad60.md") });

  const res = runCheck({ root });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /\[FAIL\] GLOSSARY\.md:\d+: issue number "#279" is not allowed/);
  assert.match(res.stdout, /\[FAIL\] GLOSSARY\.md:\d+: dangling code "D1" is not allowed/);
});

test("GLOSSARY.md: catches duplicates, missing _Avoid_, bare entries, and missing code symbols; allows allowlisted codes and hex colors", (t) => {
  const root = makeTempDir(t);
  writeTree(root, {
    "packages/kernel/src/lease.ts": "export function acquireSessionLease() {}\n",
    "GLOSSARY.md": [
      "# GLOSSARY",
      "",
      "- **好词条**: 用 L0/L1/L2、H1-H6、V1-V3、S3 和色号 #123456 以及 [锚点](a.md#123)（代码里叫 `acquireSessionLease`）。",
      "  _Avoid_: BadTerm",
      "",
      "- **好词条**: 重复定义了。",
      "  _Avoid_: Dup",
      "",
      "- **缺避免**: 没有 _Avoid_ 行。",
      "",
      "- **裸词条**:",
      "  _Avoid_: Bare",
      "",
      "- **幽灵符号**: 括号里写错符号（代码里叫 `GhostRemovedSymbol`）。",
      "  _Avoid_: Ghost",
      "",
      "- 破损格式",
      "",
    ].join("\n"),
  });

  const res = runCheck({ root });
  assert.equal(res.status, 1);
  assert.doesNotMatch(res.stdout, /"L0"|"H1"|"V1"|"S3"|"#123456"|"#123"/);
  assert.match(res.stdout, /duplicate glossary term "好词条"/);
  assert.match(res.stdout, /glossary entry "缺避免" is missing a following "  _Avoid_: \.\.\." line/);
  assert.match(res.stdout, /glossary entry "裸词条" is missing a definition/);
  assert.match(res.stdout, /code symbol "GhostRemovedSymbol" named in glossary entry "幽灵符号" not found in repo/);
  assert.match(res.stdout, /malformed glossary entry/);
});

test("README.md & README.zh-CN.md: aligned bilingual pair passes with CRLF, IPs, timestamps, and -- / CJK / duplicate anchors", (t) => {
  const root = makeTempDir(t);
  writeTree(root, {
    "README.md": VALID_README_EN,
    "README.zh-CN.md": VALID_README_ZH,
    "docs/hero.svg": "<svg/>",
    "docs/guide.md": "# Guide\n\n## Usage\n\nDetails.\n",
  });

  const res = runCheck({ root });
  assert.equal(res.status, 0, res.stdout + res.stderr);
});

test("README.md: historical dirty fixture (ce90ad60) catches Design:, CJK, and #130", (t) => {
  const root = makeTempDir(t);
  writeTree(root, {
    "README.md": fixture("readme-en-dirty-ce90ad60.md"),
    "README.zh-CN.md": "# anysearch-cli\n\n[English](README.md) | **简体中文**\n",
    "LICENSE": "MIT\n",
  });

  const res = runCheck({ root });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /internal "Design:" note is not allowed in README\.md/);
  assert.match(res.stdout, /non-English CJK character or fullwidth punctuation/);
  assert.match(res.stdout, /issue number "#130" is not allowed in README\.md/);
});

test("README pair: catches heading mismatch, missing switcher, late switcher after line 20, broken badge link, source line refs, broken links/anchors, and unclosed fence", (t) => {
  const root = makeTempDir(t);
  writeTree(root, {
    "README.md": [
      "# Demo",
      "",
      "[![license](https://example.com/badge.svg)](MISSING_LICENSE)",
      "",
      "## One",
      "",
      "See `src/app.ts:42` and [link](docs/missing.md) and [bad anchor](#nope).",
      "",
      "### Sub",
      ...Array.from({ length: 12 }, () => ""),
      "[简体中文](README.zh-CN.md)",
      "",
      "```bash",
      "echo unclosed",
    ].join("\n"),
    "README.zh-CN.md": [
      "# Demo",
      "",
      "[English](README.md) | **简体中文**",
      "",
      "## 一",
      "",
      "## 二",
      "",
      "看 #L10。",
      "",
    ].join("\n"),
  });

  const res = runCheck({ root });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /missing top language switcher "\[简体中文\]\(README\.zh-CN\.md\)"/);
  assert.match(res.stdout, /\[FAIL\] README\.md:22: non-English CJK character/);
  assert.match(res.stdout, /broken local link target "MISSING_LICENSE"/);
  assert.match(res.stdout, /source line reference "src\/app\.ts:42"/);
  assert.match(res.stdout, /source line reference "#L10"/);
  assert.match(res.stdout, /broken local link target "docs\/missing\.md"/);
  assert.match(res.stdout, /broken anchor "#nope"/);
  assert.match(res.stdout, /unclosed fenced code block/);
  assert.match(res.stdout, /heading #2 level mismatch with README\.md/);
});

test("README --base detects one-sided edits and ignores inherited GIT_DIR / GIT_WORK_TREE", (t) => {
  const root = makeTempDir(t);
  writeTree(root, {
    "README.md": VALID_README_EN,
    "README.zh-CN.md": VALID_README_ZH,
    "docs/hero.svg": "<svg/>",
    "docs/guide.md": "# Guide\n\n## Usage\n\nDetails.\n",
  });

  const runGit = initGitRepo(root);
  runGit(["add", "."]);
  runGit(["commit", "-m", "base"]);
  const baseSha = runGit(["rev-parse", "HEAD"]);

  // Edit only README.md
  writeTree(root, { "README.md": VALID_README_EN + "\nExtra English line.\n" });
  runGit(["add", "README.md"]);
  runGit(["commit", "-m", "one-sided en"]);

  // Without --base: passes static check without failing or exiting 2.
  assert.equal(runCheck({ root }).status, 0);

  // With --base and polluted GIT_DIR / GIT_WORK_TREE: still reads temp repo and catches one-sided edit.
  const oneSided = runCheck({
    root,
    args: ["--base", baseSha],
    env: {
      GIT_DIR: path.join(root, "nonexistent-git-dir"),
      GIT_WORK_TREE: path.join(root, "nonexistent-work-tree"),
    },
  });
  assert.equal(oneSided.status, 1, oneSided.stdout + oneSided.stderr);
  assert.match(oneSided.stdout, /\[FAIL\] README\.md:1: one-sided README edit/);

  // Now update README.zh-CN.md too: passes with --base.
  writeTree(root, { "README.zh-CN.md": VALID_README_ZH + "\n补充中文行。\n" });
  runGit(["add", "README.zh-CN.md"]);
  runGit(["commit", "-m", "sync zh"]);

  const synced = runCheck({ root, args: ["--base", baseSha] });
  assert.equal(synced.status, 0, synced.stdout + synced.stderr);
});

test("English docs: allows single-line docs-hygiene:allow-cjk, rejects HTML comments with CJK, and skips excluded paths", (t) => {
  const root = makeTempDir(t);
  writeTree(root, {
    "docs/ok.md": [
      "# OK — Guide · Notes",
      "",
      'Alias example: `"中文别名"` <!-- docs-hygiene:allow-cjk -->',
      "",
      "See [agents note](agents/rules.md#rules).",
      "",
    ].join("\r\n"),
    "docs/agents/rules.md": "# Rules\n\nAll English.\n",
    // Excluded paths should never be flagged even with CJK and broken links.
    "CHANGELOG.md": "# 变更日志\n[broken](nope.md)\n",
    "docs/eval/record.md": "# 评测\n[broken](nope.md)\n",
    "docs/research/note.md": "# 调研\n",
    "docs/acceptance-267.md": "# 验收\n",
    "docs/acceptance-312.md": "# 验收\n",
    "docs/knowledge-ranking.md": "# 排序\n",
    "docs/release-notes/0.0.3.md": "# 发版\n",
    "providers/exa/README.md": "# 中文\n",
    "apps/plugin/AGENTS.md": "# 中文\n",
    "apps/dsh-plugin/README.md": "# 中文\n",
    "packages/store/fixtures/sample.md": "# 中文\n",
  });

  const okRes = runCheck({ root });
  assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);

  // Add an ordinary HTML comment with CJK and fullwidth punctuation in an English doc.
  writeTree(root, {
    "docs/bad.md": [
      "# Bad",
      "",
      "<!-- 普通中文注释必须报错 -->",
      "Fullwidth comma，here.",
      "",
    ].join("\n"),
  });

  const badRes = runCheck({ root });
  assert.equal(badRes.status, 1);
  assert.match(badRes.stdout, /\[FAIL\] docs\/bad\.md:3: non-English CJK/);
  assert.match(badRes.stdout, /\[FAIL\] docs\/bad\.md:4: non-English CJK/);
});
