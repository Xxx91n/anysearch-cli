#!/usr/bin/env node
// scripts/changelog-section.mjs
// One parser for a version's CHANGELOG section: gates, GitHub Release creation,
// `release:prepare`, and one-off backfills all read the same bytes through here.
//
// Usage:
//   node scripts/changelog-section.mjs <version> [options]
//
//   (no output option)        print the section body (Release notes file content)
//   --notes-file <path>       write the section body to <path>
//   --theme                   print the normalized Chinese theme
//   --title                   print the Release title: v<version> — <theme>
//   --json                    print {"title","theme","body"} as JSON
//   --file <path>             read another CHANGELOG (default: repo CHANGELOG.md)
//
// Exit codes: 0 success · 1 content violation (missing section, duplicate
// version, empty body, no extractable theme) · 2 input unreadable or the
// command line itself cannot be determined.
//
// Node stdlib only.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** True when the first bracket's matching close is the very last character. */
function isWrappedBy(value, open, close) {
  if (!value.startsWith(open) || !value.endsWith(close)) return false;
  let depth = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === open) depth += 1;
    else if (value[i] === close) {
      depth -= 1;
      if (depth < 0) return false;
      if (depth === 0 && i !== value.length - 1) return false;
    }
  }
  return depth === 0;
}

/** Strip one or more matching outer bracket pairs (full-width or ASCII). */
function stripOuterBrackets(text) {
  let value = text.trim();
  for (;;) {
    if (isWrappedBy(value, "（", "）")) {
      value = value.slice(1, -1).trim();
    } else if (isWrappedBy(value, "(", ")")) {
      value = value.slice(1, -1).trim();
    } else {
      return value;
    }
  }
}

/**
 * Normalize the text after "## <version>" into the Chinese theme.
 * Handles dated and undated headings, full-width/ASCII brackets, backticks,
 * the old double-dash shape ("— YYYY-MM-DD — r80: ..."), and trailing text
 * after the date. Returns null when no theme is left.
 */
