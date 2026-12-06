// Classify a spawnSync result from a sibling gate script. Kept out of ship-gate.mjs
// so the exit-code branches are unit-testable without running the whole gate.
const HEAD_LIMIT = 200;
const TAIL_LIMIT = 200;

export function classifyGateResult(res, label, passMessage) {
  if (res.error) {
    return { kind: "unverifiable", message: label + " could not run: " + res.error.message };
  }
  const raw = [String(res.stdout ?? "").trim(), String(res.stderr ?? "").trim()].filter(Boolean).join("\n");
  const detail = raw.length > HEAD_LIMIT + TAIL_LIMIT
    ? raw.slice(0, HEAD_LIMIT) + "\n…\n" + raw.slice(-TAIL_LIMIT)
    : raw;
  const tail = detail ? ":\n" + detail : "";
  if (res.status === null) {
    return { kind: "unverifiable", message: label + " could not run — killed by " + (res.signal ?? "a signal") + tail };
  }
  if (res.status === 2) {
    return { kind: "unverifiable", message: label + " could not run (exit 2)" + tail };
  }
  if (res.status !== 0) {
    return { kind: "red", message: label + " gate red (exit " + res.status + ")" + tail };
  }
  return { kind: "pass", message: tail ? passMessage + tail : passMessage };
}
