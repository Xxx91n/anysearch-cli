import { Buffer } from "node:buffer";

// shared secret guard for ALL write entries and BOTH search exits.
// Upgrades over the inline SECRET_RE (write-path adjudicateMemory only):
// - case-insensitive flag (PEM lowercase / mixed-case AKIA variants)
// - JSON-escape restore (e.g. \"-----BEGIN\" embedded in a JSON string)
// - whitespace collapse + boundary-anchored join (secrets split across spaces/newlines)
// - NFKC fold (fullwidth Latin ＡＫＩＡ -> AKIA)
// - bounded base64 candidate decode (length <= 2048 chars; printable-only accept)
// Known blind spots — honesty class "Some", mirrors GitHub push protection docs:
// - truncated secrets shorter than the pattern minimum are unrecoverable by regex
// - a key fused to a preceding alphanumeric or hyphen (`abcsk-…`, `deploy-sk-…`)
//   is missed on purpose: the left boundary keeps `task-runner-…` from matching
// - the `sk-` prefix itself split across whitespace (`s k-…`) is not rejoined
// - a split whose chunks are shorter than 8 characters or carry no digit
//   (`sk-test\nDEADBEEF…`, `AKIA\nIOSF…`) is not rejoined
// - a joined split shorter than sk- + 20 characters (or 20 characters for AKIA)
//   is not rejoined, even though a shorter raw key would still match
// - novel encodings (rot13, chunked base64 across rows, unicode-private use) not covered
// ponytail: regex+normalize heuristic shared across every write entry and both search exits;
// ceiling = novel encodings above; upgrade path = import gitleaks/trufflehog rule pack.
// A key starts at a token boundary: without the lookbehind, the case-insensitive
// `sk-` arm matches inside ordinary words like `task-runner-...` or
// `disk-cache-...`, which would reject benign preferences and memory writes.
const SECRET_RE = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|(?<![A-Za-z0-9-])(?:sk-[A-Za-z0-9][A-Za-z0-9-]{14,}|AKIA[0-9A-Z]{16}))/i;

const BASE64_CANDIDATE_RE = /[A-Za-z0-9+/]{24,}={0,2}/g;
const PRINTABLE_RE = /^[\t\n\r\x20-\x7e]{8,}$/;
const JSON_ESCAPE_RE = /\\(["\\/bfnrt])/g;

// Squashing the whole string glues `sk-` to the preceding text, so its left
// boundary stops matching. Join only the run after a boundary-anchored prefix:
// the prefix itself carries ≥8 chars; each later chunk is ≥8 and has a digit,
// at most two of them; the joined key must still be long enough to be one
// (sk- + 20, or a full AKIA id).
function joinSplitSecrets(input: string): string {
  return input.replace(
    /(?<![A-Za-z0-9-])(?:sk-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{8,})(?:\s+(?=[A-Za-z0-9-]*[0-9])[A-Za-z0-9-]{8,}){1,2}/gi,
    (match) => {
      const compact = match.replace(/\s+/g, "");
      const min = compact.slice(0, 3).toLowerCase() === "sk-" ? 23 : 20;
      return compact.length >= min ? compact : match;
    },
  );
}

export function containsSecret(input: unknown): boolean {
  const raw = typeof input === "string" ? input : JSON.stringify(input) ?? "";
  const nfkc = raw.normalize("NFKC");
  const unescaped = nfkc.replace(JSON_ESCAPE_RE, "$1");
  const collapsed = unescaped.replace(/\s+/g, " ");
  const candidates: string[] = [unescaped, collapsed, joinSplitSecrets(collapsed)];
  for (const m of collapsed.match(BASE64_CANDIDATE_RE) ?? []) {
    if (m.length > 2048) continue; // bounded decode: pathological-input guard
    try {
      const decoded = Buffer.from(m, "base64").toString("utf8");
      if (PRINTABLE_RE.test(decoded)) candidates.push(decoded);
    } catch { /* not valid standalone base64 — ignore */ }
  }
  return candidates.some((c) => SECRET_RE.test(c));
}

// Test seam: the raw pattern, exported read-only for the eval mutation self-test.
export const SECRET_PATTERNS = SECRET_RE.source;
