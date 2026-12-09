// Host template checks — one test per rule, covering all four shipped
// configs/*/hooks.json at once.
//
// Design: read the expected hooks from src/host-catalog.ts, the same table the
// generator writes the templates from and the CLI takes its connect candidates
// from. The CLI's own write tests keep matcher literals (host-wiring.test.ts):
// that is the on-disk contract, and importing the catalog there would compare
// the table with itself.
//
// The comparison normalizes both sides to { event: [{ matcher?, hooks: [...] }] }:
// the Codex candidates live in a TOML array table, the Antigravity template is
// a named-hook map whose invocation events are flat handlers, and the other
// three templates are settings JSON. Only hook units are compared — MCP
// registrations stay out of scope.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOST_HOOK_CONFIGS, WIRED_HOSTS, type HookGroup, type WiredHost } from "../src/host-catalog.ts";

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log("  PASS " + name); }
  catch (e) { failed++; console.error("  FAIL " + name + ": " + (e instanceof Error ? e.message : String(e))); }
}

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CONFIGS = join(PLUGIN_ROOT, "configs");

/** SessionStart goes through the shared envelope entry on these hosts. */
const SHARED_SESSION_START_HOSTS = ["claude", "codex"];

/**
 * The command an event must run. Adapter bins follow `ans-hook-<host>`;
 * Antigravity takes its event name as an argument because its stdin has no
 * event field. CodeBuddy's SessionStart is not in the shared list: that host
 * prints the card as raw stdout text, and the --envelope shape would be
 * injected verbatim as JSON.
 */
function expectedCommand(hostId: string, event: string): string {
  if (event === "SessionStart" && SHARED_SESSION_START_HOSTS.includes(hostId)) {
    return "ans-hook-session-start --envelope";
  }
  const adapter = "ans-hook-" + hostId;
  return hostId === "antigravity" ? adapter + " " + event : adapter;
}

function templateHostIds(): string[] {
  return readdirSync(CONFIGS).filter((name) => existsSync(join(CONFIGS, name, "hooks.json"))).sort();
}

type Handler = { type: string; command: string; timeout: number };

function isHookEventMap(value: unknown): value is Record<string, unknown[]> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.values(value).every((entries) => Array.isArray(entries) && entries.length > 0);
}

/** Event map of one config, whether it is `{hooks:{...}}` or a named-hook map `{"<name>":{...}}`. */
function configEvents(config: Record<string, unknown>, label: string): Record<string, unknown[]> {
  if (isHookEventMap(config.hooks)) return config.hooks;
  const names = Object.keys(config);
  assert.equal(names.length, 1, label + ": a named-hook map must hold exactly one hook name");
  const events = config[names[0]];
  assert.ok(isHookEventMap(events), label + ": the named hook must map every event to entries");
  return events;
}

/** Templates and candidates both use matcher groups with `hooks[]` for tool events and flat handlers for the rest. */
function normalizeGroup(entry: any): HookGroup {
  if (Array.isArray(entry?.hooks)) {
    return entry.matcher === undefined ? { hooks: entry.hooks } : { matcher: entry.matcher, hooks: entry.hooks };
  }
  return { hooks: [entry] };
}

function hookGroups(config: Record<string, unknown>, label: string): Record<string, HookGroup[]> {
  const out: Record<string, HookGroup[]> = {};
  for (const [event, entries] of Object.entries(configEvents(config, label))) {
    assert.ok(Array.isArray(entries) && entries.length > 0, label + "." + event + ": entries required");
    out[event] = (entries as unknown[]).map(normalizeGroup);
  }
  return out;
}

function templateHookGroups(hostId: string): Record<string, HookGroup[]> {
  const cfg = JSON.parse(readFileSync(join(CONFIGS, hostId, "hooks.json"), "utf8"));
  return hookGroups(cfg, "configs/" + hostId + "/hooks.json");
}

function catalogHookGroups(hostId: WiredHost): Record<string, HookGroup[]> {
  return hookGroups(HOST_HOOK_CONFIGS[hostId], "host-catalog " + hostId);
}

function eachHandler(visit: (hostId: string, event: string, handler: Handler) => void) {
  for (const hostId of templateHostIds()) {
    for (const [event, groups] of Object.entries(templateHookGroups(hostId))) {
      for (const group of groups) for (const handler of group.hooks) visit(hostId, event, handler);
    }
  }
}

test("every wired host has a template, and every template has a wired host", () => {
  assert.deepEqual(templateHostIds(), [...WIRED_HOSTS].sort(),
    "every wired host needs a template; instruction hosts have no hook template");
});

test("every timeout is a positive whole number of seconds", () => {
  eachHandler((hostId, event, handler) => {
    const where = hostId + "." + event + " (" + handler.command + ")";
    assert.ok(Number.isInteger(handler.timeout), where + ": timeout must be a whole number, got " + JSON.stringify(handler.timeout));
    assert.ok(handler.timeout > 0, where + ": timeout must be positive, got " + handler.timeout);
  });
});

test("every command names a bin the plugin package ships", () => {
  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8"));
  eachHandler((hostId, event, handler) => {
    const bin = handler.command.split(" ")[0];
    assert.ok(bin in pkg.bin, hostId + "." + event + ": " + bin + " is not a plugin package bin");
  });
});

test("every template command is the host's own adapter or bin", () => {
  eachHandler((hostId, event, handler) => {
    assert.equal(handler.command, expectedCommand(hostId, event),
      hostId + "." + event + ": a copied adapter from another host fails here");
  });
});

test("shipped hook entries match the host catalog", () => {
  for (const hostId of templateHostIds()) {
    assert.deepEqual(templateHookGroups(hostId), catalogHookGroups(hostId as WiredHost),
      "configs/" + hostId + "/hooks.json and the host catalog describe different hooks");
  }
});

test("the catalog subpath is exported and published", () => {
  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8"));
  assert.deepEqual(pkg.exports["./host-catalog"], {
    types: "./src/host-catalog.ts",
    default: "./dist/host-catalog.cjs",
  });
  for (const file of ["src/host-catalog.ts", "src/host-matchers.ts"]) {
    assert.ok(pkg.files.includes(file), file + " backs the catalog types; add it to files[] so the tarball carries it");
  }
});

process.on("exit", () => {
  console.log("  host-templates: " + passed + " passed, " + failed + " failed");
  if (failed > 0) process.exitCode = 1;
});
