import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ansAttributionRoot,
  ansConfigEnvPath,
  ansCredentialsPathFor,
  ansDbPath,
  ansHomeDir,
  ansPiSessionsDir,
  ansProjectConfigPath,
  ansProjectDir,
  ansProjectDomainsDir,
  ansProjectHitlPath,
  ansProjectIndexDbPath,
  ansProjectPolicyPath,
  ansProjectRoutingCardPath,
  ansProjectSkillsDir,
  ansProjectWiringDir,
  ansServerRegistryPath,
  ansServerTokenPath,
  ansSessionPath,
  ansUserConfigPathFor,
  ansUserSkillsDirFor,
  ansUserWiringDirFor,
  isPathInside,
} from "../src/ans-paths";

function sandbox(): { home: string; cwd: string; env: NodeJS.ProcessEnv; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "ans-paths-"));
  const home = join(root, "home");
  const cwd = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return {
    home,
    cwd,
    env: { USERPROFILE: home, HOME: home },
    done: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("a fresh install resolves every file under .ans, user and project", () => {
  const box = sandbox();
  try {
    assert.equal(ansHomeDir(box.env), join(box.home, ".ans"));
    assert.equal(ansProjectDir(box.cwd), join(box.cwd, ".ans"));
    assert.equal(ansDbPath(box.env), join(box.home, ".ans", "ans.db"));
    assert.equal(ansProjectIndexDbPath(box.env), join(box.home, ".ans", "project-index.db"));
    assert.equal(ansAttributionRoot(box.env), join(box.home, ".ans", "attribution-gold-revisions"));
    assert.equal(ansConfigEnvPath(box.env), join(box.home, ".ans", "config.env"));
    assert.equal(ansUserConfigPathFor(box.home), join(box.home, ".ans", "config.toml"));
    assert.equal(ansCredentialsPathFor(box.home), join(box.home, ".ans", "credentials.json"));
    assert.equal(ansServerTokenPath(box.env), join(box.home, ".ans", "server-token"));
    assert.equal(ansServerRegistryPath(box.env), join(box.home, ".ans", "server.json"));
    assert.equal(ansSessionPath(box.env), join(box.home, ".ans", "session"));
    assert.equal(ansUserSkillsDirFor(box.home), join(box.home, ".ans", "skills"));
    assert.equal(ansUserWiringDirFor(box.home), join(box.home, ".ans", "host-wiring"));
    assert.equal(ansPiSessionsDir(box.env), join(box.home, ".ans", "pi-sessions"));
    assert.equal(ansProjectConfigPath(box.cwd), join(box.cwd, ".ans", "config.toml"));
    assert.equal(ansProjectSkillsDir(box.cwd), join(box.cwd, ".ans", "skills"));
    assert.equal(ansProjectPolicyPath(box.cwd), join(box.cwd, ".ans", "policy.json"));
    assert.equal(ansProjectHitlPath(box.cwd), join(box.cwd, ".ans", "hitl.pending"));
    assert.equal(ansProjectRoutingCardPath(box.cwd), join(box.cwd, ".ans", "routing-card.json"));
    assert.equal(ansProjectWiringDir(box.cwd), join(box.cwd, ".ans", "host-wiring"));
  } finally { box.done(); }
});

test("an old ~/.ans/anysearch.db does not change the database path", () => {
  const box = sandbox();
  try {
    mkdirSync(join(box.home, ".ans"), { recursive: true });
    writeFileSync(join(box.home, ".ans", "anysearch.db"), "old");
    assert.equal(ansDbPath(box.env), join(box.home, ".ans", "ans.db"));
  } finally { box.done(); }
});

test("old pre-#323 roots are ignored by every resolver", () => {
  const box = sandbox();
  try {
    mkdirSync(join(box.home, ".anysearch"), { recursive: true });
    writeFileSync(join(box.home, ".anysearch", "anysearch.db"), "");
    writeFileSync(join(box.home, ".anysearch", "config.env"), "ANS_DOMAIN=research\n");
    mkdirSync(join(box.home, ".anysearch-cli"), { recursive: true });
    writeFileSync(join(box.home, ".anysearch-cli", "server-token"), "old-token\n");
    writeFileSync(join(box.home, ".anysearch-cli", "config.toml"), "");
    mkdirSync(join(box.cwd, ".anysearch"), { recursive: true });
    writeFileSync(join(box.cwd, ".anysearch", "config.toml"), "");
    mkdirSync(join(box.cwd, ".anysearch-cli"), { recursive: true });
    writeFileSync(join(box.cwd, ".anysearch-cli", "policy.json"), "{}");

    assert.equal(ansDbPath(box.env), join(box.home, ".ans", "ans.db"));
    assert.equal(ansProjectIndexDbPath(box.env), join(box.home, ".ans", "project-index.db"));
    assert.equal(ansAttributionRoot(box.env), join(box.home, ".ans", "attribution-gold-revisions"));
    assert.equal(ansConfigEnvPath(box.env), join(box.home, ".ans", "config.env"));
    assert.equal(ansUserConfigPathFor(box.home), join(box.home, ".ans", "config.toml"));
    assert.equal(ansCredentialsPathFor(box.home), join(box.home, ".ans", "credentials.json"));
    assert.equal(ansServerTokenPath(box.env), join(box.home, ".ans", "server-token"));
    assert.equal(ansServerRegistryPath(box.env), join(box.home, ".ans", "server.json"));
    assert.equal(ansSessionPath(box.env), join(box.home, ".ans", "session"));
    assert.equal(ansUserSkillsDirFor(box.home), join(box.home, ".ans", "skills"));
    assert.equal(ansUserWiringDirFor(box.home), join(box.home, ".ans", "host-wiring"));
    assert.equal(ansPiSessionsDir(box.env), join(box.home, ".ans", "pi-sessions"));
    assert.equal(ansProjectDomainsDir(box.cwd), join(box.cwd, ".ans", "domains"));
    assert.equal(ansProjectConfigPath(box.cwd), join(box.cwd, ".ans", "config.toml"));
    assert.equal(ansProjectSkillsDir(box.cwd), join(box.cwd, ".ans", "skills"));
    assert.equal(ansProjectPolicyPath(box.cwd), join(box.cwd, ".ans", "policy.json"));
    assert.equal(ansProjectHitlPath(box.cwd), join(box.cwd, ".ans", "hitl.pending"));
    assert.equal(ansProjectRoutingCardPath(box.cwd), join(box.cwd, ".ans", "routing-card.json"));
    assert.equal(ansProjectWiringDir(box.cwd), join(box.cwd, ".ans", "host-wiring"));
  } finally { box.done(); }
});

test("isPathInside does not mistake a ..-prefixed child name for a parent escape", () => {
  const box = sandbox();
  try {
    assert.equal(isPathInside(box.cwd, box.cwd), true);
    assert.equal(isPathInside(join(box.cwd, "..cache"), box.cwd), true);
    assert.equal(isPathInside(join(box.cwd, "..foo", "bar"), box.cwd), true);
    assert.equal(isPathInside(join(box.cwd, "..", "outside"), box.cwd), false);
  } finally { box.done(); }
});

test("a project domains/ directory does not replace .ans/domains", () => {
  const box = sandbox();
  try {
    mkdirSync(join(box.cwd, "domains"), { recursive: true });
    assert.equal(ansProjectDomainsDir(box.cwd), join(box.cwd, ".ans", "domains"));
  } finally { box.done(); }
});
