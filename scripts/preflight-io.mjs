// The gate's own I/O, in one place: the waits it spends, the stderr writer it
// needs because it may exit right after a line, the flush before that exit, the
// three labels for the output file, and the node-version rule that decides
// whether a .ts test group can run.
import fs from "node:fs";

/** How long a run that already ended may keep the gate waiting on a pipe holder. */
export const CLOSE_CAP_MS = 10_000;
/** How long the output file gets to flush before it counts as incomplete. */
export const DUMP_FLUSH_MS = 2_000;
/** How long the gate's own output gets to flush before it exits. */
export const FLUSH_MS = 1_000;

// Synchronous writer for fd 2: the gate may exit right after a line, and a
// piped stderr drops unsent async lines. A full pipe makes fd 2 throw EAGAIN:
// retry for about 100 ms on the line and as much again on its newline, then
// give up instead of hanging.
export const RETRY_LIMIT = 20;
const RETRY_PAUSE_MS = 5;

export function writeStderr(line, { write = writeOnce, pause = pauseSync } = {}) {
  const bytes = Buffer.from(`${line}\n`);
  const written = writeAll(bytes, 0, { write, pause });
  // A half line would glue onto whatever gets printed next. The newline gets
  // its own retries: the loop above may have left the pipe blocked.
  if (written > 0 && written < bytes.length) {
    writeAll(Buffer.from("\n"), 0, { write, pause });
  }
}

function writeAll(bytes, written, { write, pause }) {
  let retries = 0;
  while (written < bytes.length) {
    try {
      const count = write(2, bytes, written);
      if (count <= 0) break;
      written += count;
    } catch (error) {
      if (error.code !== "EAGAIN" || retries >= RETRY_LIMIT) break;
      retries += 1;
      pause(RETRY_PAUSE_MS);
    }
  }
  return written;
}

function writeOnce(fd, bytes, offset) {
  return fs.writeSync(fd, bytes, offset);
}

function pauseSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Flush the gate's output before it exits.
//
// A write to a pipe is queued, so process.exit drops whatever has not left yet —
// on a red self-test, that is the failing group's own output. An empty write
// queued behind everything else tells us when the buffer is gone; a stream that
// throws or has already gone away counts as flushed, because the gate's answer is
// its exit code, not its output.
//
// Design: the streams and the wait are parameters so a test can hand in a fake
// stream instead of betting on a real pipe, the way writeStderr takes the sink
// it writes to.
export async function flushStreams(streams, timeoutMs = FLUSH_MS) {
  const flushed = streams.map(
    (stream) =>
      new Promise((resolve) => {
        try {
          stream.write("", () => resolve());
        } catch {
          resolve();
        }
      }),
  );
  // Design: the cap is cleared once the race is decided — left pending it would
  // hold the event loop open for its whole length after the flush is done, which
  // a caller without a follow-up process.exit would sit through. It is not
  // unref'd: a flush that never answers has to keep the loop alive long enough to
  // report the code the gate meant to exit with.
  let cap;
  const timedOut = new Promise((resolve) => {
    cap = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([Promise.all(flushed), timedOut]);
  } finally {
    clearTimeout(cap);
  }
}

// The output file's three labels: the whole run, a prefix of one cut by its budget
// or a signal, a file whose writes never finished. Kept out of the gate so a test
// can ask for each state without staging a disk-full.

/** Which of the three states the output file is in. */
export function outputLabel({ failed, finished } = {}) {
  if (failed) return "incomplete output file";
  return finished ? "full output" : "partial output (the run did not finish)";
}

/** Name the run's output file, unless the run never opened one. */
export function reportRunOutput(handle, { write = writeStderr, finished } = {}) {
  if (!handle?.file) return;
  write(`[preflight] ${outputLabel({ failed: handle.failed, finished })}: ${handle.file}`);
}

// Design: the node-version rule is a policy predicate, not I/O; it lives here
// to keep the gate's small helpers in one file — the alternative was a seventh
// ten-line file.
//
// Whether a node version can import the .ts validator the backfill group needs:
// type stripping is on by default from 22.18 on the 22 line and from 23.6 on the
// 23 line, so 23.0-23.5 still needs a flag. A pure function over the version
// string, so the gate's threshold and the tests that pin it read the same rule.

/**
 * True when `version` ("22.17.0") cannot import a .ts file without a flag, or
 * cannot be read as a version at all — an unknown version blocks, never passes.
 */
export function nodeTooOldToStripTypes(version) {
  const [major, minor = 0] = version.split(".").map(Number);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return true;
  return major < 22 || (major === 22 && minor < 18) || (major === 23 && minor < 6);
}
