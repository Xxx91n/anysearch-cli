// The capability table is the one source for the routing card, the skill's
// ## Tools and ## Decision tree sections, and this package's AGENTS.md tool
// whitelist. These checks pin the table's shape and the package wiring; the
// generated documents themselves are compared with HEAD by
// capability-drift.test.ts.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CAPABILITIES,
  renderCard,
  renderSkillTools,
  renderSkillDecisionTree,
  renderAgentsCapabilities,
} from "../src/capabilities.js";

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log("  PASS " + name); }
  catch (e) { failed++; console.error("  FAIL " + name + ": " + (e instanceof Error ? e.message : String(e))); }
}

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));

test("five intents, every row complete", () => {
  assert.equal(CAPABILITIES.length, 5, "the table describes exactly five intents");
  const tools = new Set<string>();
  for (const capability of CAPABILITIES) {
    assert.ok(capability.mcpTool.length > 0, "every row names an MCP tool");
    assert.ok(capability.purpose.length > 0, capability.mcpTool + " needs a purpose");
    assert.ok(capability.trigger.length > 0, capability.mcpTool + " needs a trigger");
    assert.ok(!capability.trigger.endsWith("."), capability.mcpTool + ": the trigger is a phrase, not a sentence");
    assert.ok(!tools.has(capability.mcpTool), capability.mcpTool + " is listed twice");
    tools.add(capability.mcpTool);
  }
});

test("the CLI column lists the three CLI entry points", () => {
  const withCli = CAPABILITIES.filter((capability) => capability.cliCommand);
  assert.deepEqual(
    withCli.map((capability) => capability.cliCommand),
    ["ans search --json", "ans chat -p", "ans consolidate --session <id> | --memory <id>"],
  );
  const without = CAPABILITIES.filter((capability) => !capability.cliCommand).map((capability) => capability.mcpTool);
  assert.deepEqual(without, ["recall_memory", "query_knowledge"], "the CLI has no recall or knowledge-base command");
});

test("every render names every row", () => {
  const card = renderCard(CAPABILITIES);
  const tools = renderSkillTools(CAPABILITIES);
  const tree = renderSkillDecisionTree(CAPABILITIES);
  const whitelist = renderAgentsCapabilities(CAPABILITIES);
  for (const capability of CAPABILITIES) {
    assert.ok(card.includes(capability.mcpTool), "routing card misses " + capability.mcpTool);
    assert.ok(tools.includes("**" + capability.mcpTool + "**"), "## Tools misses " + capability.mcpTool);
    assert.ok(tree.includes(capability.trigger), "decision tree misses a trigger");
    assert.ok(tree.includes(capability.mcpTool), "decision tree misses " + capability.mcpTool);
    assert.ok(whitelist.includes("`ans_" + capability.mcpTool + "`"), "AGENTS.md whitelist misses " + capability.mcpTool);
  }
});

test("package exports expose the table on its own subpath", () => {
  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8"));
  assert.deepEqual(pkg.exports["./capabilities"], {
    types: "./src/capabilities.ts",
    default: "./dist/capabilities.cjs",
  });
});

process.on("exit", () => {
  console.log("  capability-table: " + passed + " passed, " + failed + " failed");
  if (failed > 0) process.exitCode = 1;
});
