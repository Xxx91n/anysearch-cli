// Turn a spawnSync result from a sibling gate script into one of three outcomes:
// pass (exit 0), red (the check ran and failed), or unverifiable (it could not run).
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";

export const DETAIL_HEAD = 200;
export const DETAIL_TAIL = 200;

function bounded(text) {
  if (text.length <= DETAIL_HEAD + DETAIL_TAIL) return text;
  return text.slice(0, DETAIL_HEAD) + "\n…\n" + text.slice(-DETAIL_TAIL);
}

export function classifyGateResult(res, label, passMessage) {
  if (res.error) {
    const note = res.error.code === "ENOBUFS"
      ? label + " output exceeded the capture buffer (truncated output; see the gate log)"
      : label + " could not run: " + res.error.message;
    return { kind: "unverifiable", message: note, full: "" };
  }
  const stdout = String(res.stdout ?? "").trim();
  const stderr = String(res.stderr ?? "").trim();
  const full = [stdout, stderr].filter(Boolean).join("\n");
  // Bound stdout and stderr separately so a long stderr stack cannot push the
  // gate's own [FAIL] lines (which live on stdout) out of the reported window.
  const boundedText = [bounded(stdout), bounded(stderr)].filter(Boolean).join("\n");
  const tail = boundedText ? ":\n" + boundedText : "";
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

// Run a sibling gate script and route its outcome: pass -> report, red -> fail,
// unverifiable -> failUnverifiable. On failure the full output also goes to stderr
// so the gate log keeps every failing line, while the report gets a bounded summary.
export function runGateScript(scriptRel, label, passMessage, deps) {
  const res = spawnSync(process.execPath, [path.join(deps.root, scriptRel)], { cwd: deps.root, stdio: ["ignore", "pipe", "pipe"] });
  const verdict = classifyGateResult(res, label, passMessage);
  if (verdict.kind !== "pass") {
    if (verdict.full) deps.stderr.write(verdict.full + "\n");
    if (verdict.kind === "unverifiable") return deps.failUnverifiable(verdict.message);
    return deps.fail(verdict.message);
  }
  deps.report("pass", verdict.message);
}
