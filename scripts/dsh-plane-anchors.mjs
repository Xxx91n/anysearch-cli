// Structural anchors for the dsh native tool plane. Kept out of ship-gate so
// the strings can be exercised without running the gate.
const REQUIRED = [
  "KERNEL_TOOL_NAMES",
  "ANS_TOOL_TIMEOUTS[",
  "KernelJsonSchemas[",
  "KernelToolDescriptions[",
  "ctx.tools.register(",
];
// The dsh name must be built from the wire name, not hand-written; cover both
// concatenation and template-literal spellings.
export const ANS_PREFIX = /ans_\$\{|['"`]ans_['"`]\s*\+/;
// The `dsh:` assignment that carries the prefix, for callers that need to find
// and replace it; derived from ANS_PREFIX so the rule lives in one place.
export const ANS_DERIVATION_LINE = new RegExp(`dsh:\\s*(?:${ANS_PREFIX.source})[^,\\n]*,`);

/** Returns the anchors missing from code; empty means the plane is wired. */
export function dshPlaneMissing(code) {
  const missing = REQUIRED.filter((tok) => !code.includes(tok));
  if (!ANS_PREFIX.test(code)) missing.push("ans_ prefix derivation");
  return missing;
}
