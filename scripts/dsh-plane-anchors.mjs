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
const PREFIX = /ans_\$\{|['"`]ans_['"`]\s*\+/;

/** Returns the anchors missing from code; empty means the plane is wired. */
export function dshPlaneMissing(code) {
  const missing = REQUIRED.filter((tok) => !code.includes(tok));
  if (!PREFIX.test(code)) missing.push("ans_ prefix derivation");
  return missing;
}
