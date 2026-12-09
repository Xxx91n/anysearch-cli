// #975 — `ans search` with no declared domain runs `domains/default.toml`.
//
// The distinguishing assertion is the default domain's URL allowlist. Before
// #975 the CLI engine was built with no domain — only the [budget] was re-read
// from default.toml — so an off-list result passed. Now the engine loads the
// domain and filters it, which is the behaviour change the ticket declared.
//
// The arm is a local MCP stub, so no key and no network are needed.
//
// Run: pnpm --filter @anysearch-cli/cli test

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSearch } from "../src/commands/search.js";
import { startFakeAnySearch } from "./helpers/fake-anysearch";

const dir = mkdtempSync(join(tmpdir(), "ans-975-default-domain-"));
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
  "ANS_EVAL_REQUEST_TIMEOUT_MS",
];
const previousEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
process.env.ANS_DB_PATH = join(dir, "cli.db");
process.env.ANS_DOMAINS_DIR = domainsDir;
process.env.USERPROFILE = dir;
process.env.HOME = dir;
process.env.ANS_ALLOW_ENV_OVERRIDE = "0";
process.env.ANYSEARCH_API_KEY = "";
process.env.TAVILY_API_KEY = "";
process.env.EXA_API_KEY = "";
delete process.env.ANS_DOMAIN;
delete process.env.ANS_PROVIDERS;
delete process.env.ANS_EVAL_REQUEST_TIMEOUT_MS;

writeFileSync(join(domainsDir, "default.toml"), [
  'name = "default"',
  "[sources]",
  'enabled = ["anysearch"]',
  'urlAllowlist = ["allowed.example"]',
  "[rag]",
  'adapter = "none"',
  "",
].join("\n"), "utf8");

const OFF_LIST = [
  "## Search Results (1 results, 2ms)",
  "",
  "### 1. Off the list",
  "- **URL**: https://outside.example.net/one",
  "- a result the default domain's allowlist does not cover",
  "",
].join("\n");

async function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const realOut = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  let out = "";
  let err = "";
  (process.stdout as any).write = (chunk: any) => { out += String(chunk); return true; };
  (process.stderr as any).write = (chunk: any) => { err += String(chunk); return true; };
  try {
    return { code: await runSearch(argv), out, err };
  } finally {
    (process.stdout as any).write = realOut;
    (process.stderr as any).write = realErr;
  }
}

test.after(() => {
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best effort */ }
});

test("no declared domain: ans search applies the default domain's allowlist", async () => {
  const stub = await startFakeAnySearch(OFF_LIST);
  process.env.ANYSEARCH_ENDPOINT = stub.endpoint;
  try {
    // Human output, not --json: an in-process stdout patch also catches the
    // test runner's own writes, so JSON.parse is not safe here (same trap
    // search-json-report.test.ts documents).
    const r = await run(["q"]);
    assert.equal(r.code, 0, "abstain is a first-class success; got: " + r.err + r.out);
    assert.match(
      r.out,
      /abstain: no results within allowed default domain/,
      "the off-list result was filtered by the default domain; got: " + r.out.slice(-400),
    );
    assert.match(
      r.out,
      /pre-filtered 1, post-filtered 0, gate post/,
      "the gate saw the result and dropped it; got: " + r.out.slice(-400),
    );
  } finally {
    await stub.close();
  }
});
