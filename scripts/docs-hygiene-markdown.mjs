// Pure Node Markdown & path utilities for scripts/check-docs-hygiene.mjs.
// Kept flat in scripts/ so scripts/test/scripts-tree-fixture.mjs copies it
// automatically alongside top-level scripts/*.mjs.

import fs from "node:fs";
import path from "node:path";

// Han ideographs + CJK punctuation + fullwidth ASCII punctuation.
// Excludes Western typography used in English prose such as em-dash (—),
// en-dash (–), middle dot (·), arrows (→), and ≤/≥.
const CJK_RE =
  /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/;

const ALLOW_CJK_DIRECTIVE = /<!--\s*docs-hygiene:allow-cjk\s*-->\s*$/;

const EXTERNAL_SCHEME = /^(?:https?:|mailto:|tel:|data:)/i;
const FORBIDDEN_SCHEME = /^javascript:/i;

/**
 * Stat a path safely: ENOENT and ENOTDIR (e.g. `README.md/foo`) mean "missing",
 * while any other I/O error (EACCES, ELOOP, etc.) is returned so callers exit 2.
 */
export function statPath(absPath) {
  try {
    return { stat: fs.statSync(absPath), error: null };
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return { stat: null, error: null };
    }
    return { stat: null, error };
  }
}

/** Split text into 1-based line records, normalizing CRLF. */
export function splitLines(text) {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized === "") return [];
  const raw = normalized.endsWith("\n") ? normalized.slice(0, -1).split("\n") : normalized.split("\n");
  return raw.map((line, index) => ({ line: index + 1, text: line }));
}

/**
 * Scan fenced code blocks (``` or ~~~).
 * Returns the set of 1-based line numbers inside fences (including fence lines)
 * and any unclosed fence openers.
 */
export function scanFencedBlocks(lines) {
  const fencedLines = new Set();
  const unclosed = [];
  let active = null;

  for (const { line, text } of lines) {
    const trimmed = text.trimStart();
    if (!active) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open) {
        const marker = open[1][0];
        const length = open[1].length;
        // Backtick info strings cannot contain backticks per CommonMark.
        if (marker === "`" && trimmed.slice(length).includes("`")) continue;
        active = { line, marker, length, fence: open[1] };
        fencedLines.add(line);
      }
    } else {
      fencedLines.add(line);
      const closeRe = active.marker === "`"
        ? new RegExp("^`{" + active.length + ",}\\s*$")
        : new RegExp("^~{" + active.length + ",}\\s*$");
      if (closeRe.test(trimmed)) {
        active = null;
      }
    }
  }

  if (active) unclosed.push(active);
  return { fencedLines, unclosed };
}

/** Count consecutive backticks starting at `start`. */
function countBacktickRun(text, start) {
  let run = 0;
  while (start + run < text.length && text[start + run] === "`") run += 1;
  return run;
}

/** Find the exclusive end index of an inline code span starting at `start`, or -1 if unclosed. */
function findInlineCodeEnd(text, start) {
  const ticks = countBacktickRun(text, start);
  let pos = start + ticks;
  while (pos < text.length) {
    if (text[pos] !== "`") {
      pos += 1;
      continue;
    }
    const run = countBacktickRun(text, pos);
    if (run === ticks) return pos + run;
    pos += run;
  }
  return -1;
}

/** Replace inline code spans (`...`) with spaces of equal length so regexes skip them. */
export function stripInlineCode(line) {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      out += line[i];
      i += 1;
      continue;
    }
    const end = findInlineCodeEnd(line, i);
    if (end === -1) {
      const run = countBacktickRun(line, i);
      out += "`".repeat(run);
      i += run;
    } else {
      out += " ".repeat(end - i);
      i = end;
    }
  }
  return out;
}

/** Return the first CJK character or fullwidth punctuation match, or null. */
export function findCjk(line) {
  const match = CJK_RE.exec(line);
  return match ? match[0] : null;
}

/** True when a line ends with the explicit single-line CJK allow directive. */
export function hasAllowCjkDirective(line) {
  return ALLOW_CJK_DIRECTIVE.test(line);
}

