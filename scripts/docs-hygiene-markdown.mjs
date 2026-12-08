// Pure Node Markdown & path utilities for scripts/check-docs-hygiene.mjs.
// Kept flat in scripts/ so scripts/test/scripts-tree-fixture.mjs copies it
// automatically alongside top-level scripts/*.mjs.

import fs from "node:fs";
import path from "node:path";

// Han ideographs + CJK punctuation + fullwidth ASCII punctuation.
// Intentionally excludes Western typography used in English prose such as
// em-dash (—), en-dash (–), middle dot (·), arrows (→), and ≤/≥.
const CJK_RE =
  /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/;

const ALLOW_CJK_DIRECTIVE = /<!--\s*docs-hygiene:allow-cjk\s*-->\s*$/;

const EXTERNAL_SCHEME = /^(?:https?:|mailto:|tel:|data:|javascript:)/i;

/** Split text into 1-based line records, normalizing CRLF. */
export function splitLines(text) {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const raw = normalized.endsWith("\n") ? normalized.slice(0, -1).split("\n") : normalized.split("\n");
  if (normalized === "") return [];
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
    let ticks = 0;
    while (i + ticks < line.length && line[i + ticks] === "`") ticks += 1;
    const delim = "`".repeat(ticks);
    const close = line.indexOf(delim, i + ticks);
    if (close === -1) {
      out += delim;
      i += ticks;
    } else {
      const end = close + ticks;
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
export function githubHeadingSlug(rawHeading) {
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
 * Extract ATX headings (`#`..`######`) outside fenced code blocks,
 * with GitHub deduplicated slugs (`slug`, `slug-1`, `slug-2`, ...).
 */
export function extractHeadings(lines, fencedLines) {
  const headings = [];
  const counts = new Map();
  for (const { line, text } of lines) {
    if (fencedLines.has(line)) continue;
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(text);
    if (!match) continue;
    const level = match[1].length;
    const title = match[2];
    const base = githubHeadingSlug(title);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    const slug = seen === 0 ? base : `${base}-${seen}`;
    headings.push({ line, level, title, slug });
  }
  return headings;
}

/** Clean a Markdown link destination string (stripping optional title and <>). */
function cleanDestination(raw) {
  let dest = raw.trim();
  if (!dest) return "";
  if (dest.startsWith("<")) {
    const end = dest.indexOf(">");
    if (end !== -1) dest = dest.slice(1, end).trim();
  } else {
    // Strip optional title: `path/to/file.md "title"` or `'title'`.
    const ws = /\s/.exec(dest);
    if (ws) dest = dest.slice(0, ws.index);
  }
  return dest;
}

/**
 * Extract local Markdown links/images and HTML img/source/a local references outside fenced code blocks.
 * Returns array of `{ line, raw, kind }`.
 */
export function extractLocalReferences(lines, fencedLines) {
  const refs = [];

  for (const { line, text } of lines) {
    if (fencedLines.has(line)) continue;
    const plain = stripInlineCode(text);

    // Image-wrapped links: [![alt](img)](dest) — validate outer link target too.
    const badgeLinkRe = /\[!\[[^\]]*\]\([^)]+\)\]\(([^)]+)\)/g;
    for (const match of plain.matchAll(badgeLinkRe)) {
      const dest = cleanDestination(match[1]);
      if (!dest || EXTERNAL_SCHEME.test(dest)) continue;
      refs.push({ line, raw: dest, kind: "link" });
    }

    // Markdown links & images: [text](dest) or ![alt](dest)
    const mdLinkRe = /(!?)\[[^\]]*\]\(([^)]+)\)/g;
    for (const match of plain.matchAll(mdLinkRe)) {
      const dest = cleanDestination(match[2]);
      if (!dest || EXTERNAL_SCHEME.test(dest)) continue;
      refs.push({ line, raw: dest, kind: match[1] === "!" ? "image" : "link" });
    }

    // HTML <img src="...">, <a href="...">
    const htmlAttrRe = /<(?:img|a)\b[^>]*?\b(?:src|href)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
    for (const match of plain.matchAll(htmlAttrRe)) {
      const dest = (match[1] ?? match[2] ?? "").trim();
      if (!dest || EXTERNAL_SCHEME.test(dest)) continue;
      refs.push({ line, raw: dest, kind: "html" });
    }

    // HTML <source srcset="..."> (supports comma-separated candidates with optional descriptors)
    const srcsetRe = /<source\b[^>]*?\bsrcset\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
    for (const match of plain.matchAll(srcsetRe)) {
      const list = (match[1] ?? match[2] ?? "").split(",");
      for (const entry of list) {
        const dest = entry.trim().split(/\s+/)[0];
        if (!dest || EXTERNAL_SCHEME.test(dest)) continue;
        refs.push({ line, raw: dest, kind: "image" });
      }
    }
  }

  return refs;
}

