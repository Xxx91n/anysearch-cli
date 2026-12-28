#!/usr/bin/env node
// Fails when an old data file name, env var, or directory location comes back.
// Scans every file path and file content Git can see (`ls-files -z --cached
// --others --exclude-standard`) for:
//   anysearch.db, anysearch-pending.jsonl, anysearch.mdc,
//   ANYSEARCH_MODEL_CACHE, ANYSEARCH_FAIL_OPEN,
//   and the old `.anysearch` / `.anysearch-cli` directory shapes.
// CI runs it on every `check-build`, docs-only PRs included. The push gate
// also runs its self-test in a full run.
//
// Usage:
//   node scripts/check-old-names.mjs    # this checkout
//
// Exit codes: 0 clean · 1 an old name outside the allowlist, or a stale
// allowlist entry · 2 the check could not run (no Git, an unreadable file, or
// nothing checked).
//
// A name built at runtime (`"anysearch" + ".db"`) is not seen. Names outside
// the rename scope — `api.anysearch.com`, `@anysearch-cli/*`,
// `mcpServers.anysearch`, `ANYSEARCH_API_KEY` — are not matched. Files with a
// NUL byte are skipped as binary, along with `pnpm-lock.yaml`, `node_modules/`,
// `dist/`, and `.git/`.
import { spawnSync } from "node:child_process";
import { gitEnv } from "./preflight-git.mjs";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Which checkout to scan. Tests point this at a throwaway repo. */
const ROOT = process.env.ANS_CHECK_OLD_NAMES_ROOT ? path.resolve(process.env.ANS_CHECK_OLD_NAMES_ROOT) : SCRIPT_ROOT;

/**
 * Files and directories whose old-name mentions are history or fixtures. No
 * globs; entries ending in `/` cover that directory. Every entry must still
 * exist in the tree, and the self-test pins the exact list, so adding or
 * removing one changes both files.
 */
export const FILE_ALLOWLIST = [
  "CHANGELOG.md",
  "docs/acceptance-267.md",
  "docs/acceptance-312.md",
  "docs/eval/",
  "docs/research/",
  "docs/release-notes/",
  "scripts/test/fixtures/docs-hygiene/readme-en-dirty-ce90ad60.md",
];

/**
 * Exact trimmed lines in negative tests that keep an old name to prove it is
 * ignored. The self-test pins this list too, so changing it touches both files.
 */
export const LINE_ALLOWLIST = new Map([
  ["apps/cli/test/config-env-parity.test.ts", [
    'mkdirSync(join(home, ".anysearch"), { recursive: true });',
    'writeFileSync(join(home, ".anysearch", "config.env"), "ANS_DOMAIN=legacy\\n", "utf8");',
  ]],
  ["apps/mcp/test/server.test.ts", [
    '!existsSync(join(expectedParent, "anysearch.db")),',
    '"cold-HOME default boot did not create the old ~/.ans/anysearch.db"',
  ]],
  ["apps/plugin/test/antigravity-contract.test.ts", [
    'assert.ok(!existsSync(join(dir, "anysearch-pending.jsonl")), "legacy pending file must not be written");',
    'testAsync(".mdc fallback: any invocation writes .antigravity/rules/ans.mdc in cwd workspace and leaves legacy anysearch.mdc untouched", async () => {',
    'const legacyMdc = join(dir, ".antigravity", "rules", "anysearch.mdc");',
    'assert.equal(readFileSync(legacyMdc, "utf8"), "legacy mdc content", "legacy anysearch.mdc must not be overwritten or deleted");',
    'testAsync("legacy anysearch-pending.jsonl is not read, written, or deleted", async () => {',
    'const legacyPending = join(dir, "anysearch-pending.jsonl");',
  ]],
  ["apps/plugin/test/plugin.test.ts", [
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
  ]],
  ["packages/embedding/test/embedding.test.ts", [
    "//    env var still wins over it; the old ANYSEARCH_MODEL_CACHE name is ignored",
    "delete process.env.ANYSEARCH_MODEL_CACHE;",
    'process.env.ANYSEARCH_MODEL_CACHE = "/old/models";',
    '"ANYSEARCH_MODEL_CACHE must be ignored, with no fallback");',
  ]],
  ["packages/store/test/ans-home-parity.test.ts", [
    'writeFileSync(join(box.home, ".ans", "anysearch.db"), "old");',
    'mkdirSync(join(box.home, ".anysearch"), { recursive: true });',
    'writeFileSync(join(box.home, ".anysearch", "anysearch.db"), "older");',
    'mkdirSync(join(box.home, ".anysearch", "attribution-gold-revisions"), { recursive: true });',
    'mkdirSync(join(box.home, ".anysearch-cli", "attribution-gold-revisions"), { recursive: true });',
  ]],
  ["docs/ans-layout.md", [
    "- **No legacy layout compatibility**: `~/.anysearch`, `~/.anysearch-cli`, `<project>/.anysearch`, `<project>/.anysearch-cli`, and `<project>/domains/` are no longer read, migrated, or deleted. Data left there is ignored; move it by hand if you still need it.",
    "- **Renamed data files**: `~/.ans/ans.db` replaces `~/.ans/anysearch.db`, `ans-pending.jsonl` replaces `anysearch-pending.jsonl`, and `ans.mdc` replaces `anysearch.mdc`. Old files are not read, migrated, or deleted.",
    "- **Renamed environment variable**: `ANS_MODEL_CACHE` replaces `ANYSEARCH_MODEL_CACHE` (no fallback). `ANYSEARCH_API_KEY` and `ANYSEARCH_ENDPOINT` are external provider variables and are unchanged.",
    "- **Breaking change for external scripts**: any shell alias, CI job, or script that hard-coded `~/.anysearch`, `~/.anysearch-cli`, `.anysearch`, `.anysearch-cli`, `anysearch.db`, `anysearch-pending.jsonl`, `anysearch.mdc`, or `ANYSEARCH_MODEL_CACHE` must switch to the new names. Other `ANS_*` variables are unchanged.",
  ]],
  ["packages/store/test/ans-paths.test.ts", [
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
  ]],
]);

