// Host matcher contract: the four wired hosts speak different matcher
// languages, and the CLI writes these exact strings into their config files.
// Pin the whole string per host — a "contains a tool name" check would let a
// wrong prefix or anchor through.

import assert from "node:assert/strict";
import {
  antigravityToolMatcher,
  claudeToolMatcher,
  codebuddyToolMatcher,
  codexToolMatcher,
} from "../src/host-matchers.js";

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log("  PASS " + name); }
  catch (e) { failed++; console.error("  FAIL " + name + ": " + (e instanceof Error ? e.message : String(e))); }
}

test("claude matcher is the catch-all", () => {
  assert.equal(claudeToolMatcher(), ".*");
});

test("codex matcher is a full-match suffix regex", () => {
  assert.equal(codexToolMatcher(), ".*(search_web|research_web|recall_memory|query_knowledge|ans_chat)$");
});

test("codebuddy matcher is the bare alternation", () => {
  assert.equal(codebuddyToolMatcher(), "search_web|research_web|recall_memory|query_knowledge|ans_chat");
});

test("antigravity matcher keeps call_mcp_tool and the non-ans_ suffix patterns", () => {
  assert.equal(
    antigravityToolMatcher(),
    "call_mcp_tool|.*ans_.*|.*search_web|.*research_web|.*recall_memory|.*query_knowledge",
  );
});

process.on("exit", () => {
  console.log("  host-matchers: " + passed + " passed, " + failed + " failed");
  if (failed > 0) process.exitCode = 1;
});
