// The PostToolUse context envelope Claude and Codex share: the key names are
// the hosts', not ours, so a wrong key would be dropped without an error. This
// pins the exact JSON, the same way claude-envelope.test.ts pins the Pre shape.
//
// Run: npx tsx apps/plugin/test/post-context.test.ts

import assert from "node:assert/strict";
import { postToolUseContext } from "../src/hooks/adapter-runner.js";

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log("  PASS " + name); }
  catch (e) { failed++; console.error("  FAIL " + name + ": " + (e instanceof Error ? e.message : String(e))); }
}

test("summary rides hookSpecificOutput.additionalContext under PostToolUse", () => {
  assert.deepEqual(postToolUseContext({ distilledOutput: "summary" }), {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: "summary",
    },
  });
});

test("no decision key leaks to the top level", () => {
  const out = postToolUseContext({ distilledOutput: "summary" });
  assert.deepEqual(Object.keys(out!), ["hookSpecificOutput"]);
});

test("no summary -> no output", () => {
  assert.equal(postToolUseContext({}), null);
  assert.equal(postToolUseContext({ distilledOutput: "" }), null);
});

process.on("exit", () => {
  console.log("  post-context: " + passed + " passed, " + failed + " failed");
  if (failed > 0) process.exitCode = 1;
});
