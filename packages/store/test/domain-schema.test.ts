// Self-check for domain-schema deep-merge + resolve + validate.
// Run: npx tsx packages/store/test/domain-schema.test.ts

import { resolve, validate, isDomainSchemaError, DEFAULT_OUTPUT_RESERVE_TOKENS, resolveOutputReserveTokens, type RawDomain } from "../src/domain-schema";
import { loadRawDomain, loadDomainFromString } from "../src/domain-loader";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let passed = 0;
let failed = 0;

function assert(label: string, cond: boolean) {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error("FAIL: " + label);
  }
}

// Test 1: settings deep-merge (object keys merge, scalars replace)
const base: RawDomain = {
  name: "base",
  settings: { ui: { theme: "light", font: "mono" }, tools: ["bash"] },
  skills: { active: ["base-skill"] },
  rag: { adapter: "default" },
};
const derived: RawDomain = {
  name: "derived",
  base: "base",
  settings: { ui: { theme: "dark" }, tools: ["bash", "edit"] },
  skills: { active: ["alpha"] },
};

const lookup = (n: string) => n === "base" ? base : undefined;
const result = resolve(derived, lookup);

// settings: deep-merge -> theme replaced, font preserved, tools array replaced
assert("settings.ui.theme is dark", (result.settings.ui as any)?.theme === "dark");
assert("settings.ui.font preserved", (result.settings.ui as any)?.font === "mono");
assert("settings.tools array replaced", JSON.stringify(result.settings.tools) === '["bash","edit"]');

// skills: entire replace -> base-skill gone
assert("skills.active replaced", JSON.stringify(result.skills.active) === '["alpha"]');

// rag: derived has no rag, base rag.adapter preserved
assert("rag.adapter from base", result.rag.adapter === "default");

// name from derived
assert("name is derived", result.name === "derived");

// Test 2: circular inheritance detection
const a: RawDomain = { name: "a", base: "b", rag: { adapter: "x" } };
const b: RawDomain = { name: "b", base: "a", rag: { adapter: "y" } };
const cycleLookup = (n: string) => n === "a" ? a : n === "b" ? b : undefined;
let threw = false;
try { resolve(a, cycleLookup); } catch (e) { threw = true; }
assert("circular inheritance throws", threw);

// Test 3: validate catches missing rag.adapter
const invalid: RawDomain = { name: "invalid" };
const validLookup = (n: string) => n === "invalid" ? invalid : undefined;
let validateThrew = false;
try {
  const r = resolve(invalid, validLookup);
  validate(r);
} catch (e) { validateThrew = true; }
assert("validate catches missing rag.adapter", validateThrew);

// Test 4: validate passes for valid schema
const valid: RawDomain = { name: "valid", rag: { adapter: "test" }, skills: { active: [] }, sources: { enabled: [] }, hooks: { toolWhitelist: [] } };
const validLookup2 = (n: string) => n === "valid" ? valid : undefined;
let validatePassed = true;
try {
  const r = resolve(valid, validLookup2);
  validate(r);
} catch (e) { validatePassed = false; }
assert("validate passes for valid schema", validatePassed);

// Audit M2: policy host lists reject non-hostname entries (fail-closed at load).
// A malformed entry could never match a real host and would silently deaden the policy.
const badAllow = resolve({ name: "h", rag: { adapter: "x" }, sources: { urlAllowlist: ["https://evil.com"] } } as unknown as RawDomain, () => undefined);
let schemeThrew = "";
try { validate(badAllow); } catch (e) { schemeThrew = (e as Error).message; }
assert("urlAllowlist rejects scheme entries, naming field + entry",
  schemeThrew.includes("urlAllowlist") && schemeThrew.includes("https://evil.com"));

const badDeny = resolve({ name: "h2", rag: { adapter: "x" }, sources: { urlDenylist: ["*.evil.com"] } } as unknown as RawDomain, () => undefined);
let wildThrew = "";
try { validate(badDeny); } catch (e) { wildThrew = (e as Error).message; }
assert("urlDenylist rejects wildcard entries", wildThrew.includes("urlDenylist") && wildThrew.includes("*.evil.com"));

const goodHosts = resolve({ name: "ok", rag: { adapter: "x" }, sources: { urlAllowlist: ["Example.COM", "a-b.example.org"] } } as unknown as RawDomain, () => undefined);
let goodOk = true;
try { validate(goodHosts); } catch { goodOk = false; }
assert("valid hostnames pass (case tolerated, canonicalized downstream)", goodOk);

