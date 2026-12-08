#!/usr/bin/env node
// Checks core docs (root AGENTS.md, GLOSSARY.md, README.md, README.zh-CN.md)
// and English docs under docs/ (excluding historical logs/evals) for hard
// formatting, language, link, and pairing errors. Zero external dependencies.
//
// Usage:
//   node scripts/check-docs-hygiene.mjs [--base <sha>]
//
// Options:
//   --base <sha>  Enable one-sided README.md / README.zh-CN.md edit check
//                 against `git merge-base <sha> HEAD` (exits 2 if invalid).
//
// Exit codes:
//   0  clean
//   1  one or more violations found
//   2  invalid args, invalid --base, unreadable file, or nothing checked
//
// Environment:
//   ANS_CHECK_DOCS_HYGIENE_ROOT  Override repo root directory (used by tests).

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  extractAgentsBacktickPaths,
  extractHeadings,
  findCjk,
  hasAllowCjkDirective,
  scanFencedBlocks,
  splitLines,
  statPath,
  stripInlineCode,
  stripLinkTargets,
  validateLocalReferences,
} from "./docs-hygiene-markdown.mjs";
import { gitIn } from "./preflight-git.mjs";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = process.env.ANS_CHECK_DOCS_HYGIENE_ROOT
  ? path.resolve(process.env.ANS_CHECK_DOCS_HYGIENE_ROOT)
  : SCRIPT_ROOT;

const AGENTS_MAX_LINES = 100;
const AGENTS_MAX_BYTES = 8192;
const AGENTS_MAX_LINE_BYTES = 500;

const README_EN_SWITCHER = "[简体中文](README.zh-CN.md)";
const README_ZH_SWITCHER = "[English](README.md)";
const README_SWITCHER_MAX_LINE = 20;

// Historical Chinese records kept untouched; excluded from English doc checks.
// Listed explicitly (not via wildcard) so future docs/acceptance-*.md files
// are never silently skipped.
const SKIPPED_DOCS_FILES = new Set([
  "docs/acceptance-267.md", // frozen historical Chinese acceptance log
  "docs/acceptance-312.md", // frozen historical Chinese acceptance log
  "docs/knowledge-ranking.md", // frozen historical Chinese ranking evaluation note
]);

const GLOSSARY_ALLOWED_CODES = new Set([
  "L0", "L1", "L2",
  "H1", "H2", "H3", "H4", "H5", "H6",
  "V1", "V2", "V3",
  "S3",
]);

const SOURCE_SCAN_ROOTS = ["packages", "apps", "scripts", "domains", "package.json"];
const SOURCE_SKIP_DIRS = new Set(["node_modules", "dist", ".git"]);
const SOURCE_TEXT_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs|json|toml|md|sql|sh|ps1|ya?ml)$/i;

// Matches `#123` issue references, excluding `#rrggbb` hex colors and identifiers.
const ISSUE_NUMBER_RE = /(?<![A-Za-z0-9_])#(\d+)\b/g;
const HEX_COLOR_RE = /#[0-9a-fA-F]{6}\b/g;
const DANGLING_CODE_RE = /(?<![A-Za-z0-9_])([A-Z]\d{1,2})(?![A-Za-z0-9_])/g;
const SOURCE_LINE_REF_RE =
  /\b[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|c|cpp|h|sh|ps1|toml|json|ya?ml|sql|md):\d+\b/;
const GITHUB_LINE_ANCHOR_RE = /#L\d+(?:-L?\d+)?\b/;

function toPosixRel(filePath) {
  return path.relative(ROOT, filePath).split(path.sep).join("/");
}

function parseArgs(argv) {
  let baseSha = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base") {
      if (i + 1 >= argv.length || !argv[i + 1] || argv[i + 1].startsWith("-")) {
        return { error: "missing value for --base" };
      }
      baseSha = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--base=")) {
      const value = arg.slice("--base=".length);
      if (!value) return { error: "empty value for --base" };
      baseSha = value;
    } else {
      return { error: `unknown argument: ${arg}` };
    }
  }
  return { baseSha };
}