function extractTheme(title, version) {
  const prefix = "## " + version;
  if (!title.startsWith(prefix)) return null;
  const tail = title.slice(prefix.length);
  if (!tail.startsWith(" — ")) return null;

  let rest = tail.slice(3).trim();
  if (!rest) return null;

  // Design: dates are a heading decoration, never part of the theme. Drop a
  // leading YYYY-MM-DD, then any dash separator left over from the old
  // "— date — title" shape, before stripping brackets and backticks.
  rest = rest.replace(/^\d{4}-\d{2}-\d{2}/, "").trim();
  rest = rest.replace(/^(?:—+|--+)\s*/, "").trim();
  rest = rest.replace(/`/g, "").trim();
  rest = stripOuterBrackets(rest);
  return rest.length > 0 ? rest : null;
}

/**
 * Parse one version section out of CHANGELOG text.
 *
 * Returns { title, theme, body } on success, or { error } on any content
 * violation. Never returns an empty body: every consumer fails closed instead
 * of publishing an empty Release.
 *
 * @param {string} changelogText
 * @param {string} version exact version, e.g. "0.4.0"
 */
export function parseChangelogSection(changelogText, version) {
  if (typeof changelogText !== "string") {
    return { error: "CHANGELOG text is not a string" };
  }
  if (typeof version !== "string" || version.length === 0) {
    return { error: "no version given" };
  }
  if (version === "Unreleased") {
    return { error: "Unreleased is not a version section" };
  }

  // Input-type checks are defensive for direct callers; the CLI validates
  // arguments before parsing and reports those as exit 2.
  const lines = changelogText.replace(/^\uFEFF/, "").split(/\r?\n/);
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Design: exact version only — after the version must be " — " or end of
  // line, so 0.4 never matches 0.4.0 and 0.4.0 never matches 0.4.0-rc.1.
  const heading = new RegExp("^## " + escaped + "(?: — |$)");
  const matches = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (heading.test(lines[i])) matches.push(i);
  }

  if (matches.length === 0) {
    return { error: "no CHANGELOG section for version " + version };
  }
  if (matches.length > 1) {
    return {
      error:
        "multiple CHANGELOG sections for version " + version +
        " (lines " + matches.map((i) => i + 1).join(", ") + ")",
    };
  }

  const start = matches[0];
  const title = lines[start].trim();
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^## /.test(lines[i])) {
      end = i;
      break;
    }
  }
  // Design: body drops blank padding lines around the section but keeps its
  // internal line breaks and trailing spaces; CRLF input is normalized to LF
  // so notes files do not inherit the checkout's line endings.
  const bodyLines = lines.slice(start + 1, end);
  while (bodyLines.length > 0 && bodyLines[0].trim() === "") bodyLines.shift();
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === "") bodyLines.pop();
  const body = bodyLines.join("\n");
  if (!body) {
    return { error: "CHANGELOG section for version " + version + " has an empty body" };
  }

  const theme = extractTheme(title, version);
  if (!theme) {
    return { error: "CHANGELOG section for version " + version + " has no extractable theme" };
  }

  return { title, theme, body };
}

function usage() {
  return [
    "usage: node scripts/changelog-section.mjs <version> [--file <path>]",
    "       [--notes-file <path> | --theme | --title | --json]",
  ].join("\n");
}

function parseArgs(argv) {
  const args = { version: undefined, file: undefined, notesFile: undefined, mode: "body" };
  let outputChosen = false;
  let fileChosen = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--file") {
      if (fileChosen) return { error: "--file given more than once" };
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: "--file needs a path" };
      args.file = value;
      fileChosen = true;
      i += 1;
      continue;
    }
    if (arg === "--notes-file") {
      if (outputChosen) return { error: "choose only one output option" };
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) return { error: "--notes-file needs a path" };
      args.notesFile = value;
      args.mode = "notes";
      outputChosen = true;
      i += 1;
      continue;
    }
    if (arg === "--theme" || arg === "--title" || arg === "--json") {
      if (outputChosen) return { error: "choose only one output option" };
      args.mode = arg.slice(2);
      outputChosen = true;
      continue;
    }
    if (arg.startsWith("-")) return { error: "unknown option " + arg };
    if (args.version !== undefined) return { error: "unexpected argument " + arg };
    args.version = arg;
  }
  if (args.version === undefined || args.version === "") return { error: "missing version" };
  return args;
}

function run(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(usage() + "\n");
    return 0;
  }
  if (args.error) {
    process.stderr.write("changelog-section: " + args.error + "\n" + usage() + "\n");
    return 2;
  }

  const file = args.file ? path.resolve(args.file) : path.join(SCRIPT_ROOT, "CHANGELOG.md");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    process.stderr.write("changelog-section: cannot read " + file + ": " + error.message + "\n");
    return 2;
  }

  const section = parseChangelogSection(text, args.version);
  if (section.error) {
    process.stderr.write("changelog-section: " + section.error + "\n");
    return 1;
  }

  if (args.mode === "notes") {
    const tmp = args.notesFile + "." + process.pid + "." + randomUUID() + ".tmp";
    try {
      fs.writeFileSync(tmp, section.body + "\n", "utf8");
      fs.renameSync(tmp, args.notesFile);
    } catch (error) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // The original write error is the one worth reporting.
      }
      process.stderr.write("changelog-section: cannot write " + args.notesFile + ": " + error.message + "\n");
      return 2;
    }
    return 0;
  }
  if (args.mode === "theme") {
    process.stdout.write(section.theme + "\n");
    return 0;
  }
  if (args.mode === "title") {
    process.stdout.write("v" + args.version + " — " + section.theme + "\n");
    return 0;
  }
  if (args.mode === "json") {
    process.stdout.write(JSON.stringify(section, null, 2) + "\n");
    return 0;
  }
  process.stdout.write(section.body + "\n");
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2));
}
