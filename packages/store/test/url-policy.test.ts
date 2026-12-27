// golden cases: five-state truth table, canonicalVersion byte-equality,
// deny channel, atomic write, mtime reloader, strict-enum switch.
// Run: npx tsx packages/store/test/url-policy.test.ts

import { mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync, rmSync } from "node:fs";
import { join } from "node:path";
import { InvalidDomainNameError } from "../src/domain-name";
import {
  ENV_URL_ALLOWLIST,
  ENV_ALLOW_OVERRIDE,
  parseEnvOverrideSwitch,
  parseEnvHosts,
  canonicalizeHosts,
  mergeAllowlist,
  canonicalVersion,
  resolveUrlPolicy,
  resolvePolicyFromSchema,
  loadPolicyFromToml,
  atomicWriteFile,
  atomicWriteFileVerified,
  createDomainReloader,
  domainTomlPath,
  walkDomainChain,
  domainSourceVersions,
} from "../src/url-policy";

let passed = 0;
let failed = 0;
function assert(label: string, cond: boolean) {
  if (cond) { passed++; } else { failed++; console.error("FAIL: " + label); }
}

// --- canonical basics (D6) ---
assert("canonicalize trims/lowercases/sorts/dedupes",
  canonicalizeHosts(["B.com", " a.com", "A.COM", ""]).join(",") === "a.com,b.com");
assert("mergeAllowlist is a canonical union (append-only)",
  mergeAllowlist(["a.com"], ["B.com", "a.com"]).join(",") === "a.com,b.com");
assert("canonicalVersion stable regardless of input order/case",
  canonicalVersion(["B.com", "a.com"], ["x.com"]) === canonicalVersion(["A.COM", " b.com "], [" X.com"]));

// --- strict-enum switch (D7 state 5) ---
assert("switch accepts 1/true/0/false",
  parseEnvOverrideSwitch("1") && parseEnvOverrideSwitch("TRUE") &&
  !parseEnvOverrideSwitch("0") && !parseEnvOverrideSwitch(undefined));
{
  let threw = "";
  try { parseEnvOverrideSwitch("yes"); } catch (e) { threw = (e as Error).message; }
  assert("misset switch throws naming variable + value",
    threw.includes(ENV_ALLOW_OVERRIDE) && threw.includes("yes"));
}

// --- five-state truth table (D7) ---
const toml = ["ok.example.com"];
const s1 = resolveUrlPolicy({ tomlHosts: toml, env: {} as NodeJS.ProcessEnv });
assert("state1: TOML authoritative", s1.allow.join(",") === "ok.example.com" && s1.policyVersion.length === 64);

const s2 = resolveUrlPolicy({ tomlHosts: toml, env: { [ENV_URL_ALLOWLIST]: "evil.com" } as NodeJS.ProcessEnv });
assert("state2: env set, switch off -> env IGNORED", s2.envHostsIgnored && s2.allow.join(",") === "ok.example.com");
assert("state2: policy_version == state1", s2.policyVersion === s1.policyVersion);

const s3 = resolveUrlPolicy({ tomlHosts: toml, env: { [ENV_URL_ALLOWLIST]: "dev.example.org", [ENV_ALLOW_OVERRIDE]: "true" } as NodeJS.ProcessEnv });
assert("state3: switch on -> TOML union env",
  s3.allow.join(",") === "dev.example.org,ok.example.com" && s3.envHostsApplied === 1);
assert("state3: env participates in hash (drift visible)", s3.policyVersion !== s1.policyVersion);

const s4 = resolveUrlPolicy({ tomlHosts: toml, env: { [ENV_URL_ALLOWLIST]: "  ", [ENV_ALLOW_OVERRIDE]: "1" } as NodeJS.ProcessEnv });
assert("state4: empty env with switch on == state1", s4.allow.join(",") === s1.allow.join(","));
assert("state4 GOLDEN: policy_version byte-equal to state1 (no cache thrash)", s4.policyVersion === s1.policyVersion);

