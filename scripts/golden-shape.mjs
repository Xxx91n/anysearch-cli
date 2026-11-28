// The checks ship-gate and the badcase backfill run on eval-golden.json before
// any reader opens it: the document's shape, its ids and scopes, and the
// domain/verdict fields the anchors need. Field-level rules (intent, dimensions,
// question text) belong to the store validator
// (packages/store/src/eval/docs-golden.ts) — the same one readGoldenFile calls
// and the backfill imports before it writes a row, so a change there reaches
// every runner, not only the store tests.
export const GOLDEN_FILE = "eval-golden.json";
export const GOLDEN_SCHEMA = "anysearch/docs-golden@1";
export const GOLDEN_COVERAGE_SCHEMA = "anysearch/eval-looks-coverage@1";
export const GOLDEN_SCOPE_VALUES = ["stub", "live", "both"];

// What every live-only reader filters on; the same equality corpus-files.ts
// answers with, so the two are written the same way.
export function isLiveScope(scope) {
  return scope === "live" || scope === "both";
}
export const GOLDEN_STABILITY_CLASSES = ["controlled", "frozen-spec", "external"];
export const GOLDEN_TOLERATED_SEGMENTS = ["locale", "version", "dated"];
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
      const verdict = e.expected && typeof e.expected === "object" ? e.expected.verdict : undefined;
      if (verdict !== "answer" && verdict !== "abstain") problems.push("entry " + e.id + " expected.verdict must be answer|abstain");
      if (e.tombstone !== undefined) {
        if (scoped) problems.push("tombstoned entry " + e.id + " must not carry a scope");
        continue;
      }
      if (!scoped) problems.push("entry " + e.id + " has no scope");
    }
    for (const id of Object.keys(scopes)) {
      if (!ids.has(id)) problems.push("scope for unknown entry " + id);
    }
  }
  return problems;
}
