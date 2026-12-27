// Which hosts the PreToolUse hook refuses, and which it only asks about.
//
// Three cases used to disagree with the in-process gate: a URL written in
// `verticalDomain` was never scanned, and a cached allow/deny entry written in
// another case or with a leading dot never matched. All three are decisions the
// hook has to get right before the call leaves the machine.
//
// Run: npx tsx apps/plugin/test/url-gate-policy.test.ts

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalVersion } from "@anysearch-cli/store";
import { makePreToolUseDecision } from "../src/hooks/preheat.js";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log("  PASS " + name); } catch (e) {
    failed++;
    console.error("  FAIL " + name + ": " + (e instanceof Error ? e.message : String(e)));
  }
}

const DEAD = "http://127.0.0.1:1"; // nothing listens; connection refused fast
const prevEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  ANS_SERVER_URL: process.env.ANS_SERVER_URL,
  ANS_SERVER_TOKEN: process.env.ANS_SERVER_TOKEN,
  ANS_SERVER_REGISTRY: process.env.ANS_SERVER_REGISTRY,
};
const prevCwd = process.cwd();
const dir = mkdtempSync(join(tmpdir(), "ans-url-policy-"));
process.chdir(dir);
mkdirSync(join(dir, ".ans"), { recursive: true });
writeFileSync(join(dir, ".ans", "config.toml"), "", "utf8");
const fakeHome = join(dir, "home");
mkdirSync(fakeHome, { recursive: true });
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
process.env.ANS_SERVER_URL = DEAD;
process.env.ANS_SERVER_TOKEN = "url-policy-test";
delete process.env.ANS_SERVER_REGISTRY;

// The declaration the cache is materialized from: its version is what makes the
// cache provably still applicable, so the fixture needs one.
const domainToml = join(realpathSync(dir), ".ans", "domains", "default.toml");
mkdirSync(join(realpathSync(dir), ".ans", "domains"), { recursive: true });
writeFileSync(domainToml, 'name = "default"\n[rag]\nadapter = "none"\n', "utf8");
function tomlVersion(): string {
  const s = statSync(domainToml);
  return s.mtimeMs + ":" + s.ctimeMs;
}

/** A cache envelope the hook will accept: right shape, right project, right files. */
function useCache(allow: string[], deny: string[]) {
  const policy = { allow, deny, policy_version: canonicalVersion(allow, deny) };
  mkdirSync(join(realpathSync(dir), ".ans"), { recursive: true });
  writeFileSync(
    join(realpathSync(dir), ".ans", "policy.json"),
    JSON.stringify({
      ...policy,
      materialized_at: new Date().toISOString(),
      project_root: realpathSync(dir),
      domain_name: "default",
      sources: [{ path: domainToml, version: tomlVersion() }],
    }),
    "utf8",
  );
}

function decide(toolName: string, toolInput: Record<string, unknown>) {
  return makePreToolUseDecision({
    event: "PreToolUse",
    toolName,
    toolInput,
    projectPath: dir,
    sessionId: "s1",
  });
}

async function main() {
  useCache(["good.example"], ["bad.example"]);

  await test("a URL in verticalDomain is judged (used to be skipped entirely)", async () => {
    const d = await decide("mcp__anysearch__search_web", {
      query: "季度财报",
      verticalDomain: "https://bad.example/x",
    });
    assert.equal(d.permission, "deny", "a denied host written in a field that leaves the machine must be denied");
    assert.ok(d.permissionReason?.includes("bad.example"), d.permissionReason);
    assert.ok(d.permissionReason?.includes("工具参数"), "the reason says the host came from a tool field, not the user's words");
  });

  await test("a URL in verticalSubDomain is judged too", async () => {
    const d = await decide("mcp__anysearch__research_web", {
      question: "季度财报",
      verticalSubDomain: "https://bad.example/x",
    });
    assert.equal(d.permission, "deny");
  });

  await test("a dotted vertical id is not a site", async () => {
    useCache(["good.example"], []);
    // `finance.news` is a real sub-domain id; the last label is a real TLD,
    // so a bare-host read would ask on every finance news search.
    const d = await decide("mcp__anysearch__search_web", {
      query: "财经新闻",
      verticalDomain: "finance",
      verticalSubDomain: "finance.news",
    });
    assert.equal(d.permission, undefined, "finance.news is a routing id, not a site");
  });

  await test("an allowlist entry in another case still allows", async () => {
    useCache(["GOOD.EXAMPLE"], []);
    const d = await decide("mcp__anysearch__search_web", { query: "看 https://good.example/x" });
    assert.equal(d.permission, undefined, "host matching folds case, so the entry must match");
  });

  await test("a deny entry with a leading dot still denies", async () => {
    useCache(["good.example"], [".bad.example"]);
    const d = await decide("mcp__anysearch__search_web", { query: "看 https://bad.example/x" });
    assert.equal(d.permission, "deny", "`.bad.example` names bad.example, so the entry must match");
  });

  await test("deny is checked across every host, not just the first that asks", async () => {
    useCache(["good.example"], ["bad.example"]);
    const d = await decide("mcp__anysearch__search_web", {
      query: "对比 https://other.example/a 和 https://bad.example/x",
    });
    assert.equal(d.permission, "deny", "an ask on the first host must not let a later denied host through");
    assert.ok(d.permissionReason?.includes("bad.example"), d.permissionReason);
  });

  await test("an empty allow list is no domain cap, and deny still applies", async () => {
    useCache([], ["bad.example"]);
    const denied = await decide("mcp__anysearch__search_web", { query: "看 https://bad.example/x" });
    assert.equal(denied.permission, "deny", "deny needs no allow list to work");
    const free = await decide("mcp__anysearch__search_web", { query: "看 https://whatever.example/x" });
    assert.equal(free.permission, undefined, "an empty allow list caps nothing, so there is nothing to ask");
  });

  await test("a bare domain in the query still asks when it is not on the list", async () => {
    useCache(["good.example"], []);
    const d = await decide("mcp__anysearch__search_web", { query: "查 https://other.example/a" });
    assert.equal(d.permission, "ask");
  });

  process.chdir(prevCwd);
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows keeps the cwd handle for a moment */ }
  for (const [key, value] of Object.entries(prevEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

process.on("exit", () => {
  console.log("  url-gate-policy: " + passed + " passed, " + failed + " failed");
  if (failed > 0) process.exitCode = 1;
});

main();
