import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dshPlaneMissing } from "../dsh-plane-anchors.mjs";
import { stripComments } from "../strip-comments.mjs";

const REAL = stripComments(readFileSync(
  new URL("../../apps/dsh-plugin/src/index.ts", import.meta.url),
  "utf8",
));
const DERIVATION_LINE = /dsh:\s*['"`]ans_['"`]\s*\+\s*[^,\n]+,/;

test("the real dsh source passes the anchors", () => {
  assert.deepEqual(dshPlaneMissing(REAL), []);
});

test("rejects hand-written ans_ names even when the other anchors remain", () => {
  const handWritten = REAL.replace(DERIVATION_LINE, "dsh: 'ans_search_web',");
  assert.notEqual(handWritten, REAL, "index.ts no longer derives the dsh name with +; update DERIVATION_LINE");
  assert.deepEqual(dshPlaneMissing(handWritten), ["ans_ prefix derivation"]);
});

test("accepts a template-literal prefix", () => {
  const tpl = REAL.replace(DERIVATION_LINE, "dsh: `ans_${wire}`, ");
  assert.notEqual(tpl, REAL, "index.ts no longer derives the dsh name with +; update DERIVATION_LINE");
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
