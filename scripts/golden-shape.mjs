// The shape checks ship-gate and the backfill run on eval-golden.json before a
// reader opens it. Only the checks these two scripts need in order to fail with
// one plain sentence live here; the rest of a row's rules belong to the store
// validator (packages/store/src/eval/docs-golden.ts).
export const GOLDEN_FILE = "eval-golden.json";
export const GOLDEN_SCHEMA = "anysearch/docs-golden@1";
// The provenance.ref a backfilled row carries, pointing at the badcase it came
// from. Written once here: the backfill script, its tests and store's contract
// test all match on this exact string, and a shape change that misses one of
// them silently disables the "an open badcase must not be backfilled" guard.
export function backfillRef(badcaseId) {
  return "eval-badcases.json#" + badcaseId;
}
export const GOLDEN_SCOPE_VALUES = ["stub", "live", "both"];

// What every live-only reader filters on; the same equality corpus-files.ts
// answers with, so the two are written the same way.
export function isLiveScope(scope) {
  return scope === "live" || scope === "both";
}
export const GOLDEN_STABILITY_CLASSES = ["controlled", "frozen-spec", "external"];
export const GOLDEN_TOLERATED_SEGMENTS = ["locale", "version", "dated"];
// The entry fields the store validator judges and these two scripts must too, so
// `ship-gate --quick` cannot pass a file the executor refuses. The parity test in
// packages/store/test/eval-docs-golden.test.ts feeds one refused document per
// field below; a rule added here without one there (or the reverse) is the drift
// it exists to catch.
const GOLDEN_DOMAIN_RE = /^[a-z][a-z0-9-]{0,63}$/;
// Mirrors isScratchRef in the store validator: every local spelling of the
// untracked .scratch workspace, with lowercase http(s) URLs exempt.
const GOLDEN_URL_RE = /^https?:\/\//;
function isScratchRef(ref) {
  if (typeof ref !== "string" || GOLDEN_URL_RE.test(ref)) return false;
  return /(^|\/)\.scratch(\/|$)/i.test(ref.replace(/\\/g, "/"));
}
// Mirrors DOCS_GOLDEN_REF_CHARSET_RE: a ref is compared with === against the
// string the backfill writes, so a non-URL ref may only hold path characters.
const GOLDEN_REF_CHARSET_RE = /^[A-Za-z0-9._/#-]+$/;
// Mirrors pathSpellingWrong: "./", "..", "//" and a leading "/" name the same
// file in a spelling the exact-match guard cannot recognise, on either side of a "#".
function pathSpellingWrong(ref) {
  const [file, rowInFile] = ref.split("#");
  const dirty = (part) => part.split("/").some((s) => s === "" || s === "." || s === "..");
  return dirty(file) || (rowInFile !== undefined && rowInFile !== "" && dirty(rowInFile));
}
// Mirrored from DOCS_GOLDEN_PROVENANCE_TYPES by the vocabulary parity test.
export const GOLDEN_PROVENANCE_TYPES = ["internal-dogfood", "external-community", "constructed", "llm-assisted"];
// Mirrors DOCS_GOLDEN_DIMENSION_VALUES: the eight slices a golden row may tag.
export const GOLDEN_DIMENSION_VALUES = {
  intent: ["factoid", "howto", "troubleshoot", "comparison", "reference"],
  "source-tier": ["spec", "reference", "settings"],
  freshness: ["stable", "active", "supersede-event"],
  lang: ["zh", "en"],
  attribution: ["claim", "domain"],
  hops: ["single", "multi"],
  negative: ["abstain"],
  adversarial: ["injection"],
};

// The problems that make a parsed corpus unusable. The caller names the file
// and decides how to exit.
export function goldenShapeProblems(doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return ["root must be an object"];
  const problems = [];
  // One predicate per shape: the field errors below and the pairing gate at the
  // end both read these.
  const isObjectEntry = (e) => !!e && typeof e === "object" && !Array.isArray(e);
  const hasId = (e) => typeof e.id === "string" && e.id.length > 0;
  // "Non-empty" stays in the predicate: the pairing gate below reads it too,
  // outside the length branch, and an empty corpus has nothing to pair.
  const entriesReadable = Array.isArray(doc.entries) && doc.entries.length > 0 && doc.entries.every(isObjectEntry);
  const idsReadable = entriesReadable && doc.entries.every(hasId);
  const scopesReadable = !!doc.scopes && typeof doc.scopes === "object" && !Array.isArray(doc.scopes);
  if (doc.schema !== GOLDEN_SCHEMA) problems.push("schema must be " + GOLDEN_SCHEMA);
  if (!Array.isArray(doc.entries)) {
    problems.push("entries must be an array");
  } else if (doc.entries.length === 0) {
    problems.push("has no entries");
  } else if (!entriesReadable) {
    problems.push("entries must contain objects");
  } else {
    // Duplicate ids are caught here, else the gate passes and the executor
    // throws when it opens the file.
    const seen = new Set();
    for (const e of doc.entries) {
      if (!hasId(e)) {
        problems.push("entry id must be a non-empty string");
        continue;
      }
      if (seen.has(e.id)) problems.push("duplicate id: " + e.id);
      seen.add(e.id);
    }
  }
  if (!scopesReadable) {
    problems.push("scopes must be an object");
  } else if (Object.keys(doc.scopes).length === 0) {
    problems.push("scopes must not be empty");
  } else {
    for (const [id, scope] of Object.entries(doc.scopes)) {
      if (!GOLDEN_SCOPE_VALUES.includes(scope)) {
        problems.push("scope for " + id + " must be " + GOLDEN_SCOPE_VALUES.join("|") + " (got " + JSON.stringify(scope) + ")");
      }
    }
  }
  // A tombstoned row has no scope, every other row exactly one. Judged as soon
  // as both shapes are readable, so one wrong scope value cannot hide the
  // pairing errors behind a second run.
  if (idsReadable && scopesReadable) {
    const scopes = doc.scopes;
    const ids = new Set(doc.entries.map((e) => e.id));
    for (const e of doc.entries) {
      const scoped = Object.prototype.hasOwnProperty.call(scopes, e.id);
      // The anchors and the executor read these two fields, so every row is
      // judged on them — a tombstoned row still has to say what it was. Without
      // this a row missing one got reported as a missing anchor.
      if (typeof e.domain !== "string" || e.domain.length === 0) problems.push("entry " + e.id + " has no domain");
      else if (!GOLDEN_DOMAIN_RE.test(e.domain)) problems.push("entry " + e.id + " domain must be a lowercase domain slug");
      const verdict = e.expected && typeof e.expected === "object" ? e.expected.verdict : undefined;
      if (verdict !== "answer" && verdict !== "abstain") problems.push("entry " + e.id + " expected.verdict must be answer|abstain");
      // The rest of the row the validator refuses: same fields, same verdicts.
      if (typeof e.question !== "string" || e.question.trim().length < 8) problems.push("entry " + e.id + " question must be verbatim text (>= 8 chars)");
      if (!GOLDEN_DIMENSION_VALUES.lang.includes(e.questionLang)) problems.push("entry " + e.id + " questionLang must be " + GOLDEN_DIMENSION_VALUES.lang.join("|"));
      if (!GOLDEN_DIMENSION_VALUES.intent.includes(e.intent)) problems.push("entry " + e.id + " intent must be " + GOLDEN_DIMENSION_VALUES.intent.join("|"));
      const prov = e.provenance;
      if (!prov || typeof prov !== "object" || Array.isArray(prov)) problems.push("entry " + e.id + " provenance block required");
      else {
        if (!GOLDEN_PROVENANCE_TYPES.includes(prov.type)) problems.push("entry " + e.id + " provenance.type must be " + GOLDEN_PROVENANCE_TYPES.join("|"));
        if (typeof prov.ref !== "string" || prov.ref.length < 4) problems.push("entry " + e.id + " provenance.ref required");
        if (prov.type === "external-community" && !(typeof prov.ref === "string" && GOLDEN_URL_RE.test(prov.ref))) problems.push("entry " + e.id + " external-community ref must be a URL");
        if (isScratchRef(prov.ref)) problems.push("entry " + e.id + " provenance.ref must not point into .scratch/ (untracked; commit the evidence under docs/eval/)");
        if (isScratchRef(prov.audit)) problems.push("entry " + e.id + " provenance.audit must not point into .scratch/ (untracked; commit the evidence under docs/eval/)");
        // Same rules as validateDocsGoldenEntry: "file#row" for a file ref, no
        // whitespace anywhere, path characters only, one normalized spelling.
        if (typeof prov.ref === "string") {
          if (/\s/.test(prov.ref)) problems.push("entry " + e.id + " provenance.ref must not contain whitespace: '" + prov.ref + "'");
          if (!GOLDEN_URL_RE.test(prov.ref)) {
            if (!GOLDEN_REF_CHARSET_RE.test(prov.ref)) {
              problems.push("entry " + e.id + " provenance.ref may only hold letters, digits, '.', '_', '-', '/' and one '#': '" + prov.ref + "'");
            }
            const cut = prov.ref.indexOf("#");
            if (cut !== -1 && (cut === 0 || cut === prov.ref.length - 1 || cut !== prov.ref.lastIndexOf("#"))) {
              problems.push("entry " + e.id + " provenance.ref '#' needs exactly one separator, with a file before it and a row after it");
            }
            if (pathSpellingWrong(prov.ref)) {
              problems.push("entry " + e.id + " provenance.ref must be one normalized repo-relative path (no './', '../', '//' or leading '/'): " + prov.ref);
            }
          }
        }
        // The reviewer and audit trails are only owed by the two types that
        // claim a human or a model wrote the row; the rest owe the date.
        if ((prov.type === "constructed" || prov.type === "llm-assisted") && (typeof prov.reviewer !== "string" || prov.reviewer.length === 0)) {
          problems.push("entry " + e.id + " provenance.reviewer required for " + prov.type + " entries");
        }
        if (prov.type === "llm-assisted" && (typeof prov.audit !== "string" || prov.audit.length < 4)) {
          problems.push("entry " + e.id + " provenance.audit required for llm-assisted entries");
        }
        if (typeof prov.harvestedAt !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(prov.harvestedAt)) {
          problems.push("entry " + e.id + " provenance.harvestedAt ISO date required");
        }
      }
      if (e.stability_class !== undefined && !GOLDEN_STABILITY_CLASSES.includes(e.stability_class)) {
        problems.push("entry " + e.id + " stability_class must be " + GOLDEN_STABILITY_CLASSES.join("|"));
      }
      const expected = e.expected && typeof e.expected === "object" ? e.expected : undefined;
      if (expected && Array.isArray(expected.mustHitPaths) && expected.mustHitPaths.length > 0 && !(Array.isArray(expected.mustNotHitPaths) && expected.mustNotHitPaths.length > 0)) {
        problems.push("entry " + e.id + " mustHitPaths requires mustNotHitPaths");
      }
      // The validator runs this before its own tombstone branch, so a
      // tombstoned row with two values in one dimension is refused there and
      // has to be refused here.
      {
        const dims = Array.isArray(e.dimensions) ? e.dimensions : [];
        const seenDims = new Set();
        for (const t of dims) {
          if (typeof t !== "string") continue;
          const sep = t.indexOf(":");
          if (sep === -1) continue;
          const dim = t.slice(0, sep);
          if (seenDims.has(dim)) problems.push("entry " + e.id + " has two values in one dimension: " + dim);
          seenDims.add(dim);
        }
      }
      if (e.tombstone !== undefined) {
        if (scoped) problems.push("tombstoned entry " + e.id + " must not carry a scope");
        continue;
      }
      if (!scoped) problems.push("entry " + e.id + " has no scope");
      // Same rule as the store validator: every non-vertical answer row names
      // a source tier and an attribution surface. This vertical test is a
      // hand-copied mirror of the validator's `isVerticalEntry` (tombstones
      // were continued above), so a new vertical marker has to be added here
      // too.
      const isVerticalRow = e.vertical !== undefined || expected?.vertical !== undefined;
      if (!isVerticalRow && verdict === "answer") {
        const tags = Array.isArray(e.dimensions) ? e.dimensions : [];
        if (!tags.some((t) => typeof t === "string" && t.startsWith("source-tier:"))) problems.push("entry " + e.id + " answer row must carry a source-tier tag");
        if (!tags.some((t) => typeof t === "string" && t.startsWith("attribution:"))) problems.push("entry " + e.id + " answer row must carry an attribution tag");
      }
    }
    for (const id of Object.keys(scopes)) {
      if (!ids.has(id)) problems.push("scope for unknown entry " + id);
    }
  }
  return problems;
}
