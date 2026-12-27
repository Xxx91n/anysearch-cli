// The launcher cannot import TypeScript, so apps/cli/bin/config-env.cjs keeps a
// builtins-only copy of the CLI's config.env path/read rules. These tests
// compare the two sides in one sandbox so a rename or parser change cannot
// drift silently, and pin the one intentional difference: the launcher leaves
// ANS_DOMAIN out of env so resolveActiveDomain keeps reading the file.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveActiveDomain } from "@anysearch-cli/store/local-service";
import { ansConfigEnvPath } from "@anysearch-cli/store/paths";
import { readConfig, rehydrateConfigEnv } from "../src/config-env.js";

interface LauncherConfigEnv {
  configEnvPath(env: NodeJS.ProcessEnv): string;
  readConfigEnv(env: NodeJS.ProcessEnv): Record<string, string>;
  rehydrateConfigEnv(env: NodeJS.ProcessEnv): void;
}

const require = createRequire(import.meta.url);
const launcher = require("../bin/config-env.cjs") as LauncherConfigEnv;

function tempHome(t: TestContext): string {
  const home = mkdtempSync(join(tmpdir(), "ans-config-parity-"));
  t.after(() => {
    try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* best effort */ }
  });
  return home;
}

test("launcher config.env path matches ansConfigEnvPath in every layout", (t) => {
  const home = tempHome(t);
  const env = { HOME: home, USERPROFILE: home };
  assert.equal(launcher.configEnvPath(env), ansConfigEnvPath(env), "fresh");

  mkdirSync(join(home, ".anysearch"), { recursive: true });
  writeFileSync(join(home, ".anysearch", "config.env"), "ANS_DOMAIN=legacy\n", "utf8");
  assert.equal(launcher.configEnvPath(env), ansConfigEnvPath(env), "legacy only");

  mkdirSync(join(home, ".ans"), { recursive: true });
  writeFileSync(join(home, ".ans", "config.env"), "ANS_DOMAIN=new\n", "utf8");
  assert.equal(launcher.configEnvPath(env), ansConfigEnvPath(env), "both present");
  assert.equal(launcher.configEnvPath(env), join(home, ".ans", "config.env"));
});

test("launcher and CLI parse config.env the same; only the launcher skips ANS_DOMAIN", (t) => {
  const home = tempHome(t);
  mkdirSync(join(home, ".ans"), { recursive: true });
  const file = join(home, ".ans", "config.env");
  writeFileSync(file, "ANS_DOMAIN=docs\r\nANS_LLM_MODEL=from-file\r\nANS_V2_FOO=digits\r\n", "utf8");

  const env = { HOME: home, USERPROFILE: home };
  assert.equal(launcher.configEnvPath(env), ansConfigEnvPath(env));
  assert.deepEqual(launcher.readConfigEnv(env), readConfig(env));
  assert.equal(resolveActiveDomain(env).name, "docs", "CRLF config.env still resolves the saved domain");
  assert.deepEqual(launcher.readConfigEnv(env), {
    ANS_DOMAIN: "docs",
    ANS_LLM_MODEL: "from-file",
    ANS_V2_FOO: "digits",
  });

  const launcherEnv: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home };
  launcher.rehydrateConfigEnv(launcherEnv);
  assert.equal(launcherEnv.ANS_DOMAIN, undefined, "launcher never bakes ANS_DOMAIN");
  assert.equal(launcherEnv.ANS_LLM_MODEL, "from-file");
  assert.equal(launcherEnv.ANS_V2_FOO, "digits");

  // The CLI entry still fills ANS_DOMAIN for ordinary commands.
  const saved = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    ANS_DOMAIN: process.env.ANS_DOMAIN,
    ANS_LLM_MODEL: process.env.ANS_LLM_MODEL,
    ANS_V2_FOO: process.env.ANS_V2_FOO,
  };
  try {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.ANS_DOMAIN;
    delete process.env.ANS_LLM_MODEL;
    delete process.env.ANS_V2_FOO;
    rehydrateConfigEnv();
    assert.equal(process.env.ANS_DOMAIN, "docs");
    assert.equal(process.env.ANS_LLM_MODEL, "from-file");
    assert.equal(process.env.ANS_V2_FOO, "digits");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  // Because the launcher leaves ANS_DOMAIN unset, a long-lived process sees
  // later `ans domain` writes through the same env object.
  writeFileSync(file, "ANS_DOMAIN=docs\n", "utf8");
  assert.equal(resolveActiveDomain(launcherEnv).name, "docs");
  writeFileSync(file, "ANS_DOMAIN=research\n", "utf8");
  assert.equal(resolveActiveDomain(launcherEnv).name, "research");
});
