// MCP server factory tests: per-call factory identity, cold-HOME boot
// (explicit ANS_DB_PATH and the HOME-derived default), and the kernel JSON
// schema signatures buildServer hands to the SDK. Tool registration itself is
// asserted over tools/list in sdk-v2-schema.test.ts.

import { buildServer, createDefaultEngine } from "../src/server.js";
import { mkdtempSync, realpathSync, rmSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { KernelJsonSchemas } from "@anysearch-cli/kernel";
import type { CompositionResult } from "@anysearch-cli/kernel";
import type { RetrieverPort, Query } from "@anysearch-cli/kernel";
import { hostDomainsDirs, loadDomainByNameIn } from "@anysearch-cli/store";
import type { SessionStore, MemoryHit } from "@anysearch-cli/store";
import type { FusedEnvelope } from "@anysearch-cli/retriever";

let passed = 0;
let failed = 0;

function assert(cond: boolean, msg: string) {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error("FAIL: " + msg);
  }
}

// Mock engine: no real providers, avoids API key requirement.
const mockRetriever: RetrieverPort = {
  search: async (_q: Query): Promise<FusedEnvelope> => ({
    results: [],
    answers: [],
    metadata: { providersQueried: [], providersFailed: [], providersCancelled: [], elapsedMs: 0, outcome: "empty" },
  }),
};
const mockStore: SessionStore = {
  createSession: async (_d: string) => ({ id: "test-session", domain: _d, createdAt: new Date().toISOString() }),
  ensureSession: async () => {},
  append: async () => {},
  searchFts5: async (_s: string | null, _q: string, _l?: number): Promise<MemoryHit[]> => [],
  searchMemory: async (_q: string, _l?: number): Promise<MemoryHit[]> => [],
  saveResults: async () => {},
  saveAnchor: async () => {},
  getAnchors: async () => [],
};
// The engine type names the concrete store (the assembly root is the one place
// that knows the implementation), so a hand-built double is cast here.
const mockEngine = { retriever: mockRetriever, store: mockStore } as unknown as CompositionResult;

// Factory pattern: each call returns a fresh server. Non-null / typeof checks
// were removed here — the McpServer return type guarantees them, and the real
// registration evidence (5 tools over tools/list) lives in sdk-v2-schema.test.ts.
const server2 = buildServer(mockEngine);
const server3 = buildServer(mockEngine);
assert(server2 !== server3, "buildServer() returns new instance each call (factory pattern)");