/** A Design: comment, but not a block comment closed before code on the same line. */
function isDesignComment(line) {
  if (/^\s*\/\/\s*Design:/.test(line)) return true;
  const open = line.match(/^\s*(?:\/\*+|\*)\s*Design:/);
  if (!open) return false;
  const close = line.indexOf("*/", open[0].length);
  return close === -1 || line.slice(close + 2).trim() === "";
}

/** Rule-based line allowances: markers and Design comments. */
const LINE_RULES = [
  { file: "GLOSSARY.md", match: (line) => /^\s*_Avoid_:/.test(line) },
  { file: "scripts/installed-acceptance.mjs", match: (line) => line.includes("strayLegacy") },
  { match: isDesignComment },
];

/** The scanner and its self-test hold the patterns and fixtures on purpose. */
const SELF_FILES = new Set(["scripts/check-old-names.mjs", "scripts/test/check-old-names.test.mjs"]);
/** Build/tool directories Git may list in a fresh tree without an ignore file. */
const SKIPPED_SEGMENTS = new Set(["node_modules", "dist", ".git"]);
const SKIPPED_BASENAMES = new Set(["pnpm-lock.yaml"]);

// Shapes to catch, longest first. `matchAll` resumes after each match, so
// `~/.anysearch` is reported once. A bare `.anysearch` is caught after ordinary
// punctuation or space, but not after a word, `?`, `.`, `)`, `]`, `}`, or `!`
// (property access and spread), and not before a word character, `-`, or a
// dotted label like `.com`.
const OLD_NAME = new RegExp([
  /~\/\.anysearch(?![\w-])(?!\.[A-Za-z0-9])/.source,
  /~\\\.anysearch(?![\w-])(?!\.[A-Za-z0-9])/.source,
  /"\.anysearch"/.source,
  /'\.anysearch'/.source,
  /`\.anysearch`/.source,
  /\/\.anysearch(?![\w-])(?!\.[A-Za-z0-9])/.source,
  /\\\.anysearch(?![\w-])(?!\.[A-Za-z0-9])/.source,
  /\.anysearch-cli\b/.source,
  /\.anysearch\//.source,
  /(?<![\w?.!)\]}])\.anysearch(?![\w-])(?!\.[A-Za-z0-9])/.source,
  /anysearch-pending\.jsonl\b/.source,
  /anysearch\.db\b/.source,
  /anysearch\.mdc\b/.source,
  /\bANYSEARCH_MODEL_CACHE\b/.source,
  /\bANYSEARCH_FAIL_OPEN\b/.source,
].join("|"), "g");

function normalize(file) {
  return file.split(path.sep).join("/");
}

