import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ANS_DERIVATION_LINE, dshPlaneMissing } from "../dsh-plane-anchors.mjs";
import { stripComments } from "../strip-comments.mjs";

const REAL = stripComments(readFileSync(
  new URL("../../apps/dsh-plugin/src/index.ts", import.meta.url),
  "utf8",
));
const DRIFT = "ANS_DERIVATION_LINE did not match index.ts; check the dsh property's formatting before changing the source";

test("the real dsh source passes the anchors", () => {
  assert.deepEqual(dshPlaneMissing(REAL), []);
});

test("rejects hand-written ans_ names even when the other anchors remain", () => {
  const handWritten = REAL.replace(ANS_DERIVATION_LINE, "dsh: 'ans_search_web',");
  assert.notEqual(handWritten, REAL, DRIFT);
  assert.deepEqual(dshPlaneMissing(handWritten), ["ans_ prefix derivation"]);
});

test("accepts a template-literal prefix", () => {
  const tpl = REAL.replace(ANS_DERIVATION_LINE, "dsh: `ans_${wire}`,");
  assert.notEqual(tpl, REAL, DRIFT);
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