// #605: the package domains copy is generated at build time, so a source
// checkout falls back to the repo root. The fallback must not fire for an
// installed package, whose ../../../domains is <prefix>/node_modules/domains.
{
  // macOS tmpdir is /var → /private/var; resolve once so path assertions and
  // the cwd argument see the same spelling.
  const box = realpathSync(mkdtempSync(join(tmpdir(), "ans-mcp-root-domains-")));
  try {
    // The chain takes cwd as an argument, so this block never needs the global
    // process.chdir: a global cwd change would race a lazy module import in the
    // same process and resolve it against this throwaway directory.
    const sourceSelf = join(box, "apps", "mcp", "dist");
    mkdirSync(sourceSelf, { recursive: true });
    mkdirSync(join(box, ".git"), { recursive: true });
    mkdirSync(join(box, "domains"), { recursive: true });
    writeFileSync(join(box, "package.json"), '{"name":"anysearch-cli"}');
    writeFileSync(join(box, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
    writeFileSync(join(box, "domains", "docs.toml"), [
      'name = "docs"',
      'description = "test docs domain"',
      "",
      "[settings]",
      'language = "TypeScript"',
      "",
      "[skills]",
      'active = ["search"]',
      "",
      "[sources]",
      "enabled = []",
      "",
      "[rag]",
      'adapter = "none"',
      "",
      "[hooks]",
      'toolWhitelist = ["search", "fetch"]',
    ].join("\n") + "\n");

    const sourceDirs = hostDomainsDirs(sourceSelf, {}, box);
    assert(sourceDirs.includes(join(sourceSelf, "..", "domains")), "the package domains dir stays in the chain");
    assert(sourceDirs.includes(join(box, "domains")), "the monorepo layout adds the repo-root domains fallback");
    assert(
      sourceDirs.indexOf(join(box, "domains")) < sourceDirs.indexOf(join(sourceSelf, "..", "domains")),
      "the committed root comes before the generated package copy",
    );
    assert(loadDomainByNameIn("docs", sourceDirs).name === "docs", "the fallback loads a repo-root TOML");

    const envDirs = hostDomainsDirs(sourceSelf, { ANS_DOMAINS_DIR: join(box, "domains") }, box);
    assert(envDirs[0] === join(box, "domains"), "an explicit ANS_DOMAINS_DIR stays at the chain head");

    mkdirSync(join(box, ".ans", "domains"), { recursive: true });
    writeFileSync(join(box, ".ans", "domains", "own.toml"), 'name = "own"\ndescription = "operator domain"\n');
    const ownDirs = hostDomainsDirs(sourceSelf, {}, box);
    assert(ownDirs.includes(join(box, ".ans", "domains")), "the operator's .ans/domains stays in the chain");
    assert(ownDirs.includes(join(box, "domains")), "the repo root still joins after it");

    const otherCwd = join(box, "other-project");
    mkdirSync(otherCwd, { recursive: true });
    const cwdDirs = hostDomainsDirs(sourceSelf, {}, otherCwd);
    assert(cwdDirs.includes(join(otherCwd, ".ans", "domains")),
      "an explicit cwd replaces the live process cwd in the chain");

    const bundleSelf = join(box, "apps", "cli", "mcp", "dist");
    mkdirSync(bundleSelf, { recursive: true });
    const bundleDirs = hostDomainsDirs(bundleSelf, {}, box);
    assert(bundleDirs.includes(join(box, "domains")), "the bundled ans-mcp entry finds the repo root too");
    assert(loadDomainByNameIn("docs", bundleDirs).name === "docs", "the bundled entry loads a repo-root TOML");

    const packagedSelf = join(box, "node_modules", "@anysearch-cli", "mcp", "dist");
    mkdirSync(join(box, "node_modules", "domains"), { recursive: true });
    writeFileSync(join(box, "node_modules", "domains", "default.toml"), 'name = "default"\ndescription = "decoy"\n');
    const packagedDirs = hostDomainsDirs(packagedSelf, {}, box);
    assert(!packagedDirs.includes(join(box, "node_modules", "domains")), "an installed package does not read node_modules/domains");
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}

// Test 4 (regression): buildServer without an engine must
// boot from a COLD HOME - a temp dir with no ~/.ans parent - proving the
// resolveDbPath mkdir guard exists. Removing the guard turns this red.
{
  const coldHome = mkdtempSync(join(tmpdir(), "ans-mcp-cold-"));
  const coldDb = join(coldHome, "nested", "missing", "ans.db"); // parents absent
  const prevDb = process.env.ANS_DB_PATH;
  const prevProfile = process.env.USERPROFILE;
  const prevHome = process.env.HOME;
  process.env.ANS_DB_PATH = coldDb;
  process.env.USERPROFILE = coldHome;
  process.env.HOME = coldHome;
  try {
    const server4 = buildServer();
    assert(server4 !== undefined, "buildServer() boots with cold HOME (no ~/.ans)");
    assert(existsSync(dirname(coldDb)), "cold boot created the DB parent directory");
  } catch (e) {
    assert(false, "buildServer() cold-HOME boot crashed: " + (e as Error).message);
  } finally {
    if (prevDb === undefined) delete process.env.ANS_DB_PATH; else process.env.ANS_DB_PATH = prevDb;
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    // best-effort: the store keeps the sqlite handle open (Windows file lock)
    try { rmSync(coldHome, { recursive: true, force: true }); } catch { /* OS temp */ }
  }
}


// Test 5 (regression): this pins the cold-boot requirement -
// proving boot works with a COLD HOME (no ~/.ans) via the DEFAULT path - i.e.
// with ANS_DB_PATH UNSET, so resolveDbPath derives ~/.ans/ans.db from
// USERPROFILE/HOME. Test 4 sets ANS_DB_PATH, which short-circuits that derivation
// and therefore only proves the mkdir guard for an explicitly given path.
{
  const coldHome = mkdtempSync(join(tmpdir(), "ans-mcp-defhome-"));
  const expectedParent = join(coldHome, ".ans");
  const expectedDb = join(expectedParent, "ans.db");
  const prevDb = process.env.ANS_DB_PATH;
  const prevProfile = process.env.USERPROFILE;
  const prevHome = process.env.HOME;
  delete process.env.ANS_DB_PATH; // force the HOME-derived default path
  process.env.USERPROFILE = coldHome;
  process.env.HOME = coldHome;
  try {
    assert(
      process.env.ANS_DB_PATH === undefined,
      "precondition: ANS_DB_PATH unset so the HOME-derived default path is exercised"
    );
    const server5 = buildServer();
    assert(server5 !== undefined, "buildServer() boots with a cold HOME via the default path");
    assert(
      existsSync(expectedParent),
      "cold-HOME default boot created ~/.ans (mkdir guard on the derived path)"
    );
    assert(
      existsSync(expectedDb),
      "cold-HOME default boot created the DB file at ~/.ans/ans.db"
    );
    assert(
      !existsSync(join(expectedParent, "anysearch.db")),
      "cold-HOME default boot did not create the old ~/.ans/anysearch.db"
    );
  } catch (e) {
    assert(false, "buildServer() cold-HOME default-path boot crashed: " + (e as Error).message);
  } finally {
    if (prevDb === undefined) delete process.env.ANS_DB_PATH; else process.env.ANS_DB_PATH = prevDb;
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    try { rmSync(coldHome, { recursive: true, force: true }); } catch { /* OS temp */ }
  }
}

// Kernel JSON schemas still carry the keyword signatures buildServer hands to
// the SDK (minLength / enum-anyOf / required), so a regression dropping them
// from KernelJsonSchemas is caught here. The fromJsonSchema wire path and the
// tool registration are asserted in sdk-v2-schema.test.ts.
const searchSchema = KernelJsonSchemas.search_web as {
  required?: string[];
  properties?: Record<string, { minLength?: number; anyOf?: Array<{ const?: string }> }>;
};
assert(searchSchema.required?.includes("query") ?? false, "plain search_web requires query");
const searchQuery = searchSchema.properties?.query;
assert(searchQuery?.minLength === 1, "plain search_web query has minLength=1 (AJV rejects empty)");

const researchSchema = KernelJsonSchemas.research_web as {
  required?: string[];
  properties?: Record<string, { anyOf?: Array<{ const?: string }> }>;
};
assert(researchSchema.required?.includes("question") ?? false, "plain research_web requires question");
const researchDepth = researchSchema.properties?.depth?.anyOf ?? [];
const depthValues = researchDepth.map((v) => v.const).sort();
assert(
  JSON.stringify(depthValues) === JSON.stringify(["brief", "deep", "standard"]),
  "plain research_web depth enum=brief/standard/deep (got " + JSON.stringify(depthValues) + ")"
);

// #722: the MCP entry resolves ANS_DOMAIN at startup. A path-shaped name must
// stop the build as an invalid name, not as an unreadable TOML.
{
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-domain-name-"));
  const keys = ["HOME", "USERPROFILE", "ANS_DOMAIN", "ANS_DB_PATH", "ANS_DOMAINS_DIR"] as const;
  const saved: Record<string, string | undefined> = {};
  for (const key of keys) saved[key] = process.env[key];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.ANS_DOMAIN = "a/../../x";
  delete process.env.ANS_DB_PATH;
  delete process.env.ANS_DOMAINS_DIR;
  try {
    let message = "";
    try { createDefaultEngine(); } catch (e) { message = e instanceof Error ? e.message : String(e); }
    assert(message.includes("名字不合法"),
      "MCP: a path-shaped ANS_DOMAIN is refused as an invalid name (got " + JSON.stringify(message) + ")");
    assert(!message.includes("配置读不出来"), "MCP: the message does not blame the TOML");
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(home, { recursive: true, force: true });
  }
}

// #975: an unset ANS_DOMAIN still means the `default` convention. The CLI/MCP
// drift this ticket removed was `declaredName`: MCP used to build no domain at
// all, so `domainName` was undefined. It is `default` now, and the same TOML
// applies.
{
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-default-domain-"));
  const keys = ["HOME", "USERPROFILE", "ANS_DOMAIN", "ANS_DB_PATH", "ANS_DOMAINS_DIR"] as const;
  const saved: Record<string, string | undefined> = {};
  for (const key of keys) saved[key] = process.env[key];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.ANS_DOMAIN;
  process.env.ANS_DB_PATH = join(home, "ans.db");
  delete process.env.ANS_DOMAINS_DIR;
  try {
    const engine = createDefaultEngine();
    try {
      assert(engine.domainName === "default",
        "MCP with no declared domain runs the `default` domain (got " + JSON.stringify(engine.domainName) + ")");
      assert(engine.domainDeclared === false, "MCP: the default convention is not a declaration");
    } finally {
      engine.store.close?.();
      engine.observation.close();
    }
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(home, { recursive: true, force: true });
  }
}

console.log("--- MCP server tests: " + passed + " passed, " + failed + " failed ---");
if (failed > 0) process.exit(1);
