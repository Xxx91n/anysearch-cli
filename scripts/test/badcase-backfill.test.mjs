// What scripts/badcase-backfill.mjs refuses and what it writes: every case runs
// the script against a throwaway corpus in a temp directory.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GOLDEN_DIMENSION_VALUES, GOLDEN_FILE, GOLDEN_SCHEMA, backfillRef } from "../golden-shape.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = join(REPO, "scripts", "badcase-backfill.mjs");

// Both write paths pass the golden-shape checks first; only --new also runs the
// store validator. --into just adds notes to an existing row and marks the
// badcase promoted, so it never loads the validator. The validator is a .ts file
// node only imports from 22.18 on (23.6 on the 23 line), so the cases that reach
// it carry validatorSkip — the probe below decides. Refusals that stop earlier
// run on every node.
const VALIDATOR = pathToFileURL(join(REPO, "packages", "store", "src", "eval", "docs-golden.ts")).href;
const validatorProbe = spawnSync(
  process.execPath,
  ["-e", "import(" + JSON.stringify(VALIDATOR) + ").then(() => process.exit(0), (e) => { process.stderr.write(String(e?.code ?? e?.message)); process.exit(e?.code === \"ERR_UNKNOWN_FILE_EXTENSION\" ? 3 : 4); })"],
  { encoding: "utf8", timeout: 30_000 },
);
const probeCode = (validatorProbe.stderr ?? "").trim();
// The probe answers by exit code: 3 = this node cannot strip types (skip),
// 4 or anything else = the validator itself is broken (red).
if (validatorProbe.status !== 0 && validatorProbe.status !== 3) {
  throw new Error(
    "the store validator does not import (" +
      (validatorProbe.error ? String(validatorProbe.error) : probeCode || "exit " + validatorProbe.status) +
      ")",
  );
}
const validatorSkip = validatorProbe.status === 3
  ? "node " + process.version + " cannot import the store validator (.ts)"
  : false;
const QUESTION = "How do I install the widget?";
// The fixture host appears in the badcase, its docs.toml allowlist, the anchor
// URLs and the allowlist call below; one constant keeps them in step.
const DOCS_HOST = "docs.example.com";
const DOCS_URL = "https://" + DOCS_HOST + "/install";

function expected() {
  return {
    verdict: "answer",
    mustHitHosts: [DOCS_HOST],
    mustHitPaths: [{ path: "/install", tolerate: ["locale"] }],
    mustNotHitPaths: ["/blog"],
  };
}

function tombstone() {
  return {
    reason_code: "upstream-validator-vs-doc-mismatch",
    demoted_at: "2026-01-01",
    round: 1,
    decided_by: "ADR-0001",
    prior_scope: "live",
  };
}

function badcase() {
  return {
    id: "docs-bc0001",
    status: "open",
    question: QUESTION,
    domain: "docs",
    observed: { verdict: "abstain", results: 3 },
    evidence: { command: "ans search --domain docs 'install widget'", runAt: "2026-11-27" },
    expected: expected(),
    intent: "howto",
    questionLang: "en",
    dimensions: ["intent:howto", "lang:en", "source-tier:reference", "attribution:claim"],
    stability_class: "controlled",
    provenance: { type: "internal-dogfood" },
  };
}

function liveRow(id, question) {
  return {
    id,
    domain: "docs",
    question,
    questionLang: "en",
    intent: "howto",
    expected: expected(),
    dimensions: ["intent:howto", "lang:en", "source-tier:reference", "attribution:claim"],
    provenance: { type: "internal-dogfood", ref: "eval-badcases.json", harvestedAt: "2026-01-01" },
  };
}

function golden(question = "How do I configure the widget?") {
  return {
    schema: GOLDEN_SCHEMA,
    scopes: { "docs-g0001": "live" },
    entries: [liveRow("docs-g0001", question)],
  };
}

function writeJson(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}
function editJson(file, fn) {
  const value = JSON.parse(readFileSync(file, "utf8"));
  fn(value);
  writeJson(file, value);
}

function readJson(dir, file) {
  return JSON.parse(readFileSync(join(dir, file), "utf8"));
}

function tree(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ans-backfill-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "domains"));
  writeFileSync(join(dir, "domains", "docs.toml"), "[sources]\nurlAllowlist = [\"" + DOCS_HOST + "\"]\n", "utf8");
  writeJson(join(dir, "eval-badcases.json"), { badcases: [badcase()] });
  writeJson(join(dir, GOLDEN_FILE), golden(options.goldenQuestion));
  return dir;
}

