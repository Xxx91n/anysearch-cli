// #1123: the shared domain chain gains ~/.ans/domains after the project dir
// and before package-shipped domains, with repeated paths collapsed. The
// url-policy chain walker uses the same order so `base` lookup, the reloader
// and the cache envelope watch one list.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ansMcpNeutralDir,
  ansUserDomainsDir,
  defaultDomainsDirs,
  domainSourceVersions,
  domainTomlPath,
  hostDomainsDirs,
  walkDomainChain,
} from "../src/index.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ans-domains-chain-"));
  const home = join(root, "home");
  const cwd = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return {
    root,
    home,
    cwd,
    env: { HOME: home, USERPROFILE: home } as NodeJS.ProcessEnv,
    done: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("defaultDomainsDirs: env -> project -> user, with the user dir last", () => {
  const f = fixture();
  try {
    const projectDir = join(f.cwd, ".ans", "domains");
    const userDir = ansUserDomainsDir(f.env);
    assert.deepEqual(defaultDomainsDirs(f.env, f.cwd), [projectDir, userDir]);

    const envDir = join(f.root, "explicit-domains");
    const withEnv = { ...f.env, ANS_DOMAINS_DIR: envDir };
    assert.deepEqual(defaultDomainsDirs(withEnv, f.cwd), [envDir, projectDir, userDir]);
  } finally { f.done(); }
});

test("defaultDomainsDirs: cwd == home and duplicate env dirs are collapsed", () => {
  const f = fixture();
  try {
    const userDir = ansUserDomainsDir(f.env);
    assert.deepEqual(defaultDomainsDirs(f.env, f.home), [userDir],
      "cwd == home: the project dir IS the user dir, listed once");
    assert.deepEqual(
      defaultDomainsDirs({ ...f.env, ANS_DOMAINS_DIR: userDir }, f.cwd),
      [userDir, join(f.cwd, ".ans", "domains")],
      "an env dir equal to the user dir keeps its first position",
    );
  } finally { f.done(); }
});

test("defaultDomainsDirs: the shared daemon's neutral cwd has no project layer", () => {
  const f = fixture();
  try {
    const neutral = ansMcpNeutralDir(f.env);
    mkdirSync(join(neutral, ".ans", "domains"), { recursive: true });
    assert.deepEqual(defaultDomainsDirs(f.env, neutral), [ansUserDomainsDir(f.env)],
      "domains under ~/.ans/mcp-neutral/.ans/domains are not a project layer");
  } finally { f.done(); }
});

test("hostDomainsDirs keeps ~/.ans/domains before package fallback dirs", () => {
  const f = fixture();
  try {
    const self = join(f.root, "apps", "mcp", "dist");
    mkdirSync(self, { recursive: true });
    const dirs = hostDomainsDirs(self, f.env, f.cwd);
    const userDir = ansUserDomainsDir(f.env);
    const packageDomains = join(self, "..", "domains");
    assert.ok(dirs.includes(userDir));
    assert.ok(dirs.includes(packageDomains));
    assert.ok(dirs.indexOf(userDir) < dirs.indexOf(packageDomains),
      "the user dir comes before the package-shipped domains");
    assert.equal(new Set(dirs).size, dirs.length, "no path is listed twice");
  } finally { f.done(); }
});

test("url-policy chain: a base in ~/.ans/domains resolves there and is watched", () => {
  const f = fixture();
  try {
    const builtin = join(f.root, "builtin");
    mkdirSync(builtin, { recursive: true });
    const main = join(builtin, "main.toml");
    writeFileSync(main, 'name = "main"\nbase = "parent"\n', "utf8");
    const userDir = ansUserDomainsDir(f.env);
    mkdirSync(userDir, { recursive: true });
    const userParent = join(userDir, "parent.toml");
    writeFileSync(userParent, 'name = "parent"\n', "utf8");

    const walk = walkDomainChain(main, [], f.env, f.cwd);
    assert.ok(walk.chain.includes(userParent), "base loads from ~/.ans/domains");
    const projectParent = join(f.cwd, ".ans", "domains", "parent.toml");
    assert.ok(walk.probed.indexOf(projectParent) < walk.probed.indexOf(userParent),
      "the project dir is probed before the user dir");

    const versions = domainSourceVersions(main, [], { env: f.env, cwd: f.cwd });
    assert.ok(versions.some((entry) => entry.path === userParent),
      "the cache envelope / reloader watch the user-level parent");

    // The env override stays ahead of both project and user dirs.
    const envDir = join(f.root, "explicit");
    mkdirSync(envDir, { recursive: true });
    const envParent = join(envDir, "parent.toml");
    writeFileSync(envParent, 'name = "env-parent"\n', "utf8");
    const withEnv = walkDomainChain(main, [], { ...f.env, ANS_DOMAINS_DIR: envDir }, f.cwd);
    assert.ok(withEnv.chain.includes(envParent), "ANS_DOMAINS_DIR wins over the user dir");
  } finally { f.done(); }
});

test("url-policy chain: project base beats a user-dir TOML's own dir", () => {
  const f = fixture();
  try {
    const userDir = ansUserDomainsDir(f.env);
    mkdirSync(userDir, { recursive: true });
    const userMain = join(userDir, "main.toml");
    writeFileSync(userMain, 'name = "main"\nbase = "parent"\n', "utf8");
    writeFileSync(join(userDir, "parent.toml"), 'name = "user-parent"\n', "utf8");
    const projectDir = join(f.cwd, ".ans", "domains");
    mkdirSync(projectDir, { recursive: true });
    const projectParent = join(projectDir, "parent.toml");
    writeFileSync(projectParent, 'name = "project-parent"\n', "utf8");

    const walk = walkDomainChain(userMain, [], f.env, f.cwd);
    assert.ok(walk.chain.includes(projectParent), "the project dir beats the user dir for base lookup");
    assert.ok(!walk.chain.includes(join(userDir, "parent.toml")), "the user-dir parent is shadowed");
  } finally { f.done(); }
});

test("url-policy chain: cwd == home does not probe the same dir twice", () => {
  const f = fixture();
  try {
    const builtin = join(f.root, "builtin");
    mkdirSync(builtin, { recursive: true });
    const main = join(builtin, "main.toml");
    writeFileSync(main, 'name = "main"\nbase = "missing-parent"\n', "utf8");
    const walk = walkDomainChain(main, [], f.env, f.home);
    const userCandidate = join(ansUserDomainsDir(f.env), "missing-parent.toml");
    assert.equal(walk.probed.filter((path) => path === userCandidate).length, 1,
      "the project==user dir is collapsed to one probe");
  } finally { f.done(); }
});

test("domainTomlPath falls back to ~/.ans/domains when no chain is passed", () => {
  const f = fixture();
  try {
    const userDir = ansUserDomainsDir(f.env);
    mkdirSync(userDir, { recursive: true });
    const userToml = join(userDir, "only-user.toml");
    writeFileSync(userToml, 'name = "only-user"\n', "utf8");
    assert.equal(domainTomlPath(f.cwd, "only-user", [], f.env), userToml);

    const projectDir = join(f.cwd, ".ans", "domains");
    mkdirSync(projectDir, { recursive: true });
    const projectToml = join(projectDir, "both.toml");
    writeFileSync(projectToml, 'name = "both"\n', "utf8");
    writeFileSync(join(userDir, "both.toml"), 'name = "both-user"\n', "utf8");
    assert.equal(domainTomlPath(f.cwd, "both", [], f.env), projectToml,
      "project wins over user when both exist");

    const neutral = ansMcpNeutralDir(f.env);
    assert.equal(domainTomlPath(neutral, "missing", [], f.env),
      join(ansUserDomainsDir(f.env), "missing.toml"),
      "neutral cwd falls back to the user dir, never neutral/.ans/domains");
  } finally { f.done(); }
});
