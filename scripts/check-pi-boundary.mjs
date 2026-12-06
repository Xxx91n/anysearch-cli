#!/usr/bin/env node
// The kernel talks to `@earendil-works/*` through `LlmSession` and the stream
// port, not through PI's types spread across the tree. A new direct import is a
// new seam nobody reviewed; a file that stops importing is a seam that moved,
// and the allowlist must shrink with it (ratchet).
//
// Usage:
//   node scripts/check-pi-boundary.mjs                    # this checkout
//   node scripts/check-pi-boundary.mjs <file> [<file>...] # the scannable files among these paths
//
// Exit codes: 0 clean · 1 a direct import outside the list, or a stale entry ·
// 2 the check could not run (no Git, an unreadable file, a named directory or
// missing path, an allowlist entry outside the scanned roots, or a full-tree
// scan with no source files). Named paths with nothing scannable are skipped
// and say so: they make no claim about a tree they were told to ignore.
//
// It is a tripwire, not a proof: a specifier built at runtime (`"@earendil-" +
// "works/pi-ai"`), an `import x = require(...)`, and an `import()` inside a
// template's `${...}` are not seen. A quote in a regex literal that the scanner
// mistakes for division hides the rest of that line; later lines are scanned.
// Multi-line template text is scanned, so an import-looking line inside one can
// be a false positive.
import { spawnSync } from "node:child_process";
import { gitEnv } from "./preflight-git.mjs";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Which checkout to scan. Tests point this at a throwaway repo. */
const ROOT = process.env.ANS_CHECK_PI_BOUNDARY_ROOT ? path.resolve(process.env.ANS_CHECK_PI_BOUNDARY_ROOT) : SCRIPT_ROOT;

/**
 * Files allowed to import PI. Adding or removing an entry is a deliberate edit
 * here and in the boundary test (ratchet). `"type"` means only `import type` /
 * `export type` (including inline `type` specifiers) is allowed: those erase at
 * build time, so a command that never opens a session does not load the SDK.
 */
export const ALLOWED = new Map([
  ["packages/kernel/src/pi-runtime.ts", "value"],
  ["packages/kernel/src/pi-sdk.ts", "value"],
  ["packages/kernel/src/pi-session-record.ts", "type"],
  ["packages/kernel/src/llm-init.ts", "value"],
  ["packages/kernel/src/pi-session-recovery.ts", "value"],
  ["packages/kernel/src/chat-attempt.ts", "value"],
  ["packages/kernel/src/message-text.ts", "value"],
  ["packages/kernel/src/fetch-tool.ts", "value"],
  ["packages/store/src/observation.ts", "value"],
]);

/** Only product source is scanned; `test/` may import real PI (contract tests need it). */
const SCANNED_ROOT = /^(?:apps|packages)\/[^/]+\/src\//;
const SCANNED_EXTENSIONS = new Set([".ts", ".mts", ".cts", ".tsx"]);

