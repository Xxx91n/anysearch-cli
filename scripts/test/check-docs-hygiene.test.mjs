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
  const res = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    env: childEnv,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (res.error) throw new Error(`check-docs-hygiene failed to run: ${res.error.message}`);
  return res;
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ans-docs-hygiene-"));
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
  '<picture><source srcset="./docs/hero.svg 1x, ./docs/hero-dark.svg 2x"><img src="./docs/hero.svg" alt="hero"></picture>',
  '<a href="docs/guide.md#usage">Guide</a>',
  "",
  "## Quickstart",
  "",
  "Run on `127.0.0.1:3001` at 12:30. See [Tips & Tricks](#tips--tricks) and [Extra](#extra-1).",
  "Parentheses path: [note](docs/note(1).md), SVG fragment: [icon](docs/hero.svg#viewBox), Setext anchor: [s](docs/guide.md#setext-sub).",
  "<!-- [commented out broken link](docs/does-not-exist.md) -->",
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

function bilingualTree() {
  return {
    "README.md": VALID_README_EN,
    "README.zh-CN.md": VALID_README_ZH,
    "docs/hero.svg": "<svg/>",
    "docs/hero-dark.svg": "<svg/>",
    "docs/note(1).md": "# Note\n\nValid file with parens in name.\n",
    "docs/guide.md": "# Guide\n\n## Usage\n\nDetails.\n\nSetext Sub\n----------\n\nBody.\n",
  };
}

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