function run(dir, args, nodeArgs = [], env = {}) {
  const r = spawnSync(process.execPath, [...nodeArgs, SCRIPT, ...args], {
    cwd: REPO,
    // ANS_BACKFILL_VALIDATOR is blanked unless a case sets it: a shell that
    // exported it would otherwise point every case at another validator.
    env: { ...process.env, ANS_BACKFILL_ROOT: dir, ANS_BACKFILL_VALIDATOR: "", ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
  // A timeout, a missing node or a killed child leaves status null; the two
  // assertions below say which, instead of reporting a logic mismatch.
  assert.equal(r.error, undefined, String(r.error));
  assert.equal(r.signal, null, "badcase-backfill killed by " + r.signal);
  return r;
}

const LEDGERS = [GOLDEN_FILE, "eval-badcases.json"];

function ledgerText(dir, file) {
  try {
    return readFileSync(join(dir, file), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

// A refused run leaves every ledger byte-identical (the script writes last, via
// tmp+rename).
function expectLedgersUnchanged(dir, before, why) {
  LEDGERS.forEach((file, i) => {
    assert.equal(ledgerText(dir, file), before[i], file + " changed " + why);
  });
}

function expectFail(t, mutate, pattern, args = ["--id", "docs-bc0001", "--new"], options = {}) {
  const dir = tree(t, options);
  mutate(dir);
  const before = LEDGERS.map((file) => ledgerText(dir, file));
  const r = run(dir, args);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /badcase-backfill: /);
  assert.match(r.stderr, pattern);
  expectLedgersUnchanged(dir, before, "despite exit 2");
}

// Single-field changes go in this table; cases that take other argv, touch
// several files, or delete one write their own test.
const REJECTS = [
  {
    name: "--new rejects a host outside the allowlist",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustHitHosts = ["evil.example"]; },
    pattern: /outside domains\/docs\.toml urlAllowlist/,
  },
  {
    name: "--new rejects mustHitPaths without negative pins",
    file: "eval-badcases.json",
    edit: (b) => { delete b.badcases[0].expected.mustNotHitPaths; },
    pattern: /requires mustNotHitPaths/,
  },
  {
    name: "--new rejects a non-http mustHitUrl",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustHitUrls = ["ftp://" + DOCS_HOST + "/install"]; },
    pattern: /must be http\(s\)/,
  },
  {
    name: "--new rejects a question shorter than 8 characters",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].question = "short"; },
    pattern: /at least 8 characters/,
  },
  {
    name: "--new rejects an answer row without a source tier",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].dimensions = b.badcases[0].dimensions.filter((t) => !t.startsWith("source-tier:")); },
    pattern: /answer entry must carry a source-tier tag/,
    skip: validatorSkip,
  },
  {
    name: "--new rejects an answer row without an attribution surface",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].dimensions = b.badcases[0].dimensions.filter((t) => !t.startsWith("attribution:")); },
    pattern: /answer entry must carry an attribution tag/,
    skip: validatorSkip,
  },
  {
    name: "--new rejects a dimension tag outside the vocabulary",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].dimensions.push("intents:factoid"); },
    pattern: /outside the eight-dimension vocabulary/,
  },
  {
    name: "--new rejects missing intent and lang tags",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].dimensions = ["intent:howto"]; },
    pattern: /dimensions lack 'lang:en'/,
  },
  {
    name: "--new rejects expected.vertical",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.vertical = {}; },
    pattern: /carries expected\.vertical/,
  },
  {
    name: "--new rejects an expected key the corpus does not model",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.worstCase = "search"; },
    pattern: /expected carries keys the corpus does not model: worstCase/,
  },
  {
    name: "--new rejects a minResults that is not a whole number",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.minResults = "3"; },
    pattern: /expected\.minResults must be a whole number >= 1/,
  },
  {
    name: "--new rejects an abstain verdict, which needs a kernel fixture",
    file: "eval-badcases.json",
    edit: (b) => {
      b.badcases[0].expected.verdict = "abstain";
      b.badcases[0].observed.verdict = "answer";
    },
    pattern: /only builds an answer row/,
  },
  {
    name: "--new rejects a badcase with no observed verdict",
    file: "eval-badcases.json",
    edit: (b) => { delete b.badcases[0].observed.verdict; },
    pattern: /observed\.verdict must be answer\|abstain/,
  },
  {
    name: "--new rejects an observation that matches its own expectation",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].observed.verdict = "answer"; },
    pattern: /same as expected — that run was not a badcase/,
  },
  {
    name: "--new rejects empty mustNotHitPaths",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustNotHitPaths = []; },
    pattern: /mustNotHitPaths must be a non-empty string\[\]/,
  },
  {
    name: "--new rejects a mustHitUrl host outside the allowlist",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustHitUrls = ["https://evil.example/install"]; },
    pattern: /mustHitUrl \S+ host evil\.example outside/,
  },
  {
    name: "--new rejects a bad evidence.runAt",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].evidence.runAt = "2026/11/27"; },
    pattern: /evidence\.runAt must be the real ISO date/,
  },
  {
    name: "--new rejects entry values that are not objects",
    file: GOLDEN_FILE,
    edit: (g) => { g.entries.push(null); },
    pattern: /entries must contain objects/,
  },
  {
    name: "--new rejects a provenance type other than internal-dogfood",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].provenance.type = "external"; },
    pattern: /only writes internal-dogfood provenance/,
  },
  {
    name: "--new rejects a stability_class outside the vocabulary",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].stability_class = "whatever"; },
    pattern: /stability_class must be controlled\|frozen-spec\|external/,
  },
  {
    name: "--new rejects mustHitUrls without a stability_class",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustHitUrls = [DOCS_URL]; delete b.badcases[0].stability_class; },
    pattern: /no stability_class/,
  },
  {
    name: "--new rejects a missing evidence.runAt",
    file: "eval-badcases.json",
    edit: (b) => { delete b.badcases[0].evidence.runAt; },
    pattern: /evidence\.runAt must be the real ISO date/,
  },
  {
    name: "--new rejects a badcase that is not open",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].status = "promoted"; },
    pattern: /is not open \(status=promoted\)/,
  },
  {
    name: "--new rejects a badcase with no observed block",
    file: "eval-badcases.json",
    edit: (b) => { delete b.badcases[0].observed; },
    pattern: /has no observed block/,
  },
  {
    name: "--new rejects a badcase with no evidence.command",
    file: "eval-badcases.json",
    edit: (b) => { delete b.badcases[0].evidence.command; },
    pattern: /has no evidence\.command/,
  },
  {
    name: "--new rejects a non-docs domain",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].domain = "vert"; },
    pattern: /only creates docs-domain rows/,
  },
  {
    name: "an out-of-range golden scope is rejected",
    file: GOLDEN_FILE,
    edit: (g) => { g.scopes["docs-g0001"] = "sometimes"; },
    pattern: /scope for docs-g0001 must be stub\|live\|both/,
  },
  {
    name: "--new rejects an answer row with no anchor",
    file: "eval-badcases.json",
    edit: (b) => {
      delete b.badcases[0].expected.mustHitHosts;
      delete b.badcases[0].expected.mustHitPaths;
    },
    pattern: /answer row with no mustHitHosts \/ mustHitUrls \/ mustHitPaths/,
  },
  {
    name: "a golden schema other than anysearch/docs-golden@1 is rejected",
    file: GOLDEN_FILE,
    edit: (g) => { g.schema = "anysearch/docs-golden@9"; },
    pattern: /schema must be anysearch\/docs-golden@1/,
  },
  {
    name: "an empty golden entries list is rejected",
    file: GOLDEN_FILE,
    edit: (g) => { g.entries = []; },
    pattern: /has no entries/,
  },
  {
    name: "an empty golden scopes map is rejected",
    file: GOLDEN_FILE,
    edit: (g) => { g.scopes = {}; },
    pattern: /scopes must not be empty/,
  },
  {
    name: "a golden scopes map that is an array is rejected",
    file: GOLDEN_FILE,
    edit: (g) => { g.scopes = []; },
    pattern: /scopes must be an object/,
  },
  {
    name: "a golden entries value that is not an array is rejected",
    file: GOLDEN_FILE,
    edit: (g) => { g.entries = {}; },
    pattern: /entries must be an array/,
  },
  {
    name: "a golden entry with a repeated id is rejected",
    file: GOLDEN_FILE,
    edit: (g) => { g.entries.push(liveRow("docs-g0001", "How do I install the widget twice?")); },
    pattern: /duplicate id: docs-g0001/,
  },
  {
    name: "a golden entry whose id is not a string is rejected",
    file: GOLDEN_FILE,
    edit: (g) => { g.entries[0].id = 7; },
    pattern: /entry id must be a non-empty string/,
  },
  {
    name: "a golden entry without a domain is rejected",
    file: GOLDEN_FILE,
    edit: (g) => { delete g.entries[0].domain; },
    pattern: /has no domain/,
  },
  {
    name: "a golden entry whose verdict is outside answer|abstain is rejected",
    file: GOLDEN_FILE,
    edit: (g) => { g.entries[0].expected.verdict = "maybe"; },
    pattern: /expected.verdict must be answer/,
  },
  {
    name: "a golden entry without a scope is rejected",
    file: GOLDEN_FILE,
    edit: (g) => { g.entries.push(liveRow("docs-g0002", "How do I uninstall the widget?")); },
    pattern: /entry docs-g0002 has no scope/,
  },
  {
    name: "a tombstoned golden entry carrying a scope is rejected",
    file: GOLDEN_FILE,
    edit: (g) => { g.entries[0].tombstone = tombstone(); },
    pattern: /tombstoned entry docs-g0001 must not carry a scope/,
  },
  {
    name: "a golden scope without an entry is rejected",
    file: GOLDEN_FILE,
    edit: (g) => { g.scopes["docs-g9999"] = "stub"; },
    pattern: /scope for unknown entry docs-g9999/,
  },
  {
    name: "--new rejects a dimension tag that is not dimension:value",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].dimensions = ["howto"]; },
    pattern: /dimension:value tags/,
  },
  {
    name: "--new rejects a badcase with no domain",
    file: "eval-badcases.json",
    edit: (b) => { delete b.badcases[0].domain; },
    pattern: /has no domain/,
  },
  {
    name: "--new rejects a badcase with no expected block",
    file: "eval-badcases.json",
    edit: (b) => { delete b.badcases[0].expected; },
    pattern: /has no expected block/,
  },
  {
    name: "--new rejects a mustHitPaths pattern that is not absolute",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustHitPaths = [{ path: "install", tolerate: [] }]; },
    pattern: /must start with \//,
  },
  {
    name: "--new rejects a tolerate class outside locale|version|dated",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustHitPaths = [{ path: "/install", tolerate: ["locale", "draft"] }]; },
    pattern: /tolerate outside locale\|version\|dated/,
  },
  {
    name: "--new rejects an unparseable mustHitUrl",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustHitUrls = ["https://"]; },
    pattern: /mustHitUrl unparseable/,
  },
  {
    name: "--new rejects a mustHitUrl on an external-controllability row",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustHitUrls = [DOCS_URL]; b.badcases[0].stability_class = "external"; },
    pattern: /only accepts controlled\|frozen-spec/,
  },
  {
    name: "a non-array badcases field is reported, not a TypeError",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases = {}; },
    pattern: /badcases must be an array/,
  },
  {
    name: "--new rejects dimensions that are not an array",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].dimensions = {}; },
    pattern: /dimensions must be a string\[\]/,
  },
  {
    name: "--new rejects mustHitPaths that are not an array",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustHitPaths = "/install"; },
    pattern: /mustHitPaths must be \{path,tolerate\}\[\]/,
  },
  {
    name: "--new rejects an expected block that is an array",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected = []; },
    pattern: /has no expected block/,
  },
  {
    name: "a badcases array holding a non-object is reported, not a TypeError",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases.push(null); },
    pattern: /badcases must contain objects/,
  },
  {
    name: "--new rejects mustHitHosts that are not an array",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustHitHosts = "docs.example.com"; },
    pattern: /mustHitHosts must be an array/,
  },
  {
    name: "--new rejects a null mustHitUrls instead of writing it through",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustHitUrls = null; },
    pattern: /mustHitUrls must be an array/,
  },
  {
    name: "--new rejects a mustHitPaths that is an object",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustHitPaths = { path: "/install" }; },
    pattern: /mustHitPaths must be \{path,tolerate\}\[\]/,
  },
  {
    name: "--new rejects a mustHitUrls entry that is not a string",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustHitUrls = [42]; },
    pattern: /mustHitUrls must be string\[\]/,
  },
  {
    name: "--new rejects a mustHitPaths without tolerate",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustHitPaths = [{ path: "/install" }]; },
    pattern: /mustHitPaths must be \{path,tolerate\}\[\]/,
  },
  {
    name: "--new rejects a mustHitHosts entry that is not a string",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustHitHosts = ["docs.example.com", 42]; },
    pattern: /mustHitHosts must be string\[\]/,
  },
  {
    name: "--new rejects mustNotHitPaths holding a non-string",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustNotHitPaths = ["/blog", 42]; },
    pattern: /mustNotHitPaths must be a non-empty string\[\]/,
  },
  {
    name: "--new rejects an empty mustNotHitPaths entry",
    file: "eval-badcases.json",
    edit: (b) => { b.badcases[0].expected.mustNotHitPaths = [""]; },
    pattern: /mustNotHitPaths must be a non-empty string\[\]/,
  },
  {
    name: "a tombstoned golden row still needs a domain",
    file: GOLDEN_FILE,
    edit: (g) => {
      g.entries[0].tombstone = tombstone();
      delete g.scopes["docs-g0001"];
      g.entries.push(liveRow("docs-g0002", "How do I uninstall the widget?"));
      g.scopes["docs-g0002"] = "live";
      g.entries[0].domain = 7;
    },
    pattern: /entry docs-g0001 has no domain/,
  },
];