/** Find `#<digits>` issue numbers on a line outside ATX `#` prefixes, link targets, and 6-digit hex colors. */
function findIssueNumbers(line) {
  const withoutHeadingPrefix = line.replace(/^\s*#{1,6}\s+/, "");
  const cleaned = stripLinkTargets(withoutHeadingPrefix).replace(HEX_COLOR_RE, " ");
  const hits = [];
  for (const match of cleaned.matchAll(ISSUE_NUMBER_RE)) {
    hits.push(`#${match[1]}`);
  }
  return hits;
}

/** Build a searchable text corpus of source files and relative paths for GLOSSARY symbol lookup. */
function buildSourceCorpus(rootDir) {
  const parts = [];
  function walk(absPath) {
    // Unreadable source files are skipped; any glossary symbol only found there will report as missing.
    const { stat } = statPath(absPath);
    if (!stat) return;
    if (stat.isFile()) {
      const rel = path.relative(rootDir, absPath).split(path.sep).join("/");
      parts.push(rel);
      if (SOURCE_TEXT_EXT.test(absPath)) {
        try {
          parts.push(fs.readFileSync(absPath, "utf8"));
        } catch {
          // Non-target source files that cannot be read are skipped here.
        }
      }
      return;
    }
    if (!stat.isDirectory()) return;
    let entries;
    try {
      entries = fs.readdirSync(absPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SOURCE_SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(absPath, entry.name));
    }
  }
  for (const relRoot of SOURCE_SCAN_ROOTS) {
    walk(path.join(rootDir, relRoot));
  }
  return parts.join("\n");
}

/** Decide whether an unquoted token inside `(代码里叫 ...)` looks like a code identifier. */
function looksLikeCodeToken(token) {
  if (!token || /\s/.test(token)) return false;
  if (/[<>*?]/.test(token)) return false;
  if (/^@[a-z0-9-]+\/[a-z0-9._-]+$/i.test(token)) return true;
  if (/^[A-Za-z_][A-Za-z0-9_]*[._-][A-Za-z0-9_.-]+$/.test(token)) return true;
  if (/^[A-Za-z_][A-Za-z0-9_]{2,}$/.test(token)) return true;
  return false;
}

/**
 * Extract code identifiers named in `（代码里叫 ...）` / `(代码里叫 ...)` on a GLOSSARY entry line,
 * skipping plain English phrases with spaces (e.g. `Active Domain`) and template placeholders.
 */
function extractGlossaryCodeSymbols(line) {
  const symbols = [];
  const seen = new Set();
  const add = (sym) => {
    if (!sym || seen.has(sym)) return;
    seen.add(sym);
    symbols.push(sym);
  };

  const codeCallRe = /[（(]代码里叫\s*([^）)]+)[）)]/g;
  for (const match of line.matchAll(codeCallRe)) {
    const inner = match[1];
    // Extract complete backtick tokens first so scoped package names containing `/`
    // (e.g. `@anysearch-cli/plugin`) stay intact instead of being split on `/`.
    const withoutBackticks = inner.replace(/`([^`]*)`/g, (_, rawToken) => {
      const token = rawToken.trim();
      if (token && !/\s/.test(token) && !/[<>*?]/.test(token)) add(token);
      return "、";
    });
    // Remaining unquoted text: extract bare scoped `@scope/pkg` names before splitting on `/` or `、`,
    // keeping multi-word English phrases (e.g. `Active Domain`) intact so looksLikeCodeToken skips them.
    const withoutScoped = withoutBackticks.replace(
      /(?<![A-Za-z0-9_])(@[a-z0-9-]+\/[a-z0-9._-]+)/gi,
      (_, scoped) => {
        add(scoped);
        return "、";
      },
    );
    for (const part of withoutScoped.split(/\s*(?:\/|、)\s*/)) {
      const trimmed = part.trim();
      if (looksLikeCodeToken(trimmed)) add(trimmed);
    }
  }

  return symbols;
}

function reportUnclosedFences(violations, rel, unclosed) {
  for (const fence of unclosed) {
    violations.push({
      file: rel,
      line: fence.line,
      reason: `unclosed fenced code block (${fence.fence})`,
    });
  }
}

function reportLocalReferences(violations, unreadable, rel, filePath, lines, fencedLines, headingCache) {
  const result = validateLocalReferences(filePath, lines, fencedLines, ROOT, headingCache);
  for (const err of result.errors) {
    violations.push({ file: rel, line: err.line, reason: err.reason });
  }
  for (const ioErr of result.unreadable) {
    unreadable.push(ioErr);
  }
}

function checkAgents(filePath, text, violations, unreadable, headingCache) {
  const rel = toPosixRel(filePath);
  const lines = splitLines(text);
  const { fencedLines, unclosed } = scanFencedBlocks(lines);

  const totalBytes = Buffer.byteLength(text, "utf8");
  if (lines.length > AGENTS_MAX_LINES) {
    violations.push({
      file: rel,
      line: AGENTS_MAX_LINES + 1,
      reason: `AGENTS.md exceeds ${AGENTS_MAX_LINES} lines (${lines.length} lines)`,
    });
  }
  if (totalBytes > AGENTS_MAX_BYTES) {
    violations.push({
      file: rel,
      line: 1,
      reason: `AGENTS.md exceeds ${AGENTS_MAX_BYTES} UTF-8 bytes (${totalBytes} bytes)`,
    });
  }

  // Scan raw lines (including HTML comments) so ordinary Chinese comments in English
  // docs are rejected; only an explicit trailing `<!-- docs-hygiene:allow-cjk -->` exempts a line.
  for (const { line, text: content } of lines) {
    const lineBytes = Buffer.byteLength(content, "utf8");
    if (lineBytes > AGENTS_MAX_LINE_BYTES) {
      violations.push({
        file: rel,
        line,
        reason: `line exceeds ${AGENTS_MAX_LINE_BYTES} bytes (${lineBytes} bytes)`,
      });
    }
    const cjk = findCjk(content);
    if (cjk) {
      violations.push({
        file: rel,
        line,
        reason: `non-English CJK character or fullwidth punctuation "${cjk}" in AGENTS.md`,
      });
    }
  }

  reportUnclosedFences(violations, rel, unclosed);
  reportLocalReferences(violations, unreadable, rel, filePath, lines, fencedLines, headingCache);

  for (const item of extractAgentsBacktickPaths(lines, fencedLines, ROOT)) {
    const abs = path.resolve(ROOT, item.target);
    const { stat, error } = statPath(abs);
    if (error) {
      unreadable.push({ file: item.target, message: error.message });
      continue;
    }
    if (!stat) {
      violations.push({
        file: rel,
        line: item.line,
        reason: `referenced repo path "${item.target}" does not exist`,
      });
    }
  }
}

function checkGlossary(filePath, text, violations, getSourceCorpus) {
  const rel = toPosixRel(filePath);
  const lines = splitLines(text);
  const { fencedLines, unclosed } = scanFencedBlocks(lines);

  reportUnclosedFences(violations, rel, unclosed);

  const seenTerms = new Map();
  let corpus = null;

  for (let i = 0; i < lines.length; i += 1) {
    const { line, text: content } = lines[i];
    if (fencedLines.has(line)) continue;

    // 1. Issue numbers (#123)
    const stripped = stripInlineCode(content);
    for (const issueRef of findIssueNumbers(stripped)) {
      violations.push({
        file: rel,
        line,
        reason: `issue number "${issueRef}" is not allowed in GLOSSARY.md`,
      });
    }

    // 2. Dangling codes (e.g. D1) outside inline code and URLs
    const noUrls = stripped.replace(/https?:\/\/\S+/g, " ");
    for (const match of noUrls.matchAll(DANGLING_CODE_RE)) {
      const code = match[1];
      if (GLOSSARY_ALLOWED_CODES.has(code)) continue;
      violations.push({
        file: rel,
        line,
        reason: `dangling code "${code}" is not allowed in GLOSSARY.md`,
      });
    }

    // 3. Entry formatting: `- **Term**: definition` + next line `  _Avoid_: ...`
    if (/^\s*-\s+/.test(content)) {
      const entryMatch = /^-\s+\*\*([^*]+)\*\*\s*[:：](.*)$/.exec(content);
      if (!entryMatch) {
        violations.push({
          file: rel,
          line,
          reason: `malformed glossary entry (expected "- **Term**: <definition>")`,
        });
        continue;
      }
      const term = entryMatch[1].trim();
      const definition = entryMatch[2].trim();
      if (!definition) {
        violations.push({
          file: rel,
          line,
          reason: `glossary entry "${term}" is missing a definition`,
        });
      }
      if (seenTerms.has(term)) {
        violations.push({
          file: rel,
          line,
          reason: `duplicate glossary term "${term}" (first defined on line ${seenTerms.get(term)})`,
        });
      } else {
        seenTerms.set(term, line);
      }

      const nextLine = lines[i + 1];
      if (!nextLine || !/^\s+_Avoid_:\s*\S/.test(nextLine.text)) {
        violations.push({
          file: rel,
          line,
          reason: `glossary entry "${term}" is missing a following "  _Avoid_: ..." line`,
        });
      }

      // 4. Parenthesized code symbols must exist in the repo source tree.
      // Substring lookup intentionally allows approved prefix shorthands in
      // GLOSSARY.md (e.g. DomainConfig -> DomainConfigPort, UserRoot -> ensureUserRootProtected).
      const symbols = extractGlossaryCodeSymbols(content);
      if (symbols.length > 0) {
        if (corpus === null) corpus = getSourceCorpus();
        for (const sym of symbols) {
          if (!corpus.includes(sym)) {
            violations.push({
              file: rel,
              line,
              reason: `code symbol "${sym}" named in glossary entry "${term}" not found in repo`,
            });
          }
        }
      }
    }
  }
}

function checkReadmeCommon(filePath, text, isEnglish, violations, unreadable, headingCache) {
  const rel = toPosixRel(filePath);
  const lines = splitLines(text);
  const { fencedLines, unclosed } = scanFencedBlocks(lines);

  reportUnclosedFences(violations, rel, unclosed);

  let hasTopSwitcher = false;
  const expectedSwitcher = isEnglish ? README_EN_SWITCHER : README_ZH_SWITCHER;

  // Scan raw lines (including HTML comments) so ordinary Chinese comments in English
  // docs are rejected; only an explicit trailing `<!-- docs-hygiene:allow-cjk -->` exempts a line.
  for (const { line, text: content } of lines) {
    if (line <= README_SWITCHER_MAX_LINE && content.includes(expectedSwitcher)) {
      hasTopSwitcher = true;
    }

    if (isEnglish) {
      let checkText = content;
      if (line <= README_SWITCHER_MAX_LINE && checkText.includes(README_EN_SWITCHER)) {
        checkText = checkText.replaceAll(README_EN_SWITCHER, "");
      }
      const cjk = findCjk(checkText);
      if (cjk) {
        violations.push({
          file: rel,
          line,
          reason: `non-English CJK character or fullwidth punctuation "${cjk}" in README.md`,
        });
      }
    }

    if (fencedLines.has(line)) continue;

    // Forbid `Design:` (even inside inline code, matching historical ce90ad60 regression).
    if (/\bDesign:/.test(content)) {
      violations.push({
        file: rel,
        line,
        reason: `internal "Design:" note is not allowed in ${rel}`,
      });
    }

    // Forbid source file line numbers (`foo.ts:123` or `#L10`), without matching IPs or timestamps.
    // Intentionally inspects inline code and link targets (fenced code blocks are already skipped
    // above) because docs usually write source line refs in backticks or `#L` link anchors.
    const srcLineMatch = SOURCE_LINE_REF_RE.exec(content) ?? GITHUB_LINE_ANCHOR_RE.exec(content);
    if (srcLineMatch) {
      violations.push({
        file: rel,
        line,
        reason: `source line reference "${srcLineMatch[0]}" is not allowed in ${rel}`,
      });
    }

    // Forbid `#123` issue numbers outside ATX `#` prefixes, link targets, and hex colors.
    for (const issueRef of findIssueNumbers(stripInlineCode(content))) {
      violations.push({
        file: rel,
        line,
        reason: `issue number "${issueRef}" is not allowed in ${rel}`,
      });
    }
  }

  if (!hasTopSwitcher) {
    violations.push({
      file: rel,
      line: 1,
      reason: `missing top language switcher "${expectedSwitcher}" in lines 1-${README_SWITCHER_MAX_LINE}`,
    });
  }

  reportLocalReferences(violations, unreadable, rel, filePath, lines, fencedLines, headingCache);

  const h2h3 = extractHeadings(lines, fencedLines).filter((h) => h.level === 2 || h.level === 3);
  return { h2h3 };
}

