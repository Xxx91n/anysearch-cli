// Launcher-side backfill of ~/.ans/config.env for the `ans mcp` route.
//
// Design: the launcher must not load the CLI bundle to reach the MCP entry —
// so this mirrors `configEnvPath` / `readConfig` / `rehydrateConfigEnv` in
// `apps/cli/src/config-env.ts` with Node builtins only. Explicit process env
// always wins (including an explicitly empty value). ANS_DOMAIN is never copied
// into the process env: resolveActiveDomain reads config.env itself, so an
// explicit ANS_DOMAIN (even empty) still wins and the file stays the single
// source of truth. The server snapshots the domain at startup; a future bridge
// can re-resolve the file per connection. Other persisted keys remain a startup
// snapshot, like any other env var.
const { existsSync, readFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { join } = require("node:path");

function configHome(env) {
  return env.USERPROFILE || env.HOME || homedir();
}

function pathInUse(next, legacy) {
  if (existsSync(next)) return next;
  if (existsSync(legacy)) return legacy;
  return next;
}

function configEnvPath(env = process.env) {
  const home = configHome(env);
  return pathInUse(
    join(home, ".ans", "config.env"),
    join(home, ".anysearch", "config.env"),
  );
}

function readConfigEnv(env = process.env) {
  let content;
  try {
    content = readFileSync(configEnvPath(env), "utf8");
  } catch {
    return {};
  }
  const result = {};
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match) result[match[1]] = match[2];
  }
  return result;
}

function rehydrateConfigEnv(env = process.env) {
  const persisted = readConfigEnv(env);
  for (const [key, value] of Object.entries(persisted)) {
    if (key === "ANS_DOMAIN") continue;
    if (env[key] === undefined) env[key] = value;
  }
}

module.exports = { configEnvPath, readConfigEnv, rehydrateConfigEnv };