// Sticky matchers for the import forms the guard cares about. They run from a
// keyword the scanner has already proved sits in code, not in a string or
// comment, so no line-start anchor is needed.
const STATIC_FROM = /(?:import|export)\b[^;"'`]*?\bfrom\s*["'`](@earendil-works\/[^"'`]*)["'`]/y;
const SIDE_EFFECT = /import\s*["'`](@earendil-works\/[^"'`]*)["'`]/y;
const DYNAMIC = /import\s*\(\s*["'`](@earendil-works\/[^"'`]*)["'`]/y;

function gitListed() {
  // Design: `gitEnv()` clears GIT_DIR and friends — a hook exports them, and git
  // would then list another repository no matter what `cwd` says, so the check
  // would pass while looking at someone else's tree.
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
  return String(listed.stdout).split("\0").filter(Boolean);
}

/** A file the discovery path would scan. */
function isScanned(file) {
  return SCANNED_ROOT.test(file) && SCANNED_EXTENSIONS.has(path.posix.extname(file));
}

/** Allowlist entries the scan could never see; an entry there would escape both checks. */
export function allowlistOutOfScope(list = ALLOWED.keys()) {
  return [...list].filter((file) => !isScanned(file));
}

/** Every scannable source file Git can see. */
function sourceFiles() {
  return gitListed()
    .map((file) => file.split(path.sep).join("/"))
    .filter(isScanned)
    .sort();
}

/** Paths from the command line, as repo-relative names; the caller filters them like discovery. */
function argumentFiles(args) {
  return args.map((arg) => {
    // ROOT, not the process cwd: tests point ROOT at a throwaway checkout while
    // running from somewhere else, and a relative argument names a file in that checkout.
    const absolute = path.resolve(ROOT, arg);
    if (!fs.existsSync(absolute)) throw new Error("no such file: " + absolute);
    if (!fs.statSync(absolute).isFile()) throw new Error("not a file: " + absolute);
    return path.relative(ROOT, absolute).split(path.sep).join("/");
  });
}

/**
 * True when an import/export clause leaves no runtime binding. Covers
 * `import type`, `export type`, and inline `type` specifiers
 * (`import { type SessionEntry } from ...`, which TypeScript erases too).
 */
function isTypeOnlyImport(clause) {
  const text = clause.replace(/^[;\s]+/, "");
  if (/^(?:import|export)\s+type\b/.test(text)) return true;
  const open = text.indexOf("{");
  const close = text.lastIndexOf("}");
  if (open === -1 || close < open) return false;
  // A default or namespace binding before the brace is a value.
  const head = text.slice(0, open).replace(/^(?:import|export)\s*/, "").trim();
  if (head.length > 0) return false;
  const specifiers = text.slice(open + 1, close).split(",").map((part) => part.trim()).filter(Boolean);
  // `{ type X }` is erased; `{ type as T }` imports a value literally named
  // `type`, so the token after `type` must not be the alias keyword.
  return specifiers.length > 0 && specifiers.every((part) => /^type\s+(?!as\b)/.test(part));
}

const REGEX_PREFIX_WORDS = new Set([
  "await", "case", "delete", "do", "else", "in", "instanceof", "new", "of",
  "return", "throw", "typeof", "void", "yield",
]);

/** Whether the `/` at `index` begins a regex literal rather than division. */
function isRegexStart(text, index) {
  let j = index - 1;
  while (j >= 0 && /\s/.test(text[j])) j--;
  if (j < 0) return true;
  const ch = text[j];
  if (/[\w$)\]}'"`]/.test(ch)) {
    const word = /([A-Za-z_$][\w$]*)$/.exec(text.slice(Math.max(0, j - 15), j + 1));
    return word !== null && REGEX_PREFIX_WORDS.has(word[1]);
  }
  return true;
}

/**
 * Index just past the regex literal that starts at `start`, stopping at a
 * newline: an unterminated regex must not swallow the next line's imports.
 */
function skipRegex(text, start) {
  let i = start + 1;
  let inClass = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\n") return i;
    if (ch === "\\") { i += 2; continue; }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) return i + 1;
    i++;
  }
  return i;
}

/**
 * Every PI specifier imported by `text`, with its 1-based line and type-only
 * flag. A small scanner walks code, skipping strings, comments, and same-line
 * regex literals, so `"; import ..."` inside either is not an import.
 */