function checkReadmePairing(enInfo, zhInfo, violations) {
  const enH = enInfo.h2h3;
  const zhH = zhInfo.h2h3;
  if (enH.length !== zhH.length) {
    violations.push({
      file: "README.zh-CN.md",
      line: 1,
      reason: `H2/H3 heading count mismatch with README.md (README.md has ${enH.length}, README.zh-CN.md has ${zhH.length})`,
    });
    return;
  }
  for (let i = 0; i < enH.length; i += 1) {
    if (enH[i].level !== zhH[i].level) {
      violations.push({
        file: "README.zh-CN.md",
        line: zhH[i].line,
        reason: `heading #${i + 1} level mismatch with README.md (README.md has H${enH[i].level}, README.zh-CN.md has H${zhH[i].level})`,
      });
    }
  }
}

function checkOneSidedReadmeDiff(baseSha, violations) {
  const mergeBaseRes = gitIn(ROOT, ["merge-base", baseSha, "HEAD"]);
  if (mergeBaseRes.error) {
    return { error: `could not run git merge-base: ${mergeBaseRes.error.message}` };
  }
  if (mergeBaseRes.status !== 0) {
    const detail = (mergeBaseRes.stderr || mergeBaseRes.stdout || "").trim();
    return { error: `invalid --base "${baseSha}": ${detail || `git merge-base exited ${mergeBaseRes.status}`}` };
  }
  const mergeBase = mergeBaseRes.stdout.trim();
  if (!mergeBase) {
    return { error: `invalid --base "${baseSha}": empty merge-base` };
  }

  const diffRes = gitIn(ROOT, ["diff", "--name-only", "--no-renames", "-z", mergeBase, "HEAD"]);
  if (diffRes.error) {
    return { error: `could not run git diff: ${diffRes.error.message}` };
  }
  if (diffRes.status !== 0) {
    const detail = (diffRes.stderr || diffRes.stdout || "").trim();
    return { error: `git diff failed: ${detail || `exited ${diffRes.status}`}` };
  }

  const changed = new Set(diffRes.stdout.split("\0").filter(Boolean));
  const touchedEn = changed.has("README.md");
  const touchedZh = changed.has("README.zh-CN.md");
  if (touchedEn && !touchedZh) {
    violations.push({
      file: "README.md",
      line: 1,
      reason: "one-sided README edit: README.md changed without updating README.zh-CN.md",
    });
  } else if (touchedZh && !touchedEn) {
    violations.push({
      file: "README.zh-CN.md",
      line: 1,
      reason: "one-sided README edit: README.zh-CN.md changed without updating README.md",
    });
  }
  return { error: null };
}