function gitListed() {
  // Clear GIT_DIR and friends: a hook exports them, and git would then list a
  // different repository than ROOT.
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
    env: gitEnv(),
  });
  if (listed.error) throw new Error("cannot run git ls-files: " + listed.error.message);
  if (listed.status !== 0) {
    throw new Error("git ls-files failed in " + ROOT + " (exit " + listed.status + ")");
  }
  return String(listed.stdout).split("\0").filter(Boolean).map(normalize).sort();
}

function isSkippedPath(file) {
  if (SELF_FILES.has(file)) return true;
  if (SKIPPED_BASENAMES.has(path.posix.basename(file))) return true;
  return file.split("/").some((segment) => SKIPPED_SEGMENTS.has(segment));
}

/** A file-level allowlist entry covers a whole file or a `/`-suffixed directory. */
function isAllowedFile(file) {
  return FILE_ALLOWLIST.some((entry) => (entry.endsWith("/") ? file.startsWith(entry) : file === entry));
}

/** Whether a line-shaped rule allows this line. */
function lineRuleAllows(file, line) {
  return LINE_RULES.some((rule) => {
    if (rule.file !== undefined && rule.file !== file) return false;
    return rule.match(line);
  });
}

function run() {
  let listed;
  try {
    listed = gitListed();
  } catch (error) {
    process.stderr.write("check-old-names: " + error.message + "\n");
    return 2;
  }
  const files = listed.filter((file) => !isSkippedPath(file));
  if (files.length === 0) {
    process.stderr.write("check-old-names: no files found — refusing to pass with nothing checked\n");
    return 2;
  }

  let violations = 0;
  let unreadable = 0;
  let binary = 0;
  let checked = 0;
  let allowlisted = 0;
  const usedLines = new Set();

  for (const file of files) {
    OLD_NAME.lastIndex = 0;
    for (const match of file.matchAll(OLD_NAME)) {
      violations += 1;
      process.stdout.write("[FAIL] " + file + ":0: " + match[0] + " (old path)\n");
    }
    if (isAllowedFile(file)) {
      allowlisted += 1;
      continue;
    }
    let buffer;
    try {
      buffer = fs.readFileSync(path.join(ROOT, file));
    } catch (error) {
      unreadable += 1;
      process.stdout.write("[ERROR] " + file + ": " + error.message + "\n");
      continue;
    }
    if (buffer.includes(0)) {
      binary += 1;
      continue;
    }
    checked += 1;
    const lines = buffer.toString("utf8").split("\n");
    lines.forEach((raw, index) => {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      OLD_NAME.lastIndex = 0;
      const matches = [...line.matchAll(OLD_NAME)];
      if (matches.length === 0) return;
      if (lineRuleAllows(file, line)) return;
      const trimmed = line.trim();
      const allowed = LINE_ALLOWLIST.get(file);
      if (allowed !== undefined && allowed.includes(trimmed)) {
        usedLines.add(file + "\0" + trimmed);
        return;
      }
      for (const match of matches) {
        violations += 1;
        process.stdout.write("[FAIL] " + file + ":" + (index + 1) + ": " + match[0] + "\n");
      }
    });
  }

  if (checked === 0 && allowlisted === 0 && unreadable === 0 && violations === 0) {
    process.stderr.write("check-old-names: no readable text files found — refusing to pass with nothing checked\n");
    return 2;
  }

  // Stale entries fail until removed. The self-test copies the exact lists, so
  // adding or removing an entry means changing both files.
  for (const entry of FILE_ALLOWLIST) {
    const present = entry.endsWith("/")
      ? listed.some((file) => file.startsWith(entry))
      : listed.includes(entry);
    if (present) continue;
    violations += 1;
    process.stdout.write("[FAIL] " + entry + ": stale allowlist entry (not in the tree); drop it\n");
  }
  for (const [file, lines] of LINE_ALLOWLIST) {
    for (const text of lines) {
      if (usedLines.has(file + "\0" + text)) continue;
      violations += 1;
      process.stdout.write("[FAIL] " + file + ": stale allowlist line (no old name there anymore); drop it: " + text + "\n");
    }
  }

  process.stdout.write(
    checked + " files checked, " + violations + " violation" + (violations === 1 ? "" : "s") +
    (unreadable > 0 ? ", " + unreadable + " unreadable" : "") +
    (binary > 0 ? ", " + binary + " binary skipped" : "") + "\n",
  );
  if (unreadable > 0) return 2;
  return violations === 0 ? 0 : 1;
}

// Importable by the self-test (for the allowlist) without running the check.
const invokedDirectly = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exitCode = run();
