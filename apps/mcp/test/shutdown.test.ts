// #976 — the MCP server ends its process record and closes the database on the
// way out.
//
// This spawns a real stdio subprocess that builds the same startup engine
// through `createHostEngine`, opens the real process record through
// `registerMcpProcess`, and wires the same exit paths through
// `registerExitDrain`, then makes the process leave the two ways a host does:
// closing stdin, and SIGTERM. The child writes what it saw inside its own exit
// path, so the drain is measured in the process that drained it; the parent
// then reads the database, so the record's write is measured where it landed.
// `test/fixtures/shutdown-child.ts` records why this is a probe rather than
// src/index.ts.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const MCP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHILD = join(MCP_DIR, "test", "fixtures", "shutdown-child.ts");

interface Report {
  /** Pending teardowns right after the startup assembly. */
  pendingAtStart: number;
  /** Pending teardowns when the child finished its exit path. */
  pending: number;
  /** How many times the process record ended. */
  ended: number;
  /** `ended` when the drain reached its last teardown. */
  endedAtDrain: number;
}

interface Probe {
  child: ChildProcess;
  dbPath: string;
  ready: Promise<void>;
  report: () => Report;
}

function startChild(dir: string): Probe {
  const reportPath = join(dir, "report.json");
  const dbPath = join(dir, "anysearch.db");
  const child = spawn(process.execPath, ["--import", "tsx", CHILD], {
    cwd: MCP_DIR,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      ANS_DB_PATH: dbPath,
      USERPROFILE: dir,
      HOME: dir,
      SHUTDOWN_REPORT: reportPath,
    },
  });
  let err = "";
  // Settled by "ready" or by an early exit, whichever the child does first; the
  // caller's test timeout is the only clock involved.
  const ready = Promise.withResolvers<void>();
  child.stderr!.on("data", (chunk) => {
    err += chunk.toString();
    if (err.includes("ready\n")) ready.resolve();
  });
  child.once("exit", (code, signal) => {
    ready.reject(new Error("child exited before ready: code=" + code + " signal=" + signal + "; stderr: " + err.slice(-400)));
  });
  return { child, dbPath, ready: ready.promise, report: () => JSON.parse(readFileSync(reportPath, "utf8")) as Report };
}

function waitForExit(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  const exit = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  child.once("exit", (code, signal) => exit.resolve({ code, signal }));
  return exit.promise;
}

/** The record's end write landed, and it is the only row this child opened. */
function assertRecordEnded(dbPath: string): void {
  const db = new Database(dbPath, { readonly: true });
  try {
    const open = db.prepare("SELECT COUNT(*) AS n FROM process_records WHERE ended_at IS NULL").get() as { n: number };
    assert.equal(open.n, 0, "no process record is left open");
    const mine = db.prepare("SELECT COUNT(*) AS n FROM process_records WHERE entry = 'mcp'").get() as { n: number };
    assert.equal(mine.n, 1, "exactly one mcp process record");
  } finally {
    db.close();
  }
}

/** Shared assertions for both ways out. */
function assertShutdown(probe: Probe): void {
  const report = probe.report();
  assert.ok(report.pendingAtStart > 0, "the startup assembly registered handles to close");
  assert.equal(report.pending, 0, "the exit path left no pending teardown");
  assert.equal(report.ended, 1, "the process record ended exactly once");
  assert.equal(report.endedAtDrain, 1, "the record ended before the drain, so its own connection was still open");
  assertRecordEnded(probe.dbPath);
}

test("closing stdin ends the process record and drains the teardown registry", { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ans-976-stdin-"));
  const probe = startChild(dir);
  try {
    await probe.ready;
    probe.child.stdin!.end();
    const { code } = await waitForExit(probe.child);
    assert.equal(code, 0, "stdin close is a clean exit");
    assertShutdown(probe);
  } finally {
    probe.child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "SIGTERM ends the process record, drains the teardown registry, then re-raises",
  {
    timeout: 60000,
    // Windows has no signal handlers: kill() is TerminateProcess, so the child
    // never runs its handler and there is nothing to observe.
    skip: process.platform === "win32" ? "Windows emulates signals by terminating the process" : false,
  },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "ans-976-sigterm-"));
    const probe = startChild(dir);
    try {
      await probe.ready;
      probe.child.kill("SIGTERM");
      const { signal } = await waitForExit(probe.child);
      assert.equal(signal, "SIGTERM", "the re-raise kept the signal's meaning");
      assertShutdown(probe);
    } finally {
      probe.child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
