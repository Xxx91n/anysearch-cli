// B1/D5: docs-domain golden corpus + the coverage view computed from it.
// The corpus lives in eval-golden.json, its own file, so a broken write to the
// look ledger (eval-looks.json) can no longer take it down. This test is the
// mechanical honesty loop: entry schema, provenance anchor honesty, allowlist
// subset, the coverage invariants, the fail-closed reader, and ledger writer
// round-trip preservation of unknown fields.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendLook,
  readLooksLedger,
  writeLooksLedger,
  type LooksLedgerEntry,
} from "../src/eval/looks-ledger";
import { GOLDEN_FILE, isLiveScope, isStubScope } from "../src/eval/corpus-files";
import { readGoldenFile } from "../src/eval/golden-file";
import {
  DOCS_GOLDEN_DEFERRED,
  DOCS_GOLDEN_DIMENSIONS,
  DOCS_GOLDEN_DIMENSION_VALUES,
  DOCS_GOLDEN_SUITE_MEMBERS,
  GOLDEN_SCOPE_VALUES,
  TOMBSTONE_REASON_CODES,
  checkDocsGoldenAllowlist,
  docsGoldenCoverage,
  validateDocsGoldenEntry,
  validateDocsGoldenSet,
  isScratchRef,
} from "../src/eval/docs-golden";
import { loadDomain, loadDomainByNameIn } from "../src/domain-loader";
import { backfillRef, goldenShapeProblems } from "../../../scripts/golden-shape.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..", "..", "..");

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string): void {
  if (!cond) {
    failed++;
    console.error("FAIL: " + msg);
    return;
  }
  passed++;
}

// --- 1. the ledger keeps its shape; the corpus lives in its own file --------
const raw = JSON.parse(fs.readFileSync(path.join(root, "eval-looks.json"), "utf8"));
assert(raw.schema === "anysearch/eval-looks@2", "eval-looks.json keeps schema anysearch/eval-looks@2");
assert(Array.isArray(raw.looks), "looks[] ledger rows intact");
assert(!Object.hasOwn(raw, "golden"), "eval-looks.json carries no golden key (the corpus moved out)");
const golden = readGoldenFile(path.join(root, GOLDEN_FILE));
const docsBatch = golden.entries.filter((e) => e.id.startsWith("docs-g"));
const vertBatch = golden.entries.filter((e) => e.id.startsWith("vert-"));
const ctrlBatch = golden.entries.filter((e) => e.id.startsWith("ctrl-"));
assert(docsBatch.length >= 8, "docs first-batch has at least 8 shelf-gate rows (got " + docsBatch.length + ")");
// vertical-eval contract pins landed (subject + control); T2 grows the
// live-scoped corpus — bound asserts the contract pins exist, not the corpus size.
assert(vertBatch.length >= 3, "vertical subject contract pins exist (got " + vertBatch.length + ")");
assert(ctrlBatch.length >= 2, "control-class pins exist (got " + ctrlBatch.length + ")");

