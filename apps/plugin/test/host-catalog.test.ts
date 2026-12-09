// Hook command quoting: catalog units carry plain bin/args values and
// commandLine renders them for the host shell. The template byte check only
// sees the tokens the catalog ships today, so these assertions pin the three
// branches it cannot reach: bare, quoted, escaped.

import assert from "node:assert/strict";
import { hookGroup } from "../src/host-catalog.js";

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log("  PASS " + name); }
  catch (e) { failed++; console.error("  FAIL " + name + ": " + (e instanceof Error ? e.message : String(e))); }
}

function command(bin: string, args?: string[]): string {
  return hookGroup({ matcher: ".*", bin, args, timeout: 5 }).hooks[0].command;
}

test("plain tokens stay bare", () => {
  assert.equal(command("ans-hook-codex", ["--envelope"]), "ans-hook-codex --envelope");
  assert.equal(command("ans-hook-antigravity", ["PreToolUse"]), "ans-hook-antigravity PreToolUse");
});

test("whitespace is quoted as one argument", () => {
  assert.equal(command("node", ["C:/Program Files/x.cjs"]), 'node "C:/Program Files/x.cjs"');
});

test("the plugin root variable is quoted but still expands", () => {
  assert.equal(command("node", ["${CLAUDE_PLUGIN_ROOT}/dist/x.cjs", "--envelope"]),
    'node "${CLAUDE_PLUGIN_ROOT}/dist/x.cjs" --envelope');
});

test("quotes and backslashes are escaped instead of eating the closing quote", () => {
  assert.equal(command("node", ['a"b']), 'node "a\\"b"');
  assert.equal(command("node", ["C:\\dir\\"]), 'node "C:\\\\dir\\\\"');
});

test("any other $ token is refused instead of expanded", () => {
  assert.throws(() => command("node", ["$HOME/x"]), /unapproved shell variable/);
  assert.throws(() => command("node", ["$(rm -rf /)"]), /unapproved shell variable/);
  assert.throws(() => command("node", ["${CLAUDE_PLUGIN_ROOT}/x$(rm -rf /)"]), /unapproved shell variable/);
  assert.throws(() => command("node", ["${CLAUDE_PLUGIN_ROOT}x"]), /unapproved shell variable/);
});

test("shell metacharacters are quoted", () => {
  assert.equal(command("node", ["a;b"]), 'node "a;b"');
  assert.equal(command("node", ["a|b"]), 'node "a|b"');
  assert.equal(command("node", ["50%"]), 'node "50%"');
});

process.on("exit", () => {
  console.log("  host-catalog: " + passed + " passed, " + failed + " failed");
  if (failed > 0) process.exitCode = 1;
});
