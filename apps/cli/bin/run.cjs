// Design: all public commands resolve inside this product. Check Node before
// loading dependencies, so an unsupported runtime gets a readable error.
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { rehydrateConfigEnv } = require("./config-env.cjs");

const targets = {
  ans: "dist/index.js",
  "ans-mcp": "mcp/dist/index.js",
  "ans-plugin-server": "plugin/dist/server/index.cjs",
  "ans-hook-claude": "plugin/dist/hooks/adapters/claude.cjs",
  "ans-hook-session-start": "plugin/dist/hooks/session-start.cjs",
  "ans-hook-codebuddy": "plugin/dist/hooks/adapters/codebuddy.cjs",
  "ans-hook-codex": "plugin/dist/hooks/adapters/codex.cjs",
  "ans-hook-antigravity": "plugin/dist/hooks/adapters/antigravity.cjs",
};

function checkNodeVersion() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 19)) {
    throw new Error("AnySearch needs Node 22.19.0 or newer; running " + process.versions.node + ".");
  }
}

function readBuildInfo(root) {
  return JSON.parse(readFileSync(resolve(root, "dist/build-info.json"), "utf8"));
}

function printInstallation(root, role, info) {
  process.stdout.write(JSON.stringify({
    ...info,
    entryRole: role,
    packageRoot: root,
    executable: resolve(root, targets[role]),
    node: process.versions.node,
  }, null, 2) + "\n");
}

function printVersion(info) {
  process.stdout.write(info.version + "\n");
}

/** Answer the product-level --installation / --version queries before loading an entry. */
function handleProductQuery(root, role, arg) {
  if (arg === "--installation") {
    printInstallation(root, role, readBuildInfo(root));
    return true;
  }
  if (arg === "--version" || arg === "-v") {
    printVersion(readBuildInfo(root));
    return true;
  }
  return false;
}

/**
 * Route `ans mcp ...` to the MCP entry in this process.
 *
 * Design: `ans mcp` is the MCP entry, not a CLI command — handling it here
 * avoids loading the CLI bundle and spawning a second Node process. Only a
 * lone --installation / --version / -v is answered as a product query; any
 * extra argument goes through the MCP entry's own parser so unknown flags still
 * fail with exit 2.
 */
async function startMcp(root, args) {
  if (args.length === 1 && handleProductQuery(root, "ans-mcp", args[0])) return;
  rehydrateConfigEnv(process.env);
  // One-shot process: the MCP entry reads process.argv.slice(2), so drop the
  // `mcp` subcommand token before loading it. This rewrites global argv for the
  // rest of this process.
  process.argv.splice(2, 1);
  await import(pathToFileURL(resolve(root, targets["ans-mcp"])).href);
}

/** Start one product entry or report its build and installation before loading it. */
async function startEntry(root, role) {
  const target = targets[role];
  if (!target) throw new Error("Unknown AnySearch entry: " + role);
  if (handleProductQuery(root, role, process.argv[2])) return;
  await import(pathToFileURL(resolve(root, target)).href);
}

module.exports = function run(role) {
  const mcpRoute = role === "ans" && process.argv[2] === "mcp";
  const entryRole = mcpRoute ? "ans-mcp" : role;
  const root = resolve(__dirname, "..");
  Promise.resolve().then(async () => {
    checkNodeVersion();
    if (mcpRoute) await startMcp(root, process.argv.slice(3));
    else await startEntry(root, entryRole);
  }).catch((error) => {
    process.stderr.write(entryRole + ": " + error.message + "\n");
    // Preserve the host hook contract even when startup fails before the
    // adapter loads. CLI and service entry failures must still be nonzero.
    process.exitCode = entryRole.startsWith("ans-hook-") ? 0 : 1;
  });
};