{
  let threw = "";
  try { resolveUrlPolicy({ tomlHosts: toml, env: { [ENV_ALLOW_OVERRIDE]: "maybe" } as NodeJS.ProcessEnv }); } catch (e) { threw = (e as Error).message; }
  assert("state5: unrecognized switch value -> fail-closed refuse", threw.includes(ENV_ALLOW_OVERRIDE) && threw.includes("maybe"));
}

// --- deny channel (D2) via schema ---
{
  const p = resolvePolicyFromSchema({ sources: { enabled: [], urlAllowlist: ["a.com"], urlDenylist: ["evil.com"] } }, {} as NodeJS.ProcessEnv);
  assert("deny channel resolved from schema", p.deny.join(",") === "evil.com");
  assert("deny participates in policy_version", p.policyVersion !== resolvePolicyFromSchema({ sources: { enabled: [], urlAllowlist: ["a.com"] } }, {} as NodeJS.ProcessEnv).policyVersion);
}

// --- TOML round-trip + urlDenylist through the loader ---
const tmpDir = join(process.cwd(), ".codex-tmp", "url-policy-test");
mkdirSync(tmpDir, { recursive: true });
const tomlPath = join(tmpDir, "dom.toml");
writeFileSync(tomlPath, [
  'name = "poltest"',
  "[skills]",
  'active = ["search"]',
  "[sources]",
  'enabled = ["tavily"]',
  'urlAllowlist = ["ok.example.com"]',
  'urlDenylist = ["evil.com"]',
  "[rag]",
  'adapter = "none"',
  "[hooks]",
  'toolWhitelist = ["ctx_execute"]',
  "",
].join("\n"), "utf8");
const lp = loadPolicyFromToml(tomlPath, {} as NodeJS.ProcessEnv);
assert("TOML round-trip: allow + deny both resolved",
  lp.allow.join(",") === "ok.example.com" && lp.deny.join(",") === "evil.com");

// --- atomic write (D4/D5) ---
const atomicPath = join(tmpDir, "policy.json");
atomicWriteFile(atomicPath, "{\"allow\":[]}");
assert("atomicWriteFile materializes content, no .tmp left",
  readFileSync(atomicPath, "utf8") === "{\"allow\":[]}" && !existsSync(atomicPath + ".tmp"));

// --- #774: a write the loader rejects never replaces the file ---
{
  const verifiedPath = join(tmpDir, "verified.toml");
  let seen = "";
  atomicWriteFileVerified(verifiedPath, "first", (tmp) => { seen = readFileSync(tmp, "utf8"); });
  assert("#774 verify reads the temp copy, then it becomes the file",
    seen === "first" && readFileSync(verifiedPath, "utf8") === "first" && !existsSync(verifiedPath + ".tmp"));

  let rejected = false;
  try {
    atomicWriteFileVerified(verifiedPath, "second", () => { throw new Error("loader says no"); });
  } catch { rejected = true; }
  assert("#774 a rejected write keeps the old bytes and leaves no temp file",
    rejected && readFileSync(verifiedPath, "utf8") === "first" && !existsSync(verifiedPath + ".tmp"));
}

// --- #774: one site, one spelling ---
assert("#774 a trailing dot in the env list is normalized, not rejected",
  parseEnvHosts("example.com., .Example.COM").join(",") === "example.com");
assert("#774 a dead entry in the env list is rejected and named with the reason",
  (() => {
    try { parseEnvHosts("ok.example.com,example..com"); return false; } catch (e) {
      const msg = (e as Error).message;
      return msg.includes("example..com") && msg.includes("empty label");
    }
  })());
assert("#774 canonicalize folds the trailing dot, so one site stays one entry",
  canonicalizeHosts(["example.com.", "example.com", ".example.com"]).join(",") === "example.com");
assert("#774 one site cannot produce two policy versions",
  canonicalVersion(["example.com."], []) === canonicalVersion(["example.com"], []));

// --- mtime reloader (D5) ---
const rel = createDomainReloader(tomlPath, undefined, { env: process.env, cwd: process.cwd() });
assert("reloader: unchanged mtime -> unchanged", rel().kind === "unchanged");
writeFileSync(tomlPath, readFileSync(tomlPath, "utf8").replace("ok.example.com", "ok2.example.com"), "utf8");
const future = Date.now() / 1000 + 2;
utimesSync(tomlPath, future, future);
const reloaded = rel();
assert("reloader: changed mtime -> reloaded schema",
  reloaded.kind === "reloaded" && (reloaded.schema.sources.urlAllowlist ?? []).join(",") === "ok2.example.com");