for (const { name, file, edit, pattern, skip } of REJECTS) {
  test(name, { skip }, (t) => {
    expectFail(t, (dir) => { editJson(join(dir, file), edit); }, pattern);
  });
}

test("--new writes the next docs row and promotes the badcase", { skip: validatorSkip }, async (t) => {
  const dir = tree(t);
  const listing = readdirSync(dir).sort();
  const r = run(dir, ["--id", "docs-bc0001", "--new"]);
  assert.equal(r.status, 0, r.stderr);
  const g = readJson(dir, GOLDEN_FILE);
  const entry = g.entries.at(-1);
  assert.equal(entry.id, "docs-g0002");
  assert.equal(g.scopes["docs-g0002"], "live");
  // The ref names the row this badcase came from; a rerun of --new finds it and
  // attaches instead of writing a second row.
  assert.equal(entry.provenance.ref, backfillRef("docs-bc0001"));
  // The pass-through proof: a row whose harvestedAt became `new Date()` would
  // still satisfy every other assertion here.
  assert.equal(entry.provenance.harvestedAt, "2026-11-27");
  const b = readJson(dir, "eval-badcases.json");
  assert.equal(b.badcases[0].status, "promoted");
  assert.equal(b.badcases[0].promotedTo, "docs-g0002");
  // No new name may appear: a coverage file, or a stray .tmp from an interrupted atomic write.
  assert.deepEqual(readdirSync(dir).sort(), listing, "the run writes the two ledgers and nothing else");
  // The backfilled row reaches the coverage view: intent:howto goes 1 -> 2.
  const { docsGoldenCoverage } = await import(VALIDATOR);
  const after = readJson(dir, GOLDEN_FILE);
  const intent = docsGoldenCoverage(after.entries, after.scopes).dimensions.find((d) => d.dimension === "intent");
  assert(intent !== undefined, "the coverage report still has an intent dimension");
  assert.equal(intent.columns.total, 2, "the backfilled row is counted in the coverage view");
  assert.equal(intent.classes.howto, 2, "both rows are howto");
});