// #774: the check is per label, and the schema keeps the canonical spelling.
// `example..com` and `a-.com` used to pass the old single regex and sit in the
// file as entries that can never match anything.
const deadEntries = resolve({ name: "dead", rag: { adapter: "x" }, sources: { urlAllowlist: ["example..com", "a-.com"] } } as unknown as RawDomain, () => undefined);
let deadThrew = "";
try { validate(deadEntries); } catch (e) { deadThrew = (e as Error).message; }
assert("#774 an empty label and a dangling hyphen are rejected, each named with its reason",
  deadThrew.includes("example..com") && deadThrew.includes("empty label") &&
  deadThrew.includes("a-.com") && deadThrew.includes("hyphen"));

const dotted = resolve({ name: "dotted", rag: { adapter: "x" }, sources: { urlAllowlist: ["example.com.", ".example.com", "example.com"] } } as unknown as RawDomain, () => undefined);
validate(dotted);
assert("#774 trailing and leading dots normalize to one canonical entry",
  (dotted.sources.urlAllowlist ?? []).join(",") === "example.com");

const denyDotted = resolve({ name: "denydotted", rag: { adapter: "x" }, sources: { urlDenylist: ["Evil.COM."] } } as unknown as RawDomain, () => undefined);
validate(denyDotted);
assert("#774 the deny list is normalized the same way",
  (denyDotted.sources.urlDenylist ?? []).join(",") === "evil.com");

const oneLabel = resolve({ name: "lan", rag: { adapter: "x" }, sources: { urlAllowlist: ["localhost", "1.2.3.4", "xn--fsq.example"] } } as unknown as RawDomain, () => undefined);
let oneLabelOk = true;
try { validate(oneLabel); } catch { oneLabelOk = false; }
assert("#774 a single label, dotted-decimal IPv4 and punycode stay legal", oneLabelOk);

// sources.vertical — parse + resolve chain
// + shape-only validation (no vocabulary enum; unknown values NOT rejected).

// Inheritance: derived restates the whole vertical (section-replace semantics).
const vBase: RawDomain = { name: "vb", rag: { adapter: "x" }, sources: { enabled: [], vertical: { domain: "finance", sub_domain: "calendar" } } };
const vDerived: RawDomain = { name: "vd", base: "vb", rag: { adapter: "x" }, sources: { enabled: [], vertical: { domain: "it_tech" } } };
const vResult = resolve(vDerived, (n) => n === "vb" ? vBase : undefined);
assert("vertical resolved from derived (whole-object replace — base sub_domain does NOT merge)",
  vResult.sources.vertical?.domain === "it_tech" && vResult.sources.vertical?.sub_domain === undefined);
const vInherit = resolve({ name: "vi", base: "vb", rag: { adapter: "x" }, sources: { enabled: [] } } as RawDomain, (n) => n === "vb" ? vBase : undefined);
assert("vertical inherits from base when derived omits it",
  vInherit.sources.vertical?.domain === "finance" && vInherit.sources.vertical?.sub_domain === "calendar");

// Shape checks: empty domain / empty sub_domain rejected; unknown vocab allowed.
const vEmpty = resolve({ name: "ve", rag: { adapter: "x" }, sources: { enabled: [], vertical: { domain: "" } } } as unknown as RawDomain, () => undefined);
let vEmptyThrew = "";
try { validate(vEmpty); } catch (e) { vEmptyThrew = (e as Error).message; }
assert("vertical.domain empty string rejected at load", vEmptyThrew.includes("vertical.domain"));

const vBadSub = resolve({ name: "vs", rag: { adapter: "x" }, sources: { enabled: [], vertical: { domain: "finance", sub_domain: "" } } } as unknown as RawDomain, () => undefined);
let vSubThrew = "";
try { validate(vBadSub); } catch (e) { vSubThrew = (e as Error).message; }
assert("vertical.sub_domain empty string rejected", vSubThrew.includes("vertical.sub_domain"));

const vUnknown = resolve({ name: "vu", rag: { adapter: "x" }, sources: { enabled: [], vertical: { domain: "not_a_real_vocab_word" } } } as unknown as RawDomain, () => undefined);
let vUnknownOk = true;
try { validate(vUnknown); } catch { vUnknownOk = false; }
assert("unknown vocabulary NOT rejected locally (upstream is the wordlist authority)", vUnknownOk);