function checkEnglishDoc(filePath, text, violations, unreadable, headingCache) {
  const rel = toPosixRel(filePath);
  const lines = splitLines(text);
  const { fencedLines, unclosed } = scanFencedBlocks(lines);

  reportUnclosedFences(violations, rel, unclosed);

  // Scan raw lines (including HTML comments) so ordinary Chinese comments in English
  // docs are rejected; only an explicit trailing `<!-- docs-hygiene:allow-cjk -->` exempts a line.
  for (const { line, text: content } of lines) {
    if (hasAllowCjkDirective(content)) continue;
    const cjk = findCjk(content);
    if (cjk) {
      violations.push({
        file: rel,
        line,
        reason: `non-English CJK character or fullwidth punctuation "${cjk}" in ${rel}`,
      });
    }
  }

  reportLocalReferences(violations, unreadable, rel, filePath, lines, fencedLines, headingCache);
}

/**
 * Collect English docs under `docs/*.md` and `docs/agents/*.md` only.
 * Subdirectories `docs/eval/`, `docs/research/`, `docs/release-notes/` (historical
 * Chinese records/notes) and `docs/assets/` are intentionally excluded.
 */
function collectEnglishDocs(rootDir) {
  const files = [];
  const scanDir = (dirAbs) => {
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const full = path.join(dirAbs, entry.name);
      const rel = toPosixRel(full);
      if (SKIPPED_DOCS_FILES.has(rel)) continue;
      files.push(full);
    }
  };
  scanDir(path.join(rootDir, "docs"));
  scanDir(path.join(rootDir, "docs", "agents"));
  return files.sort();
}