test("--new persists a URL anchor with its stability_class", { skip: validatorSkip }, (t) => {
  const dir = tree(t);
  editJson(join(dir, "eval-badcases.json"), (b) => {
    b.badcases[0].expected.mustHitUrls = [DOCS_URL];
    // frozen-spec rather than the fixture's default controlled, so the entry
    // proves it took the badcase's value.
    b.badcases[0].stability_class = "frozen-spec";
  });
  const r = run(dir, ["--id", "docs-bc0001", "--new"]);
  assert.equal(r.status, 0, r.stderr);
  const g = readJson(dir, GOLDEN_FILE);
  const entry = g.entries.at(-1);
  assert.deepEqual(entry.expected.mustHitUrls, [DOCS_URL]);
  assert.equal(entry.stability_class, "frozen-spec");
});

test("a mustHitPaths-only answer row still auto-scopes live", { skip: validatorSkip }, (t) => {
  const dir = tree(t);
  editJson(join(dir, "eval-badcases.json"), (b) => {
    delete b.badcases[0].expected.mustHitHosts;
  });
  const r = run(dir, ["--id", "docs-bc0001", "--new"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readJson(dir, GOLDEN_FILE).scopes["docs-g0002"], "live");
});

test("node too old to strip types refuses instead of writing unvalidated", (t) => {
  const probe = spawnSync(process.execPath, ["--no-experimental-strip-types", "-e", "0"], { encoding: "utf8" });
  if (probe.status !== 0) {
    t.skip("this node predates --no-experimental-strip-types");
    return;
  }
  const dir = tree(t);
  const r = run(dir, ["--id", "docs-bc0001", "--new"], ["--no-experimental-strip-types"]);
  // No validator, no write: this script's own checks are the looser first pass.
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /cannot load the store validator/);
  assert.match(r.stderr, /needs >= 22\.18 on the 22 line/);
  assert.match(r.stderr, />= 23\.6 on the 23 line/);
  assert.equal(readJson(dir, GOLDEN_FILE).scopes["docs-g0002"], undefined);
});

test("a valid --new writes an entry the store validator accepts", { skip: validatorSkip }, async (t) => {
  let docs;
  try {
    docs = await import("../../packages/store/src/eval/docs-golden.ts");
  } catch (err) {
    if (err?.code !== "ERR_UNKNOWN_FILE_EXTENSION") throw err;
    t.skip("this node (" + process.version + ") cannot strip types");
    return;
  }
  const dir = tree(t);
  const r = run(dir, ["--id", "docs-bc0001", "--new"]);
  assert.equal(r.status, 0, r.stderr);
  // The refusal path must not have fired: this run loaded the validator.
  assert.doesNotMatch(r.stderr, /cannot load the store validator/, "the real validator must have run, not been refused");
  const { checkDocsGoldenAllowlist, validateDocsGoldenEntry } = docs;
  const written = readJson(dir, GOLDEN_FILE);
  assert.deepEqual(validateDocsGoldenEntry(written.entries.at(-1)), [], "the written row passes the real entry validator");
  assert.deepEqual(
    checkDocsGoldenAllowlist(written, [DOCS_HOST]),
    [],
    "the written corpus still sits inside the docs allowlist",
  );
});