// unknown keys inside sources.vertical are fail-fast at load —
// a silently dropped key (e.g. a params subtable the TOML surface does not
// carry) is the malformed-silence class the legislation exists to kill.
const vExtraKey = resolve({ name: "vk", rag: { adapter: "x" }, sources: { enabled: [], vertical: { domain: "finance", params: { type: "earnings" } } } } as unknown as RawDomain, () => undefined);
let vKeyThrew = "";
try { validate(vExtraKey); } catch (e) { vKeyThrew = (e as Error).message; }
assert("unknown key in sources.vertical rejected naming the key", vKeyThrew.includes("unknown key") && vKeyThrew.includes("params"));

// skills.toolRequires (decision #90 / issue #102) — resolve section-replace +
// fail-fast shape validation.

// Section-replace along the inheritance chain.
const trBase: RawDomain = { name: "tb", rag: { adapter: "x" }, skills: { active: ["a"], toolRequires: { a: ["old-tool"] } } };
const trDerived: RawDomain = { name: "td", base: "tb", rag: { adapter: "x" }, skills: { active: ["b"], toolRequires: { b: ["new-tool"] } } };
const trResult = resolve(trDerived, (n) => n === "tb" ? trBase : undefined);
assert("toolRequires whole-map replace along chain (base keys do NOT merge)",
  JSON.stringify(trResult.skills.toolRequires) === '{"b":["new-tool"]}');
const trInherit = resolve({ name: "ti", base: "tb", rag: { adapter: "x" } } as RawDomain, (n) => n === "tb" ? trBase : undefined);
assert("toolRequires inherits from base when derived omits it",
  JSON.stringify(trInherit.skills.toolRequires) === '{"a":["old-tool"]}');

// Absent field stays absent on the resolved schema (backward-compat marker).
const trAbsent = resolve({ name: "ta", rag: { adapter: "x" }, skills: { active: ["a"] } } as RawDomain, () => undefined);
assert("toolRequires absent when not declared", trAbsent.skills.toolRequires === undefined);

// Shape validation: non-Record, non-array values, non-string entries rejected.
const trBad = resolve({ name: "h3", rag: { adapter: "x" }, skills: { active: [], toolRequires: ["a"] } } as unknown as RawDomain, () => undefined);
let trArrThrew = "";
try { validate(trBad); } catch (e) { trArrThrew = (e as Error).message; }
assert("toolRequires non-Record rejected", trArrThrew.includes("skills.toolRequires"));

const trBadValue = resolve({ name: "h4", rag: { adapter: "x" }, skills: { active: [], toolRequires: { a: "atomcode" } } } as unknown as RawDomain, () => undefined);
let trValThrew = "";
try { validate(trBadValue); } catch (e) { trValThrew = (e as Error).message; }
assert("toolRequires non-array value rejected naming the skill", trValThrew.includes("skills.toolRequires.a"));

const trBadEntry = resolve({ name: "h5", rag: { adapter: "x" }, skills: { active: [], toolRequires: { a: ["ok", 42] } } } as unknown as RawDomain, () => undefined);
let trEntryThrew = "";
try { validate(trBadEntry); } catch (e) { trEntryThrew = (e as Error).message; }
assert("toolRequires non-string entry rejected", trEntryThrew.includes("skills.toolRequires.a"));

const trGood = resolve({ name: "ok2", rag: { adapter: "x" }, skills: { active: ["r"], toolRequires: { r: ["atomcode", "ctx_search"] } } } as unknown as RawDomain, () => undefined);
let trGoodOk = true;
try { validate(trGood); } catch { trGoodOk = false; }
assert("valid toolRequires passes", trGoodOk);

