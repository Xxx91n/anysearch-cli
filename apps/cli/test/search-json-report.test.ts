// #831 — `ans search --json` reads the same report as the MCP tools.
//
// What this pins:
//   - the document's keys and their order are the frozen CLI contract, with no
//     field borrowed from the MCP text half (`totalResults`, `showing`,
//     `answersAvailable`, `providerAnswers`, `citations`, `providerErrorHints`);
//   - requestTimeoutMs and deadlineMs are the same number;
//   - the env-gated fusion snapshot is still last and still opt-in;
//   - stdout is exactly the pretty JSON document (byte purity).
//
// The byte-for-byte serializer receipt lives in
// packages/retriever/test/search-report.test.ts; this file proves the command
// is wired to it.
//
// Run: pnpm --filter @anysearch-cli/cli test

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeAnySearch } from "./helpers/fake-anysearch";

const dir = mkdtempSync(join(tmpdir(), "ans-831-json-"));
const domainsDir = join(dir, "domains");
mkdirSync(domainsDir, { recursive: true });
const ENV_KEYS = [
  "ANS_DB_PATH",
  "ANS_DOMAINS_DIR",
  "ANS_DOMAIN",
  "ANS_PROVIDERS",
  "ANS_ALLOW_ENV_OVERRIDE",
  "USERPROFILE",
  "HOME",
  "ANYSEARCH_ENDPOINT",
  "ANYSEARCH_API_KEY",
  "TAVILY_API_KEY",
  "EXA_API_KEY",
  "ANS_ARM_SNAPSHOT",
  "ANS_EVAL_REQUEST_TIMEOUT_MS",
];
const previousEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
process.env.ANS_DB_PATH = join(dir, "cli.db");
process.env.ANS_DOMAINS_DIR = domainsDir;
process.env.ANS_DOMAIN = "json";
process.env.ANS_PROVIDERS = "anysearch";
process.env.ANS_ALLOW_ENV_OVERRIDE = "0";
process.env.USERPROFILE = dir;
process.env.HOME = dir;
process.env.ANYSEARCH_API_KEY = "";
process.env.TAVILY_API_KEY = "";
process.env.EXA_API_KEY = "";
delete process.env.ANS_ARM_SNAPSHOT;
delete process.env.ANS_EVAL_REQUEST_TIMEOUT_MS;

writeFileSync(join(domainsDir, "json.toml"), [
  'name = "json"',
  "[sources]",
  'enabled = ["anysearch"]',
  'urlAllowlist = ["example.com"]',
  "[rag]",
  'adapter = "none"',
  "",
].join("\n"), "utf8");

const MARKDOWN = [
  "## Search Results (1 results, 2ms)",
  "",
  "### 1. The only result",
  "- **URL**: https://example.com/one",
  "- a result the domain gate lets through",
  "",
].join("\n");

// The historical key order, top to bottom. `fusion` is env-gated and appended.
const LEGACY_KEYS = [
  "query",
  "mode",
  "requestTimeoutMs",
  "deadlineMs",
  "results",
  "providersFailed",
  "providersQueried",
  "providersCancelled",
  "partial",
  "providerElapsedMs",
  "providerErrorClasses",
  "providerBuildErrors",
  "credentialSources",
  "answers",
  "sufficiency",
  "attribution",
  "abstain",
  "outcome",
  "vertical",
];

// Spawn the built entrypoint, not `runSearch`: an in-process stdout patch also
// catches the test reporter's writes (`search-deadline.test.ts` hit the same
// trap), and --json's whole contract is about stdout purity.
function spawnCli(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const { promise, resolve } = Promise.withResolvers<{ code: number | null; out: string; err: string }>();
  const child = spawn(process.execPath, [cli, ...args], {
    env: { ...process.env, HOME: dir, USERPROFILE: dir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { out += chunk; });
  child.stderr.on("data", (chunk: string) => { err += chunk; });
  child.on("close", (code) => resolve({ code, out, err }));
  return promise;
}

test.after(() => {
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best effort */ }
});

test("--json is the frozen CLI document and nothing from the MCP halves", async () => {
  delete process.env.ANS_ARM_SNAPSHOT;
  const stub = await startFakeAnySearch(MARKDOWN);
  process.env.ANYSEARCH_ENDPOINT = stub.endpoint;
  try {
    const r = await spawnCli(["search", "q", "--json"]);
    assert.equal(r.code, 0, r.err + r.out);
    const doc = JSON.parse(r.out);

    assert.deepEqual(Object.keys(doc), LEGACY_KEYS, "the CLI's keys and their order are the contract");
    for (const key of ["totalResults", "showing", "answersAvailable", "providerAnswers", "citations", "providerErrorHints", "interrupted"]) {
      assert.equal(key in doc, false, key + " belongs to the MCP text half, not --json");
    }

    assert.equal(doc.query, "q");
    assert.equal(doc.mode, "fast");
    assert.equal(doc.requestTimeoutMs, 4000);
    assert.equal(doc.deadlineMs, 4000, "both names carry the one budget");
    assert.equal(doc.results.length, 1);
    assert.equal(doc.results[0].url, "example.com/one", "results still travel in the normalized form");
    assert.deepEqual(doc.providersFailed, []);
    assert.deepEqual(doc.providersQueried, ["anysearch"]);
    assert.deepEqual(doc.providersCancelled, []);
    assert.equal(doc.partial, false);
    assert.equal(typeof doc.providerElapsedMs.anysearch, "number");
    assert.deepEqual(doc.providerErrorClasses, {});
    assert.deepEqual(doc.providerBuildErrors, {});
    assert.equal(doc.credentialSources.status, "resolved");
    assert.equal(doc.credentialSources.anysearch, "none");
    assert.deepEqual(doc.answers, []);
    assert.ok(doc.sufficiency !== null && typeof doc.sufficiency === "object", "the sufficiency signal still rides --json");
    assert.equal(doc.attribution.schema, "anysearch/attribution-report@1", "attribution still rides --json");
    assert.equal(doc.abstain, null);
    assert.equal(doc.outcome, "answer");
    assert.equal(doc.vertical, null);

    // Byte purity: stdout is exactly the pretty document, nothing before or after.
    assert.equal(r.out, JSON.stringify(doc, null, 2) + "\n");
  } finally {
    await stub.close();
  }
});

test("the fusion snapshot stays env-gated and stays last", async () => {
  const stub = await startFakeAnySearch(MARKDOWN);
  process.env.ANYSEARCH_ENDPOINT = stub.endpoint;
  process.env.ANS_ARM_SNAPSHOT = "1";
  try {
    const r = await spawnCli(["search", "q", "--json"]);
    assert.equal(r.code, 0, r.err + r.out);
    const doc = JSON.parse(r.out);
    assert.deepEqual(Object.keys(doc), [...LEGACY_KEYS, "fusion"]);
    assert.equal(doc.fusion.instance, "web", "the eval snapshot is the engine's real provenance");
  } finally {
    delete process.env.ANS_ARM_SNAPSHOT;
    await stub.close();
  }
});