test("--new refuses a corpus that reaches outside the docs allowlist", { skip: validatorSkip }, (t) => {
  // The badcase's own anchors pass the field checks; the row already in the
  // corpus does not. That is the whole-file check's job, and only this case
  // reaches it.
  expectFail(
    t,
    (dir) => {
      editJson(join(dir, GOLDEN_FILE), (g) => {
        g.entries[0].expected.mustHitHosts = ["evil.example"];
      });
    },
    /outside the docs allowlist/,
    ["--id", "docs-bc0001", "--new"],
  );
});

// A hand-copied row or a leftover from an earlier shape: two rows claiming the
// same badcase make the corpus ambiguous for either mode.
function duplicateRefCorpus(dir) {
  editJson(join(dir, GOLDEN_FILE), (g) => {
    g.entries[0].provenance.ref = backfillRef("docs-bc0001");
    g.entries.push(liveRow("docs-g0002", "How do I uninstall the widget?"));
    g.entries[1].provenance.ref = backfillRef("docs-bc0001");
    g.scopes["docs-g0002"] = "live";
  });
}

// The row a badcase was backfilled into got tombstoned afterwards. A live row
// stays so the scope map is not empty — an all-tombstone file is a different
// refusal (empty scopes), which would hide this one.
function retiredRefCorpus(dir) {
  editJson(join(dir, GOLDEN_FILE), (g) => {
    g.entries[0].provenance.ref = backfillRef("docs-bc0001");
    // A tombstoned row keeps only verdict|minResults; the lane-only anchors go
    // away with the scope.
    g.entries[0].tombstone = tombstone();
    g.entries[0].expected = { verdict: "answer" };
    delete g.scopes["docs-g0001"];
    g.entries.push(liveRow("docs-g0002", "How do I uninstall the widget?"));
    g.scopes["docs-g0002"] = "live";
  });
}

test("two rows carrying the same ref stop the rerun", (t) => {
  expectFail(
    t,
    duplicateRefCorpus,
    /more than one row carries eval-badcases\.json#docs-bc0001 \(docs-g0001, docs-g0002\)/,
    ["--id", "docs-bc0001", "--new"],
  );
});

test("--into refuses the same duplicated ref", (t) => {
  // The ambiguity belongs to the corpus, not to the mode: an attach run reads
  // the same two rows and would keep the duplicate alive.
  expectFail(
    t,
    duplicateRefCorpus,
    /more than one row carries eval-badcases\.json#docs-bc0001 \(docs-g0001, docs-g0002\)/,
    ["--id", "docs-bc0001", "--into", "docs-g0001"],
  );
});

test("--into refuses a row that would leave another row claiming the ref", (t) => {
  // The crash window: the ref row landed but the badcase is still open. Pointing
  // --into at a different row would leave the ref on the old one.
  expectFail(
    t,
    (dir) => {
      editJson(join(dir, GOLDEN_FILE), (g) => {
        g.entries[0].provenance.ref = backfillRef("docs-bc0001");
        g.entries.push(liveRow("docs-g0002", QUESTION));
        g.scopes["docs-g0002"] = "live";
      });
    },
    /--into docs-g0002 would leave docs-g0001 still claiming eval-badcases\.json#docs-bc0001 — attach to docs-g0001 instead/,
    ["--id", "docs-bc0001", "--into", "docs-g0002"],
  );
});

test("--new refuses a ref-matched row that was retired", (t) => {
  // Reviving a retired cell would silently re-open it, so the rerun stops and
  // says so.
  expectFail(t, retiredRefCorpus, /is a tombstone — record a new badcase/, ["--id", "docs-bc0001", "--new"]);
});

test("--into never points at the retired row that carries the ref", (t) => {
  // The leftover-ref guard used to answer "attach to docs-g0001 instead", and
  // attach() refuses that same row — two messages pointing at each other with no
  // way out.
  expectFail(
    t,
    retiredRefCorpus,
    /\(docs-g0001\) is a tombstone — record a new badcase/,
    ["--id", "docs-bc0001", "--into", "docs-g0002"],
  );
});

test("--into accepts the row that already carries the ref", (t) => {
  // The crash window: the row landed, the badcase is still open. Naming that row
  // is the recovery, so the leftover-ref guard has to let it through.
  const dir = tree(t, { goldenQuestion: QUESTION });
  editJson(join(dir, GOLDEN_FILE), (g) => { g.entries[0].provenance.ref = backfillRef("docs-bc0001"); });
  const r = run(dir, ["--id", "docs-bc0001", "--into", "docs-g0001"]);
  assert.equal(r.status, 0, r.stderr);
  const b = readJson(dir, "eval-badcases.json");
  assert.equal(b.badcases[0].status, "promoted");
  assert.equal(b.badcases[0].promotedTo, "docs-g0001");
  const g = readJson(dir, GOLDEN_FILE);
  assert.match(g.entries[0].notes, /badcase docs-bc0001 observed 3 results \(expected answer\)/);
});

test("--new run twice keeps one row and refuses the finished badcase", { skip: validatorSkip }, (t) => {
  const dir = tree(t);
  const first = run(dir, ["--id", "docs-bc0001", "--new"]);
  assert.equal(first.status, 0, first.stderr);
  const afterFirst = LEDGERS.map((file) => ledgerText(dir, file));
  const second = run(dir, ["--id", "docs-bc0001", "--new"]);
  assert.equal(second.status, 2, second.stdout + second.stderr);
  assert.match(second.stderr, /is not open \(status=promoted\)/);
  const g = readJson(dir, GOLDEN_FILE);
  assert.equal(g.entries.length, 2, "the rerun adds no second row");
  assert.equal(g.entries.filter((e) => e.provenance.ref === backfillRef("docs-bc0001")).length, 1);
  assert.equal(g.scopes["docs-g0003"], undefined, "no third id was minted");
  expectLedgersUnchanged(dir, afterFirst, "on the refused rerun");
});