// compaction.lowWatermark — #113/CodeRabbit #161: the absolute shape must be a
// finite number; NaN/Infinity previously slipped through `value < 50000` and
// only failed later inside the fail-open consolidate path (silently disabling L0).
{
  for (const bad of [NaN, Infinity, -Infinity, 49999]) {
    const s = resolve({ name: "lw", rag: { adapter: "x" }, compaction: { lowWatermark: bad } } as RawDomain, () => undefined);
    let msg = "";
    try { validate(s); } catch (e) { msg = (e as Error).message; }
    assert("lowWatermark rejects " + String(bad), msg.includes("lowWatermark"));
  }
  const okAbs = resolve({ name: "lwok", rag: { adapter: "x" }, compaction: { lowWatermark: 50000 } } as RawDomain, () => undefined);
  let okAbsPassed = true;
  try { validate(okAbs); } catch { okAbsPassed = false; }
  assert("lowWatermark 50000 passes", okAbsPassed);
  for (const badF of [NaN, Infinity, 0, 1, -0.1]) {
    const s = resolve({ name: "lwf", rag: { adapter: "x" }, compaction: { lowWatermark: { fraction: badF } } } as RawDomain, () => undefined);
    let threwF = false;
    try { validate(s); } catch { threwF = true; }
    assert("fraction rejects " + String(badF), threwF);
  }
}

// #162: error classification. A "Domain schema:" fault is a configured-but-
// broken domain and must fail closed; an IO fault (unreadable file, DB) keeps
// the caller's availability fallback.
const invalidCompaction = resolve(
  { name: "bad-low", rag: { adapter: "x" }, compaction: { lowWatermark: 49999 } },
  () => undefined,
);
let schemaFault: unknown;
try { validate(invalidCompaction); } catch (e) { schemaFault = e; }
assert("isDomainSchemaError recognises validator faults", isDomainSchemaError(schemaFault));
assert("classification fixture hit the lowWatermark branch",
  String(schemaFault).includes("compaction.lowWatermark must be >= 50000"));

const ioFault = Object.assign(new Error("EACCES: permission denied, open '/tmp/x.toml'"), { code: "EACCES" });
assert("isDomainSchemaError leaves IO faults to the fallback", !isDomainSchemaError(ioFault));
assert("marker inside an IO path is not a schema error",
  !isDomainSchemaError(new Error("EACCES: permission denied, open '/tmp/Domain schema: x.toml'")));
assert("isDomainSchemaError ignores missing-domain errors", !isDomainSchemaError(new Error("Domain not found: nope")));
assert("isDomainSchemaError is false for non-Error throws", !isDomainSchemaError("Domain schema: not an Error"));

