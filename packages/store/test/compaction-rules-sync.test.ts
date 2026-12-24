// #493: the release-gate script restates the [compaction] rules because it has
// no TS dependency, so nothing but review kept the two sides agreeing. This
// drives both entry points over the same TOML and requires the same verdict —
// a drift now fails the suite instead of surfacing when someone writes a domain.
// #996 adds [research] to the same contract: the script's key list and both
// bounds are restated there, so the same drift risk applies.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadDomainFromString } from "../src/domain-loader";
import { COMPACTION_CONFIG_KEYS, RESEARCH_CONFIG_KEYS } from "../src/domain-schema";

const here = dirname(fileURLToPath(import.meta.url));
const script = resolve(here, "../../../scripts/validate-domains.mjs");

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) { failed++; console.error("FAIL: " + msg); return; }
  passed++;
}

const cases: Array<{ label: string; rule: string; accepted: boolean }> = [
  { label: "3 is legal", rule: "sufficiencyMaxRerounds = 3\n", accepted: true },
  { label: "0 turns it off and is legal", rule: "sufficiencyMaxRerounds = 0\n", accepted: true },
  { label: 'string "3" is rejected', rule: 'sufficiencyMaxRerounds = "3"\n', accepted: false },
  { label: "out-of-range 4 is rejected", rule: "sufficiencyMaxRerounds = 4\n", accepted: false },
  { label: "a misspelled key is rejected", rule: "sufficiencyMaxReround = 3\n", accepted: false },
];

const dir = mkdtempSync(join(tmpdir(), "ans-compaction-sync-"));
const write = (toml: string) => writeFileSync(join(dir, "sync.toml"), toml, "utf8");

