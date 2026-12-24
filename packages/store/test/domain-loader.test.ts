// Domain Loader test (G005). smol-toml parse + domain-schema resolve/validate.
// Self-check via assert-based demo (ponytail: no test framework).

import { parseDomainToml, loadDomainFromString, loadDomainByName, loadDomainByNameIn, loadDomainAtPath } from "../src/domain-loader";
import { InvalidDomainNameError } from "../src/domain-name";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

// derive the repo root from this file instead of a machine path.
// test/ -> store/ -> packages/ -> repo root (domains/ lives at the repo root).
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

let passed = 0, failed = 0;
function assert(cond: boolean, msg: string) {
  if (!cond) { failed++; console.error("FAIL: " + msg); return false; }
  passed++; return true;
}

function main() {
  // 1. parseDomainToml - basic parsing
  const toml = `
name = "code"
description = "Code development domain"

[settings]
language = "TypeScript"

[skills]
active = ["code-review", "testing"]

[sources]
enabled = ["exa", "tavily"]

[rag]
adapter = "none"

[hooks]
toolWhitelist = ["ctx_execute", "shell_command"]
`;
  const raw = parseDomainToml(toml);
  assert(raw.name === "code", "parseDomainToml: name = code");
  assert(raw.description === "Code development domain", "parseDomainToml: description");
  assert(raw.settings?.language === "TypeScript", "parseDomainToml: settings.language");
  assert(Array.isArray(raw.skills?.active), "parseDomainToml: skills.active is array");
  assert(raw.skills?.active?.[0] === "code-review", "parseDomainToml: skills.active[0]");
  assert(Array.isArray(raw.sources?.enabled), "parseDomainToml: sources.enabled is array");
  assert(raw.rag?.adapter === "none", "parseDomainToml: rag.adapter");
  assert(Array.isArray(raw.hooks?.toolWhitelist), "parseDomainToml: hooks.toolWhitelist is array");

  // 2. loadDomainFromString - resolve + validate (no inheritance)
  const schema = loadDomainFromString(toml);
  assert(schema.name === "code", "loadDomainFromString: name = code");
  assert(schema.settings.language === "TypeScript", "loadDomainFromString: settings preserved");
  assert(schema.skills.active.length === 2, "loadDomainFromString: skills.active length = 2");
  assert(schema.sources.enabled.length === 2, "loadDomainFromString: sources.enabled length = 2");
  assert(schema.rag.adapter === "none", "loadDomainFromString: rag.adapter = none");
  assert(schema.hooks.toolWhitelist.length === 2, "loadDomainFromString: toolWhitelist length = 2");

  // 3. loadDomainFromString - inheritance with deep-merge
  const baseToml = `
name = "base"
description = "Base domain"

[settings]
language = "TypeScript"
timeout = 5000

[skills]
active = ["base-skill"]

[sources]
enabled = ["exa"]

[rag]
adapter = "none"

[hooks]
toolWhitelist = ["shell_command"]
`;
  const derivedToml = `
name = "code"
base = "base"

[settings]
language = "Python"

[skills]
active = ["code-review"]

[sources]
enabled = ["exa", "tavily"]

[rag]
adapter = "none"

[hooks]
toolWhitelist = ["ctx_execute", "shell_command"]
`;
  const lookup = (name: string) => name === "base" ? parseDomainToml(baseToml) : undefined;
  const merged = loadDomainFromString(derivedToml, lookup);
  // settings: deep-merge (language overridden, timeout inherited)
  assert(merged.settings.language === "Python", "deep-merge: settings.language overridden by derived");
  assert((merged.settings as any).timeout === 5000, "deep-merge: settings.timeout inherited from base");
  // lists: entire replace (skills.active replaced, not merged)
  assert(merged.skills.active.length === 1, "replace lists: skills.active replaced by derived (length=1)");
  assert(merged.skills.active[0] === "code-review", "replace lists: skills.active[0] = code-review");
  assert(merged.sources.enabled.length === 2, "replace lists: sources.enabled replaced (length=2)");
  assert(merged.hooks.toolWhitelist.length === 2, "replace lists: toolWhitelist replaced (length=2)");

  // 4. validate - missing required fields should throw
  let threw = false;
  try {
    loadDomainFromString("description = \"missing name\"");
  } catch (e) {
    threw = true;
  }
  assert(threw, "loadDomainFromString throws on missing name");

  // 4b. #996: parseDomainToml must actually copy [research]. This is the exact
  // shape that left [entityAliases] unsettable: type + resolve() present, the
  // parser's whitelist missing.
  {
    const researchToml = 'name = "r"\n[rag]\nadapter = "none"\n[research]\nmaxSearches = 7\n';
    const parsed = parseDomainToml(researchToml);
    assert(parsed.research?.maxSearches === 7, "parseDomainToml copies [research] (not just the type)");
    const resolved = loadDomainFromString(researchToml);
    assert(resolved.research?.maxSearches === 7, "loadDomainFromString keeps [research] end to end");
    assert(parseDomainToml('name = "p"\n[rag]\nadapter = "none"\n').research === undefined,
      "parseDomainToml leaves research undefined when the section is absent");
  }

  // 5. validate - missing rag.adapter should throw
  threw = false;
  try {
    loadDomainFromString(`
name = "test"

[skills]
active = []

[sources]
enabled = []

[hooks]
toolWhitelist = []
`);
  } catch (e) {
    threw = true;
  }
  assert(threw, "loadDomainFromString throws on missing rag.adapter");

  console.log("--- Domain Loader tests: " + passed + " passed, " + failed + " failed ---");
  if (failed > 0) process.exit(1);
}

