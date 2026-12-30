// Strip line and block comments while preserving line breaks and string
// literals.
// This is a heuristic, not a full tokenizer: regex literals are recognised
// after operators, delimiters and common keywords, but not every JS edge.
// The PI boundary scanner stays separate: it also collects import specifiers.
const REGEX_KEYWORDS = new Set([
  "return", "case", "throw", "typeof", "instanceof", "in", "of", "new",
  "delete", "void", "else", "do", "yield", "await",
]);
export function stripComments(src, options = {}) {
  const maskRegex = options.maskRegex === true;
  let out = "";
  let quote = null;
  let regex = false;
  let inClass = false;
  let prev = "";
  let lastWord = "";
  let lastWordAfterDot = false;
  let inWord = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (quote !== null) {
      out += ch;
      if (ch === "\\") { out += next ?? ""; i++; continue; }
      if (ch === quote) { quote = null; prev = ch; lastWord = ""; lastWordAfterDot = false; inWord = false; }
      continue;
    }
    if (regex) {
      if (maskRegex) {
        if (ch === "\\") {
          const escaped = next ?? "";
          out += escaped === "\n" ? " \n" : " ".repeat(1 + escaped.length);
          i++;
          continue;
        }
        out += ch === "\n" ? "\n" : " ";
        if (ch === "[") inClass = true;
        if (ch === "]") inClass = false;
        if (ch === "/" && !inClass) { regex = false; prev = ch; lastWord = ""; lastWordAfterDot = false; inWord = false; }
        continue;
      }
      out += ch;
      if (ch === "\\") { out += next ?? ""; i++; continue; }
      if (ch === "[") { inClass = true; continue; }
      if (ch === "]") { inClass = false; continue; }
      if (ch === "/" && !inClass) { regex = false; prev = ch; lastWord = ""; lastWordAfterDot = false; inWord = false; }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { quote = ch; out += ch; continue; }
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      if (i < src.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i++;
      }
      i++;
      continue;
    }
    if (ch === "/" && (isRegexStart(prev) || (!lastWordAfterDot && REGEX_KEYWORDS.has(lastWord)))) {
      regex = true;
      inClass = false;
      out += maskRegex ? " " : ch;
      lastWord = "";
      lastWordAfterDot = false;
      inWord = false;
      continue;
    }
    out += ch;
    if (/[A-Za-z_$]/.test(ch)) {
      if (!inWord) {
        lastWord = "";
        lastWordAfterDot = prev === ".";
        inWord = true;
      }
      lastWord += ch;
      prev = ch;
    } else if (!/\s/.test(ch)) {
      inWord = false;
      lastWord = "";
      lastWordAfterDot = false;
      prev = ch;
    } else {
      inWord = false;
    }
  }
  return out;
}

function isRegexStart(prev) {
  return prev === "" || "([{=,:;!&|?+-*%^~<>".includes(prev);
}
