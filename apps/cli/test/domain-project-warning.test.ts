// #1123: `ans domain` warns on stderr about domains that exist only in the
// project's `.ans/domains`. The CLI still succeeds (exit 0), but the shared MCP
// daemon runs in `~/.ans/mcp-neutral` and its chain cannot see the project dir.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDomain } from "../src/commands/domain.js";
import { runTeardown } from "../src/teardown.js";

const ENV_KEYS = ["ANS_DOMAINS_DIR", "ANS_DOMAIN", "ANS_DB_PATH", "USERPROFILE", "HOME"] as const;

function domainToml(name: string): string {
  return [
    'name = "' + name + '"',
    "[sources]",
    'enabled = ["anysearch"]',
    "[skills]",
    'active = ["search"]',
    "[hooks]",
    'toolWhitelist = ["search"]',
    "[rag]",
    'adapter = "none"',
    "",
  ].join("\n");
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const realOut = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  let out = "";
  let err = "";
  // The public stream write signature has overloads the sink does not need.
  process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
  try {
    const code = await fn();
    return { code, out, err };
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
  }
}

test("ans domain warns about project-only domains and still exits 0", async () => {
  const root = mkdtempSync(join(tmpdir(), "ans-domain-project-warning-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const projectDomains = join(project, ".ans", "domains");
  mkdirSync(home, { recursive: true });
  mkdirSync(projectDomains, { recursive: true });
  writeFileSync(join(projectDomains, "proj-only.toml"), domainToml("proj-only"), "utf8");

  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  const previousCwd = process.cwd();
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.ANS_DB_PATH = join(root, "cli.db");
  delete process.env.ANS_DOMAINS_DIR;
  delete process.env.ANS_DOMAIN;
  process.chdir(project);
  try {
    const shown = await capture(() => runDomain([]));
    assert.equal(shown.code, 0, shown.err);
    assert.match(shown.err, /proj-only/, "the warning names the project-only domain");
    assert.match(shown.err, /只在项目 \.ans\/domains 里/);
    assert.match(shown.err, /ANS_DOMAINS_DIR/, "the warning says where shared-daemon domains go");
    assert.match(shown.err, /~\/\.ans\/domains/);

    const switched = await capture(() => runDomain(["proj-only"]));
    assert.equal(switched.code, 0, "the switch itself still succeeds: " + switched.err);
    assert.match(switched.out, /领域已换成：proj-only/);
    assert.match(switched.err, /只在项目 \.ans\/domains 里/);
    assert.match(switched.err, /proj-only/);

    // A CLI ANS_DOMAINS_DIR pointing at the project directory does not carry over
    // to a shared daemon started by another client, so the warning still applies.
    process.env.ANS_DOMAINS_DIR = projectDomains;
    const pinned = await capture(() => runDomain([]));
    assert.equal(pinned.code, 0, pinned.err);
    assert.match(pinned.err, /proj-only/, "project dir via ANS_DOMAINS_DIR is still project-only");
    delete process.env.ANS_DOMAINS_DIR;

    // The fatal display branch (a declared domain that does not resolve) still
    // names the project-only domains the user can see in the available list.
    process.env.ANS_DOMAIN = "nobody-here";
    const fatal = await capture(() => runDomain([]));
    assert.equal(fatal.code, 1, "a declared domain that cannot resolve still fails");
    assert.match(fatal.err, /没建起来/);
    assert.match(fatal.err, /只在项目 \.ans\/domains 里/);
    assert.match(fatal.err, /proj-only/);
    assert.match(fatal.err, /ANS_DOMAINS_DIR/);
    delete process.env.ANS_DOMAIN;
  } finally {
    process.chdir(previousCwd);
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    try { runTeardown(); } catch { /* best-effort */ }
    try { rmSync(root, { recursive: true, force: true }); } catch { /* OS temp, may still be pinned */ }
  }
});

test("a domain also present in ~/.ans/domains is not called project-only", async () => {
  const root = mkdtempSync(join(tmpdir(), "ans-domain-shared-warning-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const projectDomains = join(project, ".ans", "domains");
  const userDomains = join(home, ".ans", "domains");
  mkdirSync(projectDomains, { recursive: true });
  mkdirSync(userDomains, { recursive: true });
  writeFileSync(join(projectDomains, "proj-only.toml"), domainToml("proj-only"), "utf8");
  writeFileSync(join(userDomains, "shared.toml"), domainToml("shared"), "utf8");

  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  const previousCwd = process.cwd();
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.ANS_DB_PATH = join(root, "cli.db");
  delete process.env.ANS_DOMAINS_DIR;
  delete process.env.ANS_DOMAIN;
  process.chdir(project);
  try {
    const switched = await capture(() => runDomain(["shared"]));
    assert.equal(switched.code, 0, switched.err);
    assert.doesNotMatch(switched.err, /只在项目/, "switching to a shared domain does not warn");

    const shown = await capture(() => runDomain([]));
    assert.equal(shown.code, 0, shown.err);
    assert.match(shown.err, /proj-only/);
    assert.doesNotMatch(shown.err, /shared/, "the user-level domain is not reported as project-only");
  } finally {
    process.chdir(previousCwd);
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    try { runTeardown(); } catch { /* best-effort */ }
    try { rmSync(root, { recursive: true, force: true }); } catch { /* OS temp, may still be pinned */ }
  }
});

test("cwd == home: ~/.ans/domains is the user dir, not a project-only dir", async () => {
  const root = mkdtempSync(join(tmpdir(), "ans-domain-home-cwd-"));
  const home = join(root, "home");
  const userDomains = join(home, ".ans", "domains");
  mkdirSync(userDomains, { recursive: true });
  writeFileSync(join(userDomains, "home-domain.toml"), domainToml("home-domain"), "utf8");

  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  const previousCwd = process.cwd();
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.ANS_DB_PATH = join(root, "cli.db");
  delete process.env.ANS_DOMAINS_DIR;
  delete process.env.ANS_DOMAIN;
  process.chdir(home);
  try {
    const shown = await capture(() => runDomain([]));
    assert.equal(shown.code, 0, shown.err);
    assert.doesNotMatch(shown.err, /只在项目/, "the home dir is not called a project dir");
  } finally {
    process.chdir(previousCwd);
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    try { runTeardown(); } catch { /* best-effort */ }
    try { rmSync(root, { recursive: true, force: true }); } catch { /* OS temp, may still be pinned */ }
  }
});
