// Launcher-side config.env backfill for `ans mcp`: a builtins-only copy of the
// CLI reader. ANS_DOMAIN is skipped so a long-lived MCP bridge can follow later
// `ans domain` switches; explicit env (including empty) always wins.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const { configEnvPath, rehydrateConfigEnv } = require("../bin/config-env.cjs");

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), "ans-launcher-env-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test("configEnvPath prefers ~/.ans/config.env and falls back to the legacy file", (t) => {
  const home = tempHome(t);
  const env = { HOME: home, USERPROFILE: home };
  assert.equal(configEnvPath(env), join(home, ".ans", "config.env"));

  mkdirSync(join(home, ".anysearch"), { recursive: true });
  writeFileSync(join(home, ".anysearch", "config.env"), "ANS_LLM_MODEL=legacy\n", "utf8");
  assert.equal(configEnvPath(env), join(home, ".anysearch", "config.env"));

  mkdirSync(join(home, ".ans"), { recursive: true });
  writeFileSync(join(home, ".ans", "config.env"), "ANS_LLM_MODEL=new\n", "utf8");
  assert.equal(configEnvPath(env), join(home, ".ans", "config.env"));
});

test("rehydrateConfigEnv fills unset keys but never bakes ANS_DOMAIN", (t) => {
  const home = tempHome(t);
  const dir = join(home, ".ans");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.env"), [
    "ANS_DOMAIN=docs",
    "ANS_LLM_MODEL=from-file",
    "ANS_LLM_API_KEY=secret-from-file",
    "ANS_DB_PATH=/tmp/from-file.db",
    "",
  ].join("\n"), "utf8");

  const env = { HOME: home, USERPROFILE: home, ANS_LLM_MODEL: "" };
  rehydrateConfigEnv(env);

  assert.equal(env.ANS_DOMAIN, undefined, "ANS_DOMAIN must stay unset so resolveActiveDomain reads config.env itself");
  assert.equal(env.ANS_LLM_MODEL, "", "an explicit empty value is not overwritten");
  assert.equal(env.ANS_LLM_API_KEY, "secret-from-file");
  assert.equal(env.ANS_DB_PATH, "/tmp/from-file.db");
});

test("explicit ANS_DOMAIN values, including the empty string, are preserved", (t) => {
  const home = tempHome(t);
  const dir = join(home, ".ans");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.env"), "ANS_DOMAIN=docs\n", "utf8");

  const empty = { HOME: home, USERPROFILE: home, ANS_DOMAIN: "" };
  rehydrateConfigEnv(empty);
  assert.equal(empty.ANS_DOMAIN, "");

  const explicit = { HOME: home, USERPROFILE: home, ANS_DOMAIN: "research" };
  rehydrateConfigEnv(explicit);
  assert.equal(explicit.ANS_DOMAIN, "research");
});

test("rehydrateConfigEnv is a no-op when config.env is missing or unreadable", (t) => {
  const home = tempHome(t);
  const env = { HOME: home, USERPROFILE: home };
  rehydrateConfigEnv(env);
  assert.deepEqual(env, { HOME: home, USERPROFILE: home });
});

test("reads CRLF files and keys containing digits without keeping a trailing carriage return", (t) => {
  const home = tempHome(t);
  const dir = join(home, ".ans");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.env"), "ANS_V2_FOO=bar\r\nANS_LLM_MODEL=from-file\r\n", "utf8");
  const env = { HOME: home, USERPROFILE: home };
  rehydrateConfigEnv(env);
  assert.equal(env.ANS_V2_FOO, "bar");
  assert.equal(env.ANS_LLM_MODEL, "from-file");
});
