// CodeBuddy PostToolUse return value: the key names are the host's, not ours.
//
// Run: npx tsx apps/plugin/test/codebuddy-envelope.test.ts

import assert from "node:assert/strict";
import { codebuddyPostToolUseOutput } from "../src/hooks/adapters/codebuddy-envelope.js";

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log("  PASS " + name); }
  catch (e) { failed++; console.error("  FAIL " + name + ": " + (e instanceof Error ? e.message : String(e))); }
}

test("summary rides hookSpecificOutput.updatedToolOutput", () => {
  assert.deepEqual(codebuddyPostToolUseOutput({ distilledOutput: "summary" }), {
    hookSpecificOutput: { updatedToolOutput: "summary" },
  });
});

test("no decision key leaks to the top level", () => {
  const out = codebuddyPostToolUseOutput({ distilledOutput: "summary" });
  assert.deepEqual(Object.keys(out!), ["hookSpecificOutput"]);
});

test("no summary -> no output", () => {
  assert.equal(codebuddyPostToolUseOutput({}), null);
  assert.equal(codebuddyPostToolUseOutput({ distilledOutput: "" }), null);
});

process.on("exit", () => {
  console.log("  codebuddy-envelope: " + passed + " passed, " + failed + " failed");
  if (failed > 0) process.exitCode = 1;
});