/**
 * GitHub-style heading slug:
 * - strip inline markdown formatting (links keep label text, code keeps inner text)
 * - lowercase
 * - strip punctuation while keeping letters, digits, CJK, underscores, spaces, hyphens
 * - turn spaces into `-`, preserving consecutive `--`
 */
function githubHeadingSlug(rawHeading) {
  let text = rawHeading.trim().replace(/\s+#+\s*$/, "");
  // Links and images keep their visible text.
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  // Inline code keeps its content.
  text = text.replace(/`([^`]*)`/g, "$1");
  // Emphasis / strikethrough markers.
  text = text.replace(/(\*\*|__|~~|\*)/g, "");
  // HTML tags.
  text = text.replace(/<[^>]+>/g, "");
  text = text.toLowerCase();
  // Remove everything except Unicode letters/numbers, whitespace, underscore, and hyphen.
  text = text.replace(/[^\p{L}\p{N}\s_-]/gu, "");
  text = text.replace(/ /g, "-");
  return text;
}

/**
 * Extract ATX (`#`..`######`) and Setext (`===` / `---`) headings outside fenced
 * code blocks, with GitHub deduplicated slugs (`slug`, `slug-1`, `slug-2`, ...).
 */
export function extractHeadings(lines, fencedLines) {
  const headings = [];
  const counts = new Map();
  const pushHeading = (line, level, title) => {
    const base = githubHeadingSlug(title);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    const slug = seen === 0 ? base : `${base}-${seen}`;
    headings.push({ line, level, title, slug });
  };

  // Skip genuine YAML frontmatter (`---` + YAML key/value lines + closing `---`/`...`)
  // so a leading thematic break (`---`) before normal headings is never swallowed.
  let startIndex = 0;
  if (lines.length >= 3 && lines[0].text.trim() === "---") {
    let sawYamlKey = false;
    for (let k = 1; k < lines.length; k += 1) {
      const t = lines[k].text.trim();
      if (t === "---" || t === "...") {
        if (sawYamlKey) startIndex = k + 1;
        break;
      }
      if (!t) continue;
      if (/^#{2,6}\s/.test(t)) break;
      if (t.startsWith("#")) continue;
      if (/^[A-Za-z0-9_.-]+\s*:/.test(t)) {
        sawYamlKey = true;
        continue;
      }
      if (!(sawYamlKey && (/^\s+/.test(lines[k].text) || /^-\s+/.test(t)))) break;
    }
  }

  // Strip HTML comments (preserving 1-based line numbers and inline code text)
  // so commented-out headings never inflate heading counts or anchor dedup slugs.
  const rawSlice = lines.slice(startIndex);
  const visibleLines = stripHtmlCommentsByLine(rawSlice, fencedLines);

  for (let i = 0; i < visibleLines.length; i += 1) {
    const { line, text } = visibleLines[i];
    if (fencedLines.has(line)) continue;

    // CommonMark ATX headings allow 0-3 leading spaces (4+ spaces is an indented code block).
    // Reject lines where stripping a leading HTML comment exposed `#` (e.g. `<!-- note --> ## Foo`).
    const atx = /^ {0,3}(#{1,6})\s+(.+?)\s*$/.exec(text);
    if (atx && /^ {0,3}#{1,6}\s/.test(rawSlice[i].text)) {
      pushHeading(line, atx[1].length, atx[2]);
      continue;
    }

    // Setext heading: non-indented prose line followed by `===+` (H1) or `---+` (H2).
    const trimmed = text.trim();
    const next = visibleLines[i + 1];
    if (
      trimmed &&
      next &&
      !fencedLines.has(next.line) &&
      !/^(?: {4}|\t)/.test(text) &&
      !/^(?:[-*+]\s|\d+\.\s|>|<|\|)/.test(trimmed) &&
      !/^---+$/.test(trimmed)
    ) {
      const setext = /^ {0,3}(=+|-+)\s*$/.exec(next.text);
      if (setext) {
        pushHeading(line, setext[1][0] === "=" ? 1 : 2, trimmed);
        i += 1;
      }
    }
  }
  return headings;
}

/** Clean a Markdown link destination string (stripping optional title, <>, and escaped parens). */
function cleanDestination(raw) {
  let dest = raw.trim();
  if (!dest) return "";
  if (dest.startsWith("<")) {
    const end = dest.indexOf(">");
    if (end !== -1) dest = dest.slice(1, end).trim();
  } else {
    const ws = /\s/.exec(dest);
    if (ws) dest = dest.slice(0, ws.index);
  }
  return dest.replace(/\\([()])/g, "$1");
}

/**
 * Given the index of `(` starting a Markdown link destination, find the matching
 * closing `)`, handling balanced parentheses and `<...>` wrapped URLs.
 * Returns `{ raw, end }` where `end` is the index of `)`, or null if unclosed.
 */
function readParenDestination(text, openParenIdx) {
  let i = openParenIdx + 1;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  if (i < text.length && text[i] === "<") {
    const angleEnd = text.indexOf(">", i + 1);
    if (angleEnd === -1) return null;
    const closeParen = text.indexOf(")", angleEnd + 1);
    if (closeParen === -1) return null;
    return { raw: text.slice(openParenIdx + 1, closeParen), end: closeParen };
  }

  let depth = 1;
  for (let j = openParenIdx + 1; j < text.length; j += 1) {
    const ch = text[j];
    if (ch === "\\" && j + 1 < text.length) {
      j += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return { raw: text.slice(openParenIdx + 1, j), end: j };
      }
    }
  }
  return null;
}

/**
 * Find the closing `]` matching `[` at `openBracketIdx`, skipping nested `[...]`
 * pairs (such as `[![alt](img)](dest)`). Returns index of `]` or -1.
 */
function findMatchingBracket(text, openBracketIdx) {
  let depth = 0;
  for (let i = openBracketIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Scan all Markdown links `[label](dest)` and images `![alt](dest)` in a line
 * (including image-wrapped links `[![alt](img)](dest)`), handling balanced
 * parentheses in destinations.
 */
function scanMarkdownLinks(plain) {
  const found = [];
  for (let i = 0; i < plain.length; i += 1) {
    if (plain[i] !== "[") continue;
    const isImage = i > 0 && plain[i - 1] === "!";
    const closeBracket = findMatchingBracket(plain, i);
    if (closeBracket === -1 || plain[closeBracket + 1] !== "(") continue;
    const destInfo = readParenDestination(plain, closeBracket + 1);
    if (!destInfo) continue;
    found.push({
      openParen: closeBracket + 1,
      closeParen: destInfo.end,
      dest: cleanDestination(destInfo.raw),
      kind: isImage ? "image" : "link",
    });
  }
  return found;
}

/**
 * Strip Markdown link destinations `(... )` from a line (preserving visible label
 * text) so `#anchor` fragments inside links are not flagged as `#123` issue numbers.
 */
export function stripLinkTargets(line) {
  const links = scanMarkdownLinks(line);
  if (links.length === 0) return line;
  // Replace only the destination ranges `(...)`, skipping inner ranges covered by outer ones.
  const ranges = [];
  for (const link of links) {
    ranges.push({ start: link.openParen, end: link.closeParen });
  }
  ranges.sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  for (const r of ranges) {
    if (r.start < cursor) continue;
    out += line.slice(cursor, r.start) + "()";
    cursor = r.end + 1;
  }
  out += line.slice(cursor);
  return out;
}

/**
 * Strip single-line and multi-line HTML comments (`<!-- ... -->`) from lines
 * while keeping inline code spans intact so `` `<!--` `` never mutes later lines
 * and heading text keeps its inline code content. (Not used for CJK scanning.)
 */
function stripHtmlCommentsByLine(lines, fencedLines) {
  const result = [];
  let inComment = false;
  for (const entry of lines) {
    if (fencedLines.has(entry.line)) {
      result.push(entry);
      continue;
    }
    const text = entry.text;
    let out = "";
    let i = 0;
    while (i < text.length) {
      if (inComment) {
        const end = text.indexOf("-->", i);
        if (end === -1) {
          i = text.length;
        } else {
          inComment = false;
          i = end + 3;
        }
      } else if (text[i] === "`") {
        const end = findInlineCodeEnd(text, i);
        if (end === -1) {
          const run = countBacktickRun(text, i);
          out += "`".repeat(run);
          i += run;
        } else {
          out += text.slice(i, end);
          i = end;
        }
      } else if (text.startsWith("<!-->", i)) {
        i += 5;
      } else if (text.startsWith("<!--->", i)) {
        i += 6;
      } else if (text.startsWith("<!--", i)) {
        inComment = true;
        i += 4;
      } else {
        out += text[i];
        i += 1;
      }
    }
    result.push({ line: entry.line, text: out });
  }
  return result;
}

function normalizeRefLabel(label) {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Collect CommonMark link reference definitions (`[label]: destination`) outside
 * fenced code blocks and HTML comments, skipping footnote definitions (`[^id]:`).
 */
function collectLinkDefinitions(cleanedLines, fencedLines) {
  const defs = new Map();
  const defLines = new Set();
  for (const { line, text } of cleanedLines) {
    if (fencedLines.has(line)) continue;
    const match = /^ {0,3}\[([^\]]+)\]:\s*(\S.*)$/.exec(text);
    if (!match) continue;
    const rawLabel = match[1];
    if (rawLabel.startsWith("^")) continue;
    const key = normalizeRefLabel(rawLabel);
    if (!key) continue;
    const dest = cleanDestination(match[2]);
    if (!dest) continue;
    defLines.add(line);
    if (!defs.has(key)) defs.set(key, dest);
  }
  return { defs, defLines };
}

/**
 * Scan used reference-style Markdown links and images (`[text][label]`,
 * `[label][]`, `[label]`, and `![...]` variants) resolved against `defs`.
 * Runs on comment-free text with inline code still intact so backticked labels
 * like ``[`foo`][]`` match definitions while standalone `` `[foo]` `` code spans are skipped.
 */
function scanReferenceLinks(text, defs) {
  if (defs.size === 0) return [];
  const found = [];
  const consumedBrackets = new Set();

  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (text[i] === "`") {
      const end = findInlineCodeEnd(text, i);
      if (end !== -1) {
        i = end - 1;
        continue;
      }
    }
    if (text[i] !== "[" || consumedBrackets.has(i)) continue;
    const isImage = i > 0 && text[i - 1] === "!";
    const close1 = findMatchingBracket(text, i);
    if (close1 === -1) continue;

    // Inline `[label](dest)` is handled by scanMarkdownLinks.
    if (text[close1 + 1] === "(") continue;

    if (text[close1 + 1] === "[") {
      const close2 = findMatchingBracket(text, close1 + 1);
      if (close2 !== -1) {
        const secondRaw = text.slice(close1 + 2, close2);
        const label = secondRaw.trim() === "" ? text.slice(i + 1, close1) : secondRaw;
        const dest = defs.get(normalizeRefLabel(label));
        if (dest) {
          consumedBrackets.add(close1 + 1);
          found.push({ dest, kind: isImage ? "image" : "link" });
        }
        // Per CommonMark §6.6, `[foo][bar]` must NOT fall through to shortcut `[foo]`.
        continue;
      }
    }

    const shortcutLabel = text.slice(i + 1, close1);
    const dest = defs.get(normalizeRefLabel(shortcutLabel));
    if (dest) {
      found.push({ dest, kind: isImage ? "image" : "link" });
    }
  }
  return found;
}

function refKind(dest, fallbackKind) {
  return FORBIDDEN_SCHEME.test(dest) ? "forbidden-scheme" : fallbackKind;
}

/**
 * Extract local Markdown links/images (inline and reference-style) and HTML
 * img/source/a local references outside fenced code blocks and HTML comments.
 * Also returns forbidden `javascript:` refs.
 */
function extractLocalReferences(lines, fencedLines) {
  const refs = [];
  const pushRef = (line, dest, fallbackKind) => {
    if (!dest || EXTERNAL_SCHEME.test(dest)) return;
    refs.push({ line, raw: dest, kind: refKind(dest, fallbackKind) });
  };

  const commentFreeLines = stripHtmlCommentsByLine(lines, fencedLines);
  const { defs, defLines } = collectLinkDefinitions(commentFreeLines, fencedLines);

  for (const { line, text } of commentFreeLines) {
    if (fencedLines.has(line)) continue;
    const plain = stripInlineCode(text);

    for (const link of scanMarkdownLinks(plain)) {
      pushRef(line, link.dest, link.kind);
    }

    if (!defLines.has(line)) {
      for (const link of scanReferenceLinks(text, defs)) {
        pushRef(line, link.dest, link.kind);
      }
    }

    // HTML <img src="...">, <a href="...">
    const htmlAttrRe = /<(?:img|a)\b[^>]*?\b(?:src|href)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
    for (const match of plain.matchAll(htmlAttrRe)) {
      pushRef(line, (match[1] ?? match[2] ?? "").trim(), "html");
    }

    // HTML <source srcset="..."> (supports comma-separated candidates with optional descriptors)
    const srcsetRe = /<source\b[^>]*?\bsrcset\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
    for (const match of plain.matchAll(srcsetRe)) {
      const list = (match[1] ?? match[2] ?? "").split(",");
      for (const entry of list) {
        pushRef(line, entry.trim().split(/\s+/)[0], "image");
      }
    }
  }

  return refs;
}

/** Split a local reference into `{ filePart, anchor }` with safe percent-decoding. */
function splitRefTarget(raw) {
  const hashIdx = raw.indexOf("#");
  const rawPath = hashIdx === -1 ? raw : raw.slice(0, hashIdx);
  const rawAnchor = hashIdx === -1 ? "" : raw.slice(hashIdx + 1);
  const queryIdx = rawPath.indexOf("?");
  const cleanPath = queryIdx === -1 ? rawPath : rawPath.slice(0, queryIdx);
  let filePart = cleanPath;
  let anchor = rawAnchor;
  try {
    filePart = decodeURIComponent(cleanPath);
  } catch {
    // Keep raw path on malformed percent encoding; existence check will fail cleanly.
  }
  try {
    anchor = decodeURIComponent(rawAnchor);
  } catch {
    // Keep raw anchor.
  }
  return { filePart, anchor };
}

/**
 * Validate local links, images, and Markdown `#anchor` targets for a file.
 * Returns `{ errors, unreadable }` so unreadable targets exit 2 instead of
 * misreporting as broken anchors.
 */
export function validateLocalReferences(filePath, lines, fencedLines, rootDir, headingCache) {
  const errors = [];
  const unreadable = [];
  const refs = extractLocalReferences(lines, fencedLines);
  const fileDir = path.dirname(filePath);

  const getSlugs = (targetAbs) => {
    if (headingCache.has(targetAbs)) return headingCache.get(targetAbs);
    let targetText;
    try {
      targetText = fs.readFileSync(targetAbs, "utf8");
    } catch (error) {
      const entry = { slugs: null, error };
      headingCache.set(targetAbs, entry);
      return entry;
    }
    const targetLines = splitLines(targetText);
    const { fencedLines: targetFenced } = scanFencedBlocks(targetLines);
    const entry = { slugs: new Set(extractHeadings(targetLines, targetFenced).map((h) => h.slug)), error: null };
    headingCache.set(targetAbs, entry);
    return entry;
  };

  for (const ref of refs) {
    if (ref.kind === "forbidden-scheme") {
      errors.push({
        line: ref.line,
        reason: `forbidden link scheme "${ref.raw}" is not allowed`,
      });
      continue;
    }

    const { filePart, anchor } = splitRefTarget(ref.raw);
    let targetAbs;
    if (!filePart) {
      targetAbs = filePath;
    } else if (filePart.startsWith("/")) {
      targetAbs = path.resolve(rootDir, filePart.slice(1));
    } else {
      targetAbs = path.resolve(fileDir, filePart);
    }

    if (filePart) {
      const { stat, error } = statPath(targetAbs);
      if (error) {
        unreadable.push({
          file: path.relative(rootDir, targetAbs).split(path.sep).join("/"),
          message: error.message,
        });
        continue;
      }
      if (!stat) {
        errors.push({
          line: ref.line,
          reason: `broken local ${ref.kind} target "${ref.raw}" (path does not exist)`,
        });
        continue;
      }
      if (anchor && !stat.isFile()) {
        errors.push({
          line: ref.line,
          reason: `broken anchor "${ref.raw}" (target is not a file)`,
        });
        continue;
      }
    }

    // Only validate `#anchor` slugs against Markdown files (non-.md files like .svg use non-heading fragments).
    if (anchor && /\.md$/i.test(targetAbs)) {
      const { slugs, error } = getSlugs(targetAbs);
      if (error) {
        unreadable.push({
          file: path.relative(rootDir, targetAbs).split(path.sep).join("/"),
          message: error.message,
        });
        continue;
      }
      if (!slugs.has(anchor.toLowerCase())) {
        errors.push({
          line: ref.line,
          reason: `broken anchor "#${anchor}" in "${ref.raw}"`,
        });
      }
    }
  }

  return { errors, unreadable };
}

/** Expand simple single-level brace expressions like `packages/{a,b}` or `src/{x,y}.ts`. */
function expandBraces(token) {
  const match = /^([^{}]*)\{([^{}]+)\}([^{}]*)$/.exec(token);
  if (!match) return [token];
  const [, prefix, inner, suffix] = match;
  return inner.split(",").map((part) => `${prefix}${part.trim()}${suffix}`);
}

const KNOWN_ROOT_FILES = new Set([
  "AGENTS.md",
  "GLOSSARY.md",
  "README.md",
  "README.zh-CN.md",
  "CHANGELOG.md",
  "package.json",
  "pnpm-workspace.yaml",
  "LICENSE",
]);

const BASE_TOP_DIRS = new Set([
  ".github",
  "apps",
  "packages",
  "docs",
  "scripts",
  "domains",
  "providers",
]);

/** Collect known top-level dir/file names, dynamically adding actual root entries so new dirs are checked too. */
function repoRootIndex(rootDir) {
  const dirs = new Set(BASE_TOP_DIRS);
  const files = new Set(KNOWN_ROOT_FILES);
  if (!rootDir) return { dirs, files };
  try {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      if (entry.isDirectory()) dirs.add(entry.name);
      else if (entry.isFile()) files.add(entry.name);
    }
  } catch {
    // Fallback to base sets when rootDir cannot be listed here.
  }
  return { dirs, files };
}

/**
 * Extract repo-relative paths written in inline backticks inside root AGENTS.md.
 * Skips commands (containing whitespace), globs (`*`, `?`), placeholders (`<...>`),
 * scoped npm names (`@scope/...`), and CLI flags.
 */
export function extractAgentsBacktickPaths(lines, fencedLines, rootDir) {
  const { dirs, files } = repoRootIndex(rootDir);
  const paths = [];
  for (const { line, text } of lines) {
    if (fencedLines.has(line)) continue;
    const inlineRe = /`([^`\n]+)`/g;
    for (const match of text.matchAll(inlineRe)) {
      const raw = match[1].trim();
      if (!raw || /\s/.test(raw)) continue;
      if (/[*?<>|"'$()~]/.test(raw)) continue;
      if (raw.startsWith("@") || raw.startsWith("-")) continue;

      const slash = raw.indexOf("/");
      const firstSegment = slash === -1 ? raw : raw.slice(0, slash);
      const isKnownRootFile = slash === -1 && files.has(raw);
      const isRepoDirPath = slash > 0 && (dirs.has(firstSegment) || files.has(firstSegment));
      if (!isKnownRootFile && !isRepoDirPath) continue;

      for (const expanded of expandBraces(raw)) {
        paths.push({ line, target: expanded });
      }
    }
  }
  return paths;
}
