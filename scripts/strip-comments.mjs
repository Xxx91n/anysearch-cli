// Strip line and block comments while preserving line breaks and string
// literals.
// This is a heuristic, not a full tokenizer: regex literals are recognised
// after operators, delimiters and common keywords, but not every JS edge.
// The PI boundary scanner stays separate: it also collects import specifiers.
const REGEX_KEYWORDS = new Set([
  "return", "case", "throw", "typeof", "instanceof", "in", "of", "new",
  "delete", "void", "else", "do", "yield", "await",
]);
export function stripComments(src) {
  let out = "";
  let quote = null;
  let regex = false;
  let inClass = false;
  let prev = "";
  let lastWord = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (quote !== null) {
      out += ch;
      if (ch === "\\") { out += next ?? ""; i++; continue; }
      if (ch === quote) { quote = null; prev = ch; lastWord = ""; }
      continue;
    }
    if (regex) {
      out += ch;
      if (ch === "\\") { out += next ?? ""; i++; continue; }
      if (ch === "[") { inClass = true; continue; }
      if (ch === "]") { inClass = false; continue; }
      if (ch === "/" && !inClass) { regex = false; prev = ch; lastWord = ""; }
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
    if (ch === "/" && (isRegexStart(prev) || REGEX_KEYWORDS.has(lastWord))) {
      regex = true;
      inClass = false;
      out += ch;
      lastWord = "";
      continue;
    }
    out += ch;
    if (/[A-Za-z_$]/.test(ch)) {
      lastWord += ch;
      prev = ch;
    } else if (!/\s/.test(ch)) {
      lastWord = "";
      prev = ch;
    }
  }
  return out;
}

function isRegexStart(prev) {
  return prev === "" || "([{=,:;!&|?+-*%^~<>".includes(prev);
}