// #188: forceFirst returns the current file on the first probe even when the
// mtime matches the construction snapshot (per-request runtime built after an
// edit), then falls back to the normal unchanged contract.
const forcedRel = createDomainReloader(tomlPath, undefined, { forceFirst: true, env: process.env, cwd: process.cwd() });
const forced = forcedRel();
assert("reloader: forceFirst returns the current schema on the first probe",
  forced.kind === "reloaded" && (forced.schema.sources.urlAllowlist ?? []).join(",") === "ok2.example.com");
assert("reloader: forceFirst only forces the first probe", forcedRel().kind === "unchanged");
// --- hostname format validation (fail-closed at load, D7 equal strictness) ---
{
  let threw2 = "";
  try { parseEnvHosts("ok.example.com,https://evil.com"); } catch (e) { threw2 = (e as Error).message; }
  assert("env entry with scheme rejected, naming var + offending entry",
    threw2.includes(ENV_URL_ALLOWLIST) && threw2.includes("https://evil.com"));
}
assert("valid env host lists pass unchanged", parseEnvHosts(" A.com ,b.com ").join(",") === "a.com,b.com");

// --- bad TOML -> a FAILED probe, not a silent "unchanged" (#306) ---
writeFileSync(tomlPath, "not = [valid toml", "utf8");
const future2 = Date.now() / 1000 + 4;
utimesSync(tomlPath, future2, future2);
let warns = 0;
const origWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = ((chunk: unknown) => { warns++; return true; }) as typeof process.stderr.write;
const badProbe = rel();
process.stderr.write = origWrite;
// The old contract returned null here, which read exactly like "nothing
// changed" and let the caller keep enforcing a policy it could no longer read.
assert("reloader: bad TOML -> failed, not unchanged", badProbe.kind === "failed");
assert("reloader: failed probe carries the reason", badProbe.kind === "failed" && badProbe.reason.length > 0);
assert("reloader: bad TOML emits stderr WARN exactly once", warns === 1);
// A repaired file is picked up again: the failure is a state, not a latch.
writeFileSync(tomlPath, readFileSync(tomlPath, "utf8").replace("not = [valid toml", 'name = "policy-test"\n[rag]\nadapter = "none"'), "utf8");
const future3 = Date.now() / 1000 + 6;
utimesSync(tomlPath, future3, future3);
assert("reloader: repaired TOML -> reloaded again", rel().kind === "reloaded");

// --- source checkout: caller dirs beat the cwd convention ---
// The reloader's path must come from the same chain the loader used, or a
// checkout edit updates the loader and leaves the runtime watching the wrong dir.
{
  const savedEnv = process.env.ANS_DOMAINS_DIR;
  delete process.env.ANS_DOMAINS_DIR;
  const cwdDir = join(tmpDir, "checkout", "apps", "cli");
  const rootDir = join(tmpDir, "checkout", "domains");
  const cwdDomains = join(cwdDir, ".ans", "domains");
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(cwdDomains, { recursive: true });
  writeFileSync(join(rootDir, "default.toml"), 'name = "root"\n', "utf8");
  writeFileSync(join(cwdDomains, "default.toml"), 'name = "cwd"\n', "utf8");
  assert("domainTomlPath: caller dirs (repo root) beat the cwd convention",
    domainTomlPath(cwdDir, "default", [rootDir, cwdDomains], process.env) === join(rootDir, "default.toml"));
  assert("domainTomlPath: no dirs falls back to the cwd convention",
    domainTomlPath(cwdDir, "default", [], process.env) === join(cwdDomains, "default.toml"));
  if (savedEnv === undefined) delete process.env.ANS_DOMAINS_DIR;
  else process.env.ANS_DOMAINS_DIR = savedEnv;
}

