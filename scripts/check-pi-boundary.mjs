#!/usr/bin/env node
// One gate decides who may import PI directly (#907, #902).
//
// The kernel talks to `@earendil-works/*` through `LlmSession` and the stream
// port, not through its types spread across the tree. A new direct import is a
// new seam nobody reviewed; a file that stops importing is a seam that moved,
// and the allowlist must shrink with it (ratchet).
//
// Usage:
//   node scripts/check-pi-boundary.mjs                    # this checkout
//   node scripts/check-pi-boundary.mjs <file> [<file>...] # only these paths
//
// Exit codes: 0 clean · 1 a direct import outside the list, or a stale entry ·
// 2 the check could not run (no Git, an unreadable file, a missing named path,
// or a full-tree scan that found no source files at all). A named subset with
// nothing scannable prints "nothing to check" and exits 0: it makes no claim
// about a tree it was told to ignore.
//
// It is a tripwire, not a proof: a specifier built at runtime (`"@earendil-" +
// "works/pi-ai"`) is not seen, an `import x = require(...)` is not seen, and
// neither is a re-export that hides behind another module. It catches the shape
// people actually write.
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
 * The files allowed to import PI. `pi-session.ts` is not here: it has no import;
 * it mirrors PI's on-disk format, a semantic boundary #900 decides.
 */
export const ALLOWED = new Set([
  "packages/kernel/src/pi-runtime.ts",
  "packages/kernel/src/pi-sdk.ts",
  "packages/kernel/src/llm-init.ts",
  "packages/kernel/src/pi-session-recovery.ts",
  "packages/kernel/src/chat-attempt.ts",
  "packages/kernel/src/message-text.ts",
  "packages/kernel/src/fetch-tool.ts",
  "packages/store/src/observation.ts",
]);

/** Only product source is scanned; `test/` may import real PI (contract tests need it). */
const SCANNED_ROOT = /^(?:apps|packages)\/[^/]+\/src\//;
const SCANNED_EXTENSIONS = new Set([".ts", ".mts", ".cts", ".tsx"]);

// A static import or re-export that names an `@earendil-works/...` specifier.
// Three shapes, kept apart so a plain string literal (`export const URL =
// "@earendil-works/pi-ai"`) is not mistaken for an import:
//   import ... from "spec" · export ... from "spec" · import "spec"
// `[^;"'`]` stops the gap at a quote or statement end, so a later `from "..."` on
// another statement is never stitched onto this one; newlines are allowed for
// multi-line brace lists.
const FROM_SPECIFIER = /\b(?:import|export)\b[^;"'`]*?\bfrom\s*["'`](@earendil-works\/[^"'`]*)["'`]/g;
const SIDE_EFFECT_SPECIFIER = /\bimport\s*["'`](@earendil-works\/[^"'`]*)["'`]/g;
// `import("...")` — used by the lazy endpoint loaders, and by anything that
// copies that pattern without going through the allowlisted loader.
const DYNAMIC_SPECIFIER = /\bimport\s*\(\s*["'`](@earendil-works\/[^"'`]*)/g;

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

const REGEX_PREFIX_WORDS = new Set([
  "return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "yield", "await", "instanceof",
]);

/**
 * Whether a `/` at `index` starts a regex literal rather than a division.
 * Read backwards: a value was expected after an opening bracket, a keyword, or
 * the start of a line; after a value it is division. Heuristic, but it keeps a
 * regex's quotes from leaving the scanner in string state.
 */
function regexAllowed(text, index) {
  let i = index - 1;
  while (i >= 0 && /\s/.test(text[i])) i--;
  if (i < 0) return true;
  const ch = text[i];
  if ("([{=,:;!&|?+-*%~^<>".includes(ch)) return true;
  if (!/[A-Za-z_$]/.test(ch)) return false;
  let start = i;
  while (start >= 0 && /[\w$]/.test(text[start])) start--;
  return REGEX_PREFIX_WORDS.has(text.slice(start + 1, i + 1));
}

/**
 * Blank out comments and regex literals, keeping length and newlines so
 * reported line numbers stay. A commented-out import does nothing at runtime,
 * and a regex is the other place a quote is not a string delimiter
 * (`/^"[^"]*"$/`); either one would otherwise hide or invent imports.
 */
function stripComments(text) {
  const out = text.split("");
  let i = 0;
  let quote = null;
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") { i += 2; continue; }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { quote = ch; i++; continue; }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") { out[i] = " "; i++; }
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      out[i] = " ";
      out[i + 1] = " ";
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] !== "\n") out[i] = " ";
        i++;
      }
      if (i < text.length) { out[i] = " "; out[i + 1] = " "; i += 2; }
      continue;
    }
    if (ch === "/" && regexAllowed(text, i)) {
      i++;
      let inClass = false;
      while (i < text.length) {
        const c = text[i];
        if (c === "\\") { i += 2; continue; }
        if (c === "\n") break; // not a regex after all; resume as code
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) { i++; break; }
        i++;
      }
      continue;
    }
    i++;
  }
  return out.join("");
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
    return path.relative(ROOT, absolute).split(path.sep).join("/");
  });
}

/** Every PI specifier imported by `text`, with its 1-based line. */
function piImports(text) {
  const found = [];
  for (const pattern of [FROM_SPECIFIER, SIDE_EFFECT_SPECIFIER, DYNAMIC_SPECIFIER]) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      // Every pattern starts at the `import`/`export` keyword itself.
      found.push({ specifier: match[1], line: text.slice(0, match.index).split("\n").length });
    }
  }
  return found.sort((a, b) => a.line - b.line);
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
      return 0;
    }
    process.stderr.write("check-pi-boundary: no source files found — refusing to pass with nothing checked\n");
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
    const imports = piImports(stripComments(text));
    if (imports.length > 0) withImports.add(file);
    if (ALLOWED.has(file)) continue;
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
  for (const file of ALLOWED) {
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
  const missing = named ? [] : [...ALLOWED].filter((file) => !fs.existsSync(path.join(ROOT, file)));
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