// decision 4A: loadDomainByName from convention directory.
async function testLoadByName() {
  // Load default.toml from domains/ directory.
  try {
    const schema = loadDomainByName("default", REPO_ROOT);
    assert(schema.name === "default", "loadDomainByName: name = default");
    assert(schema.sources.enabled.length === 3, "loadDomainByName: 3 sources enabled");
    // #605: the shipped default whitelists exactly the two internal agent tools.
    assert(schema.hooks.toolWhitelist.length === 2, "loadDomainByName: 2 hooks");
    assert(schema.hooks.toolWhitelist.includes("search"), "loadDomainByName: search whitelisted");
    assert(schema.hooks.toolWhitelist.includes("fetch"), "loadDomainByName: fetch whitelisted");
  } catch (e: any) {
    assert(false, "loadDomainByName default: " + e.message);
  }

  // Load research.toml — should have 2 sources (exa + tavily only).
  try {
    const schema = loadDomainByName("research", REPO_ROOT);
    assert(schema.name === "research", "loadDomainByName: name = research");
    assert(schema.sources.enabled.length === 2, "loadDomainByName: 2 sources (exa+tavily)");
    assert(schema.sources.enabled.includes("exa"), "research includes exa");
    assert(schema.sources.enabled.includes("tavily"), "research includes tavily");
    assert(!schema.sources.enabled.includes("anysearch"), "research excludes anysearch");
    assert(!schema.skills.active.includes("atomcode-research"), "research drops the removed atomcode skill");
  } catch (e: any) {
    assert(false, "loadDomainByName research: " + e.message);
  }

  // #996: the loader copies keys by whitelist, so a key it forgets is invisible
  // to every later stage. Assert the shipped research domain both arms the tier
  // and carries no dead [settings] keys a reader would trust.
  try {
    const schema = loadDomainByName("research", REPO_ROOT);
    assert(schema.research !== undefined, "research.toml declares [research] (the tier switch survives the parser)");
    assert(schema.research?.maxSearches === undefined && schema.research?.maxNoNewStreak === undefined,
      "research.toml leaves both caps to the defaults");
    assert(schema.settings.depth === undefined, "research.toml drops the unread settings.depth key");
    assert(schema.settings.language === undefined, "research.toml drops the unread settings.language key");
  } catch (e) {
    assert(false, "loadDomainByName research [research]: " + (e instanceof Error ? e.message : String(e)));
  }

  // The other two shipped domains must stay off the tier — declaring the section
  // is the switch, so their output stays byte-identical to before.
  for (const name of ["default", "docs"]) {
    try {
      const schema = loadDomainByName(name, REPO_ROOT);
      assert(schema.research === undefined, name + ".toml declares no [research] section");
      assert(schema.settings.language === undefined, name + ".toml drops the unread settings.language key");
      assert(schema.settings.depth === undefined, name + ".toml drops the unread settings.depth key");
    } catch (e) {
      assert(false, "loadDomainByName " + name + " dead keys: " + (e instanceof Error ? e.message : String(e)));
    }
  }

  // Non-existent domain should throw with available list.
  let threw = false;
  try {
    loadDomainByName("nonexistent", REPO_ROOT);
  } catch (e: any) {
    threw = true;
    assert(e.message.includes("not found"), "error message contains 'not found'");
  }
  assert(threw, "nonexistent domain throws");

  // #722: a path-shaped name is refused before the filesystem is touched. The
  // old check lived only in `ans domain`, so env/config reached the join.
  for (const bad of ["../x", "a/../../x", "a\\b", ".", "..", "   ", "a\0b"]) {
    let invalid = false;
    try {
      loadDomainByName(bad, REPO_ROOT);
    } catch (e) {
      invalid = e instanceof InvalidDomainNameError;
    }
    assert(invalid, "loadDomainByName(" + JSON.stringify(bad) + ") throws InvalidDomainNameError");
  }
  let invalidIn = false;
  try {
    loadDomainByNameIn("../x", [join(REPO_ROOT, "domains")]);
  } catch (e) {
    invalidIn = e instanceof InvalidDomainNameError;
  }
  assert(invalidIn, "loadDomainByNameIn refuses a path-shaped name");

  // #722: a bad `base` is a config fault, not an invalid request: the loader
  // keeps the Domain schema wording instead of throwing InvalidDomainNameError.
  {
    const dir = mkdtempSync(join(os.tmpdir(), "ans-722-base-"));
    try {
      writeFileSync(join(dir, "child.toml"), 'name = "child"\nbase = "../outside"\n', "utf8");
      let message = "";
      try {
        loadDomainByNameIn("child", [dir]);
      } catch (e: any) {
        message = e.message;
      }
      assert(message.includes("Domain schema: Base domain not found"), "bad base keeps the Domain schema contract");
      assert(!(message.includes("名字不合法")), "a bad base is not reported as an invalid requested name");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // #774: the temp copy is checked before the rename, so a `base` has to resolve
  // against the domains dir the real file will live in — not the temp path's own
  // directory, and not "no chain at all".
  {
    const dir = mkdtempSync(join(os.tmpdir(), "ans-774-tmpbase-"));
    try {
      writeFileSync(join(dir, "parent.toml"), 'name = "parent"\n[settings]\ntimeout = 7000\n[rag]\nadapter = "none"\n', "utf8");
      const tmp = join(dir, "child.toml.tmp");
      writeFileSync(tmp, 'name = "child"\nbase = "parent"\n', "utf8");
      const loaded = loadDomainAtPath(tmp, [dir]);
      assert(loaded.settings.timeout === 7000, "loadDomainAtPath resolves base against the domains chain");
      let message = "";
      try { loadDomainAtPath(tmp, []); } catch (e: any) { message = e.message; }
      assert(message.includes("Base domain not found"), "loadDomainAtPath with no chain cannot resolve base");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log("--- loadDomainByName tests done ---");
}

testLoadByName().then(() => main()).catch((e) => { console.error(e); process.exit(1); });
