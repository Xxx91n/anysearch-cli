#!/usr/bin/env node
// Check the built MCP dist import graph: index.js keeps HTTP-only deps out of
// its static graph, stdio/bridge chunks load only via dynamic import, and every
// chunk stays next to index.js.
//
// Usage:
//   node scripts/mcp-dist-graph.mjs
//
// Exit codes: 0 clean · 1 a violation (or a dist directory is missing).
import { builtinModules } from "node:module";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { isWithinRoot } from "./repo-path.mjs";
import { MCP_HTTP_ONLY_DEPS } from "./mcp-runtime-deps.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Both built MCP bundles: the standalone package and the product copy. */
export const DIST_DIRS = ["apps/mcp/dist", "apps/cli/mcp/dist"];

const HTTP_ONLY_PACKAGES = new Set(MCP_HTTP_ONLY_DEPS);
const STDIO_IMPORT = "@modelcontextprotocol/server/stdio";
// Design: bridge chunk carries this stderr marker — esbuild chunk names are hashes.
const BRIDGE_MARKER = "[ans-mcp bridge]";
const BUILTINS = new Set(builtinModules.map((name) => name.replace(/^node:/, "")));
const EXPRESSION_KEYWORDS = [
  "return", "case", "throw", "typeof", "instanceof", "in", "of", "new",
  "delete", "void", "yield", "await",
];
const REGEX_KEYWORDS = new Set([...EXPRESSION_KEYWORDS, "else", "do"]);
const CONTROL_KEYWORDS = new Set(["if", "while", "for", "with"]);
const OBJECT_KEYWORDS = new Set([...EXPRESSION_KEYWORDS, "default"]);

function isFileSpecifier(specifier) {
  return specifier.startsWith(".") || specifier.startsWith("/") ||
    specifier.startsWith("\\") || specifier.startsWith("file:") ||
    /^[A-Za-z]:[\\/]/.test(specifier);
}

function packageName(specifier) {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? parts[0] + "/" + parts[1] : specifier;
  }
  return specifier.split("/")[0];
}

function isHttpOnly(specifier) {
  return HTTP_ONLY_PACKAGES.has(packageName(specifier));
}

function isBuiltin(specifier) {
  if (specifier.startsWith("node:")) return true;
  return BUILTINS.has(specifier);
}

function skipQuoted(code, start, quote) {
  let i = start + 1;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "\\") { i += 2; continue; }
    if (ch === quote) return i + 1;
    i++;
  }
  return i;
}

function decodeEscape(code, i) {
  const c = code[i + 1];
  if (c === undefined) return { text: "", next: i + 1 };
  if (c === "\n") return { text: "", next: i + 2 };
  if (c === "\r") return { text: "", next: code[i + 2] === "\n" ? i + 3 : i + 2 };
  if (c === "0" && !/[0-9]/.test(code[i + 2] ?? "")) return { text: "\0", next: i + 2 };
  const simple = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v" };
  if (Object.hasOwn(simple, c)) return { text: simple[c], next: i + 2 };
  if (c === "x") {
    const hex = code.slice(i + 2, i + 4);
    if (/^[0-9a-fA-F]{2}$/.test(hex)) {
      return { text: String.fromCharCode(parseInt(hex, 16)), next: i + 4 };
    }
    return { text: "x", next: i + 2 };
  }
  if (c === "u") {
    if (code[i + 2] === "{") {
      const end = code.indexOf("}", i + 3);
      if (end !== -1) {
        const hex = code.slice(i + 3, end);
        const codePoint = /^[0-9a-fA-F]+$/.test(hex) ? parseInt(hex, 16) : NaN;
        if (codePoint >= 0 && codePoint <= 0x10ffff) {
          return { text: String.fromCodePoint(codePoint), next: end + 1 };
        }
      }
      return { text: "u", next: i + 2 };
    }
    const hex = code.slice(i + 2, i + 6);
    if (/^[0-9a-fA-F]{4}$/.test(hex)) {
      return { text: String.fromCharCode(parseInt(hex, 16)), next: i + 6 };
    }
    return { text: "u", next: i + 2 };
  }
  return { text: c, next: i + 2 };
}

