// Strip line and block comments while preserving line breaks and string
// literals.
// shortcut: this is not a full tokenizer. A regex literal is recognised only
// when '/' follows an operator, a delimiter, or the start of the file; a
// regex after a keyword (return /x/) is read as division. Replace this with a
// real tokenizer before using it as a security boundary.
// The PI boundary scanner stays separate: it also collects import specifiers.
export function stripComments(src) {
  let out = "";
  let quote = null;
  let regex = false;
  let inClass = false;
  let prev = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (quote !== null) {
      out += ch;
      if (ch === "\\") { out += next ?? ""; i++; continue; }
      if (ch === quote) { quote = null; prev = ch; }
      continue;
    }
    if (regex) {
      out += ch;
      if (ch === "\\") { out += next ?? ""; i++; continue; }
      if (ch === "[") { inClass = true; continue; }
      if (ch === "]") { inClass = false; continue; }
      if (ch === "/" && !inClass) { regex = false; prev = ch; }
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
    if (ch === "/" && isRegexStart(prev)) { regex = true; inClass = false; out += ch; continue; }
    out += ch;
    if (!/\s/.test(ch)) prev = ch;
  }
  return out;
}

function isRegexStart(prev) {
  return prev === "" || "([{=,:;!&|?+-*%^~<>".includes(prev);
}