function piImports(text) {
  const found = [];
  const seen = new Set();
  const isWordChar = (ch) => ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
  let i = 0;
  let quote = null;
  while (i < text.length) {
    const ch = text[i];
    // Reset string state at a newline. A quoted string cannot span one; a
    // template can, but keeping it across lines would let an unmatched quote in
    // a regex literal hide every later import. Multi-line template text is
    // therefore scanned and can be a false positive.
    if (ch === "\n") {
      quote = null;
      i++;
      continue;
    }
    if (quote) {
      if (ch === "\\") { i += 2; continue; }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { quote = ch; i++; continue; }
    if (ch === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (ch === "/" && isRegexStart(text, i)) {
      i = skipRegex(text, i);
      continue;
    }
    const keyword = text.startsWith("import", i) ? "import" : text.startsWith("export", i) ? "export" : null;
    if (keyword && !isWordChar(text[i - 1]) && !isWordChar(text[i + keyword.length])) {
      const line = text.slice(0, i).split("\n").length;
      let matched = false;
      for (const pattern of [STATIC_FROM, SIDE_EFFECT, DYNAMIC]) {
        pattern.lastIndex = i;
        const match = pattern.exec(text);
        if (!match) continue;
        const typeOnly = pattern === STATIC_FROM && isTypeOnlyImport(match[0]);
        // The same seam on one line is reported once; `typeOnly` is part of the
        // key so a type import cannot hide a value import of the same specifier.
        const key = line + ":" + match[1] + ":" + typeOnly;
        if (!seen.has(key)) {
          seen.add(key);
          found.push({ specifier: match[1], line, typeOnly });
        }
        i += match[0].length;
        quote = null;
        matched = true;
        break;
      }
      if (matched) continue;
    }
    i++;
  }
  return found;
}

function run() {
  const args = process.argv.slice(2);
  let named = null;
  let files;
  try {
    named = args.length > 0 ? argumentFiles(args) : null;
    // A named file outside the scanned roots is skipped exactly as discovery
    // would skip it; judging it here made the same file red or green depending
    // on how it was invoked.
    files = named ? named.filter(isScanned) : sourceFiles();
  } catch (error) {
    process.stderr.write("check-pi-boundary: " + error.message + "\n");
    return 2;
  }
  if (files.length === 0) {
    if (named) {
      process.stdout.write("check-pi-boundary: no scannable source files among the named paths — nothing to check\n");
      process.stderr.write("check-pi-boundary: those paths are outside the scanned roots; nothing was judged\n");
      return 0;
    }
    process.stderr.write("check-pi-boundary: no source files found — refusing to pass with nothing checked\n");
    return 2;
  }

  // An allowlisted entry outside the scanned roots would silently escape both
  // the import check and the ratchet, so refuse instead of passing.
  const outOfScope = allowlistOutOfScope();
  if (outOfScope.length > 0) {
    process.stderr.write("check-pi-boundary: allowlist entries outside the scanned roots: " + outOfScope.join(", ") + "\n");
    return 2;
  }

  const scanned = new Set(files);
  let violations = 0;
  let unreadable = 0;
  const withImports = new Set();
  const unreadableFiles = new Set();
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(ROOT, file), "utf8");
    } catch (error) {
      unreadable += 1;
      unreadableFiles.add(file);
      process.stderr.write("[ERROR] " + file + ": " + error.message + "\n");
      continue;
    }
    const imports = piImports(text);
    if (imports.length > 0) withImports.add(file);
    const allowed = ALLOWED.get(file);
    if (allowed !== undefined) {
      if (allowed !== "type") continue;
      for (const hit of imports) {
        if (hit.typeOnly) continue;
        violations += 1;
        process.stdout.write(
          "[FAIL] " + file + ":" + hit.line + ": value import of " + hit.specifier +
          " is not allowed in a type-only entry; use `import type` (the guard treats every `import()` as a runtime load)\n",
        );
      }
      continue;
    }
    for (const hit of imports) {
      violations += 1;
      process.stdout.write(
        "[FAIL] " + file + ":" + hit.line + ": direct import of " + hit.specifier +
        " belongs in the kernel's LLM port (see packages/kernel/src/llm-port.ts)\n",
      );
    }
  }

  // Ratchet: an allowlisted file that no longer imports PI means the seam moved
  // (or the file was emptied). Leaving the entry behind is how the list grows
  // back into a blanket permission.
  for (const file of ALLOWED.keys()) {
    // An unreadable file proves nothing either way; the exit-2 above already
    // says the check could not run, and calling it stale would send someone to
    // delete a live entry.
    if (!scanned.has(file) || withImports.has(file) || unreadableFiles.has(file)) continue;
    violations += 1;
    process.stdout.write("[FAIL] " + file + ": allowlisted but no longer imports @earendil-works/*; drop the entry\n");
  }
  // A missing allowlisted file is not a pass: it means the scan and the tree
  // disagree, so the list was never actually checked. Only a full-tree scan can
  // say that; a named subset intentionally leaves the rest unread.
  const missing = named ? [] : [...ALLOWED.keys()].filter((file) => !fs.existsSync(path.join(ROOT, file)));
  for (const file of missing) {
    process.stderr.write("[ERROR] " + file + ": allowlisted file is missing from the tree\n");
  }

  process.stdout.write(
    (files.length - unreadable) + " source files checked, " + violations + " violation" +
    (violations === 1 ? "" : "s") + ", " + ALLOWED.size + " allowlisted" +
    (unreadable > 0 ? ", " + unreadable + " unreadable" : "") + "\n",
  );
  if (unreadable > 0 || missing.length > 0) return 2;
  return violations === 0 ? 0 : 1;
}

// Importable by the self-test (for the allowlist) without running the check.
const invokedDirectly = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exitCode = run();