function readTemplate(code, start) {
  let i = start + 1;
  let value = "";
  const expressions = [];
  while (i < code.length) {
    const ch = code[i];
    if (ch === "\\") {
      const escape = decodeEscape(code, i);
      value += escape.text;
      i = escape.next;
      continue;
    }
    if (ch === "`") return { end: i + 1, value, expressions };
    if (ch === "$" && code[i + 1] === "{") {
      const exprStart = i + 2;
      let depth = 1;
      i = exprStart;
      while (i < code.length && depth > 0) {
        const c = code[i];
        if (c === "\\") { i += 2; continue; }
        if (c === '"' || c === "'") { i = skipQuoted(code, i, c); continue; }
        if (c === "`") { i = readTemplate(code, i).end; continue; }
        if (c === "/" && code[i + 1] === "/") {
          while (i < code.length && code[i] !== "\n") i++;
          continue;
        }
        if (c === "/" && code[i + 1] === "*") {
          i += 2;
          while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) i++;
          i += 2;
          continue;
        }
        if (c === "{") depth++;
        else if (c === "}") {
          depth--;
          if (depth === 0) break;
        }
        i++;
      }
      expressions.push(code.slice(exprStart, i));
      if (code[i] === "}") i++;
      value += "${}";
      continue;
    }
    value += ch;
    i++;
  }
  return { end: i, value, expressions };
}

/**
 * Tokenize enough JavaScript to tell static imports, re-exports and dynamic
 * imports apart while skipping comments, string contents, templates and regex
 * literals (which can contain import-looking text in bundled messages).
 */
function tokenize(code) {
  const tokens = [];
  let i = 0;
  let prev = "";
  let lastWord = "";
  let lastWordAfterDot = false;
  let regexAfterControlParen = false;
  let regexAfterBraceBlock = false;
  const controlParens = [];
  const braces = [];
  const push = (type, value) => tokens.push({ type, value });
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < code.length && code[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let value = "";
      i++;
      while (i < code.length) {
        const c = code[i];
        if (c === "\\") {
          const escape = decodeEscape(code, i);
          value += escape.text;
          i = escape.next;
          continue;
        }
        if (c === ch) { i++; break; }
        value += c;
        i++;
      }
      push("string", value);
      prev = ch;
      lastWord = "";
      lastWordAfterDot = false;
      regexAfterControlParen = false;
      regexAfterBraceBlock = false;
      continue;
    }
    if (ch === "`") {
      const template = readTemplate(code, i);
      push("template", template.value);
      tokens[tokens.length - 1].static = template.expressions.length === 0;
      for (const expression of template.expressions) {
        for (const token of tokenize(expression)) tokens.push(token);
      }
      i = template.end;
      prev = "`";
      lastWord = "";
      lastWordAfterDot = false;
      regexAfterControlParen = false;
      regexAfterBraceBlock = false;
      continue;
    }
    if (
      ch === "/" &&
      (prev === "" || "([{=,:;!&|?+-*%^~<>".includes(prev) ||
        (!lastWordAfterDot && REGEX_KEYWORDS.has(lastWord)) ||
        (prev === ")" && regexAfterControlParen) ||
        (prev === "}" && regexAfterBraceBlock))
    ) {
      let inClass = false;
      i++;
      while (i < code.length) {
        const c = code[i];
        if (c === "\\") { i += 2; continue; }
        if (c === "\n") break;
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) { i++; break; }
        i++;
      }
      while (i < code.length && /[a-z]/i.test(code[i])) i++;
      push("regex", "");
      prev = "/";
      lastWord = "";
      lastWordAfterDot = false;
      regexAfterControlParen = false;
      regexAfterBraceBlock = false;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let word = "";
      const afterDot = prev === ".";
      while (i < code.length && /[\w$]/.test(code[i])) {
        word += code[i];
        i++;
      }
      push("word", word);
      lastWord = word;
      lastWordAfterDot = afterDot;
      prev = word[word.length - 1];
      regexAfterControlParen = false;
      regexAfterBraceBlock = false;
      continue;
    }
    if (ch === "(") {
      controlParens.push(!lastWordAfterDot && CONTROL_KEYWORDS.has(lastWord));
      regexAfterBraceBlock = false;
    } else if (ch === ")") {
      regexAfterControlParen = controlParens.pop() === true;
      regexAfterBraceBlock = false;
    } else if (ch === "{") {
      const arrowBody = prev === ">" && tokens[tokens.length - 1]?.value === ">" &&
        tokens[tokens.length - 2]?.value === "=";
      const expressionContext = !arrowBody && (
        "([,:=?&|!+-*%^~<>/".includes(prev) ||
        (!lastWordAfterDot && OBJECT_KEYWORDS.has(lastWord))
      );
      braces.push(!expressionContext);
      regexAfterControlParen = false;
      regexAfterBraceBlock = false;
    } else if (ch === "}") {
      regexAfterBraceBlock = braces.pop() === true;
      regexAfterControlParen = false;
    } else {
      regexAfterControlParen = false;
      regexAfterBraceBlock = false;
    }
    push("punct", ch);
    prev = ch;
    lastWord = "";
    lastWordAfterDot = false;
    i++;
  }
  return tokens;
}