// No validatorSkip here: the attach path never loads the store validator, so
// this case runs on every node, not just the ones that can strip types.
test("--new attaches when a half-finished run already wrote the row", (t) => {
  // The crash window: the golden side landed (ref stamped, notes written), the
  // badcase is still open. The rerun must finish the job, not fail on "question
  // already exists" — and must not stamp the observation a second time.
  const dir = tree(t, { goldenQuestion: QUESTION });
  const crashedNotes = "backfilled from badcase docs-bc0001; observed 3 results via 'ans search --domain docs'";
  editJson(join(dir, GOLDEN_FILE), (g) => {
    g.entries[0].provenance.ref = backfillRef("docs-bc0001");
    g.entries[0].notes = crashedNotes;
  });
  const r = run(dir, ["--id", "docs-bc0001", "--new"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /attached docs-bc0001 -> docs-g0001/);
  assert.match(r.stdout, /promoted \(attach\)/, "the closing line names the branch that ran");
  assert.equal(readJson(dir, GOLDEN_FILE).entries.length, 1, "the row is reused, not rebuilt");
  assert.equal(readJson(dir, GOLDEN_FILE).entries[0].notes, crashedNotes, "the observation is stamped once");
  const b = readJson(dir, "eval-badcases.json");
  assert.equal(b.badcases[0].status, "promoted");
  assert.equal(b.badcases[0].promotedTo, "docs-g0001");
});

test("--new rejects a question already in the golden corpus", (t) => {
  // expectFail also asserts both ledgers are byte-identical after the refusal.
  expectFail(t, () => {}, /use --into/, ["--id", "docs-bc0001", "--new"], { goldenQuestion: QUESTION });
});

test("--new starts at docs-g0001 when the corpus has no docs rows", { skip: validatorSkip }, (t) => {
  const dir = tree(t);
  // The next id comes from the docs-gNNNN rows already in the corpus; with none
  // of them the counter branch with no numbers is what runs.
  editJson(join(dir, GOLDEN_FILE), (g) => {
    g.entries = [liveRow("vert-f1105", "Which vertical handles travel?")];
    g.scopes = { "vert-f1105": "live" };
  });
  const r = run(dir, ["--id", "docs-bc0001", "--new"]);
  assert.equal(r.status, 0, r.stderr);
  const g = readJson(dir, GOLDEN_FILE);
  assert.equal(g.entries.at(-1).id, "docs-g0001");
  assert.equal(g.scopes["docs-g0001"], "live");
});

test("--into and --new together are a usage error", (t) => {
  expectFail(t, () => {}, /--into and --new are exclusive/, ["--id", "docs-bc0001", "--into", "docs-g0001", "--new"]);
});

test("an --id outside docs-bcNNNN names the rule", (t) => {
  const dir = tree(t);
  const r = run(dir, ["--id", "docs-bc1", "--new"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /badcase id must be docs-bcNNNN, got docs-bc1/);
});

test("a validator that reports problems stops the write", (t) => {
  const dir = tree(t);
  // Plain .mjs so this case also runs on nodes that cannot import the .ts
  // validator. The dimension list is the shared one, so a ninth dimension
  // reaches the stub too; the gate reads only dimensions and status.
  writeFileSync(
    join(dir, "forced-validator.mjs"),
    "const DIMENSIONS = " + JSON.stringify(Object.keys(GOLDEN_DIMENSION_VALUES)) + ";\n" +
      "export function docsGoldenCoverage() {\n" +
      "  return { dimensions: DIMENSIONS.map((dimension) => ({ dimension, status: 'covered', columns: { total: 1, perCommit: 1, weekly: 0, localOnly: 0 }, classes: {} })) };\n" +
      "}\n" +
      "export function validateDocsGoldenEntry() { return ['forced problem']; }\n",
    "utf8",
  );
  const before = LEDGERS.map((file) => ledgerText(dir, file));
  const r = run(dir, ["--id", "docs-bc0001", "--new"], [], {
    ANS_BACKFILL_VALIDATOR: pathToFileURL(join(dir, "forced-validator.mjs")).href,
  });
  // The script's own checks are looser than the store validator, so this refusal
  // is the only thing standing between a bad row and the corpus.
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /would fail the store validator: forced problem/);
  expectLedgersUnchanged(dir, before, "despite the validator refusal");
});

test("a validator without docsGoldenCoverage stops the run", (t) => {
  const dir = tree(t);
  // The gate reads the coverage report, so a validator that only validates is
  // not enough: without the report it cannot tell deferred from covered.
  writeFileSync(
    join(dir, "half-validator.mjs"),
    "export function validateDocsGoldenEntry() { return []; }\n",
    "utf8",
  );
  const before = LEDGERS.map((file) => ledgerText(dir, file));
  const r = run(dir, ["--id", "docs-bc0001", "--new"], [], {
    ANS_BACKFILL_VALIDATOR: pathToFileURL(join(dir, "half-validator.mjs")).href,
  });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /the store validator does not export docsGoldenCoverage/);
  expectLedgersUnchanged(dir, before, "despite the missing export");
});

test("a coverage report missing a dimension stops the run", (t) => {
  const dir = tree(t);
  // The report drives the deferred check; a dimension the report does not list
  // cannot be judged, so the run refuses instead of guessing.
  writeFileSync(
    join(dir, "partial-coverage.mjs"),
    "export function docsGoldenCoverage() {\n" +
      "  return { dimensions: ['intent', 'lang'].map((dimension) => ({ dimension, status: 'covered' })) };\n" +
      "}\n" +
      "export function validateDocsGoldenEntry() { return []; }\n",
    "utf8",
  );
  const before = LEDGERS.map((file) => ledgerText(dir, file));
  const r = run(dir, ["--id", "docs-bc0001", "--new"], [], {
    ANS_BACKFILL_VALIDATOR: pathToFileURL(join(dir, "partial-coverage.mjs")).href,
  });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /the coverage report has no dimension 'source-tier'/);
  expectLedgersUnchanged(dir, before, "despite the missing dimension");
});