test("exits 2 when a target English doc is unreadable", (t) => {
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

test("exits 2 when root AGENTS.md is unreadable", (t) => {
  const root = makeTempDir(t);
  const agentsFile = path.join(root, "AGENTS.md");
  writeTree(root, { "AGENTS.md": "# AGENTS\n\nClean English.\n" });
  const restore = makeUnreadable(t, agentsFile);
  if (!restore) return;
  t.after(restore);

  const res = runCheck({ root });
  assert.equal(res.status, 2);
  assert.match(res.stdout, /\[ERROR\] AGENTS\.md:/);
});

test("exits 2 when a linked anchor target .md is unreadable", (t) => {
  const root = makeTempDir(t);
  const targetMd = path.join(root, "docs", "eval", "target.md");
  writeTree(root, {
    "docs/index.md": "# Index\n\nSee [target](eval/target.md#section).\n",
    "docs/eval/target.md": "# Target\n\n## Section\n",
  });
  const restore = makeUnreadable(t, targetMd);
  if (!restore) return;
  t.after(restore);

  const res = runCheck({ root });
  assert.equal(res.status, 2);
  assert.match(res.stdout, /\[ERROR\] docs\/eval\/target\.md:/);
});

test("AGENTS.md: historical clean fixture (cbe923e4) passes while allowing issue numbers", (t) => {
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

test("AGENTS.md: enforces line/byte limits, ENOTDIR paths, and dynamic top-level dirs without limiting sub-package AGENTS.md", (t) => {
  const root = makeTempDir(t);
  const over100 = Array.from({ length: 101 }, (_, i) => `Line ${i + 1}`).join("\n") + "\n";
  writeTree(root, {
    "AGENTS.md":
      over100 +
      "Missing path: `scripts/does-not-exist.mjs` and ENOTDIR: `AGENTS.md/sub` and new dir: `configs/missing.json`.\n",
    "configs/real.json": "{}\n",
    "packages/kernel/AGENTS.md": "中文\n".repeat(120),
  });

  const res = runCheck({ root });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /\[FAIL\] AGENTS\.md:101: AGENTS\.md exceeds 100 lines/);
  assert.match(res.stdout, /\[FAIL\] AGENTS\.md:102: referenced repo path "scripts\/does-not-exist\.mjs" does not exist/);
  assert.match(res.stdout, /\[FAIL\] AGENTS\.md:102: referenced repo path "AGENTS\.md\/sub" does not exist/);
  assert.match(res.stdout, /\[FAIL\] AGENTS\.md:102: referenced repo path "configs\/missing\.json" does not exist/);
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

test("GLOSSARY.md: historical dirty fixture (ce90ad60) catches issue numbers and dangling codes", (t) => {
  const root = makeTempDir(t);
  writeTree(root, { "GLOSSARY.md": fixture("glossary-dirty-ce90ad60.md") });

  const res = runCheck({ root });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /\[FAIL\] GLOSSARY\.md:\d+: issue number "#279" is not allowed/);
  assert.match(res.stdout, /\[FAIL\] GLOSSARY\.md:\d+: dangling code "D1" is not allowed/);
});

test("GLOSSARY.md: catches heading issue numbers, duplicates, missing _Avoid_, bare entries, and missing code symbols; allows allowlisted codes and hex colors", (t) => {
  const root = makeTempDir(t);
  writeTree(root, {
    "packages/kernel/src/lease.ts": "export function acquireSessionLease() {}\n",
    "apps/plugin/package.json": '{"name":"@anysearch-cli/plugin","exports":{"./hooks":"./dist/hooks.js"}}\n',
    "GLOSSARY.md": [
      "# GLOSSARY",
      "",
      "## Section #42",
      "",
      "- **好词条**: 用 L0/L1/L2、H1-H6、V1-V3、S3 和色号 #123456 以及 [锚点](a.md#123) 和 <a href=\"a.md#456\">HTML锚点</a>（代码里叫 `acquireSessionLease` / @anysearch-cli/plugin）。",
      "  _Avoid_: BadTerm",
      "",
      "[sec-ref]: a.md#789",
      "",
      "- **好词条**: 重复定义了。",
      "  _Avoid_: Dup",
      "",
      "- **缺避免**: 没有 _Avoid_ 行。",
      "",
      "- **裸词条**:",
      "  _Avoid_: Bare",
      "",
      "- **幽灵符号**: 括号里写错符号（代码里叫 `GhostRemovedSymbol` / `@anysearch-cli/missing-package` / @anysearch-cli/missing-bare/sub）。",
      "  _Avoid_: Ghost",
      "",
      "- 破损格式",
      "",
    ].join("\n"),
  });

  const res = runCheck({ root });
  assert.equal(res.status, 1);
  assert.doesNotMatch(res.stdout, /"L0"|"H1"|"V1"|"S3"|"#123456"|"#123"|"#456"|"#789"|"@anysearch-cli\/plugin"/);
  assert.match(res.stdout, /\[FAIL\] GLOSSARY\.md:3: issue number "#42" is not allowed/);
  assert.match(res.stdout, /duplicate glossary term "好词条"/);
  assert.match(res.stdout, /glossary entry "缺避免" is missing a following "  _Avoid_: \.\.\." line/);
  assert.match(res.stdout, /glossary entry "裸词条" is missing a definition/);
  assert.match(res.stdout, /code symbol "GhostRemovedSymbol" named in glossary entry "幽灵符号" not found in repo/);
  assert.match(res.stdout, /code symbol "@anysearch-cli\/missing-package" named in glossary entry "幽灵符号" not found in repo/);
  assert.match(res.stdout, /code symbol "@anysearch-cli\/missing-bare\/sub" named in glossary entry "幽灵符号" not found in repo/);
  assert.match(res.stdout, /malformed glossary entry/);
});

test("README.md & README.zh-CN.md: aligned bilingual pair passes with CRLF, srcset, parens, HTML comments, Setext, and non-md fragments", (t) => {
  const root = makeTempDir(t);
  writeTree(root, bilingualTree());

  const res = runCheck({ root });
  assert.equal(res.status, 0, res.stdout + res.stderr);
});

test("README.md: historical dirty fixture (ce90ad60) catches Design:, CJK, and issue numbers", (t) => {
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

test("README pair: catches level mismatch, broken srcset/href/badge/ENOTDIR/javascript links, late switcher, source line refs, and unclosed fence", (t) => {
  const root = makeTempDir(t);
  writeTree(root, {
    "README.md": [
      "# Demo",
      "",
      "[![license](docs/missing-badge.svg)](MISSING_LICENSE)",
      '<source srcset="./docs/missing-a.svg 1x, ./docs/missing-b.svg 2x">',
      '<a href="docs/missing-anchor.md">broken html link</a>',
      "[xss](javascript:alert(1)) and [enotdir](README.md/sub)",
      "",
      "## One",
      "",
      "See `src/app.ts:42` and [link](docs/missing.md) and [bad anchor](#nope).",
      "",
      "### Sub",
      ...Array.from({ length: 10 }, () => ""),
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
  assert.match(res.stdout, /\[FAIL\] README\.md:23: non-English CJK character/);
  assert.match(res.stdout, /broken local link target "MISSING_LICENSE"/);
  assert.match(res.stdout, /broken local image target "docs\/missing-badge\.svg"/);
  assert.match(res.stdout, /broken local image target "\.\/docs\/missing-a\.svg"/);
  assert.match(res.stdout, /broken local html target "docs\/missing-anchor\.md"/);
  assert.match(res.stdout, /forbidden link scheme "javascript:alert\(1\)" is not allowed/);
  assert.match(res.stdout, /broken local link target "README\.md\/sub"/);
  assert.match(res.stdout, /source line reference "src\/app\.ts:42"/);
  assert.match(res.stdout, /source line reference "#L10"/);
  assert.match(res.stdout, /broken local link target "docs\/missing\.md"/);
  assert.match(res.stdout, /broken anchor "#nope"/);
  assert.match(res.stdout, /unclosed fenced code block/);
  assert.match(res.stdout, /heading #2 level mismatch with README\.md/);
});

test("README pairing: catches heading count mismatch and missing partner README in either direction", (t) => {
  // Heading count mismatch
  const countRoot = makeTempDir(t);
  writeTree(countRoot, {
    "README.md": "# Demo\n\n[简体中文](README.zh-CN.md)\n\n## One\n\n## Two\n",
    "README.zh-CN.md": "# Demo\n\n[English](README.md)\n\n## 一\n",
  });
  const countRes = runCheck({ root: countRoot });
  assert.equal(countRes.status, 1);
  assert.match(countRes.stdout, /H2\/H3 heading count mismatch with README\.md \(README\.md has 2, README\.zh-CN\.md has 1\)/);

  // Only README.md exists
  const enOnlyRoot = makeTempDir(t);
  writeTree(enOnlyRoot, { "README.md": "# Demo\n\n[简体中文](README.zh-CN.md)\n" });
  const enOnlyRes = runCheck({ root: enOnlyRoot });
  assert.equal(enOnlyRes.status, 1);
  assert.match(enOnlyRes.stdout, /README\.zh-CN\.md is missing while README\.md exists/);

  // Only README.zh-CN.md exists
  const zhOnlyRoot = makeTempDir(t);
  writeTree(zhOnlyRoot, { "README.zh-CN.md": "# Demo\n\n[English](README.md)\n" });
  const zhOnlyRes = runCheck({ root: zhOnlyRoot });
  assert.equal(zhOnlyRes.status, 1);
  assert.match(zhOnlyRes.stdout, /README\.md is missing while README\.zh-CN\.md exists/);
});

test("README --base detects one-sided edits in both directions and ignores inherited GIT_DIR / GIT_WORK_TREE", (t) => {
  const root = makeTempDir(t);
  writeTree(root, bilingualTree());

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

  // With --base and polluted GIT_DIR / GIT_WORK_TREE / GIT_CONFIG_*: still reads temp repo and catches one-sided edit.
  const oneSidedEn = runCheck({
    root,
    args: ["--base", baseSha],
    env: {
      GIT_DIR: path.join(root, "nonexistent-git-dir"),
      GIT_WORK_TREE: path.join(root, "nonexistent-work-tree"),
      GIT_CONFIG_GLOBAL: path.join(root, "nonexistent-gitconfig"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.bare",
      GIT_CONFIG_VALUE_0: "true",
    },
  });
  assert.equal(oneSidedEn.status, 1, oneSidedEn.stdout + oneSidedEn.stderr);
  assert.match(oneSidedEn.stdout, /\[FAIL\] README\.md:1: one-sided README edit/);

  // Sync README.zh-CN.md too: passes with --base.
  writeTree(root, { "README.zh-CN.md": VALID_README_ZH + "\n补充中文行。\n" });
  runGit(["add", "README.zh-CN.md"]);
  runGit(["commit", "-m", "sync zh"]);
  const syncedSha = runGit(["rev-parse", "HEAD"]);
  assert.equal(runCheck({ root, args: ["--base", baseSha] }).status, 0);

  // Mirror direction: edit only README.zh-CN.md from syncedSha.
  writeTree(root, { "README.zh-CN.md": VALID_README_ZH + "\n补充中文行。\n再加一行。\n" });
  runGit(["add", "README.zh-CN.md"]);
  runGit(["commit", "-m", "one-sided zh"]);

  const oneSidedZh = runCheck({ root, args: ["--base", syncedSha] });
  assert.equal(oneSidedZh.status, 1, oneSidedZh.stdout + oneSidedZh.stderr);
  assert.match(oneSidedZh.stdout, /\[FAIL\] README\.zh-CN\.md:1: one-sided README edit/);
});

test("English docs: allows single-line docs-hygiene:allow-cjk, handles frontmatter vs leading thematic break anchors, rejects HTML comments with CJK, and skips excluded paths", (t) => {
  const root = makeTempDir(t);
  writeTree(root, {
    "docs/ok.md": [
      "# OK — Guide · Notes",
      "",
      'Alias example: `"中文别名"` <!-- docs-hygiene:allow-cjk -->',
      "",
      "See [agents note](agents/rules.md#rules), [frontmatter doc](with-fm.md#real-heading), and [thematic break doc](with-hr.md#after-hr).",
      "Reference links: [Guide][guide-ref], [Indented][], [shortcut-ref], [`code-ref`][], [unused-def][unknown-label], and `[unused-def]`.",
      "Double backtick span with inner single backtick: ``a ` [ignored](not-a-real-file.md)``.",
      "",
      "<!--",
      "## Usage",
      "-->",
      "<!-- note --> ## Comment Prefixed Not Heading",
      "<!--> short comment",
      "",
      "  ## Usage",
      "",
      "Link to [usage](#usage) after commented heading and 2-space indented ATX.",
      "",
      "    ## Four Space Code Heading",
      "",
      "[guide-ref]: agents/rules.md#rules",
      "[Indented]: with-fm.md#real-heading",
      "[shortcut-ref]: with-hr.md#after-hr",
      "[`code-ref`]: agents/rules.md#rules",
      "[unused-def]: does-not-exist-unused.md",
      "",
    ].join("\r\n"),
    "docs/with-fm.md": [
      "---",
      "# generated metadata comment",
      "title: Frontmatter Doc",
      "owner: docs",
      "---",
      "",
      "# Real Heading",
      "",
      "Body.",
      "",
    ].join("\n"),
    "docs/with-hr.md": [
      "---",
      "",
      "## After HR",
      "",
      "---",
      "",
      "Body.",
      "",
    ].join("\n"),
    "docs/agents/rules.md": "# Rules\n\nAll English.\n",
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

  writeTree(root, {
    "docs/bad.md": [
      "---",
      "# generated metadata comment",
      "title: Bad",
      "owner: docs",
      "---",
      "",
      "# Bad",
      "",
      "<!-- 普通中文注释必须报错 -->",
      "Fullwidth comma，here.",
      "Inline `<!--` must not mute [broken](docs/nope.md) or [fm-not-heading](#owner-docs) after it.",
      "Broken ref links: [missing][bad-ref], [bad-collapsed][], [bad-shortcut], [`bad-code-ref`][], ![bad-img][bad-img-ref].",
      "Commented heading dedup must not create [dup](#usage-1), comment-prefixed is not heading [prefixed](#comment-prefixed-not-heading), and 4-space indented heading is code [code](#four-space-code-heading).",
      "<!--> [after-short-comment](missing-after-short-1.md) and <!---> [after-short-comment-2](missing-after-short-2.md) and `unclosed [after-unclosed](missing-after-unclosed.md).",
      "",
      "<!-- ## Usage -->",
      "<!-- note --> ## Comment Prefixed Not Heading",
      "## Usage",
      "",
      "    ## Four Space Code Heading",
      "",
      "[bad-ref]: missing-ref.md",
      "[bad-collapsed]: ok.md#no-such-anchor",
      "[bad-shortcut]: javascript:alert(1)",
      "[`bad-code-ref`]: missing-code-ref.md",
      "[bad-img-ref]: missing-img.svg",
      "",
    ].join("\n"),
  });

  const badRes = runCheck({ root });
  assert.equal(badRes.status, 1);
  assert.match(badRes.stdout, /\[FAIL\] docs\/bad\.md:9: non-English CJK/);
  assert.match(badRes.stdout, /\[FAIL\] docs\/bad\.md:10: non-English CJK/);
  assert.match(badRes.stdout, /\[FAIL\] docs\/bad\.md:11: broken local link target "docs\/nope\.md"/);
  assert.match(badRes.stdout, /\[FAIL\] docs\/bad\.md:11: broken anchor "#owner-docs"/);
  assert.match(badRes.stdout, /\[FAIL\] docs\/bad\.md:12: broken local link target "missing-ref\.md"/);
  assert.match(badRes.stdout, /\[FAIL\] docs\/bad\.md:12: broken anchor "#no-such-anchor" in "ok\.md#no-such-anchor"/);
  assert.match(badRes.stdout, /\[FAIL\] docs\/bad\.md:12: forbidden link scheme "javascript:alert\(1\)" is not allowed/);
  assert.match(badRes.stdout, /\[FAIL\] docs\/bad\.md:12: broken local link target "missing-code-ref\.md"/);
  assert.match(badRes.stdout, /\[FAIL\] docs\/bad\.md:12: broken local image target "missing-img\.svg"/);
  assert.match(badRes.stdout, /\[FAIL\] docs\/bad\.md:13: broken anchor "#usage-1"/);
  assert.match(badRes.stdout, /\[FAIL\] docs\/bad\.md:13: broken anchor "#comment-prefixed-not-heading"/);
  assert.match(badRes.stdout, /\[FAIL\] docs\/bad\.md:13: broken anchor "#four-space-code-heading"/);
  assert.match(badRes.stdout, /\[FAIL\] docs\/bad\.md:14: broken local link target "missing-after-short-1\.md"/);
  assert.match(badRes.stdout, /\[FAIL\] docs\/bad\.md:14: broken local link target "missing-after-short-2\.md"/);
  assert.match(badRes.stdout, /\[FAIL\] docs\/bad\.md:14: broken local link target "missing-after-unclosed\.md"/);
});
