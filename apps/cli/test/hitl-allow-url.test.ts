// #774 — `ans hitl review --allow-url` has to reject a bad host *before* it
// writes, and fold a trailing dot instead of storing it.
//
// What this pins:
//   - a name the loader would reject exits 1 with the reason, and the domain
//     TOML keeps the exact bytes it had (the old order wrote first, then threw
//     on the read-back, so the bad entry stayed on disk);
//   - `example.com.` and `.example.com` both become `example.com`, one entry,
//     no second copy of the same site;
//   - a failed run leaves the hitl queue alone;
//   - a dead entry written by hand (`example..com`, `a-.com`) fails the load
//     with a message that names it, while a trailing dot still loads.
//
// Run: pnpm -C apps/cli test

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDomainByNameIn } from "@anysearch-cli/store";
import { runHitl } from "../src/commands/hitl.js";

const root = mkdtempSync(join(tmpdir(), "ans-774-hitl-"));
const domainsDir = join(root, "domains");
const projectDir = join(root, "project");
mkdirSync(domainsDir, { recursive: true });
mkdirSync(join(projectDir, ".ans"), { recursive: true });

const tomlPath = join(domainsDir, "d.toml");
const DOMAIN_TOML = [
  'name = "d"',
  "[sources]",
  'enabled = ["anysearch"]',
  'urlAllowlist = ["a.example.com"]',
  "[skills]",
  "active = []",
  "[hooks]",
  "toolWhitelist = []",
  "[rag]",
  'adapter = "none"',
  "",
].join("\n");
writeFileSync(tomlPath, DOMAIN_TOML, "utf8");

const queueFile = join(projectDir, ".ans", "hitl.pending");
const QUEUE = [
  { url: "https://example.com/x", host: "example.com", toolName: "fetch", reason: "not on allowlist", at: "2026-12-02T00:00:00Z" },
  { url: "https://other.test/y", host: "other.test", toolName: "fetch", reason: "not on allowlist", at: "2026-12-02T00:00:01Z" },
];
function resetQueue(): void {
  writeFileSync(queueFile, QUEUE.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
}
resetQueue();

const ENV_KEYS = ["ANS_DOMAINS_DIR", "ANS_DOMAIN", "ANS_DB_PATH", "HOME", "USERPROFILE"] as const;
const previousEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
const previousCwd = process.cwd();
process.env.ANS_DOMAINS_DIR = domainsDir;
process.env.ANS_DOMAIN = "d";
process.env.ANS_DB_PATH = join(root, "cli.db");
process.env.HOME = root;
process.env.USERPROFILE = root;
process.chdir(projectDir);

after(() => {
  process.chdir(previousCwd);
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  rmSync(root, { recursive: true, force: true });
});

async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const realOut = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  let out = "";
  let err = "";
  (process.stdout as any).write = (chunk: any) => { out += String(chunk); return true; };
  (process.stderr as any).write = (chunk: any) => { err += String(chunk); return true; };
  try {
    const code = await fn();
    return { code, out, err };
  } finally {
    (process.stdout as any).write = realOut;
    (process.stderr as any).write = realErr;
  }
}

function allow(url: string) {
  return capture(() => runHitl(["review", "--allow-url", url]));
}

const BAD_HOSTS = ["example..com", "a-.com", "-a.com", "https://example.com/", "*.example.com", "example.com:8080"];

test("a hostname the loader would reject exits 1 and writes nothing", async () => {
  for (const bad of BAD_HOSTS) {
    resetQueue();
    writeFileSync(tomlPath, DOMAIN_TOML, "utf8");
    const r = await allow(bad);
    assert.equal(r.code, 1, bad + " must be refused");
    assert.equal(readFileSync(tomlPath, "utf8"), DOMAIN_TOML, bad + " must leave the TOML byte-identical");
    assert.equal(readFileSync(queueFile, "utf8"), QUEUE.map((e) => JSON.stringify(e)).join("\n") + "\n", bad + " must leave the queue alone");
    assert.ok(r.err.includes(JSON.stringify(bad)), "the message names the entry: " + r.err);
  }
});

test("the refusal says why the entry is not a hostname", async () => {
  const emptyLabel = await allow("example..com");
  assert.match(emptyLabel.err, /empty label/);
  const hyphen = await allow("a-.com");
  assert.match(hyphen.err, /hyphen/);
  const scheme = await allow("https://example.com/");
  assert.match(scheme.err, /scheme/);
});

test("a trailing dot is folded into the canonical host, one entry, queue cleared", async () => {
  resetQueue();
  writeFileSync(tomlPath, DOMAIN_TOML, "utf8");
  const r = await allow("example.com.");
  assert.equal(r.code, 0, r.err);
  assert.match(readFileSync(tomlPath, "utf8"), /urlAllowlist = \["a\.example\.com", "example\.com"\]/);
  assert.equal(readFileSync(queueFile, "utf8"), JSON.stringify(QUEUE[1]) + "\n", "the matching queue entry is gone, the other stays");

  // Same site, other spelling: nothing new on disk, and it says so.
  const again = await allow(".example.com");
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /already allowed/);
  assert.match(readFileSync(tomlPath, "utf8"), /urlAllowlist = \["a\.example\.com", "example\.com"\]/);
});

test("a TOML already carrying the dot counts as allowed and is left alone", async () => {
  resetQueue();
  const dotted = DOMAIN_TOML.replace('["a.example.com"]', '["a.example.com", "example.com."]');
  writeFileSync(tomlPath, dotted, "utf8");
  const r = await allow("example.com");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /already allowed/);
  // The load already folded the dot, so there is nothing to add — and rewriting
  // the operator's file is not this command's job.
  assert.equal(readFileSync(tomlPath, "utf8"), dotted);
  assert.equal(readFileSync(queueFile, "utf8"), JSON.stringify(QUEUE[1]) + "\n");
});

test("one label, dotted-decimal IPv4 and punycode are still allowed", async () => {
  for (const good of ["localhost", "1.2.3.4", "xn--fsq.example"]) {
    resetQueue();
    writeFileSync(tomlPath, DOMAIN_TOML, "utf8");
    const r = await allow(good);
    assert.equal(r.code, 0, good + " must be accepted: " + r.err);
    assert.ok(readFileSync(tomlPath, "utf8").includes('"' + good + '"'), good + " must be written");
  }
});

test("--allow-url without a value still exits 1 and writes nothing", async () => {
  writeFileSync(tomlPath, DOMAIN_TOML, "utf8");
  const r = await capture(() => runHitl(["review", "--allow-url"]));
  assert.equal(r.code, 1);
  assert.match(r.err, /requires a host/);
  assert.equal(readFileSync(tomlPath, "utf8"), DOMAIN_TOML);
});

test("a hand-written dead entry fails the load and names itself", () => {
  const dir = join(root, "handwritten");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "dead.toml"), DOMAIN_TOML.replace('["a.example.com"]', '["example..com"]').replace('name = "d"', 'name = "dead"'), "utf8");
  assert.throws(
    () => loadDomainByNameIn("dead", [dir]),
    (e: Error) => e.message.startsWith("Domain schema:") && e.message.includes("example..com") && e.message.includes("empty label"),
  );
});

test("a hand-written trailing dot loads and comes back canonical", () => {
  const dir = join(root, "handwritten-dot");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "dotted.toml"), DOMAIN_TOML.replace('["a.example.com"]', '["a.example.com", "example.com."]').replace('name = "d"', 'name = "dotted"'), "utf8");
  const schema = loadDomainByNameIn("dotted", [dir]);
  assert.deepEqual(schema.sources.urlAllowlist, ["a.example.com", "example.com"]);
});