test("a deferred dimension without an owner stops the run", (t) => {
  const dir = tree(t);
  // A deferred dimension promises a row; without a trigger and an owner the
  // promise names nobody, so the run refuses rather than writing into it.
  writeFileSync(
    join(dir, "ownerless-deferred.mjs"),
    "export function docsGoldenCoverage() {\n" +
      "  return { dimensions: [\n" +
      "    { dimension: 'intent', status: 'covered' },\n" +
      "    { dimension: 'lang', status: 'covered' },\n" +
      "    { dimension: 'source-tier', status: 'deferred' },\n" +
      "    { dimension: 'attribution', status: 'covered' },\n" +
      "  ] };\n" +
      "}\n" +
      "export function validateDocsGoldenEntry() { return []; }\n",
    "utf8",
  );
  const before = LEDGERS.map((file) => ledgerText(dir, file));
  const r = run(dir, ["--id", "docs-bc0001", "--new"], [], {
    ANS_BACKFILL_VALIDATOR: pathToFileURL(join(dir, "ownerless-deferred.mjs")).href,
  });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /dimension 'source-tier' is deferred without an entryTrigger\/owner/);
  expectLedgersUnchanged(dir, before, "despite the ownerless promise");
});

test("a validator that cannot load stops the run before anything is written", (t) => {
  const dir = tree(t);
  const before = LEDGERS.map((file) => ledgerText(dir, file));
  const r = run(dir, ["--id", "docs-bc0001", "--new"], [], {
    ANS_BACKFILL_VALIDATOR: pathToFileURL(join(dir, "no-such-validator.ts")).href,
  });
  // A missing or unloadable validator stops the write on every node, and the
  // script says so itself instead of letting the import's stack trace out.
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /^badcase-backfill: cannot load the store validator .*ERR_MODULE_NOT_FOUND/);
  expectLedgersUnchanged(dir, before, "despite the validator failure");
});

test("--into attaches to the same-question row", (t) => {
  const dir = tree(t, { goldenQuestion: QUESTION });
  const r = run(dir, ["--id", "docs-bc0001", "--into", "docs-g0001"]);
  assert.equal(r.status, 0, r.stderr);
  const g = readJson(dir, GOLDEN_FILE);
  assert.match(g.entries[0].notes, /badcase docs-bc0001/);
  const b = readJson(dir, "eval-badcases.json");
  assert.equal(b.badcases[0].status, "promoted");
  assert.equal(b.badcases[0].promotedTo, "docs-g0001");
});

test("--new numbers docs rows from docs-g ids only", { skip: validatorSkip }, (t) => {
  const dir = tree(t);
  editJson(join(dir, GOLDEN_FILE), (g) => {
    g.entries.push(liveRow("vert-f1105", "A vertical fixture question?"));
    g.scopes["vert-f1105"] = "live";
  });
  const r = run(dir, ["--id", "docs-bc0001", "--new"]);
  assert.equal(r.status, 0, r.stderr);
  const g = readJson(dir, GOLDEN_FILE);
  assert.equal(g.entries.at(-1).id, "docs-g0002", "vert-* ids carry four digits and must not advance the docs sequence");
});

test("--new skips a tombstoned row with the same question", { skip: validatorSkip }, (t) => {
  const dir = tree(t, { goldenQuestion: QUESTION });
  editJson(join(dir, GOLDEN_FILE), (g) => {
    g.entries[0].tombstone = tombstone();
    g.entries[0].expected = { verdict: "answer" };
    g.entries.push(liveRow("docs-g0002", "How do I uninstall the widget?"));
    g.scopes["docs-g0002"] = "live";
    delete g.scopes["docs-g0001"];
  });
  const r = run(dir, ["--id", "docs-bc0001", "--new"]);
  assert.equal(r.status, 0, r.stderr);
  const g = readJson(dir, GOLDEN_FILE);
  assert.equal(g.entries.length, 3);
  assert.equal(g.entries.at(-1).id, "docs-g0003");
  assert.equal(g.scopes["docs-g0003"], "live");
  const b = readJson(dir, "eval-badcases.json");
  assert.equal(b.badcases[0].status, "promoted");
});

test("--new rejects a promised dimension that still has no row", { skip: validatorSkip }, (t) => {
  // adversarial is promised in DOCS_GOLDEN_DEFERRED and the corpus has no row
  // for it, so the first row is a hand write.
  expectFail(t, (dir) => {
    editJson(join(dir, "eval-badcases.json"), (b) => {
      b.badcases[0].dimensions.push("adversarial:injection");
    });
  }, /dimension 'adversarial' is deferred/);
});

test("--new fills a promised dimension that already has a row", { skip: validatorSkip }, (t) => {
  const dir = tree(t);
  editJson(join(dir, GOLDEN_FILE), (g) => {
    const seeded = liveRow("docs-g0002", "How do I rotate the widget key?");
    seeded.dimensions.push("adversarial:injection");
    g.entries.push(seeded);
    g.scopes["docs-g0002"] = "live";
  });
  editJson(join(dir, "eval-badcases.json"), (b) => {
    b.badcases[0].dimensions.push("adversarial:injection");
  });
  const r = run(dir, ["--id", "docs-bc0001", "--new"]);
  assert.equal(r.status, 0, r.stderr);
  const g = readJson(dir, GOLDEN_FILE);
  assert.equal(g.entries.at(-1).id, "docs-g0003", "the new row follows the seeded one");
  assert.equal(g.scopes["docs-g0003"], "live");
});

