// Run a sibling gate script (spawn) and sort its result into pass / red /
// unverifiable: exit 0 -> report, non-zero -> fail, could-not-run (spawn error,
// ENOBUFS, signal, non-integer status, exit 2) -> failUnverifiable. On failure the
// full child output also goes to stderr so the gate log keeps every [FAIL] line.
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";

export const DETAIL_HEAD = 200;
export const DETAIL_TAIL = 200;
// Generous cap: a long [FAIL] list must not be killed by ENOBUFS. If it ever is,
// classifyGateResult reports it as unverifiable rather than a false red.
const MAX_BUFFER = 4 * 1024 * 1024;

function bounded(text) {
  if (text.length <= DETAIL_HEAD + DETAIL_TAIL) return text;
  return text.slice(0, DETAIL_HEAD) + "\n…\n" + text.slice(-DETAIL_TAIL);
}

// Bound stdout and stderr separately so a long stderr stack cannot push the
// gate's own [FAIL] lines (which live on stdout) out of the reported window.
function joined(stdout, stderr) {
  return [bounded(stdout), bounded(stderr)].filter(Boolean).join("\n");
}

export function classifyGateResult(res, label, passMessage) {
  const stdout = String(res.stdout ?? "").trim();
  const stderr = String(res.stderr ?? "").trim();
  const full = [stdout, stderr].filter(Boolean).join("\n");
  if (res.error) {
    const note = res.error.code === "ENOBUFS"
      ? label + " output exceeded the capture buffer (truncated output)"
      : label + " could not run: " + res.error.message;
    // Keep whatever partial output survived, so the failure log is not empty.
    return { kind: "unverifiable", message: note + (full ? ":\n" + joined(stdout, stderr) : ""), full };
  }
  const tail = full ? ":\n" + joined(stdout, stderr) : "";
  if (res.status === null) {
    return { kind: "unverifiable", message: label + " could not run — killed by " + (res.signal ?? "a signal") + tail, full };
  }
  if (!Number.isInteger(res.status)) {
    return { kind: "unverifiable", message: label + " could not run — no exit status" + tail, full };
  }
  if (res.status === 2) {
    return { kind: "unverifiable", message: label + " could not run (exit 2)" + tail, full };
  }
  if (res.status !== 0) {
    return { kind: "red", message: label + " gate red (exit " + res.status + ")" + tail, full };
  }
  return { kind: "pass", message: tail ? passMessage + tail : passMessage, full };
}

export function runGateScript(scriptRel, label, passMessage, deps) {
  const res = spawnSync(process.execPath, [path.join(deps.root, scriptRel)], { cwd: deps.root, stdio: ["ignore", "pipe", "pipe"], maxBuffer: MAX_BUFFER });
  const verdict = classifyGateResult(res, label, passMessage);
  if (verdict.kind !== "pass") {
    if (verdict.full) deps.stderr.write(verdict.full + "\n");
    if (verdict.kind === "unverifiable") return deps.failUnverifiable(verdict.message);
    return deps.fail(verdict.message);
  }
  deps.report("pass", verdict.message);
}
