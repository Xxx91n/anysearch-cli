// Bridge stdout must carry JSON-RPC frames only.
// Comments, string contents and regex literals are masked before matching so
// mentions in docs or log text do not trip the gate; string values `stdout`,
// `process` and `\n` stay visible for bracket access and frame-write checks.
import fs from "node:fs";
import path from "node:path";

const SOURCE_EXTS = /\.(ts|mts|cts|js|mjs|cjs)$/;
const WRITE_CALL = /process\s*\.\s*stdout\s*\.\s*write\s*\(/g;
const FRAME_WRITE = /process\s*\.\s*stdout\s*\.\s*write\s*\(\s*JSON\s*\.\s*stringify\s*\(\s*(?!\{)(?!\[)[\s\S]*?\)\s*\+\s*["'`]\\n["'`]\s*(?:,|\))/g;
const FORBIDDEN = [
  [/\bconsole\s*\.[A-Za-z_$][\w$]*/g, "console write"],
  [/\bwriteSync\s*\(/g, "direct fd write"],
  [/\bprocess\s*\.\s*stdout\b(?!\s*\.\s*(?:write|on|once|off|removeListener|removeAllListeners|writableLength)\b)/g, "unexpected stdout reference"],
  [/\{[^}]*\bstdout\b[^}]*\}\s*=\s*process\b/g, "destructured stdout"],
];
const REGEX_KEYWORDS = new Set([
  "return", "case", "throw", "typeof", "instanceof", "in", "of", "new",
  "delete", "void", "else", "do", "yield", "await",
]);
const KEEP_STRING_VALUES = new Set(["stdout", "process", "\\n"]);

function lineOf(text, index) {
  return text.slice(0, index).split("\n").length;
}

/** Strip comments and mask literal contents while keeping code structure. */
function scanSource(src) {
  let code = "";
  let masked = "";
  let i = 0;
  let prevChar = "";
  let lastWord = "";

  const append = (ch, maskedCh = ch) => {
    code += ch;
    masked += maskedCh;
  };

  const scanString = (quote) => {
    code += quote;
    masked += quote;
    i++;
    let raw = "";
    let spaces = "";
    while (i < src.length) {
      const ch = src[i];
      if (ch === "\\") {
        const pair = ch + (src[i + 1] ?? "");
        raw += pair;
        spaces += "  ";
        code += pair;
        i += 2;
        continue;
      }
      if (ch === quote) {
        code += quote;
        masked += KEEP_STRING_VALUES.has(raw) ? raw : spaces;
        masked += quote;
        i++;
        return;
      }
      raw += ch;
      spaces += ch === "\n" ? "\n" : " ";
      code += ch;
      i++;
    }
    masked += KEEP_STRING_VALUES.has(raw) ? raw : spaces;
  };

  const scanRegex = () => {
    append("/");
    i++;
    let inClass = false;
    while (i < src.length) {
      const ch = src[i];
      if (ch === "\\") {
        append(ch + (src[i + 1] ?? ""), "  ");
        i += 2;
        continue;
      }
      if (ch === "[") inClass = true;
      if (ch === "]") inClass = false;
      append(ch, " ");
      i++;
      if (ch === "/" && !inClass) break;
    }
    while (i < src.length && /[a-z]/i.test(src[i])) {
      append(src[i], " ");
      i++;
    }
  };

  const scanTemplate = () => {
    append("`");
    i++;
    while (i < src.length) {
      const ch = src[i];
      if (ch === "\\") {
        append(ch + (src[i + 1] ?? ""), "  ");
        i += 2;
        continue;
      }
      if (ch === "`") {
        append("`");
        i++;
        return;
      }
      if (ch === "$" && src[i + 1] === "{") {
        append("${");
        i += 2;
        scanBlock("}");
        if (src[i] === "}") {
          append("}");
          i++;
        }
        continue;
      }
      append(ch, ch === "\n" ? "\n" : " ");
      i++;
    }
  };

  const scanBlock = (endChar) => {
    let depth = 0;
    while (i < src.length) {
      const ch = src[i];
      const next = src[i + 1];
      if (endChar === "}" && ch === "}" && depth === 0) return;
      if (ch === "/" && next === "/") {
        while (i < src.length && src[i] !== "\n") {
          append(" ", " ");
          i++;
        }
        continue;
      }
      if (ch === "/" && next === "*") {
        append("  ", "  ");
        i += 2;
        while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
          const inner = src[i];
          append(inner === "\n" ? "\n" : " ", inner === "\n" ? "\n" : " ");
          i++;
        }
        if (i < src.length) {
          append("  ", "  ");
          i += 2;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        scanString(ch);
        prevChar = ch;
        lastWord = "";
        continue;
      }
      if (ch === "`") {
        scanTemplate();
        prevChar = "`";
        lastWord = "";
        continue;
      }
      if (ch === "/" && (prevChar === "" || "([{=,:;!&|?+-*%^~<>".includes(prevChar) || REGEX_KEYWORDS.has(lastWord))) {
        scanRegex();
        prevChar = "/";
        lastWord = "";
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let word = "";
        while (i < src.length && /[\w$]/.test(src[i])) {
          word += src[i];
          append(src[i]);
          i++;
        }
        lastWord = word;
        prevChar = word[word.length - 1] ?? prevChar;
        continue;
      }
      if (ch === "{") depth++;
      if (ch === "}") depth--;
      append(ch);
      if (!/\s/.test(ch)) {
        prevChar = ch;
        lastWord = "";
      }
      i++;
    }
  };

  scanBlock(null);
  return { code, masked };
}

function normalizeView(text) {
  return text
    .replace(/\?\./g, ".")
    .replace(/\b(?:globalThis|global)\s*(?:\.\s*process|\[\s*["']process["']\s*\])/g, "process")
    .replace(/process\s*\[\s*["']stdout["']\s*\]/g, "process.stdout");
}

export function checkBridgeStdoutTree(root, bridgeDir = "apps/mcp/src/bridge") {
  const bridgeAbs = path.join(root, bridgeDir);
  let stat;
  try {
    stat = fs.statSync(bridgeAbs);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { violations: [`${bridgeDir} missing: the bridge owns the only stdout writer`], writeSites: 0 };
    }
    return { violations: [`${bridgeDir} cannot be read: ${error.message}`], writeSites: 0 };
  }
  if (!stat.isDirectory()) {
    return { violations: [`${bridgeDir} must be a directory containing the bridge's stdout writer`], writeSites: 0 };
  }

  const violations = [];
  let writeSites = 0;
  const visitedDirs = new Set();
  const relOf = (file) => path.relative(root, file).split(path.sep).join("/");

  const scanFile = (file) => {
    const rel = relOf(file);
    let src;
    try {
      src = fs.readFileSync(file, "utf8");
    } catch (error) {
      violations.push(`${rel} — cannot read file: ${error.message}`);
      return;
    }
    const view = normalizeView(scanSource(src).masked);
    for (const [pattern, label] of FORBIDDEN) {
      for (const match of view.matchAll(pattern)) {
        violations.push(`${rel}:${lineOf(view, match.index)} — ${label}: ${match[0].trim()}`);
      }
    }
    const allWriteCalls = [...view.matchAll(WRITE_CALL)];
    const allowedWrites = [...view.matchAll(FRAME_WRITE)];
    writeSites += allowedWrites.length;
    if (allWriteCalls.length !== allowedWrites.length) {
      const line = allWriteCalls.length > 0 ? lineOf(view, allWriteCalls[0].index) : 1;
      violations.push(`${rel}:${line} — stdout write is not a JSON-RPC frame`);
    }
  };

  const walk = (dir) => {
    let real;
    try {
      real = fs.realpathSync(dir);
    } catch (error) {
      violations.push(`${relOf(dir)} — cannot resolve directory: ${error.message}`);
      return;
    }
    if (visitedDirs.has(real)) return;
    visitedDirs.add(real);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      violations.push(`${relOf(dir)} — cannot read directory: ${error.message}`);
      return;
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let target;
        try {
          target = fs.statSync(file);
        } catch (error) {
          violations.push(`${relOf(file)} — broken symlink or unreadable: ${error.message}`);
          continue;
        }
        if (target.isDirectory()) walk(file);
        else if (target.isFile() && SOURCE_EXTS.test(entry.name)) scanFile(file);
        continue;
      }
      if (entry.isDirectory()) walk(file);
      else if (SOURCE_EXTS.test(entry.name)) scanFile(file);
    }
  };

  walk(bridgeAbs);
  if (writeSites === 0 && violations.length === 0) {
    violations.push(`${bridgeDir} has no stdout write site; the bridge must forward frames`);
  }
  return { violations, writeSites };
}