function readTargetFile(filePath, unreadableList) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (error) {
    unreadableList.push({ file: toPosixRel(filePath), message: error.message });
    return null;
  }
}

function probeRootFile(filePath, unreadableList) {
  const { stat, error } = statPath(filePath);
  if (error) {
    unreadableList.push({ file: toPosixRel(filePath), message: error.message });
    return false;
  }
  return Boolean(stat?.isFile());
}

function run() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    process.stderr.write(`check-docs-hygiene: ${parsed.error}\n`);
    return 2;
  }

  const agentsPath = path.join(ROOT, "AGENTS.md");
  const glossaryPath = path.join(ROOT, "GLOSSARY.md");
  const readmeEnPath = path.join(ROOT, "README.md");
  const readmeZhPath = path.join(ROOT, "README.zh-CN.md");

  let englishDocs;
  try {
    englishDocs = collectEnglishDocs(ROOT);
  } catch (error) {
    process.stderr.write(`check-docs-hygiene: cannot list docs directory: ${error.message}\n`);
    return 2;
  }

  const violations = [];
  const unreadable = [];

  const hasAgents = probeRootFile(agentsPath, unreadable);
  const hasGlossary = probeRootFile(glossaryPath, unreadable);
  const hasReadmeEn = probeRootFile(readmeEnPath, unreadable);
  const hasReadmeZh = probeRootFile(readmeZhPath, unreadable);

  const totalTargets =
    (hasAgents ? 1 : 0) +
    (hasGlossary ? 1 : 0) +
    (hasReadmeEn ? 1 : 0) +
    (hasReadmeZh ? 1 : 0) +
    englishDocs.length;

  if (totalTargets === 0 && unreadable.length === 0) {
    process.stderr.write("check-docs-hygiene: no target docs found — refusing to pass with nothing checked\n");
    return 2;
  }

  const headingCache = new Map();
  let cachedCorpus = null;
  const getSourceCorpus = () => {
    if (cachedCorpus === null) cachedCorpus = buildSourceCorpus(ROOT);
    return cachedCorpus;
  };

  if (hasAgents) {
    const text = readTargetFile(agentsPath, unreadable);
    if (text !== null) checkAgents(agentsPath, text, violations, unreadable, headingCache);
  }

  if (hasGlossary) {
    const text = readTargetFile(glossaryPath, unreadable);
    if (text !== null) checkGlossary(glossaryPath, text, violations, getSourceCorpus);
  }

  let enInfo = null;
  let zhInfo = null;
  if (hasReadmeEn) {
    const text = readTargetFile(readmeEnPath, unreadable);
    if (text !== null) enInfo = checkReadmeCommon(readmeEnPath, text, true, violations, unreadable, headingCache);
  }
  if (hasReadmeZh) {
    const text = readTargetFile(readmeZhPath, unreadable);
    if (text !== null) zhInfo = checkReadmeCommon(readmeZhPath, text, false, violations, unreadable, headingCache);
  }
  if (enInfo && zhInfo) {
    checkReadmePairing(enInfo, zhInfo, violations);
  } else if (hasReadmeEn && !hasReadmeZh) {
    violations.push({
      file: "README.md",
      line: 1,
      reason: "README.zh-CN.md is missing while README.md exists",
    });
  } else if (!hasReadmeEn && hasReadmeZh) {
    violations.push({
      file: "README.zh-CN.md",
      line: 1,
      reason: "README.md is missing while README.zh-CN.md exists",
    });
  }

  if (parsed.baseSha) {
    const diffCheck = checkOneSidedReadmeDiff(parsed.baseSha, violations);
    if (diffCheck.error) {
      process.stderr.write(`check-docs-hygiene: ${diffCheck.error}\n`);
      return 2;
    }
  }

  for (const docPath of englishDocs) {
    const text = readTargetFile(docPath, unreadable);
    if (text !== null) checkEnglishDoc(docPath, text, violations, unreadable, headingCache);
  }

  for (const err of unreadable) {
    process.stdout.write(`[ERROR] ${err.file}: ${err.message}\n`);
  }
  for (const v of violations) {
    process.stdout.write(`[FAIL] ${v.file}:${v.line}: ${v.reason}\n`);
  }

  process.stdout.write(
    `${totalTargets} file${totalTargets === 1 ? "" : "s"} checked, ` +
    `${violations.length} violation${violations.length === 1 ? "" : "s"}` +
    (unreadable.length > 0 ? `, ${unreadable.length} unreadable` : "") +
    "\n",
  );

  if (unreadable.length > 0) return 2;
  return violations.length === 0 ? 0 : 1;
}

process.exitCode = run();