test("--into rejects a tombstone target", (t) => {
  // A tombstoned row carries no scope. The second row stays live only so the
  // scopes map is not empty — the file-level check would fire first.
  expectFail(t, (dir) => {
    editJson(join(dir, GOLDEN_FILE), (g) => {
      g.entries[0].expected = { verdict: "answer" };
      g.entries[0].tombstone = tombstone();
      delete g.scopes["docs-g0001"];
      g.entries.push(liveRow("docs-g0002", "How do I uninstall the widget?"));
      g.scopes["docs-g0002"] = "live";
    });
  }, /docs-g0001 is a tombstone/, ["--id", "docs-bc0001", "--into", "docs-g0001"]);
});

test("a broken docs.toml reports invalid TOML", (t) => {
  expectFail(t, (dir) => {
    writeFileSync(join(dir, "domains", "docs.toml"), "[sources\n", "utf8");
  }, /invalid TOML in domains\/docs\.toml/);
});

test("a docs.toml without urlAllowlist is reported, not thrown", (t) => {
  expectFail(t, (dir) => {
    writeFileSync(join(dir, "domains", "docs.toml"), "[sources]\n", "utf8");
  }, /cannot read sources\.urlAllowlist from domains\/docs\.toml/);
});

test("a broken eval-golden.json reports invalid JSON", (t) => {
  expectFail(t, (dir) => {
    writeFileSync(join(dir, GOLDEN_FILE), "{", "utf8");
  }, /invalid JSON in eval-golden\.json/);
});

test("--into rejects a domain mismatch", (t) => {
  expectFail(t, (dir) => {
    editJson(join(dir, GOLDEN_FILE), (g) => { g.entries[0].domain = "vert"; });
  }, /domain mismatch/, ["--id", "docs-bc0001", "--into", "docs-g0001"]);
});

test("--into rejects a question mismatch", (t) => {
  expectFail(t, (dir) => {
    editJson(join(dir, GOLDEN_FILE), (g) => { g.entries[0].question = "A different question?"; });
  }, /question mismatch/, ["--id", "docs-bc0001", "--into", "docs-g0001"]);
});

test("the corpus shape check rejects a missing question before --into compares", (t) => {
  // The shape gate runs before the per-target comparison and owns this rule, so
  // `--into` carries no question check of its own.
  expectFail(t, (dir) => {
    editJson(join(dir, GOLDEN_FILE), (g) => { delete g.entries[0].question; });
  }, /question must be verbatim text \(>= 8 chars\)/, ["--id", "docs-bc0001", "--into", "docs-g0001"]);
});

test("--into rejects a verdict mismatch", (t) => {
  // Same verbatim question, so the question check passes and the verdict check
  // is what fires: the badcase observed an abstain, the target row answers.
  expectFail(t, (dir) => {
    editJson(join(dir, "eval-badcases.json"), (b) => { b.badcases[0].expected.verdict = "abstain"; });
  }, /verdict mismatch/, ["--id", "docs-bc0001", "--into", "docs-g0001"], { goldenQuestion: QUESTION });
});

test("--into rejects a badcase that names no verdict", (t) => {
  // Two absent verdicts compare equal, so the mismatch check alone would attach
  // an evidence-free badcase to the row.
  expectFail(t, (dir) => {
    editJson(join(dir, "eval-badcases.json"), (b) => { delete b.badcases[0].expected.verdict; });
  }, /expected\.verdict must be answer\|abstain/, ["--id", "docs-bc0001", "--into", "docs-g0001"], { goldenQuestion: QUESTION });
});

test("--into rejects an observation that matches the target row", (t) => {
  // A run that ended the way the row expects is not evidence of anything; the
  // write step has to say so instead of attaching it.
  expectFail(t, (dir) => {
    editJson(join(dir, "eval-badcases.json"), (b) => { b.badcases[0].observed.verdict = "answer"; });
  }, /same as the row it would be evidence for/, ["--id", "docs-bc0001", "--into", "docs-g0001"], { goldenQuestion: QUESTION });
});

test("--new rejects a badcase missing its classification fields", (t) => {
  for (const field of ["intent", "questionLang", "dimensions"]) {
    expectFail(t, (dir) => {
      editJson(join(dir, "eval-badcases.json"), (b) => { delete b.badcases[0][field]; });
    }, new RegExp("lacks '" + field + "'"));
  }
});

test("an unreadable domains/docs.toml is reported, not thrown", (t) => {
  expectFail(t, (dir) => {
    rmSync(join(dir, "domains", "docs.toml"));
  }, /cannot read domains\/docs\.toml/);
});

test("a null eval-badcases.json root is reported, not a TypeError", (t) => {
  expectFail(t, (dir) => {
    writeJson(join(dir, "eval-badcases.json"), null);
  }, /eval-badcases\.json root must be an object/);
});

test("an --id naming no badcase reports it", (t) => {
  expectFail(t, () => {}, /badcase not found: docs-bc9999/, ["--id", "docs-bc9999", "--new"]);
});

test("a missing eval-badcases.json reports cannot read", (t) => {
  expectFail(t, (dir) => {
    rmSync(join(dir, "eval-badcases.json"));
  }, /cannot read eval-badcases\.json/);
});

test("an unparseable eval-badcases.json reports invalid JSON", (t) => {
  expectFail(t, (dir) => {
    writeFileSync(join(dir, "eval-badcases.json"), "{", "utf8");
  }, /invalid JSON in eval-badcases\.json/);
});

test("an --into naming no golden target reports it", (t) => {
  expectFail(t, () => {}, /golden target not found: docs-g0099/, ["--id", "docs-bc0001", "--into", "docs-g0099"]);
});

test("neither --into nor --new is a usage error", (t) => {
  expectFail(t, () => {}, /usage: --id/, ["--id", "docs-bc0001"]);
});

test("a missing eval-golden.json reports cannot read", (t) => {
  expectFail(t, (dir) => {
    rmSync(join(dir, GOLDEN_FILE));
  }, /cannot read eval-golden\.json/);
});

test("a null eval-golden.json root is reported as a root problem", (t) => {
  expectFail(t, (dir) => {
    writeJson(join(dir, GOLDEN_FILE), null);
  }, /eval-golden\.json root must be an object/);
});