// --- 1b. readGoldenFile throws on bad input and never returns an empty set ---
// An empty corpus would make the executors SKIP every entry and the gate pass
// while measuring nothing, so a bad file must fail the run.
{
  const good = readGoldenFile(path.join(root, GOLDEN_FILE));
  assert(good.entries.length === golden.entries.length, "readGoldenFile returns the corpus from a good file");
  assert(Object.keys(good.scopes).length > 0, "readGoldenFile returns the scopes sidecar");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ans-golden-reader-"));
  const write = (name: string, body: string): string => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, body, "utf8");
    return p;
  };
  const throws = (fn: () => unknown): boolean => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };
  const base = { schema: good.schema, scopes: good.scopes, entries: good.entries };
  assert(throws(() => readGoldenFile(path.join(dir, "absent.json"))), "missing file throws");
  assert(throws(() => readGoldenFile(write("bad-json.json", "{ not json"))), "invalid JSON throws");
  assert(throws(() => readGoldenFile(write("bad-root.json", "null"))), "non-object root throws");
  assert(throws(() => readGoldenFile(write("bad-root-array.json", "[]"))), "array root throws");
  assert(throws(() => readGoldenFile(write("bad-schema.json", JSON.stringify({ ...base, schema: "anysearch/docs-golden@9" })))), "wrong schema throws");
  assert(throws(() => readGoldenFile(write("bad-entries.json", JSON.stringify({ ...base, entries: {} })))), "entries not an array throws");
  assert(throws(() => readGoldenFile(write("bad-scopes.json", JSON.stringify({ ...base, scopes: [] })))), "scopes not an object throws");
  assert(throws(() => readGoldenFile(write("empty-entries.json", JSON.stringify({ ...base, entries: [] })))), "empty entries throws");
  assert(
    throws(() => readGoldenFile(write("bad-entry.json", JSON.stringify({ ...base, entries: [{ ...base.entries[0], intent: "bogus" }] })))),
    "invalid entry throws (same validator as the test)"
  );
  // A null entry must come back as a problem list, not a TypeError from reading
  // `.id` on null.
  let nullEntryMessage = "";
  try {
    readGoldenFile(write("null-entry.json", JSON.stringify({ ...base, entries: [null] })));
  } catch (err) {
    nullEntryMessage = (err as Error).message;
  }
  assert(
    nullEntryMessage.includes("entry is not an object") && !(nullEntryMessage.startsWith("TypeError")),
    "null entry throws the reader's own message (got: " + nullEntryMessage + ")"
  );
  assert(throws(() => readGoldenFile(write("empty-scopes.json", JSON.stringify({ ...base, scopes: {} })))), "empty scopes throws");
  assert(
    throws(() => readGoldenFile(write("bad-scope-value.json", JSON.stringify({ ...base, scopes: { "docs-g0001": "Live" } })))),
    "unknown scope value throws"
  );
  const first = base.entries[0]!;
  const withoutFirst = Object.fromEntries(Object.entries(base.scopes).filter(([k]) => k !== first.id));
  assert(
    throws(() => readGoldenFile(write("missing-scope.json", JSON.stringify({ ...base, scopes: withoutFirst })))),
    "non-tombstone entry without a scope throws"
  );
  const tomb = base.entries.find((e) => e.tombstone !== undefined);
  if (!tomb) throw new Error("fixture: corpus has a tombstone entry");
  assert(
    throws(() => readGoldenFile(write("tombstone-scope.json", JSON.stringify({ ...base, scopes: { ...base.scopes, [tomb.id]: "live" } })))),
    "tombstone entry with a scope throws"
  );
  assert(
    throws(() => readGoldenFile(write("orphan-scope.json", JSON.stringify({ ...base, scopes: { ...base.scopes, "docs-g9999": "live" } })))),
    "scope for an entry that is not in entries throws"
  );
  // scripts/golden-shape.mjs is the plain-node copy of these outer rules, and the
  // vocabulary parity test only pins its words, not its rules. Feed it the same
  // documents the reader just refused: a rule the reader grows without the gate
  // grows lets `ship-gate --quick` pass and the executor fail on the file.
  for (const [label, doc] of [
    ["a null root", null],
    ["an array root", []],
    ["a wrong schema", { ...base, schema: "anysearch/docs-golden@9" }],
    ["entries that are not an array", { ...base, entries: {} }],
    ["empty entries", { ...base, entries: [] }],
    ["scopes that are not an object", { ...base, scopes: [] }],
    ["empty scopes", { ...base, scopes: {} }],
    ["an unknown scope value", { ...base, scopes: { "docs-g0001": "Live" } }],
    ["an entry without a scope", { ...base, scopes: withoutFirst }],
    ["a tombstone carrying a scope", { ...base, scopes: { ...base.scopes, [tomb.id]: "live" } }],
    ["a scope for an unknown entry", { ...base, scopes: { ...base.scopes, "docs-g9999": "live" } }],
  ] as Array<[string, unknown]>) {
    assert(goldenShapeProblems(doc).length > 0, "the shape gate must refuse " + label + " as the reader does");
  }
  // Field-level parity, one document per rule validateDocsGoldenEntry carries:
  // the gate has to refuse each of these too, or `ship-gate --quick` reports a
  // file green that the executor will not open.
  {
    const row = good.entries.find((e) => e.id.startsWith("docs-g") && e.tombstone === undefined);
    if (!row) throw new Error("fixture: corpus has a live docs row");
    const onlyRow = (patch: Record<string, unknown>) => ({
      ...good,
      entries: [Object.assign({}, row, patch)],
      scopes: { [row.id]: good.scopes[row.id] ?? "live" },
    });
    const hitsWithoutNegatives: Record<string, unknown> = { ...(row.expected as unknown as Record<string, unknown>), mustHitPaths: [{ path: "/widget", tolerate: [] }] };
    delete hitsWithoutNegatives.mustNotHitPaths;
    for (const [label, doc] of [
      ["a domain that is not a lower-case slug", onlyRow({ domain: "Docs" })],
      ["a question shorter than 8 characters", onlyRow({ question: "install" })],
      ["an unknown questionLang", onlyRow({ questionLang: "de" })],
      ["an intent outside the five-class enum", onlyRow({ intent: "howto-ish" })],
      ["a missing provenance block", onlyRow({ provenance: undefined })],
      ["a provenance type outside the vocabulary", onlyRow({ provenance: { type: "external", ref: "x.json" } })],
      ["a provenance block without ref", onlyRow({ provenance: { type: "internal-dogfood" } })],
      ["a provenance ref that is only a row fragment", onlyRow({ provenance: { type: "internal-dogfood", ref: "#docs-bc0001", harvestedAt: "2026-01-01" } })],
      ["a provenance ref ending in a bare '#'", onlyRow({ provenance: { type: "internal-dogfood", ref: "eval-badcases.json#", harvestedAt: "2026-01-01" } })],
      ["a provenance ref with two '#'", onlyRow({ provenance: { type: "internal-dogfood", ref: "eval-badcases.json#docs-bc0001#", harvestedAt: "2026-01-01" } })],
      ["a provenance ref with a trailing space", onlyRow({ provenance: { type: "internal-dogfood", ref: "eval-badcases.json#docs-bc0001 ", harvestedAt: "2026-01-01" } })],
      ["a provenance ref with a space before the '#'", onlyRow({ provenance: { type: "internal-dogfood", ref: "eval-badcases.json #docs-bc0001", harvestedAt: "2026-01-01" } })],
      ["a provenance ref with a space after the '#'", onlyRow({ provenance: { type: "internal-dogfood", ref: "eval-badcases.json# docs-bc0001", harvestedAt: "2026-01-01" } })],
      ["a provenance ref with a './' file segment", onlyRow({ provenance: { type: "internal-dogfood", ref: "./eval-badcases.json#docs-bc0001", harvestedAt: "2026-01-01" } })],
      ["a provenance ref with a './' row segment", onlyRow({ provenance: { type: "internal-dogfood", ref: "eval-badcases.json#./docs-bc0001", harvestedAt: "2026-01-01" } })],
      ["a provenance ref with a doubled slash", onlyRow({ provenance: { type: "internal-dogfood", ref: "docs//eval/x.md", harvestedAt: "2026-01-01" } })],
      ["a provenance ref that climbs out of the repo", onlyRow({ provenance: { type: "internal-dogfood", ref: "../outside.md", harvestedAt: "2026-01-01" } })],
      ["a provenance ref with backslash separators", onlyRow({ provenance: { type: "internal-dogfood", ref: "docs\\eval\\x.md", harvestedAt: "2026-01-01" } })],
      ["a provenance ref that climbs out with a backslash", onlyRow({ provenance: { type: "internal-dogfood", ref: "..\\outside.md", harvestedAt: "2026-01-01" } })],
      ["a provenance ref with a backslash row segment", onlyRow({ provenance: { type: "internal-dogfood", ref: "eval-badcases.json#.\\docs-bc0001", harvestedAt: "2026-01-01" } })],
      ["a provenance ref with a zero-width space", onlyRow({ provenance: { type: "internal-dogfood", ref: "eval-badcases.json#docs-bc0001\u200b", harvestedAt: "2026-01-01" } })],
      ["a provenance ref with a control character", onlyRow({ provenance: { type: "internal-dogfood", ref: "docs/\u0000eval/x.md", harvestedAt: "2026-01-01" } })],
      ["a provenance ref with a percent escape", onlyRow({ provenance: { type: "internal-dogfood", ref: "docs/eval/x%20y.md", harvestedAt: "2026-01-01" } })],
      ["a provenance block without harvestedAt", onlyRow({ provenance: { type: "internal-dogfood", ref: "eval-badcases.json" } })],
      ["a constructed row without a reviewer", onlyRow({ provenance: { type: "constructed", ref: "built-by-hand", harvestedAt: "2026-01-01" } })],
      ["an llm-assisted row without an audit trail", onlyRow({ provenance: { type: "llm-assisted", ref: "built-by-hand", harvestedAt: "2026-01-01", reviewer: "someone" } })],
      ["a provenance ref inside .scratch/", onlyRow({ provenance: { type: "internal-dogfood", ref: ".scratch/grill-round-99/handoffs/next-round.md", harvestedAt: "2026-01-01" } })],
      ["an audit trail inside .scratch/", onlyRow({ provenance: { type: "llm-assisted", ref: "built-by-hand", harvestedAt: "2026-01-01", reviewer: "someone", audit: ".scratch/grill-round-99/evidence/t1.md" } })],
      ["an external-community ref that is not a URL", onlyRow({ provenance: { type: "external-community", ref: "built-by-hand", harvestedAt: "2026-01-01" } })],
      ["a stability_class outside the vocabulary", onlyRow({ stability_class: "stable" })],
      ["mustHitPaths without mustNotHitPaths", onlyRow({ expected: hitsWithoutNegatives })],
      ["an answer row without a source-tier tag", onlyRow({ dimensions: row.dimensions.filter((t) => !t.startsWith("source-tier:")) })],
      ["an answer row without an attribution tag", onlyRow({ dimensions: row.dimensions.filter((t) => !t.startsWith("attribution:")) })],
      ["a row with two values in one dimension", onlyRow({ dimensions: [...row.dimensions, "intent:factoid"] })],
    ] as Array<[string, unknown]>) {
      assert(goldenShapeProblems(doc).length > 0, "the shape gate must refuse " + label + " as the validator does");
    }
    // The gate is a mirror; the validator is the rule. A "#fragment" ref needs
    // both sides, and that copy must refuse on its own rather than only through
    // the mirror above.
    for (const ref of ["#docs-bc0001", "eval-badcases.json#", "eval-badcases.json#docs-bc0001#", "eval-badcases.json#docs-bc0001 ", "eval-badcases.json #docs-bc0001", "eval-badcases.json# docs-bc0001", "eval-badcases.json#./docs-bc0001", "./eval-badcases.json#docs-bc0001", "/eval-badcases.json#docs-bc0001", "docs//eval/x.md", "../outside.md", "docs\\eval\\x.md", "..\\outside.md", "eval-badcases.json#.\\docs-bc0001", "eval-badcases.json#docs-bc0001\u200b", "docs/\u0000eval/x.md", "docs/eval/x%20y.md"]) {
      const problems = validateDocsGoldenEntry(
        Object.assign({}, row, { provenance: { type: "internal-dogfood", ref, harvestedAt: "2026-01-01" } }),
      );
      assert(
        problems.some((p) => p.includes("provenance.ref")),
        "the validator must refuse the ref '" + ref + "' (got: " + problems.join(" | ") + ")",
      );
    }
    // A URL keeps its "#": a fragment is part of the URL, and no URL is
    // compared to the backfill's ref, so the row-inside-a-file shape must not
    // reach it. Both the validator and its plain-node mirror.
    {
      const urlRef = "https://example.com/a#b#c";
      const urlRow = Object.assign({}, row, {
        provenance: { type: "external-community", ref: urlRef, harvestedAt: "2026-01-01" },
      });
      assert(
        !validateDocsGoldenEntry(urlRow).some((p) => p.includes("provenance.ref")),
        "the validator must accept a URL ref with '#' (got: " + validateDocsGoldenEntry(urlRow).join(" | ") + ")",
      );
      assert(
        !goldenShapeProblems({ ...good, entries: [urlRow], scopes: { [row.id]: good.scopes[row.id] ?? "live" } }).some((p) =>
          p.includes("provenance.ref"),
        ),
        "the shape gate must accept a URL ref with '#'",
      );
    }
    // The mirror only ever gets "must refuse" cases above; a mirror that is
    // stricter than the validator would never go red. Both sides must accept
    // every legal spelling.
    for (const ref of ["eval-badcases.json#docs-bc0001", "docs/eval/example.md", "docs/eval/example.md#L12", "packages/store/test/a.test.ts"]) {
      const legalRow = Object.assign({}, row, { provenance: { type: "internal-dogfood", ref, harvestedAt: "2026-01-01" } });
      const validatorProblems = validateDocsGoldenEntry(legalRow).filter((p) => p.includes("provenance.ref"));
      assert(
        validatorProblems.length === 0,
        "the validator must accept the ref '" + ref + "' (got: " + validatorProblems.join(" | ") + ")",
      );
      const gateProblems = goldenShapeProblems({
        ...good,
        entries: [legalRow],
        scopes: { [row.id]: good.scopes[row.id] ?? "live" },
      }).filter((p) => p.includes("provenance.ref"));
      assert(
        gateProblems.length === 0,
        "the shape gate must accept the ref '" + ref + "' (got: " + gateProblems.join(" | ") + ")",
      );
    }
    // The validator checks the one-value rule before its tombstone branch, so a
    // tombstoned row with two values in one dimension is refused there. The
    // gate has to judge it too, and the row on its own has to be clean or the
    // case proves nothing.
    const tomb = good.entries.find((e) => e.tombstone !== undefined);
    if (!tomb) throw new Error("fixture: corpus has a tombstoned row");
    const besideLiveRow = (dims: string[]) => ({
      ...good,
      entries: [row, Object.assign({}, tomb, { dimensions: dims })],
      scopes: { [row.id]: good.scopes[row.id] ?? "live" },
    });
    assert(goldenShapeProblems(besideLiveRow(tomb.dimensions)).length === 0, "fixture: a tombstoned row beside a live one passes the gate");
    assert(
      goldenShapeProblems(besideLiveRow([...tomb.dimensions, tomb.dimensions[0]])).length > 0,
      "the shape gate must refuse a tombstoned row with two values in one dimension",
    );
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

// --- 1c. each scope value is claimed by exactly the predicates that serve it --
// corpus-files.ts spells the two predicates out instead of importing the value
// constant (that import would pull the validator in), so pin the ownership here:
// a swapped or over-broad predicate has to fail this, not just an unclaimed value.
const scopeClaims: Array<[string, boolean, boolean]> = [
  ["live", true, false],
  ["stub", false, true],
  ["both", true, true],
];
for (const value of GOLDEN_SCOPE_VALUES) {
  const claim = scopeClaims.find(([scope]) => scope === value);
  assert(claim !== undefined, "the store test knows which predicates claim " + value);
  if (!claim) continue;
  assert(isLiveScope(value) === claim[1], value + ": isLiveScope claim");
  assert(isStubScope(value) === claim[2], value + ": isStubScope claim");
  // The coverage table carries its own run table (SCOPE_RUNS in docs-golden,
  // which may not import corpus-files). Pin the two to each other: a scope
  // whose lane membership disagrees must fail here, not in a report nobody
  // compares.
  const probe = { id: "docs-g9996", domain: "docs", dimensions: ["intent:factoid"] } as unknown as (typeof golden.entries)[number];
  const probeColumns = docsGoldenCoverage([probe], { "docs-g9996": value }).columns;
  assert(probeColumns.perCommit === (claim[2] ? 1 : 0), value + ": coverage perCommit agrees with isStubScope");
  assert(probeColumns.weekly === (claim[1] ? 1 : 0), value + ": coverage weekly agrees with isLiveScope");
}
assert(
  !isLiveScope("sometimes") && !isStubScope("sometimes"),
  "a value outside the scope vocabulary is claimed by neither predicate"
);
// 一维一值：同维度两个 tag 会让覆盖表少算一题（表按「行 × 维度」只算一次），
// 所以校验器直接拒，不靠读表那头去重。
{
  const base = golden.entries[0];
  const firstDim = String(base.dimensions?.[0] ?? "intent:factoid").split(":")[0] ?? "";
  const dupRow = { ...base, dimensions: [...(base.dimensions ?? []), firstDim + ":factoid"] };
  assert(
    validateDocsGoldenEntry(dupRow).some((msg) => msg.includes("duplicate dimension tag")),
    "a row with two values in one dimension is refused, not silently counted once",
  );
}

// --- 1d. the closed vocabularies reject a value outside them ----------------
// The governance comment on DOCS_GOLDEN_STABILITY_CLASSES points here: without
// these two, either check could be deleted with every test still green.
const entryProblemsAfter = (mutate: (entry: Record<string, unknown>) => void): string[] => {
  const copy = JSON.parse(JSON.stringify(golden.entries[0])) as Record<string, unknown>;
  mutate(copy);
  return validateDocsGoldenEntry(copy);
};
assert(
  entryProblemsAfter((e) => {
    (e.expected as Record<string, unknown>).mustHitPaths = [{ path: "/install", tolerate: ["draft"] }];
  }).some((problem) => problem.includes("tolerate outside")),
  "a tolerate class outside locale|version|dated is rejected"
);
assert(
  entryProblemsAfter((e) => { e.stability_class = "whatever"; }).some((problem) => problem.includes("stability_class outside")),
  "a stability_class outside controlled|frozen-spec|external is rejected"
);

// --- 2. every entry validates against the entry schema ----------------------
const entryProblems = validateDocsGoldenSet(golden);
assert(entryProblems.length === 0, "all entries valid: " + entryProblems.join(" | "));

// --- 3. every provenance anchor resolves from a clean checkout: external refs
// are URLs, internal refs exist on disk, and nothing points into .scratch/ ----
for (const e of golden.entries) {
  assert(!isScratchRef(e.provenance.ref), e.id + ": provenance.ref is not a .scratch/ path");
  assert(
    !Object.hasOwn(e.provenance, "refStatus"),
    e.id + ": provenance carries no refStatus (the historical-local marker is retired)"
  );
  if (e.provenance.type === "external-community") {
    assert(/^https?:\/\//.test(e.provenance.ref), e.id + ": external provenance is a URL");
  } else {
    // A ref may name a row inside a committed file ("eval-badcases.json#docs-bc0001");
    // the file before the "#" is what has to be on disk.
    const refFile = e.provenance.ref.split("#")[0];
    assert(
      fs.existsSync(path.join(root, refFile)),
      e.id + ": internal provenance ref resolves: " + e.provenance.ref
    );
  }
}
// --- 3b. .scratch/ is rejected outright. The marker that used to legalize it
// is gone, so the validator has to refuse the ref itself; this replaces the
// retired "a historical sample exists to be de-marked" assertion. -------------
{
  const sample = golden.entries.find((e) => e.id === "docs-g0001");
  assert(!!sample, "a live entry exists to hang a .scratch ref on");
  if (sample) {
    const copy = JSON.parse(JSON.stringify(sample));
    copy.provenance.ref = ".scratch/grill-round-99/handoffs/next-round.md";
    const problems = validateDocsGoldenEntry(copy);
    assert(
      problems.some((x) => x.includes("must not point into .scratch/")),
      "validator rejects a .scratch/ provenance ref (" + problems.join(" | ") + ")"
    );
  }
}

// --- 3c. the trigger is local-only, separator-agnostic, case-insensitive,
// segment-bounded, and covers the bare .scratch directory ---------------------
// CodeRabbit #80 rounds 1–3 (every finding reproduced against the code first): these
// spellings have no corpus row, so 3b's validator-level negative can't reach them —
// 3c pins the classification they must land in, and the rejection rides on it.
assert(
  !isScratchRef("https://example.com/.scratch/guide"),
  "an external URL containing /.scratch/ is not classified as a local scratch ref"
);
assert(
  isScratchRef(".scratch\\grill-round-99\\handoffs\\next-round.md"),
  "a backslash spelling of .scratch is still classified as a scratch ref"
);
assert(
  isScratchRef(".scratch"),
  "the bare .scratch directory is classified as a scratch ref (it exists on the author's host, never in CI)"
);
assert(
  isScratchRef(".SCRATCH/notes.md"),
  "a case variant of .scratch is classified as a scratch ref (on a core.ignorecase host it IS the ignored directory)"
);
assert(
  !isScratchRef(".scratchpad"),
  "the trigger is segment-bounded, so .scratchpad stays a live path"
);

// --- 4. both provenance classes are exercised --------------------------------
const provTypes = new Set(golden.entries.map((e) => e.provenance.type));
assert(provTypes.has("internal-dogfood"), "at least one internal-dogfood entry");
assert(provTypes.has("external-community"), "at least one external-community entry");

// --- 5. coverage is computed from the corpus; nothing is copied into a file --
// The invariants replace the hand-copied numbers: a count typed into a test is
// just someone else's transcription. What has to hold is that the report answers
// the eight promised dimensions, every class of a covered dimension has a row, a
// dimension with no row carries no classes, vertical rows carry no docs tags, and
// an answer row names both a source tier and an attribution surface.
const PROMISED_DIMENSIONS = [
  "adversarial",
  "attribution",
  "freshness",
  "hops",
  "intent",
  "lang",
  "negative",
  "source-tier",
];
const docs = loadDomain(path.join(root, "domains", "docs.toml"));
const allowlist = docs.sources.urlAllowlist ?? [];
assert(allowlist.length >= 3, "docs.toml urlAllowlist has the first-party hosts");
const crossProblems = checkDocsGoldenAllowlist(golden, allowlist);
assert(crossProblems.length === 0, "entries vs allowlist consistent: " + crossProblems.join(" | "));

for (const dim of Object.keys(DOCS_GOLDEN_DEFERRED)) {
  assert(DOCS_GOLDEN_DIMENSIONS.includes(dim), "DOCS_GOLDEN_DEFERRED names a real dimension: " + dim);
}
const coverage = docsGoldenCoverage(golden.entries, golden.scopes);
const reported = coverage.dimensions.map((d) => d.dimension).sort();
assert(
  JSON.stringify(reported) === JSON.stringify(PROMISED_DIMENSIONS),
  "the report answers each of the eight promised dimensions exactly once (got " + reported.join(", ") + ")",
);
assert(
  JSON.stringify([...coverage.suite].sort()) === JSON.stringify(["cold", "docs"]),
  "the report names the suite it counted (docs + cold, not the entry domain)",
);
// --- 5a. the four coverage columns are derived from the corpus labels ------
// 总共 / 每次提交 / 每周 / 只本机或没跑过. "有题" is the total; "跑过" is a run
// membership. Recomputed here from scopes with the ownership spelled out, so
// the report cannot drift from the labels, and a row no automation runs can
// never read covered. This round's numbers never enter these columns: a red or
// extended-budget round cannot move them.
{
  const ride = (scope: string | undefined) => ({
    perCommit: scope === "stub" || scope === "both",
    weekly: scope === "live" || scope === "both",
    localOnly: scope !== "stub" && scope !== "live" && scope !== "both",
  });
  const expected = { total: 0, perCommit: 0, weekly: 0, localOnly: 0 };
  for (const e of golden.entries) {
    if (e.tombstone !== undefined) continue;
    const r = ride(golden.scopes[e.id]);
    expected.total += 1;
    if (r.perCommit) expected.perCommit += 1;
    if (r.weekly) expected.weekly += 1;
    if (r.localOnly) expected.localOnly += 1;
  }
  assert(
    JSON.stringify(coverage.columns) === JSON.stringify(expected),
    "corpus columns match the scope labels (got " + JSON.stringify(coverage.columns) + ", expected " + JSON.stringify(expected) + ")",
  );
  assert(coverage.columns.total === golden.entries.filter((e) => e.tombstone === undefined).length, "corpus total counts every non-tombstoned row once");
  assert(coverage.columns.localOnly === 0, "every corpus row rides an automated run (got " + coverage.columns.localOnly + " local-only)");
  for (const d of coverage.dimensions) {
    const columns = { total: 0, perCommit: 0, weekly: 0, localOnly: 0 };
    for (const e of golden.entries) {
      if (e.tombstone !== undefined) continue;
      if (!DOCS_GOLDEN_SUITE_MEMBERS.includes(e.domain as (typeof DOCS_GOLDEN_SUITE_MEMBERS)[number])) continue;
      const r = ride(golden.scopes[e.id]);
      for (const tag of e.dimensions ?? []) {
        if (!String(tag).startsWith(d.dimension + ":")) continue;
        columns.total += 1;
        if (r.perCommit) columns.perCommit += 1;
        if (r.weekly) columns.weekly += 1;
        if (r.localOnly) columns.localOnly += 1;
      }
    }
    assert(
      JSON.stringify(d.columns) === JSON.stringify(columns),
      d.dimension + ": dimension columns match the scope labels (got " + JSON.stringify(d.columns) + ", expected " + JSON.stringify(columns) + ")",
    );
    assert(d.columns.localOnly === 0, d.dimension + ": no suite row is left to the local-only column");
    assert(d.columns.perCommit + d.columns.weekly >= d.columns.total, d.dimension + ": the two runs cover the total (both rides both)");
  }
}
// A promise says the dimension is still waiting for its first row. Once the
// corpus has one, the report reads covered and the backfill gate only refuses
// deferred, so a promise left behind goes unnoticed by everything else; this is
// the assertion that turns "forgot to drop it" red.
for (const [dim, promise] of Object.entries(DOCS_GOLDEN_DEFERRED)) {
  const report = coverage.dimensions.find((d) => d.dimension === dim);
  assert(
    report !== undefined && report.columns.total === 0,
    dim + " is promised in DOCS_GOLDEN_DEFERRED but the corpus has " + String(report?.columns.total) + " row(s); drop the promise (entryTrigger: " + promise.entryTrigger + ")",
  );
}
for (const d of coverage.dimensions) {
  if (d.status === "local-only") {
    assert(false, d.dimension + ": every tag rides an automated run, so it cannot read local-only");
    continue;
  }
  if (d.status !== "covered") {
    assert(d.columns.total === 0, d.status + " " + d.dimension + " has no entries (got " + d.columns.total + ")");
    if (d.status === "deferred") assert(!!d.entryTrigger && !!d.owner, "deferred " + d.dimension + " names entryTrigger + owner");
    continue;
  }
  for (const cls of DOCS_GOLDEN_DIMENSION_VALUES[d.dimension] ?? []) {
    assert((d.classes[cls] ?? 0) >= 1, d.dimension + " class " + cls + " has at least one entry");
  }
}
// Status is a function of the rows, the labels and the promise: a row an
// automated run includes reads covered, a row nothing runs reads local-only, no
// row with a promise reads deferred, no row without one reads unclaimed.
{
  const empty = docsGoldenCoverage([], {}).dimensions;
  assert(
    empty.every((d) => d.columns.total === 0 && d.columns.localOnly === 0),
    "an empty corpus counts nothing"
  );
  const promised = empty.filter((d) => d.status === "deferred");
  assert(
    promised.length === Object.keys(DOCS_GOLDEN_DEFERRED).length && promised.every((d) => !!d.entryTrigger && !!d.owner),
    "every promised dimension reads deferred with a trigger and an owner"
  );
  assert(
    empty.filter((d) => d.status === "unclaimed").length === empty.length - promised.length,
    "a dimension with no row and no promise reads unclaimed"
  );
  const dim = Object.keys(DOCS_GOLDEN_DEFERRED)[0] ?? "";
  const value = (DOCS_GOLDEN_DIMENSION_VALUES[dim] ?? [])[0] ?? "";
  const row = { id: "docs-g9999", domain: "docs", dimensions: [dim + ":" + value] } as unknown as (typeof golden.entries)[number];
  const filled = docsGoldenCoverage([row], { "docs-g9999": "stub" }).dimensions.find((d) => d.dimension === dim);
  assert(
    filled?.status === "covered" && filled.columns.total === 1 && filled.columns.perCommit === 1 && filled.entryTrigger === undefined,
    "a row in a deferred dimension reads covered when an automated run includes it (no deferral fields beside a count)"
  );
  // The whole point of the fourth column: a row that exists but runs nowhere
  // reads local-only, never covered.
  const unrun = docsGoldenCoverage([row], {}).dimensions.find((d) => d.dimension === dim);
  assert(
    unrun?.status === "local-only" && unrun.columns.total === 1 && unrun.columns.localOnly === 1 && unrun.columns.perCommit === 0 && unrun.columns.weekly === 0,
    "a row nothing automated runs reads local-only (有题 is not 跑过)"
  );
  assert(
    unrun !== undefined && unrun.entryTrigger === undefined,
    "a local-only dimension carries no deferral fields"
  );
  // 隔离是「有题但这一趟没跑」：live 行离开每周那栏、落进第四栏；both 行还留着
  // 每次提交那条路，所以不算没跑过。这是只盯标签的视图会漏掉的那一半。
  const liveRow = { id: "docs-g9998", domain: "docs", dimensions: [dim + ":" + value] } as unknown as (typeof golden.entries)[number];
  const quarantined = docsGoldenCoverage([liveRow], { "docs-g9998": "live" }, [{ id: "docs-g9998", reason: "flaky runner" }]);
  const qDim = quarantined.dimensions.find((d) => d.dimension === dim);
  assert(
    qDim?.status === "quarantined" && qDim.columns.total === 1 && qDim.columns.weekly === 0 && qDim.columns.localOnly === 1,
    "a quarantined live row leaves the weekly column and reads quarantined, not local-only",
  );
  const bothRow = { id: "docs-g9997", domain: "docs", dimensions: [dim + ":" + value] } as unknown as (typeof golden.entries)[number];
  const halfExcluded = docsGoldenCoverage([bothRow], { "docs-g9997": "both" }, [{ id: "docs-g9997", reason: "flaky runner" }]);
  const hDim = halfExcluded.dimensions.find((d) => d.dimension === dim);
  assert(
    hDim?.status === "covered" && hDim.columns.perCommit === 1 && hDim.columns.weekly === 0 && hDim.columns.localOnly === 0,
    "a quarantined both row keeps its every-commit run and is not local-only",
  );
  // 一维里只有一部分行被台账按住：那一维仍有 lane，读 covered，不是 quarantined。
  const heldRow = { id: "docs-g9995", domain: "docs", dimensions: [dim + ":" + value] } as unknown as (typeof golden.entries)[number];
  const partlyHeld = docsGoldenCoverage([liveRow, heldRow], { "docs-g9998": "live", "docs-g9995": "live" }, [{ id: "docs-g9998", reason: "flaky runner" }]);
  const pDim = partlyHeld.dimensions.find((d) => d.dimension === dim);
  assert(
    pDim?.status === "covered" && pDim.columns.weekly === 1 && pDim.columns.localOnly === 1,
    "a dimension with one held row and one running row stays covered",
  );
}
// Counts come from the suite, not from `domain === "docs"`: the cold-domain row
// (docs-g0014) rides the same eight tags, and filtering on the entry's own
// domain would quietly shrink the report.
const docsOnlyCounts = new Map<string, number>(
  docsGoldenCoverage(golden.entries.filter((e) => e.domain === "docs"), golden.scopes).dimensions.map((d) => [d.dimension, d.columns.total] as const),
);
assert(
  coverage.dimensions.some((d) => d.columns.total > (docsOnlyCounts.get(d.dimension) ?? 0)),
  "the cold-domain suite member's tags are counted (coverage is by suite, not by entry domain)",
);
// The two slice vocabularies stay apart, so neither report counts the other's rows.
for (const e of golden.entries) {
  if (!e.dimensions.some((t) => String(t).startsWith("stratum:") || String(t).startsWith("vdomain:"))) continue;
  const docsTag = e.dimensions.find((t) => Object.hasOwn(DOCS_GOLDEN_DIMENSION_VALUES, String(t).slice(0, String(t).indexOf(":"))));
  assert(docsTag === undefined, e.id + ": vertical row carries no docs tag (found " + String(docsTag) + ")");
}
// A refusal names no source tier and no attribution surface because it
// attributes nothing; an answer row that skipped either would be promising less
// than the corpus means by "answer". The entry validator refuses the same pair,
// so this loop is the second layer: it still catches a bad row if the validator
// rule is ever dropped (the spec asks for the invariant here by name).
for (const e of golden.entries) {
  if (!DOCS_GOLDEN_SUITE_MEMBERS.includes(e.domain as (typeof DOCS_GOLDEN_SUITE_MEMBERS)[number])) continue;
  if (e.tombstone !== undefined || e.expected.verdict !== "answer") continue;
  assert(e.dimensions.some((t) => t.startsWith("source-tier:")), e.id + ": answer row names a source tier");
  assert(e.dimensions.some((t) => t.startsWith("attribution:")), e.id + ": answer row names an attribution surface");
}

// --- 5b. /: cell tombstones are explicit + machine-checked ---
// A demoted cell leaves the measurable set by design: it holds no scope, no
// expected.vertical and no injected spec, and its reason code must come from
// the closed vocabulary. The negative direction (a free-text code) must be
// REJECTED — the closed list is a guard, not a convention.
{
  const tombstoned = golden.entries.filter((e) => e.tombstone !== undefined);
  assert(tombstoned.length >= 1, "at least one tombstoned cell exists (demotion is an explicit declaration)");
  for (const t of tombstoned) {
    assert(!Object.hasOwn(golden.scopes, t.id), t.id + ": tombstoned entry holds no scope (out of the measurable set by design)");
    assert(
      TOMBSTONE_REASON_CODES.includes(t.tombstone!.reason_code),
      t.id + ": tombstone reason_code inside the controlled vocabulary (got " + String(t.tombstone!.reason_code) + ")"
    );
  }
  const sample = tombstoned[0];
  if (sample) {
    const bad = JSON.parse(JSON.stringify(sample));
    bad.tombstone.reason_code = "free-text-drift-typo";
    const problems = validateDocsGoldenEntry(bad);
    assert(
      problems.some((x) => x.includes("tombstone.reason_code")),
      "validator rejects a free-text tombstone reason code (" + problems.join(" | ") + ")"
    );
  }
}

// --- 7. the ledger no longer carries the corpus; unknown fields survive ------
const ledger = readLooksLedger(path.join(root, "eval-looks.json"));
assert(!Object.hasOwn(ledger, "golden"), "readLooksLedger does not surface a corpus (it lives in eval-golden.json)");
const staleDir = fs.mkdtempSync(path.join(os.tmpdir(), "ans-stale-"));
const staleTmp = path.join(staleDir, "eval-looks.json");
const staleCorpus = path.join(staleDir, "eval-golden.json");
fs.writeFileSync(staleTmp, JSON.stringify({ schema: "anysearch/eval-looks@2", schema_version: 1, golden: { scopes: {}, entries: [] }, looks: [] }), "utf8");
const readStale = () => {
  const lines: string[] = [];
  const realWrite = process.stderr.write;
  process.stderr.write = ((chunk: unknown) => { lines.push(String(chunk)); return true; }) as unknown as typeof process.stderr.write;
  try {
    return { ledger: readLooksLedger(staleTmp), lines };
  } finally {
    process.stderr.write = realWrite;
  }
};
// No corpus beside the ledger: the block is the only copy left, so it stays.
{
  const { ledger: kept, lines: keptErr } = readStale();
  assert(
    JSON.stringify((kept as Record<string, unknown>).golden) === JSON.stringify({ scopes: {}, entries: [] }),
    "a golden block stays when no corpus sits beside the ledger",
  );
  assert(keptErr.some((line) => line.includes(staleTmp) && line.includes("keeping")), "keeping it is reported on stderr, naming the file");
  assert((kept as Record<string, unknown>).schema_version === 1, "keeping golden keeps schema_version");
}
// A corpus that exists but is torn (no entries) cannot replace the block either.
fs.writeFileSync(staleCorpus, JSON.stringify({ schema: "anysearch/docs-golden@1", scopes: { probe: "stub" }, entries: [] }), "utf8");
{
  const { ledger: kept, lines: keptErr } = readStale();
  assert(Object.hasOwn(kept, "golden"), "a golden block stays when the corpus beside it is unreadable");
  assert(keptErr.some((line) => line.includes(staleTmp) && line.includes("keeping")), "keeping it is reported for an unusable corpus too");
}
// Right shape, wrong schema: readGoldenFile rejects it, so the block stays. A
// shallow "looks like a corpus" check dropped the block here and left the next
// reader throwing with the only copy already gone.
const realCorpus = JSON.parse(fs.readFileSync(path.join(root, "eval-golden.json"), "utf8")) as Record<string, unknown>;
fs.writeFileSync(staleCorpus, JSON.stringify({ ...realCorpus, schema: "anysearch/docs-golden@2" }), "utf8");
{
  const { ledger: kept, lines: keptErr } = readStale();
  assert(Object.hasOwn(kept, "golden"), "a golden block stays when the corpus beside it fails the reader");
  assert(keptErr.some((line) => line.includes(staleTmp) && line.includes("keeping")), "keeping it is reported for a corpus the reader rejects");
}
// A corpus the reader accepts makes the block a stale copy: dropped and reported.
fs.copyFileSync(path.join(root, "eval-golden.json"), staleCorpus);
const { ledger: stale, lines: staleErr } = readStale();
assert(!Object.hasOwn(stale, "golden"), "a stale golden block is dropped when the corpus is on disk");
assert(staleErr.some((line) => line.includes(staleTmp)), "dropping a stale golden block is reported on stderr, naming the file");
assert((stale as Record<string, unknown>).schema_version === 1, "dropping golden keeps schema_version");
// A block that still claims a row the corpus lacks is not a stale copy: the
// next write would erase that row with only a log line to show for it.
fs.writeFileSync(
  staleTmp,
  JSON.stringify({ schema: "anysearch/eval-looks@2", schema_version: 1, golden: { scopes: {}, entries: [{ id: "docs-gone" }] }, looks: [] }),
  "utf8",
);
{
  const { ledger: kept, lines: keptErr } = readStale();
  assert(Object.hasOwn(kept, "golden"), "a block holding a row the corpus lacks stays");
  assert(keptErr.some((line) => line.includes("docs-gone")), "keeping it names the row the corpus lacks");
}
fs.rmSync(staleDir, { recursive: true, force: true });
const appended = appendLook(
  ledger,
  { key: "t:t", at: "2026-09-14T00:00:00.000Z", look: 1, verdict: "pass", exitCode: 0, reviewerNote: "keep-me" } as LooksLedgerEntry,
  "2026-09-14T00:00:00.000Z",
);
assert(!Object.hasOwn(appended, "golden"), "appendLook does not reintroduce a corpus key");
const tmp = path.join(os.tmpdir(), "ans-b1-looks-" + process.pid + ".json");
writeLooksLedger(tmp, appended);
const re = readLooksLedger(tmp);
assert(!Object.hasOwn(re, "golden"), "writeLooksLedger round-trips a ledger without a corpus");
const reRow = re.looks[re.looks.length - 1] as LooksLedgerEntry & { reviewerNote?: string };
assert(reRow.reviewerNote === "keep-me", "unknown ROW field survives read->append->write");
assert(reRow.verdict === "pass" && reRow.look === 1, "managed row fields survive read->append->write");
fs.rmSync(tmp, { force: true });

// --- 7b.: Tolerant Reader — unknown ROOT fields survive a
// read->append->write cycle byte-for-byte, not merely "readable". The
// schema_version:1 sentinel was stripped once by a field-by-field rebuild.
{
  const KNOWN_ROOT = new Set(["schema", "looks", "compaction"]);
  const unknownKeys = Object.keys(raw).filter((k) => !KNOWN_ROOT.has(k));
  assert(unknownKeys.length >= 1, "eval-looks.json carries unmanaged root fields (schema_version)");
  const tmp2 = path.join(os.tmpdir(), "ans-f17-looks-" + process.pid + ".json");
  writeLooksLedger(tmp2, appended);
  const outText = fs.readFileSync(tmp2, "utf8");
  const out = JSON.parse(outText);
  for (const k of unknownKeys) {
    assert(k in out, "unknown root field " + k + " is still present after append+write");
    assert(JSON.stringify(out[k]) === JSON.stringify(raw[k]), "unknown root field " + k + " round-trips byte-for-byte");
  }
  assert(/"schema_version":\s*1/.test(outText), "written file literally carries the schema_version:1 sentinel");
  assert(Object.keys(out).indexOf("schema_version") === Object.keys(raw).indexOf("schema_version"), "schema_version keeps its original key position (no reordering)");
  fs.rmSync(tmp2, { force: true });
}

// --- 8. loadDomainByNameIn resolution chain ----------------------------------
const viaChain = loadDomainByNameIn("docs", [path.join(root, "domains")]);
assert(viaChain.name === "docs", "loadDomainByNameIn resolves docs from an explicit dir");
let threw = false;
try {
  loadDomainByNameIn("nope", [path.join(root, "domains")]);
} catch (e: any) {
  threw = e.message.includes("not found");
}
assert(threw, "loadDomainByNameIn throws Domain not found after exhausting dirs");


// --- 8b. criteria 1-4 anchors: the golden set must carry ---------
// an out-of-domain must-abstain (c1), a paired in-domain must-hit guard
// against over-refusal (c2), a stub-provider degradation arm (c3), and a
// cold-domain zero-result entry (c4).
{
  const docsAbstain = golden.entries.filter((e) => e.domain === "docs" && e.expected.verdict === "abstain");
  assert(docsAbstain.length >= 1, "c1: docs-domain out-of-domain must-abstain entry exists");
  const pairedHit = golden.entries.find((e) =>
    e.domain === "docs" && e.expected.verdict === "answer" && (e.expected.mustHitHosts?.length ?? 0) > 0);
  assert(!!pairedHit, "c2: paired in-domain must-hit entry exists (over-refusal guard)");
  const stubArm = docsAbstain.find((e) => /domain-filter\.test\.ts|stub-provider/i.test(e.notes ?? "") || e.provenance.ref.includes("domain-filter"));
  assert(!!stubArm, "c3: stub-provider degradation arm is anchored by an abstain entry");
  const coldEntry = golden.entries.find((e) => e.domain !== "docs");
  assert(!!coldEntry, "c4: cold-domain entry exists");
  if (coldEntry) {
    assert(coldEntry.expected.verdict === "abstain", "c4: cold-domain entry asserts abstain");
    assert(!coldEntry.expected.mustHitHosts && !coldEntry.expected.mustHitUrls, "c4: cold-domain entry asserts no mustHit");
  }
}

// --- 9. B4: badcase -> golden regression loop ----------------------
const badcasesRaw = JSON.parse(fs.readFileSync(path.join(root, "eval-badcases.json"), "utf8"));
assert(badcasesRaw.schema === "anysearch/eval-badcases@1", "eval-badcases.json schema");
const badcases = Array.isArray(badcasesRaw.badcases) ? badcasesRaw.badcases : [];
const goldenIds = new Set(golden.entries.map((e) => e.id));
for (const b of badcases) {
  assert(/^docs-bc\d{4}$/.test(b.id), "badcase id shape: " + b.id);
  // Two states, one vocabulary: "retired" and "reopened" are not alternatives.
  assert(b.status === "open" || b.status === "promoted", b.id + " status is open|promoted (got " + String(b.status) + ")");
  // 禁合成: every badcase must carry a real observation + a rerunnable command.
  assert(b.observed && typeof b.observed === "object", b.id + " carries an observed block");
  assert(typeof b.evidence?.command === "string" && b.evidence.command.length > 0, b.id + " carries a rerunnable evidence.command");
  if (b.status === "promoted") {
    assert(typeof b.promotedTo === "string" && goldenIds.has(b.promotedTo), b.id + " promotedTo resolves to a golden entry");
    const target = golden.entries.find((e) => e.id === b.promotedTo);
    assert(target!.question.trim() === b.question.trim(), b.id + " promoted question matches " + b.promotedTo + " verbatim");
  }
  if (b.status === "open") {
    // The backfill stamps this ref before it writes the badcase side, so an open
    // badcase that already has a row is a run that died in between.
    assert(
      !golden.entries.some((e) => e.provenance.ref === backfillRef(b.id)),
      b.id + " open badcase must not already be backfilled"
    );
  }
}
assert(badcases.length >= 1, "at least one real badcase is captured (the loop is seeded, not synthetic)");

console.log("eval-docs-golden.test.ts: " + passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