try {
  for (const c of cases) {
    const toml = 'name = "sync"\n[rag]\nadapter = "none"\n[compaction]\n' + c.rule;
    write(toml);

    let storeAccepted = true;
    try { loadDomainFromString(toml); } catch { storeAccepted = false; }

    const run = spawnSync(process.execPath, [script, dir], { encoding: "utf8" });
    const scriptAccepted = run.status === 0;

    assert(storeAccepted === c.accepted, "store: " + c.label + " (got " + storeAccepted + ")");
    assert(scriptAccepted === c.accepted, "script: " + c.label + " (got exit " + run.status + ")");
    assert(storeAccepted === scriptAccepted, "both entry points agree: " + c.label);
  }

  // #996: [research] — same contract, second section. The store validates it and
  // the release script must reach the same verdict on the same file.
  const researchPrefix = 'name = "sync"\n[rag]\nadapter = "none"\n[research]\n';
  // `field` is the token both sides must name when they reject the case. The
  // supported-keys tail mentions `maxSearches` on a typo too, so a loose
  // `includes` would pass even if the typo itself were never named — match the
  // quoted key for that row.
  const researchCases: Array<{ label: string; rule: string; accepted: boolean; field: string }> = [
    { label: "an empty section is legal (both caps stay default)", rule: "", accepted: true, field: "" },
    { label: "maxSearches 1 is legal", rule: "maxSearches = 1\n", accepted: true, field: "" },
    { label: "maxSearches 50 is legal", rule: "maxSearches = 50\n", accepted: true, field: "" },
    { label: "maxNoNewStreak 10 is legal", rule: "maxNoNewStreak = 10\n", accepted: true, field: "" },
    { label: "maxSearches 0 is rejected", rule: "maxSearches = 0\n", accepted: false, field: "research.maxSearches" },
    { label: "maxSearches 51 is rejected", rule: "maxSearches = 51\n", accepted: false, field: "research.maxSearches" },
    { label: "maxSearches 2.5 is rejected", rule: "maxSearches = 2.5\n", accepted: false, field: "research.maxSearches" },
    { label: 'maxSearches "6" is rejected', rule: 'maxSearches = "6"\n', accepted: false, field: "research.maxSearches" },
    { label: "maxNoNewStreak 0 is rejected", rule: "maxNoNewStreak = 0\n", accepted: false, field: "research.maxNoNewStreak" },
    { label: "maxNoNewStreak 11 is rejected", rule: "maxNoNewStreak = 11\n", accepted: false, field: "research.maxNoNewStreak" },
    { label: "a misspelled key is rejected", rule: "maxSearch = 6\n", accepted: false, field: 'unknown key(s) "maxSearch"' },
  ];
  // A section that is not a table. These are written as a top-level key, so they
  // arrive through a different code path than the rows above; the two entry
  // points must still agree, which they did not before resolve() stopped
  // dropping falsy sections.
  // Store says "research must be a table"; the script says "[research] must be a
  // table". Match the shared tail so each side keeps its own wording.
  const researchTableCases: Array<{ label: string; toml: string; accepted: boolean; field: string }> = [
    { label: "a string section is rejected", toml: 'research = "x"\n', accepted: false, field: "must be a table" },
    { label: "an array section is rejected", toml: "research = [1, 2]\n", accepted: false, field: "must be a table" },
    { label: "a zero section is rejected", toml: "research = 0\n", accepted: false, field: "must be a table" },
    { label: "a false section is rejected", toml: "research = false\n", accepted: false, field: "must be a table" },
  ];
  for (const c of researchTableCases) {
    // The bad key is top-level, so it must sit before `[rag]` or it becomes a
    // key inside that table and tests nothing.
    const toml = 'name = "sync"\n' + c.toml + '[rag]\nadapter = "none"\n';
    write(toml);
    let storeAccepted = true;
    let storeMessage = "";
    try { loadDomainFromString(toml); } catch (e) { storeAccepted = false; storeMessage = (e as Error).message; }
    const run = spawnSync(process.execPath, [script, dir], { encoding: "utf8" });
    const out = String(run.stdout ?? "");
    assert(storeAccepted === c.accepted, "store: " + c.label + " (got " + storeAccepted + ")");
    assert(out.includes(c.field), "script: " + c.label + " names the problem (" + out.trim() + ")");
    assert(storeMessage.includes(c.field), "store: " + c.label + " names the problem (" + storeMessage + ")");
  }
  // The same falsy-section hole lived in [compaction] and [budget]: resolve()
  // dropped them on truthiness, so the store read "not set" while this script
  // rejected the same file. Both entry points must now agree.
  const falsySectionCases: Array<{ label: string; toml: string; field: string }> = [
    { label: "compaction = 0", toml: "compaction = 0\n", field: "must be a table" },
    { label: "compaction = false", toml: "compaction = false\n", field: "must be a table" },
    { label: "budget = 0", toml: "budget = 0\n", field: "must be a table" },
    { label: "budget = []", toml: "budget = []\n", field: "must be a table" },
  ];
  for (const c of falsySectionCases) {
    // Top-level key, so it must sit before [rag] or it lands inside that table.
    const toml = 'name = "sync"\n' + c.toml + '[rag]\nadapter = "none"\n';
    write(toml);
    let storeMessage = "";
    try { loadDomainFromString(toml); } catch (e) { storeMessage = (e as Error).message; }
    const run = spawnSync(process.execPath, [script, dir], { encoding: "utf8" });
    const out = String(run.stdout ?? "");
    assert(storeMessage.includes(c.field), "store rejects " + c.label + " naming the problem (" + storeMessage + ")");
    assert(run.status === 1, "script rejects " + c.label + " (got exit " + run.status + ")");
    assert(out.includes(c.field), "script rejects " + c.label + " naming the problem (" + out.trim() + ")");
  }

  // The reported line has to be the offending one. `lineOf` is a substring scan,
  // so a top-level `research = 0` in a file whose header comment says "research"
  // used to be blamed on that comment (or, before the fallback, on line 0).
  {
    const toml = [
      "# Research domain — this comment mentions research and budget on purpose.",
      'name = "sync"',
      'description = "a budget-aware research domain"',
      "research = 0",
      '[rag]',
      'adapter = "none"',
      "",
    ].join("\n");
    write(toml);
    const run = spawnSync(process.execPath, [script, dir], { encoding: "utf8" });
    const out = String(run.stdout ?? "");
    assert(run.status === 1, "script rejects the deep top-level key (got exit " + run.status + ")");
    assert(out.includes("sync.toml:4 "), "script blames line 4, the offending key (" + out.trim() + ")");
  }

  for (const c of researchCases) {
    const toml = researchPrefix + c.rule;
    write(toml);

    let storeAccepted = true;
    let storeMessage = "";
    try { loadDomainFromString(toml); } catch (e) { storeAccepted = false; storeMessage = (e as Error).message; }

    const run = spawnSync(process.execPath, [script, dir], { encoding: "utf8" });
    const scriptAccepted = run.status === 0;

    assert(storeAccepted === c.accepted, "store: [research] " + c.label + " (got " + storeAccepted + ")");
    assert(scriptAccepted === c.accepted, "script: [research] " + c.label + " (got exit " + run.status + ")");
    assert(storeAccepted === scriptAccepted, "both entry points agree: [research] " + c.label);
    // The rejection has to name the field in both places.
    if (!c.accepted) {
      const out = String(run.stdout ?? "");
      assert(storeMessage.includes(c.field), "store names the offending field: " + c.label + " (" + storeMessage + ")");
      assert(out.includes(c.field), "script names the offending field: " + c.label + " (" + out.trim() + ")");
    }
  }

  // The [research] key list carries the same drift risk as [compaction]'s. The
  // script derives its list from RESEARCH_BOUNDS, the same way store derives
  // RESEARCH_CONFIG_KEYS from RESEARCH_LIMITS, so read the bounds' names.
  {
    const src = readFileSync(script, "utf8");
    const match = src.match(/const RESEARCH_BOUNDS = \{([^\n]*)\};/);
    assert(match !== null, "script declares its research bounds (a rewrite of that line means updating this test)");
    const scriptKeys = [...(match?.[1] ?? "").matchAll(/(\w+)\s*:\s*\{\s*min\s*:/g)].map((m) => m[1]!);
    assert(
      JSON.stringify([...scriptKeys].sort()) === JSON.stringify([...RESEARCH_CONFIG_KEYS].sort()),
      "script and store name the same research keys (script: " + scriptKeys.join(", ") + ")",
    );
  }

  // The key list carries the same drift risk as the bound: a field added to the
  // store type but not the script would be rejected as unknown by the gate only.
  {
    const src = readFileSync(script, "utf8");
    const match = src.match(/const COMPACTION_KEYS = \[([^\]]*)\]/);
    assert(match !== null, "script declares its compaction key list (a rewrite of that line means updating this test)");
    const scriptKeys = (match?.[1] ?? "")
      .split(",")
      .map((k) => k.trim().replace(/^"|"$/g, ""))
      .filter(Boolean);
    assert(
      JSON.stringify([...scriptKeys].sort()) === JSON.stringify([...COMPACTION_CONFIG_KEYS].sort()),
      "script and store name the same keys (script: " + scriptKeys.join(", ") + ")",
    );
  }

  // Both sides name every unknown key in one message, not just the first.
  {
    const toml = 'name = "sync"\n[rag]\nadapter = "none"\n[compaction]\nmysteryOne = 1\nmysteryTwo = 2\n';
    write(toml);
    let storeMessage = "";
    try { loadDomainFromString(toml); } catch (e) { storeMessage = (e as Error).message; }
    const run = spawnSync(process.execPath, [script, dir], { encoding: "utf8" });
    const out = String(run.stdout ?? "");
    assert(storeMessage.includes('"mysteryOne"') && storeMessage.includes('"mysteryTwo"'),
      "store names every unknown key");
    assert(out.includes('"mysteryOne"') && out.includes('"mysteryTwo"'),
      "script names every unknown key");
    assert(run.status === 1, "script fails the multi-key case (got exit " + run.status + ")");
  }

  // An explicit directory that does not exist must fail, not skip: this script
  // is a blocking gate and a typo used to read as "nothing to check".
  {
    const missing = join(dir, "no-such-dir");
    const run = spawnSync(process.execPath, [script, missing], { encoding: "utf8" });
    const out = String(run.stdout ?? "");
    assert(run.status === 1, "missing directory exits 1 (got " + run.status + ")");
    assert(out.includes("domains path not found"), "missing directory names the problem");
    assert(out.includes(missing), "missing directory names the path");
  }

  // A real directory with nothing to check in it must fail for the same reason
  // a misspelled path does: an explicit target that yields no work is a caller
  // mistake, not a green gate.
  {
    const empty = mkdtempSync(join(tmpdir(), "ans-compaction-empty-"));
    try {
      const run = spawnSync(process.execPath, [script, empty], { encoding: "utf8" });
      const out = String(run.stdout ?? "");
      assert(run.status === 1, "empty directory exits 1 (got " + run.status + ")");
      assert(out.includes("no *.toml files in"), "empty directory names the problem");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  }

  // A file where a directory belongs must fail too, not throw a raw ENOTDIR.
  {
    const file = join(dir, "sync.toml");
    const run = spawnSync(process.execPath, [script, file], { encoding: "utf8" });
    const out = String(run.stdout ?? "");
    assert(run.status === 1, "file-as-directory exits 1 (got " + run.status + ")");
    assert(out.includes("not a directory"), "file-as-directory says what is wrong");
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`compaction rule sync: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
