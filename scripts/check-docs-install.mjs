#!/usr/bin/env node
// Docs install check: the integration docs' and READMEs' global installs are
// the single package.
//
// `docs/*-integration.md`, `README.md` and `README.zh-CN.md` may only tell a
// reader to `npm i -g @anysearch-cli/cli` (the complete product) or
// `npm i -g @anysearch-cli/embedding` (the optional vector arm). Any other
// package name sends the reader after something the documented install does not
// ship.
//
// Usage:
//   node scripts/check-docs-install.mjs
//
// Exit codes: 0 clean · 1 a documented install names another package · 2 the
// check could not run, or found nothing to check.
//
// `ANS_CHECK_DOCS_INSTALL_ROOT` retargets the scan at another checkout; only the
// tests use it.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = process.env.ANS_CHECK_DOCS_INSTALL_ROOT
  ? path.resolve(process.env.ANS_CHECK_DOCS_INSTALL_ROOT)
  : SCRIPT_ROOT;

const READMES = ["README.md", "README.zh-CN.md"];
const ALLOWED = new Set(["@anysearch-cli/cli", "@anysearch-cli/embedding"]);
const INSTALL_COMMAND = /\bnpm\s+(?:i|install)\b([^`\n]*)/g;
const GLOBAL_FLAG = /(^|\s)(?:-g|--global)(?=\s|$)/;

function relative(file) {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

function isFile(file) {
  return Boolean(fs.statSync(file, { throwIfNoEntry: false })?.isFile());
}

/** Every docs page that carries an install command. */
function docFiles() {
  const files = [];
  const docsDir = path.join(ROOT, "docs");
  let entries = [];
  try {
    entries = fs.readdirSync(docsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith("-integration.md")) files.push(path.join(docsDir, entry.name));
  }
  for (const name of READMES) {
    const file = path.join(ROOT, name);
    if (isFile(file)) files.push(file);
  }
  return files.sort();
}

/** `@scope/name@1.2.3` → `@scope/name`, `name@1.2.3` → `name`. */
function packageName(token) {
  if (token.startsWith("@")) {
    const at = token.indexOf("@", 1);
    return at === -1 ? token : token.slice(0, at);
  }
  return token.split("@")[0];
}

/** The package targets a documented `npm i -g` line names. */
function installTargets(args) {
  if (!GLOBAL_FLAG.test(args)) return [];
  const command = args.split("#")[0].split(/&&|\|\||;/)[0];
  const targets = [];
  for (const raw of command.trim().split(/\s+/)) {
    const token = raw.replace(/^["'`]+|["'`]+$/g, "").replace(/[),]+$/, "");
    if (!token) continue;
    if (token.startsWith("-")) continue;
    if (/[$()<>|\\]/.test(token)) break;
    targets.push(packageName(token));
  }
  return targets;
}

/** Backslash-continued lines read as one command, reported at the line it starts on. */
function logicalLines(text) {
  const raw = text.split("\n");
  const lines = [];
  for (let i = 0; i < raw.length; i += 1) {
    let joined = raw[i];
    const line = i + 1;
    while (/\\\s*$/.test(joined) && i + 1 < raw.length) {
      joined = joined.replace(/\\\s*$/, " ") + raw[(i += 1)];
    }
    lines.push({ line, text: joined });
  }
  return lines;
}

function run() {
  let files;
  try {
    files = docFiles();
  } catch (error) {
    process.stderr.write("check-docs-install: cannot list the docs directory: " + error.message + "\n");
    return 2;
  }
  if (files.length === 0) {
    process.stderr.write("check-docs-install: no integration doc or README found — refusing to pass with nothing checked\n");
    return 2;
  }

  let commands = 0;
  let targets = 0;
  let violations = 0;
  let unreadable = 0;
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      unreadable += 1;
      process.stdout.write("[ERROR] " + relative(file) + ": " + error.message + "\n");
      continue;
    }
    for (const { line, text: source } of logicalLines(text)) {
      for (const match of source.matchAll(INSTALL_COMMAND)) {
        const names = installTargets(match[1]);
        if (names.length === 0) continue;
        commands += 1;
        for (const name of names) {
          targets += 1;
          if (ALLOWED.has(name)) continue;
          violations += 1;
          process.stdout.write(
            "[FAIL] " + relative(file) + ":" + line +
            ": npm i -g names " + name + " — docs may only install @anysearch-cli/cli (or @anysearch-cli/embedding)\n",
          );
        }
      }
    }
  }

  if (commands === 0) {
    process.stderr.write("check-docs-install: no `npm i -g` command found — refusing to pass with nothing checked\n");
    return 2;
  }

  process.stdout.write(
    files.length + " docs checked, " + commands + " global install command" + (commands === 1 ? "" : "s") +
    ", " + targets + " target" + (targets === 1 ? "" : "s") + ", " +
    violations + " violation" + (violations === 1 ? "" : "s") +
    (unreadable > 0 ? ", " + unreadable + " unreadable" : "") + "\n",
  );
  if (unreadable > 0) return 2;
  return violations === 0 ? 0 : 1;
}

process.exitCode = run();