/** Split a local reference into `{ filePart, anchor }` with safe percent-decoding. */
export function splitRefTarget(raw) {
  const hashIdx = raw.indexOf("#");
  const rawPath = hashIdx === -1 ? raw : raw.slice(0, hashIdx);
  const rawAnchor = hashIdx === -1 ? "" : raw.slice(hashIdx + 1);
  // Strip query string if present on a local file reference.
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
 * Validate local links, images, and `#anchor` targets for a Markdown file.
 * `headingCache` maps absolute file paths to `Set<string>` of GitHub slugs.
 */
export function validateLocalReferences(filePath, lines, fencedLines, rootDir, headingCache) {
  const errors = [];
  const refs = extractLocalReferences(lines, fencedLines);
  const fileDir = path.dirname(filePath);

  const getSlugs = (targetAbs) => {
    if (headingCache.has(targetAbs)) return headingCache.get(targetAbs);
    let targetText;
    try {
      targetText = fs.readFileSync(targetAbs, "utf8");
    } catch {
      headingCache.set(targetAbs, null);
      return null;
    }
    const targetLines = splitLines(targetText);
    const { fencedLines: targetFenced } = scanFencedBlocks(targetLines);
    const slugs = new Set(extractHeadings(targetLines, targetFenced).map((h) => h.slug));
    headingCache.set(targetAbs, slugs);
    return slugs;
  };

  for (const ref of refs) {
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
      const stat = fs.statSync(targetAbs, { throwIfNoEntry: false });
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

    if (anchor) {
      const slugs = getSlugs(targetAbs);
      if (!slugs || !slugs.has(anchor.toLowerCase())) {
        errors.push({
          line: ref.line,
          reason: `broken anchor "#${anchor}" in "${ref.raw}"`,
        });
      }
    }
  }

  return errors;
}

/** Expand simple single-level brace expressions like `packages/{a,b}` or `src/{x,y}.ts`. */
export function expandBraces(token) {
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

const REPO_TOP_DIRS = /^(?:\.github|apps|packages|docs|scripts|domains|providers)\//;

/**
 * Extract repo-relative paths written in inline backticks inside root AGENTS.md.
 * Skips commands (containing whitespace), globs (`*`, `?`), placeholders (`<...>`),
 * scoped npm names (`@scope/...`), and CLI flags.
 */
export function extractAgentsBacktickPaths(lines, fencedLines) {
  const paths = [];
  for (const { line, text } of lines) {
    if (fencedLines.has(line)) continue;
    const inlineRe = /`([^`\n]+)`/g;
    for (const match of text.matchAll(inlineRe)) {
      const raw = match[1].trim();
      if (!raw || /\s/.test(raw)) continue;
      if (/[*?<>|"'$()~]/.test(raw)) continue;
      if (raw.startsWith("@") || raw.startsWith("-")) continue;

      const isKnownRoot = KNOWN_ROOT_FILES.has(raw);
      const isRepoDir = REPO_TOP_DIRS.test(raw);
      if (!isKnownRoot && !isRepoDir) continue;

      for (const expanded of expandBraces(raw)) {
        paths.push({ line, target: expanded, raw });
      }
    }
  }
  return paths;
}