function fromSpecifier(tokens, start, stopAtParen) {
  for (let j = start; j < tokens.length; j++) {
    const cur = tokens[j];
    if (cur.type === "punct" && (cur.value === ";" || (stopAtParen && cur.value === "("))) return null;
    if (cur.type === "word" && cur.value === "from" && tokens[j + 1]?.type === "string") {
      return tokens[j + 1].value;
    }
  }
  return null;
}

/**
 * Static and dynamic import specifiers of one ES module.
 * @param {string} code
 * @returns {{ static: string[], dynamic: string[], dynamicNonLiteral: number }}
 */
export function parseModuleImports(code) {
  const tokens = tokenize(code);
  const staticImports = new Set();
  const dynamicImports = new Set();
  let dynamicNonLiteral = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type !== "word") continue;
    const previous = tokens[i - 1];
    if (previous && previous.type === "punct" && previous.value === ".") continue;
    if (token.value === "import") {
      const next = tokens[i + 1];
      if (!next) continue;
      if (next.type === "punct" && next.value === ".") continue;
      if (next.type === "punct" && next.value === "(") {
        const arg = tokens[i + 2];
        const after = tokens[i + 3];
        const literal = arg && after && after.type === "punct" &&
          (after.value === ")" || after.value === ",") &&
          (arg.type === "string" || (arg.type === "template" && arg.static === true));
        if (literal) dynamicImports.add(arg.value);
        else dynamicNonLiteral++;
        continue;
      }
      if (next.type === "string") {
        staticImports.add(next.value);
        continue;
      }
      const specifier = fromSpecifier(tokens, i + 1, true);
      if (specifier) staticImports.add(specifier);
    } else if (token.value === "export") {
      const next = tokens[i + 1];
      if (!next) continue;
      const reExport = next.type === "punct" && (next.value === "{" || next.value === "*");
      if (!reExport) continue;
      const specifier = fromSpecifier(tokens, i + 1, false);
      if (specifier) staticImports.add(specifier);
    }
  }
  return { static: [...staticImports], dynamic: [...dynamicImports], dynamicNonLiteral };
}