// #167: parse + inheritance faults are the same fail-fast family (file exists
// but broken), while absent domain and IO stay on the fallback.
{
  // Inheritance: base not found
  let baseMissing: unknown;
  try {
    resolve({ name: "child", base: "missingbase", rag: { adapter: "x" } } as RawDomain, () => undefined);
  } catch (e) { baseMissing = e; }
  assert("isDomainSchemaError recognises base-not-found", isDomainSchemaError(baseMissing));
  assert("base-not-found message is Domain schema: family", (baseMissing as Error).message.startsWith("Domain schema: Base domain not found:"));
  assert("Domain not found (absent domain) stays fallback", !isDomainSchemaError(new Error("Domain not found: missingbase")));

  // Inheritance: circular
  const ca: RawDomain = { name: "a", base: "b", rag: { adapter: "x" } };
  const cb: RawDomain = { name: "b", base: "a", rag: { adapter: "x" } };
  let circular: unknown;
  try { resolve(ca, (n) => n === "a" ? ca : n === "b" ? cb : undefined); } catch (e) { circular = e; }
  assert("isDomainSchemaError recognises circular inheritance", isDomainSchemaError(circular));
  assert("circular message is Domain schema: family", (circular as Error).message.startsWith("Domain schema: Circular inheritance detected:"));

  // TOML parse: file exists but malformed -> Domain schema with path context
  // (uses loadRawDomain wrapper; readFileSync IO stays fallback).
  const dir = mkdtempSync(join(tmpdir(), "ans-schema-parse-"));
  try {
    const badPath = join(dir, "badsyntax.toml");
    writeFileSync(badPath, 'name = "oops\n[rag]\nadapter = "none"\n', "utf8");
    let parseFault: unknown;
    try { loadRawDomain(badPath); } catch (e) { parseFault = e; }
    assert("isDomainSchemaError recognises TOML parse fault", isDomainSchemaError(parseFault));
    assert("parse fault message includes file path", String(parseFault).includes("badsyntax.toml"));
    assert("parse fault message is Domain schema: family", (parseFault as Error).message.startsWith("Domain schema:"));

    // IO: readFileSync ENOENT must stay fallback (not wrapped)
    let ioRead: unknown;
    try { loadRawDomain(join(dir, "no-such-file.toml")); } catch (e) { ioRead = e; }
    assert("isDomainSchemaError leaves readFileSync ENOENT to fallback", !isDomainSchemaError(ioRead));
    assert("ENOENT is not Domain schema", !(ioRead as Error).message.startsWith("Domain schema:"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// #187: [budget] TOML section — optional, parseable, fail-fast on bad shapes.
{
  const doc = [
    'name = "budgeted"',
    '[rag]',
    'adapter = "x"',
    '[budget]',
    'tokenCap = 100000',
    'usdCap = 2.5',
    'callCap = 20',
    'outputReserveTokens = 8192',
    '',
  ].join("\n");
  const schema = loadDomainFromString(doc);
  assert("budget tokenCap parsed", schema.budget?.tokenCap === 100000);
  assert("budget usdCap parsed (fractional allowed)", schema.budget?.usdCap === 2.5);
  assert("budget callCap parsed", schema.budget?.callCap === 20);
  assert("budget outputReserveTokens override parsed", schema.budget?.outputReserveTokens === 8192);
  assert("default output reserve constant is 12288", DEFAULT_OUTPUT_RESERVE_TOKENS === 12288);
  assert("no [budget] -> output reserve falls back to 12288", resolveOutputReserveTokens(undefined) === 12288);
  assert("empty [budget] -> output reserve falls back to 12288", resolveOutputReserveTokens({}) === 12288);
  assert("output reserve TOML override wins", resolveOutputReserveTokens({ outputReserveTokens: 4096 }) === 4096);
  assert("explicit output reserve 0 is preserved", resolveOutputReserveTokens({ outputReserveTokens: 0 }) === 0);

  const absent = loadDomainFromString('name = "plain"\n[rag]\nadapter = "x"\n');
  assert("absent [budget] stays undefined (no ledger row later)", absent.budget === undefined);

  const zero = loadDomainFromString('name = "zero"\n[rag]\nadapter = "x"\n[budget]\ntokenCap = 0\ncallCap = 0\n');
  assert("explicit 0 caps survive parsing (distinct from unset)", zero.budget?.tokenCap === 0 && zero.budget?.callCap === 0);

  const empty = loadDomainFromString('name = "empty"\n[rag]\nadapter = "x"\n[budget]\n');
  assert("empty [budget] section is legal (all dimensions uncapped)", empty.budget !== undefined && empty.budget.tokenCap === undefined);
  let emptyOk = true;
  try { validate(empty); } catch { emptyOk = false; }
  assert("empty [budget] passes validation", emptyOk);

  // Section-replace inheritance: a derived [budget] restates the policy.
  const bBase: RawDomain = { name: "bb", rag: { adapter: "x" }, budget: { tokenCap: 100, callCap: 5 } };
  const bChild = resolve(
    { name: "bc", base: "bb", rag: { adapter: "x" }, budget: { outputReserveTokens: 4096 } } as RawDomain,
    (n) => n === "bb" ? bBase : undefined,
  );
  assert("budget whole-section replace (base tokenCap/callCap do NOT merge)",
    bChild.budget?.outputReserveTokens === 4096 && bChild.budget?.tokenCap === undefined && bChild.budget?.callCap === undefined);
  const bInherit = resolve(
    { name: "bi", base: "bb", rag: { adapter: "x" } } as RawDomain,
    (n) => n === "bb" ? bBase : undefined,
  );
  assert("budget inherits from base when derived omits it", bInherit.budget?.tokenCap === 100);

  const badBudget = (toml: string): string => {
    try { loadDomainFromString(toml); return ""; } catch (e) { return (e as Error).message; }
  };
  const head = 'name = "bad"\n[rag]\nadapter = "x"\n[budget]\n';
  assert("budget.tokenCap negative rejected naming field", badBudget(head + "tokenCap = -1\n").includes("budget.tokenCap"));
  assert("budget.tokenCap fractional rejected", badBudget(head + "tokenCap = 1.5\n").includes("budget.tokenCap"));
  assert("budget.usdCap negative rejected", badBudget(head + "usdCap = -0.1\n").includes("budget.usdCap"));
  assert("budget.outputReserveTokens negative rejected", badBudget(head + "outputReserveTokens = -1\n").includes("budget.outputReserveTokens"));
  assert("budget unknown key rejected naming the key", badBudget(head + "mystery = 1\n").includes("unknown key") && badBudget(head + "mystery = 1\n").includes("mystery"));
  // A zero output reserve is legal (it is a planning knob, not a "reject" cap).
  let zeroReserveOk = true;
  try { loadDomainFromString(head + "outputReserveTokens = 0\n"); } catch { zeroReserveOk = false; }
  assert("outputReserveTokens 0 is accepted", zeroReserveOk);
}

// #493: [compaction] gained sufficiencyMaxRerounds, and the section now fails
// fast on unknown keys. A typo used to read as "not set" (silently the default),
// and a "3" string / NaN reached the gate's loop bound unchecked.
{
  const head = 'name = "cmp"\n[rag]\nadapter = "x"\n[compaction]\n';
  const err = (toml: string): string => {
    try { loadDomainFromString(toml); return ""; } catch (e) { return (e as Error).message; }
  };

  const badString = err(head + 'sufficiencyMaxRerounds = "3"\n');
  assert("sufficiencyMaxRerounds string rejected naming field",
    badString.startsWith("Domain schema: compaction.sufficiencyMaxRerounds"));
  for (const bad of ["-1", "2.5", "4", "nan", "inf", "true"]) {
    const msg = err(head + "sufficiencyMaxRerounds = " + bad + "\n");
    assert("sufficiencyMaxRerounds " + bad + " rejected", msg.includes("compaction.sufficiencyMaxRerounds"));
  }
  for (const ok of ["0", "1", "3"]) {
    let accepted = true;
    try { loadDomainFromString(head + "sufficiencyMaxRerounds = " + ok + "\n"); } catch { accepted = false; }
    assert("sufficiencyMaxRerounds " + ok + " accepted", accepted);
  }

  const typo = err(head + "sufficiencyMaxReround = 3\n");
  // The supported-keys tail names the real field, so a loose `includes` would
  // pass even if the typo itself were never named. Match the quoted key.
  assert("unknown compaction key rejected naming the key",
    typo.includes('unknown key(s) "sufficiencyMaxReround"'));
  assert("unknown compaction key lists the supported keys",
    typo.includes("supported keys: model, lowWatermark, reuseCap, sufficiencyMaxRerounds"));
  assert("compaction.model must be a string", err(head + "model = 3\n").includes("compaction.model"));
  assert("compaction.reuseCap NaN rejected", err(head + "reuseCap = nan\n").includes("compaction.reuseCap"));
  let arrayRejected = false;
  // Top-level key: it must sit before [rag] to stay outside that table.
  try { loadDomainFromString('name = "cmp"\ncompaction = [1, 2]\n[rag]\nadapter = "x"\n'); } catch (e) {
    arrayRejected = (e as Error).message.includes("compaction must be a table");
  }
  assert("compaction as an array rejected", arrayRejected);

  // Falsy non-table sections are malformed, not "not written". resolve() used
  // to drop them on truthiness, so the store accepted a file the release script
  // rejected — the two entry points disagreed on the same bytes.
  const falsy: Array<[string, string]> = [
    ["compaction = 0", "compaction must be a table"],
    ["compaction = false", "compaction must be a table"],
    ["compaction = \"x\"", "compaction must be a table"],
    ["budget = 0", "budget must be a table"],
    ["budget = false", "budget must be a table"],
    ["budget = []", "budget must be a table"],
  ];
  for (const [line, expected] of falsy) {
    const msg = err('name = "falsy"\n' + line + '\n[rag]\nadapter = "x"\n');
    assert(line + " rejected as a table", msg.includes(expected));
  }
  // The same rule for the other optional sections that validate() shape-checks
  // as a record: a false/0 value must reach validate() and be named instead of
  // reading as "not written".
  const falsyNested: Array<[string, string, string]> = [
    ["sources.weights = false", "[sources]\nenabled = []\nweights = false\n", "sources.weights must be a Record"],
    ["sources.vertical = 0", "[sources]\nenabled = []\nvertical = 0\n", "sources.vertical must be a Record"],
    ["skills.toolRequires = false", "[skills]\nactive = []\ntoolRequires = false\n", "skills.toolRequires must be a Record"],
  ];
  for (const [label, body, expected] of falsyNested) {
    const msg = err('name = "falsy"\n[rag]\nadapter = "x"\n' + body);
    assert(label + " rejected", msg.includes(expected));
  }
}

// #996: [research] — two optional caps, both absent means today's 12 / 2. The
// whole chain is asserted from the TOML down to validate(), because the loader
// copies keys by whitelist: a field that exists in the type and merges in
// resolve() is still unsettable if the parser drops it (exactly what
// [entityAliases] lived with).
{
  const head = 'name = "res"\n[rag]\nadapter = "x"\n';
  const err = (toml: string): string => {
    try { loadDomainFromString(toml); return ""; } catch (e) { return (e as Error).message; }
  };

  const armed = loadDomainFromString(head + "[research]\nmaxSearches = 6\nmaxNoNewStreak = 3\n");
  assert("research.maxSearches reaches the resolved schema", armed.research?.maxSearches === 6);
  assert("research.maxNoNewStreak reaches the resolved schema", armed.research?.maxNoNewStreak === 3);

  // An empty section declares nothing, so both caps stay unset — which is what
  // makes it the same run as no section at all. (The shipped research.toml
  // declares exactly this, per the parent spec; nothing in this ticket reads the
  // section's presence — that switch arrives with the protocol in #998.)
  const empty = loadDomainFromString(head + "[research]\n");
  assert("an empty [research] section sets no caps", empty.research?.maxSearches === undefined && empty.research?.maxNoNewStreak === undefined);

  const absent = loadDomainFromString(head);
  assert("no [research] section sets no caps either", absent.research === undefined);

  // Bounds: 1..50 for searches, 1..10 for the streak, integers only.
  for (const bad of ["0", "51", "2.5", "-1", '"6"', "nan", "true"]) {
    const msg = err(head + "[research]\nmaxSearches = " + bad + "\n");
    assert("research.maxSearches " + bad + " rejected naming field and range",
      msg.includes("research.maxSearches") && msg.includes("1..50"));
  }
  for (const bad of ["0", "11", "1.5", '"2"']) {
    const msg = err(head + "[research]\nmaxNoNewStreak = " + bad + "\n");
    assert("research.maxNoNewStreak " + bad + " rejected naming field and range",
      msg.includes("research.maxNoNewStreak") && msg.includes("1..10"));
  }
  for (const ok of ["maxSearches = 1", "maxSearches = 50", "maxNoNewStreak = 1", "maxNoNewStreak = 10"]) {
    let accepted = true;
    try { loadDomainFromString(head + "[research]\n" + ok + "\n"); } catch { accepted = false; }
    assert("research " + ok + " accepted", accepted);
  }

  // A typo used to read as "not set" — the same hole [compaction] closed in #493.
  const typo = err(head + "[research]\nmaxSearch = 6\n");
  assert("unknown research key rejected naming the key", typo.includes('unknown key(s) "maxSearch"'));
  assert("unknown research key lists the supported keys", typo.includes("supported keys: maxSearches, maxNoNewStreak"));

  // A section that is not a table at all. `0` and `false` used to be dropped by
  // resolve()'s truthiness check, so they read as "not set" while the release
  // script rejected them — the two entry points disagreed on the same file.
  for (const bad of ["[1, 2]", "0", "false", '"x"']) {
    const msg = err('name = "res"\nresearch = ' + bad + '\n[rag]\nadapter = "x"\n');
    assert("research = " + bad + " rejected as a table", msg.includes("research must be a table"));
  }

  // Whole-section replace, like [compaction] / [budget]: a derived domain that
  // declares [research] restates the policy instead of merging cap by cap.
  const rBase: RawDomain = { name: "rb", rag: { adapter: "x" }, research: { maxSearches: 40, maxNoNewStreak: 8 } };
  const rChild = resolve(
    { name: "rc", base: "rb", rag: { adapter: "x" }, research: { maxSearches: 4 } } as RawDomain,
    (n) => n === "rb" ? rBase : undefined,
  );
  assert("research whole-section replace (base maxNoNewStreak does NOT merge)",
    rChild.research?.maxSearches === 4 && rChild.research?.maxNoNewStreak === undefined);
  const rInherit = resolve(
    { name: "ri", base: "rb", rag: { adapter: "x" } } as RawDomain,
    (n) => n === "rb" ? rBase : undefined,
  );
  assert("research inherits from base when derived omits it", rInherit.research?.maxSearches === 40);
}

console.log(`Domain schema tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);