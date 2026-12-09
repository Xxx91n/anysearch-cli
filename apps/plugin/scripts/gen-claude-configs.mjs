// Single-source generator for the host hook templates and the Claude plugin
// skeleton.
//
// Emits, from apps/plugin/src/host-catalog.ts:
// configs/claude/hooks.json, configs/codex/hooks.json,
// configs/codebuddy/hooks.json, configs/antigravity/hooks.json — the copies a
// user pastes into each host, each in that host's own shape.
// hooks/hooks.json — Claude plugin-skeleton variant. Commands reference
// ${CLAUDE_PLUGIN_ROOT}/dist/... (experimental: CLAUDE_PLUGIN_ROOT expansion is
// broken on Windows — upstream issue #16116).
// .claude-plugin/plugin.json — plugin manifest (name required; hooks +
// mcpServers point at the sibling files).
// .mcp.json — plugin's MCP server wiring (ans-mcp bin).
//
// Run it through tsx: `pnpm -C apps/plugin gen:configs`.
// Drift is caught by test/config-drift.test.ts: it regenerates into a temp dir
// and compares every emitted file with the version in HEAD.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { CLAUDE_HOOK_UNITS, HOST_HOOK_CONFIGS } from "../src/host-catalog.ts";

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8"));

const MCP_SERVER_NAME = "anysearch";
const MCP_COMMAND = "ans-mcp"; // global bin of @anysearch-cli/mcp

// The plugin skeleton runs the built hook files under the plugin root. Map the
// catalog's bin to the file this package builds for it.
const PLUGIN_TARGETS = {
  "ans-hook-claude": "dist/hooks/adapters/claude.cjs",
  "ans-hook-session-start": "dist/hooks/session-start.cjs",
};

// ---- emitters ---------------------------------------------------------------
function pluginHooks() {
  const hooks = {};
  for (const unit of CLAUDE_HOOK_UNITS) {
    const [bin, ...args] = unit.command.split(" ");
    const target = PLUGIN_TARGETS[bin];
    if (!target) throw new Error("no plugin build target for " + bin);
    const command = `node "\${CLAUDE_PLUGIN_ROOT}/${target}"` + (args.length > 0 ? " " + args.join(" ") : "");
    (hooks[unit.event] ??= []).push({
      matcher: unit.matcher,
      hooks: [{ type: "command", command, timeout: unit.timeout }],
    });
  }
  return { hooks };
}

function pluginManifest() {
  return {
    name: "anysearch",
    version: pkg.version,
    description: "AnySearch hooks + MCP integration for Claude Code (experimental)",
    author: { name: "Xxx91n" },
    license: "Apache-2.0",
    // claude plugin validate requires a STRING here (npm's {type,url} object fails).
    repository: typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url,
    hooks: "./hooks/hooks.json",
    mcpServers: "./.mcp.json",
  };
}

function pluginMcp() {
  return { mcpServers: { [MCP_SERVER_NAME]: { command: MCP_COMMAND } } };
}

// ---- write -------------------------------------------------------------------
// ANS_GEN_OUT overrides the write root (used by the drift-guard contract test —
// it regenerates into a tmp dir and compares against the checked-in files
// without touching the source tree).
const OUT_ROOT = process.env.ANS_GEN_OUT || PLUGIN_ROOT;
const out = [
  ["configs/claude/hooks.json", HOST_HOOK_CONFIGS.claude],
  ["configs/codex/hooks.json", HOST_HOOK_CONFIGS.codex],
  ["configs/codebuddy/hooks.json", HOST_HOOK_CONFIGS.codebuddy],
  ["configs/antigravity/hooks.json", HOST_HOOK_CONFIGS.antigravity],
  ["hooks/hooks.json", pluginHooks()],
  [".claude-plugin/plugin.json", pluginManifest()],
  [".mcp.json", pluginMcp()],
];
for (const [rel, obj] of out) {
  const p = join(OUT_ROOT, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(obj, null, 2) + "\n", "utf8");
  console.log("wrote " + rel);
}