function closure(starts, edges, includeDynamic) {
  const seen = new Set();
  const stack = [...starts];
  while (stack.length > 0) {
    const current = stack.pop();
    if (seen.has(current)) continue;
    seen.add(current);
    const edge = edges.get(current);
    for (const next of edge?.staticFiles ?? []) stack.push(next);
    if (includeDynamic) {
      for (const next of edge?.dynamicFiles ?? []) stack.push(next);
    }
  }
  return seen;
}

function checkDistDir(root, relDir, violations) {
  const dirAbs = path.resolve(root, relDir);
  const summary = { dir: relDir, files: [], stdio: [], bridge: [], http: [] };
  let dirStat;
  try {
    dirStat = fs.statSync(dirAbs);
  } catch {
    violations.push(relDir + ": dist directory is missing (build before running this check)");
    return summary;
  }
  if (!dirStat.isDirectory()) {
    violations.push(relDir + ": dist path is not a directory");
    return summary;
  }
  const indexAbs = path.join(dirAbs, "index.js");
  if (!fs.existsSync(indexAbs)) {
    violations.push(relDir + ": index.js is missing");
    return summary;
  }
  const dirReal = fs.realpathSync(dirAbs);
  const relOf = (abs) => path.relative(dirAbs, abs).split(path.sep).join("/");
  const files = [];
  const byAbs = new Map();
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
    const abs = path.join(dirAbs, entry.name);
    let code;
    try {
      code = fs.readFileSync(abs, "utf8");
    } catch (error) {
      violations.push(relDir + ": cannot read " + entry.name + ": " + error.message);
      continue;
    }
    const info = { abs, rel: entry.name, code, imports: parseModuleImports(code) };
    files.push(info);
    byAbs.set(abs, info);
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  summary.files = files.map((file) => file.rel);

  const edges = new Map();
  const resolveEdge = (from, specifier, kind) => {
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
      violations.push(
        relDir + ": " + from.rel + " " + kind + " import " + JSON.stringify(specifier) +
        " must be relative to the dist directory",
      );
      return null;
    }
    let target;
    try {
      target = path.resolve(path.dirname(from.abs), specifier);
    } catch (error) {
      violations.push(
        relDir + ": " + from.rel + " " + kind + " import " + JSON.stringify(specifier) +
        " cannot be resolved: " + error.message,
      );
      return null;
    }
    let stat;
    try {
      stat = fs.statSync(target);
    } catch {
      violations.push(relDir + ": " + from.rel + " " + kind + " import " + JSON.stringify(specifier) + " does not resolve");
      return null;
    }
    if (!stat.isFile()) {
      violations.push(relDir + ": " + from.rel + " " + kind + " import " + JSON.stringify(specifier) + " is not a file");
      return null;
    }
    let real;
    try {
      real = fs.realpathSync(target);
    } catch (error) {
      violations.push(relDir + ": " + from.rel + " " + kind + " import " + JSON.stringify(specifier) + " cannot be resolved: " + error.message);
      return null;
    }
    if (!isWithinRoot(dirReal, real)) {
      violations.push(relDir + ": " + from.rel + " " + kind + " import " + JSON.stringify(specifier) + " escapes the dist directory");
      return null;
    }
    const targetInfo = byAbs.get(target);
    if (!targetInfo) {
      violations.push(relDir + ": " + from.rel + " " + kind + " import " + JSON.stringify(specifier) + " is not a top-level dist chunk");
      return null;
    }
    return targetInfo;
  };

  for (const file of files) {
    const edge = { staticFiles: new Set(), dynamicFiles: new Set(), staticBare: new Set(), dynamicBare: new Set() };
    for (const specifier of file.imports.static) {
      if (isFileSpecifier(specifier)) {
        const target = resolveEdge(file, specifier, "static");
        if (target) edge.staticFiles.add(target.abs);
      } else {
        edge.staticBare.add(specifier);
      }
    }
    for (const specifier of file.imports.dynamic) {
      if (isFileSpecifier(specifier)) {
        const target = resolveEdge(file, specifier, "dynamic");
        if (target) edge.dynamicFiles.add(target.abs);
      } else {
        edge.dynamicBare.add(specifier);
      }
    }
    edges.set(file.abs, edge);
  }

  const indexInfo = byAbs.get(indexAbs);
  const indexStatic = closure([indexAbs], edges, false);
  for (const abs of indexStatic) {
    const edge = edges.get(abs);
    for (const specifier of edge?.staticBare ?? []) {
      if (isHttpOnly(specifier)) {
        violations.push(relDir + ": index.js static graph imports HTTP-only " + specifier + " (" + relOf(abs) + ")");
      } else if (!isBuiltin(specifier)) {
        violations.push(
          relDir + ": index.js static graph imports non-builtin " + specifier + " (" + relOf(abs) +
          ") — the --help fast path would load it",
        );
      }
    }
    for (const specifier of edge?.dynamicBare ?? []) {
      if (isHttpOnly(specifier)) {
        violations.push(relDir + ": index.js static graph dynamically imports HTTP-only " + specifier + " (" + relOf(abs) + ")");
      } else if (!isBuiltin(specifier)) {
        violations.push(
          relDir + ": index.js static graph dynamically imports non-builtin " + specifier + " (" + relOf(abs) + ")",
        );
      }
    }
  }

  const dynamicTargets = [...(edges.get(indexAbs)?.dynamicFiles ?? [])];
  const dynamicTargetClosures = new Map();
  const reachableFromDynamic = new Set();
  for (const target of dynamicTargets) {
    const full = closure([target], edges, true);
    dynamicTargetClosures.set(target, full);
    for (const abs of full) reachableFromDynamic.add(abs);
  }
  // Design: only the entry and its direct mode chunks require literal dynamic
  // import specifiers — shared chunks load store/embedding modules via
  // import(pathToFileURL(...)).
  for (const file of [indexInfo, ...dynamicTargets.map((abs) => byAbs.get(abs))]) {
    if (file && file.imports.dynamicNonLiteral > 0) {
      violations.push(relDir + ": " + file.rel + " has a non-literal dynamic import; the entry uses static string specifiers only");
    }
  }

  const httpFiles = files.filter((file) => {
    const edge = edges.get(file.abs);
    return [...(edge?.staticBare ?? []), ...(edge?.dynamicBare ?? [])].some(isHttpOnly);
  });
  summary.http = httpFiles.map((file) => file.rel);
  if (httpFiles.length === 0) {
    violations.push(relDir + ": no chunk imports express or @modelcontextprotocol/node — HTTP chunk missing or inlined");
  }
  for (const file of httpFiles) {
    if (file.abs !== indexAbs && indexStatic.has(file.abs)) {
      violations.push(relDir + ": HTTP chunk " + file.rel + " is in index.js's static graph");
    }
    if (!reachableFromDynamic.has(file.abs)) {
      violations.push(relDir + ": HTTP chunk " + file.rel + " is not reachable from an index.js dynamic import");
    }
  }
  if (httpFiles.length > 0) {
    const httpTargets = dynamicTargets.filter((target) =>
      httpFiles.some((file) => dynamicTargetClosures.get(target).has(file.abs)));
    if (httpTargets.length !== 1) {
      violations.push(
        relDir + ": expected exactly one index.js dynamic import target to reach the HTTP chunk, found " +
        httpTargets.length,
      );
    }
  }

  const stdioRoots = files.filter((file) => edges.get(file.abs)?.staticBare.has(STDIO_IMPORT));
  summary.stdio = stdioRoots.map((file) => file.rel);
  if (stdioRoots.length === 0) {
    violations.push(relDir + ": no chunk imports " + STDIO_IMPORT + " — stdio entry chunk missing");
  }
  for (const root of stdioRoots) {
    if (indexStatic.has(root.abs)) {
      violations.push(relDir + ": stdio chunk " + root.rel + " is in index.js's static graph");
    }
    if (!reachableFromDynamic.has(root.abs)) {
      violations.push(relDir + ": stdio chunk " + root.rel + " is not reachable from an index.js dynamic import");
    }
  }
  const stdioClosure = closure(stdioRoots.map((root) => root.abs), edges, true);
  for (const abs of stdioClosure) {
    const edge = edges.get(abs);
    for (const specifier of [...(edge?.staticBare ?? []), ...(edge?.dynamicBare ?? [])]) {
      if (isHttpOnly(specifier)) {
        violations.push(relDir + ": stdio chunk graph imports HTTP-only " + specifier + " (" + relOf(abs) + ")");
      }
    }
  }

  const bridgeRoots = files.filter((file) => file.code.includes(BRIDGE_MARKER));
  summary.bridge = bridgeRoots.map((file) => file.rel);
  if (bridgeRoots.length !== 1) {
    violations.push(
      relDir + ": expected exactly one bridge chunk carrying " + JSON.stringify(BRIDGE_MARKER) +
      ", found " + bridgeRoots.length,
    );
  }
  for (const root of bridgeRoots) {
    if (indexStatic.has(root.abs)) {
      violations.push(relDir + ": bridge chunk " + root.rel + " is in index.js's static graph");
    }
    if (!reachableFromDynamic.has(root.abs)) {
      violations.push(relDir + ": bridge chunk " + root.rel + " is not reachable from an index.js dynamic import");
    }
  }
  const bridgeClosure = closure(bridgeRoots.map((root) => root.abs), edges, true);
  for (const abs of bridgeClosure) {
    const edge = edges.get(abs);
    for (const specifier of [...(edge?.staticBare ?? []), ...(edge?.dynamicBare ?? [])]) {
      if (isHttpOnly(specifier)) {
        violations.push(relDir + ": bridge chunk graph imports HTTP-only " + specifier + " (" + relOf(abs) + ")");
      } else if (!isBuiltin(specifier)) {
        violations.push(relDir + ": bridge chunk graph imports non-builtin " + specifier + " (" + relOf(abs) + ")");
      }
    }
  }

  for (const file of httpFiles) {
    if (stdioClosure.has(file.abs)) {
      violations.push(relDir + ": HTTP chunk " + file.rel + " is reachable from the stdio chunk");
    }
    if (bridgeClosure.has(file.abs)) {
      violations.push(relDir + ": HTTP chunk " + file.rel + " is reachable from the bridge chunk");
    }
  }

  if (!indexInfo) violations.push(relDir + ": index.js could not be read");
  return summary;
}

/**
 * Check every built MCP dist tree under `root`.
 * @param {string} root repository root
 * @returns {{ violations: string[], dists: Array<{dir: string, files: string[], stdio: string[], bridge: string[], http: string[]}> }}
 */
export function checkMcpDistGraph(root) {
  const violations = [];
  const dists = [];
  for (const relDir of DIST_DIRS) {
    dists.push(checkDistDir(root, relDir, violations));
  }
  return { violations, dists };
}

/**
 * One-line summary shared by the CLI and ship-gate.
 * @param {Array<{dir: string, files: string[], http: string[]}>} dists
 * @returns {string}
 */
export function formatMcpDistSummary(dists) {
  return dists
    .map((dist) => dist.dir + " (" + dist.files.length + " files, HTTP: " + dist.http.join(", ") + ")")
    .join("; ");
}

function main() {
  const result = checkMcpDistGraph(ROOT);
  if (result.violations.length > 0) {
    for (const violation of result.violations) {
      process.stderr.write("[FAIL] " + violation + "\n");
    }
    return 1;
  }
  process.stdout.write("MCP dist graph ok: " + formatMcpDistSummary(result.dists) + "\n");
  return 0;
}

const invokedDirectly = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exitCode = main();