// --- explicit env/cwd beat the live process environment ---
// The chain walker and the cache envelope must use the same env/cwd snapshot;
// a live process env pointing elsewhere is the regression this pins.
{
  const chainRoot = join(tmpDir, "chain");
  const explicitDir = join(chainRoot, "explicit");
  const decoyDir = join(chainRoot, "decoy");
  mkdirSync(explicitDir, { recursive: true });
  mkdirSync(decoyDir, { recursive: true });
  const chainToml = join(chainRoot, "main.toml");
  writeFileSync(chainToml, 'base = "parent"\nname = "main"\n', "utf8");
  writeFileSync(join(explicitDir, "parent.toml"), 'name = "explicit-parent"\n', "utf8");
  writeFileSync(join(decoyDir, "parent.toml"), 'name = "decoy-parent"\n', "utf8");
  const explicitEnv = { ANS_DOMAINS_DIR: explicitDir } as NodeJS.ProcessEnv;
  const previousDomainsDir = process.env.ANS_DOMAINS_DIR;
  process.env.ANS_DOMAINS_DIR = decoyDir;
  try {
    const walk = walkDomainChain(chainToml, [], explicitEnv, chainRoot);
    assert("chain walker: empty dirs falls back to the explicit env chain, not process.env",
      walk.probed.includes(join(explicitDir, "parent.toml")) &&
      !walk.probed.includes(join(decoyDir, "parent.toml")));
    const versions = domainSourceVersions(chainToml, [], { env: explicitEnv, cwd: chainRoot });
    assert("domainSourceVersions: same explicit env chain",
      versions.some((entry) => entry.path === join(explicitDir, "parent.toml")) &&
      !versions.some((entry) => entry.path === join(decoyDir, "parent.toml")));

    // The inline bug: `[]` used to mean "no search dirs" for the reloader
    // while the walker meant "the default chain", so the reloader failed to
    // resolve a base its own cache envelope claimed to watch.
    const full = (name: string, base?: string) => [
      'name = "' + name + '"',
      ...(base ? ['base = "' + base + '"'] : []),
      "[skills]",
      'active = ["search"]',
      "[sources]",
      'enabled = []',
      "[rag]",
      'adapter = "none"',
      "[hooks]",
      'toolWhitelist = ["search"]',
      "",
    ].join("\n");
    const reloadMain = join(chainRoot, "reload-main.toml");
    writeFileSync(reloadMain, full("reload-main", "parent"), "utf8");
    writeFileSync(join(explicitDir, "parent.toml"), full("explicit-parent"), "utf8");
    const reload = createDomainReloader(reloadMain, [], { env: explicitEnv, cwd: chainRoot, forceFirst: true });
    const reloaded = reload();
    assert("empty dirs reloader resolves the same explicit env chain as the walker",
      reloaded.kind === "reloaded");
  } finally {
    if (previousDomainsDir === undefined) delete process.env.ANS_DOMAINS_DIR;
    else process.env.ANS_DOMAINS_DIR = previousDomainsDir;
  }
}

// --- #722: a bad ANS_DOMAIN never reaches a path join ---
// It is rejected, not silently swapped for another domain: the plugin handler
// catches this and answers 400 with the same message the CLI prints.
{
  const savedDomain = process.env.ANS_DOMAIN;
  process.env.ANS_DOMAIN = "a/../../x";
  let thrown = "";
  try { domainTomlPath(tmpDir, undefined, [], process.env); } catch (e) { thrown = (e as Error).name; }
  if (savedDomain === undefined) delete process.env.ANS_DOMAIN;
  else process.env.ANS_DOMAIN = savedDomain;
  assert("domainTomlPath refuses a path-shaped ANS_DOMAIN",
    thrown === "InvalidDomainNameError");
}
{
  const dir = join(tmpDir, "base-chain");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "child.toml"), 'name = "child"\nbase = "../outside"\n', "utf8");
  let walk: { chain: string[] } | undefined;
  try { walk = walkDomainChain(join(dir, "child.toml"), [dir], process.env, dir); } catch { walk = undefined; }
  assert("a base with a path separator does not throw out of the chain walk",
    walk !== undefined && walk.chain.length === 1 && walk.chain[0] === join(dir, "child.toml"));
}
rmSync(tmpDir, { recursive: true, force: true });

console.log("url-policy tests: " + passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
