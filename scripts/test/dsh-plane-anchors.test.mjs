import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dshPlaneMissing } from "../dsh-plane-anchors.mjs";
import { stripComments } from "../strip-comments.mjs";

const REAL = stripComments(readFileSync(
  fileURLToPath(new URL("../../apps/dsh-plugin/src/index.ts", import.meta.url)),
  "utf8",
));

const derived = [
  "KERNEL_TOOL_NAMES.map((wire) => ({",
  "  dsh: 'ans_' + wire,",
  "  timeoutMs: ANS_TOOL_TIMEOUTS[wire],",
  "  parameters: KernelJsonSchemas[t.wire],",
  "  description: KernelToolDescriptions[t.wire],",
  "}));",
  "ctx.tools.register(definition);",
].join("\n");

test("accepts the derived plane", () => {
  assert.deepEqual(dshPlaneMissing(derived), []);
});

test("rejects hand-written ans_ names even when the other anchors remain", () => {
  const handWritten = [
    "const order = KERNEL_TOOL_NAMES.map((name) => name);",
    "const names = ['ans_search_web', 'ans_research_web', 'ans_recall_memory', 'ans_query_knowledge', 'ans_ans_chat'];",
    "timeoutMs: ANS_TOOL_TIMEOUTS[wire],",
    "parameters: KernelJsonSchemas[t.wire],",
    "description: KernelToolDescriptions[t.wire],",
    "ctx.tools.register(definition);",
  ].join("\n");
  assert.deepEqual(dshPlaneMissing(handWritten), ["ans_ prefix derivation"]);
});

test("the real dsh source passes the anchors", () => {
  assert.deepEqual(dshPlaneMissing(REAL), []);
});

test("the real source fails when the ans_ derivation is replaced", () => {
  const handWritten = REAL.replace("dsh: 'ans_' + wire,", "dsh: 'ans_search_web',");
  assert.deepEqual(dshPlaneMissing(handWritten), ["ans_ prefix derivation"]);
});

test("accepts a template-literal prefix", () => {
  const tpl = REAL.replace("dsh: 'ans_' + wire,", "dsh: `ans_${wire}`,");
  assert.deepEqual(dshPlaneMissing(tpl), []);
});

test("names every missing anchor", () => {
  assert.deepEqual(dshPlaneMissing(""), [
    "KERNEL_TOOL_NAMES",
    "ANS_TOOL_TIMEOUTS[",
    "KernelJsonSchemas[",
    "KernelToolDescriptions[",
    "ctx.tools.register(",
    "ans_ prefix derivation",
  ]);
});
