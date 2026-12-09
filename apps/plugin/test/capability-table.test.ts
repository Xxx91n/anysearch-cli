// The capability table is the one source for the routing card, the skill's
// ## Tools and ## Decision tree sections, and this package's AGENTS.md
// capabilities section. These checks pin the table's shape, the rendered
// lists, and the package wiring; the generated documents themselves are
// compared with HEAD by capability-drift.test.ts.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { KERNEL_TOOL_NAMES } from "@anysearch-cli/kernel/tool-json-schemas";
import {
  CAPABILITIES,
  renderCard,
  renderSkillTools,
  renderSkillDecisionTree,
  renderAgentsCapabilities,
  renderCliSkillTriggers,
  renderCliSkillCommands,
} from "../src/capabilities.js";

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log("  PASS " + name); }
  catch (e) { failed++; console.error("  FAIL " + name + ": " + (e instanceof Error ? e.message : String(e))); }
}

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));

test("one row per kernel tool, no more no less", () => {
  assert.deepEqual(
    new Set(CAPABILITIES.map((capability) => capability.mcpTool)),
    new Set(KERNEL_TOOL_NAMES),
    "the table describes exactly the kernel tool names, no more no less",
  );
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

test("the CLI column lists the CLI entry points", () => {
  const withCli = CAPABILITIES.flatMap((capability) => capability.cliCommands ?? []);
  assert.deepEqual(
    withCli,
    ["ans search --json", "ans chat -p \"<question>\"", "ans consolidate --session <id>", "ans consolidate --memory <id>"],
  );
  assert.ok(
    !withCli.some((command) => /[|&;]/.test(command)),
    "cliCommands 每条都是能直接跑的单条命令，不是 shell 片段",
  );
  const without = CAPABILITIES.filter((capability) => !capability.cliCommands?.length).map((capability) => capability.mcpTool);
  assert.deepEqual(without, ["research_web", "recall_memory", "query_knowledge"], "the CLI has no deep-research, recall or knowledge-base command");
});

test("every render names every row", () => {
  const card = renderCard();
  const tools = renderSkillTools();
  const tree = renderSkillDecisionTree();
  const agents = renderAgentsCapabilities();
  for (const capability of CAPABILITIES) {
    assert.ok(card.includes(capability.mcpTool), "routing card misses " + capability.mcpTool);
    assert.ok(tools.includes("**" + capability.mcpTool + "**"), "## Tools misses " + capability.mcpTool);
    assert.ok(tree.includes(capability.trigger), "decision tree misses a trigger");
    assert.ok(tree.includes(capability.mcpTool), "decision tree misses " + capability.mcpTool);
  }
  for (const name of ["ans_search_web", "ans_research_web", "ans_recall_memory", "ans_query_knowledge", "ans_chat"]) {
    assert.ok(agents.includes("`" + name + "`"), "AGENTS.md capabilities miss " + name);
  }
});

test("CLI-only skill renders every CLI command and no MCP tool name", () => {
  const triggers = renderCliSkillTriggers();
  const commands = renderCliSkillCommands();
  for (const capability of CAPABILITIES) {
    if (!capability.cliCommands?.length) {
      assert.ok(!triggers.includes(capability.trigger), "no CLI command means the trigger must not appear");
      assert.ok(!commands.includes(capability.mcpTool), "no CLI command means the row must not appear");
      continue;
    }
    assert.ok(triggers.includes(capability.trigger), "CLI skill misses a trigger");
    for (const command of capability.cliCommands) {
      assert.ok(commands.includes("`" + command + "`"), "CLI skill misses " + command);
    }
  }
  assert.ok(!commands.includes("ans_"), "a host without MCP must not be told to call an ans_* tool");
});

test("AGENTS.md fail-open section names every tool", () => {
  const agents = readFileSync(join(PLUGIN_ROOT, "AGENTS.md"), "utf8");
  const start = agents.indexOf("## Fail-open behavior");
  assert.ok(start >= 0, "AGENTS.md needs a Fail-open behavior section");
  const end = agents.indexOf("\n## ", start + 1);
  const section = agents.slice(start, end < 0 ? undefined : end);
  for (const capability of CAPABILITIES) {
    assert.ok(section.includes(capability.mcpTool), "Fail-open behavior does not mention " + capability.mcpTool);
  }
});

test("package exports expose the table on its own subpath", () => {
  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8"));
  assert.deepEqual(pkg.exports["./capabilities"], {
    types: "./src/capabilities.ts",
    default: "./dist/capabilities.cjs",
  });
  assert.ok(pkg.files.includes("src/capabilities.ts"), "the types path must be in files[] so the tarball carries it");
});

process.on("exit", () => {
  console.log("  capability-table: " + passed + " passed, " + failed + " failed");
  if (failed > 0) process.exitCode = 1;
});
