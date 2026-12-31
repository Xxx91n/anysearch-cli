// #1124: shared daemon idle exit (spec #1120 §2.7).
//
// Spawns the real entry to pin the external contract: idle exit code 0,
// discovery/lock cleanup, ended process row, /health not resetting the timer,
// in-flight /mcp requests and MCP tasks blocking exit, and upgrade gate/pause
// keeping the daemon alive. Two in-process tests cover teardown-count and
// lock/discovery state at the moment `exit(0)` is called.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connect, createServer } from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { AdmissionClosedError, BUILD_INFO_SCHEMA, openTaskRegistry, pendingTeardowns } from "@anysearch-cli/store";
import { MemoryPipeline, pendingMemoryWrites } from "@anysearch-cli/kernel";
import { startDaemon } from "../src/daemon.js";
import { inFlightMcpTaskCount, withMcpTask } from "../src/mcp-task.js";
import { createMcpToolState } from "../src/tool-state.js";
import { createMockEngine } from "./helpers/mock-engine.js";

const MCP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(MCP_DIR, "src", "index.ts");

interface Discovery {
  version: number;
  url: string;
  pid: number;
  startedAt: string;
  buildId: string | null;
  domain: string;
  host: string;
  instanceId: string;
}

function tempHome(tag: string): { home: string; dbPath: string; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-idle-" + tag + "-"));
  return {
    home,
    dbPath: join(home, "ans.db"),
    cleanup: () => { try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* best effort */ } },
  };
}

function sandboxEnv(home: string, dbPath: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(ANS_|ANYSEARCH_|EXA_|TAVILY_)/i.test(key)) continue;
    env[key] = value;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.ANS_DB_PATH = dbPath;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function freePort(): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const probe = createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const address = probe.address();
    const port = typeof address === "object" && address ? address.port : 0;
    probe.close((error) => error ? reject(error) : resolve(port));
  });
  return promise;
}

function spawnDaemon(args: string[], env: NodeJS.ProcessEnv): { child: ChildProcess; stderr: () => string } {
  const child = spawn(process.execPath, ["--import", "tsx", ENTRY, "--transport", "http", "--daemon", ...args], {
    cwd: MCP_DIR,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  return { child, stderr: () => stderr };
}

function waitForDaemonReady(child: ChildProcess, stderr: () => string): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  let settled = false;
  child.stderr.on("data", () => {
    if (settled) return;
    const match = /HTTP daemon on port (\d+)/.exec(stderr());
    if (match) {
      settled = true;
      resolve(Number(match[1]));
    }
  });
  child.once("exit", (code, signal) => {
    if (settled) return;
    settled = true;
    reject(new Error("daemon exited before ready (code=" + String(code) + ", signal=" + String(signal) + "): " + stderr().slice(-600)));
  });
  return promise;
}

function waitForExit(child: ChildProcess, timeoutMs = 30000): Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }> {
  const { promise, resolve } = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null; at: number }>();
  if (child.exitCode !== null || child.signalCode !== null) {
    resolve({ code: child.exitCode, signal: child.signalCode, at: Date.now() });
    return promise;
  }
  const timer = setTimeout(() => { child.kill(); }, timeoutMs);
  child.once("exit", (code, signal) => {
    clearTimeout(timer);
    resolve({ code, signal, at: Date.now() });
  });
  return promise;
}

async function stopDaemon(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = waitForExit(child, 30000);
  child.kill("SIGTERM");
  await exited;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function discoveryPath(home: string, domain = "default"): string {
  return join(home, ".ans", "mcp", domain + ".json");
}

function readDiscovery(home: string, domain = "default"): Discovery {
  return JSON.parse(readFileSync(discoveryPath(home, domain), "utf8")) as Discovery;
}

function fileToken(home: string): string {
  return readFileSync(join(home, ".ans", "server-token"), "utf8").trim();
}

function pauseRecordPath(home: string): string {
  return join(home, ".ans", ".upgrade-pause.json");
}

function writePauseRecord(home: string): void {
  mkdirSync(dirname(pauseRecordPath(home)), { recursive: true });
  writeFileSync(pauseRecordPath(home), JSON.stringify({
    version: 1,
    gateId: "upgrade-idle-test",
    gateOpenedAt: null,
    drainedAt: new Date().toISOString(),
    from: { buildId: null, version: "0.0.0", commit: null, builtAt: null },
  }) + "\n", "utf8");
}

function writeBuildFile(file: string, version: string, commit: string): void {
  writeFileSync(file, JSON.stringify({
    schema: BUILD_INFO_SCHEMA,
    packageName: "@anysearch-cli/cli",
    version,
    commit,
    dirty: false,
    builtAt: "2026-12-30T00:00:00.000Z",
  }) + "\n", "utf8");
}

function processRows(dbPath: string): Array<{ pid: number; entry: string; endedAt: string | null }> {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (db.prepare("SELECT pid, entry, ended_at AS endedAt FROM process_records ORDER BY id").all() as Array<Record<string, unknown>>)
      .map((row) => ({
        pid: Number(row.pid),
        entry: String(row.entry),
        endedAt: typeof row.endedAt === "string" ? row.endedAt : null,
      }));
  } finally {
    db.close();
  }
}

async function health(port: number, token: string): Promise<number> {
  const response = await fetch("http://127.0.0.1:" + port + "/health", {
    headers: { Authorization: "Bearer " + token },
  });
  await response.body?.cancel().catch(() => {});
  return response.status;
}

function killAfterTest(child: ChildProcess): () => void {
  return () => { if (child.exitCode === null && child.signalCode === null) child.kill(); };
}

test("idle exit ends the daemon with code 0, clears discovery/lock and ends the process row", { timeout: 90000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("basic");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath, { ANS_MCP_IDLE_MS: "700" });
  const port = await freePort();
  const daemon = spawnDaemon(["--port", String(port)], env);
  t.after(killAfterTest(daemon.child));
  try {
    const readyPort = await waitForDaemonReady(daemon.child, daemon.stderr);
    assert.equal(readyPort, port, daemon.stderr());
    assert.equal(existsSync(discoveryPath(home)), true);
    assert.equal(existsSync(discoveryPath(home) + ".lock"), true);

    const result = await waitForExit(daemon.child, 30000);
    assert.equal(result.code, 0, "idle exit uses exit code 0: " + daemon.stderr());
    assert.equal(result.signal, null);
    assert.equal(existsSync(discoveryPath(home)), false, "our own discovery record is cleared");
    assert.equal(existsSync(discoveryPath(home) + ".lock"), false, "our own singleton lock is released");
    const rows = processRows(dbPath);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0]!.pid, daemon.child.pid);
    assert.equal(rows[0]!.entry, "mcp");
    assert.equal(typeof rows[0]!.endedAt, "string", "the process row is ended on idle exit");
  } finally {
    await stopDaemon(daemon.child);
  }
});

test("ANS_MCP_IDLE_MS=0 disables idle exit", { timeout: 90000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("disabled");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath, { ANS_MCP_IDLE_MS: "0" });
  const port = await freePort();
  const daemon = spawnDaemon(["--port", String(port)], env);
  t.after(killAfterTest(daemon.child));
  try {
    await waitForDaemonReady(daemon.child, daemon.stderr);
    await delay(1200);
    assert.equal(daemon.child.exitCode, null, "0 disables idle exit: " + daemon.stderr());
    assert.equal(await health(port, fileToken(home)), 200);
    assert.equal(existsSync(discoveryPath(home)), true);
  } finally {
    await stopDaemon(daemon.child);
  }
});

test("an invalid ANS_MCP_IDLE_MS falls back to the 30-minute default and warns once", { timeout: 90000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("bad-value");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath, { ANS_MCP_IDLE_MS: "abc" });
  const port = await freePort();
  const daemon = spawnDaemon(["--port", String(port)], env);
  t.after(killAfterTest(daemon.child));
  try {
    await waitForDaemonReady(daemon.child, daemon.stderr);
    await delay(1000);
    assert.equal(daemon.child.exitCode, null, "the fallback default is 30 minutes");
    const warnings = daemon.stderr().match(/ANS_MCP_IDLE_MS=abc/g) ?? [];
    assert.equal(warnings.length, 1, "the bad value is warned once: " + daemon.stderr());
    assert.match(daemon.stderr(), /using 1800000ms/);
  } finally {
    await stopDaemon(daemon.child);
  }
});

test("/health does not reset the idle countdown", { timeout: 90000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("health");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath, { ANS_MCP_IDLE_MS: "600" });
  const port = await freePort();
  const daemon = spawnDaemon(["--port", String(port)], env);
  t.after(killAfterTest(daemon.child));
  try {
    await waitForDaemonReady(daemon.child, daemon.stderr);
    const token = fileToken(home);
    const start = Date.now();
    let polls = 0;
    while (Date.now() - start < 5000) {
      if (daemon.child.exitCode !== null || daemon.child.signalCode !== null) break;
      try {
        assert.equal(await health(port, token), 200);
        polls += 1;
      } catch {
        // The process may exit between the liveness check and the fetch.
      }
      await delay(100);
    }
    const result = await waitForExit(daemon.child, 5000);
    assert.equal(result.code, 0, "the daemon exits despite /health being polled: " + daemon.stderr());
    assert.ok(polls >= 2, "health was polled during the window (polls=" + polls + ")");
  } finally {
    await stopDaemon(daemon.child);
  }
});

test("an in-flight /mcp request blocks idle exit and the countdown restarts after it finishes", { timeout: 90000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("in-flight");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath, { ANS_MCP_IDLE_MS: "500" });
  const port = await freePort();
  const daemon = spawnDaemon(["--port", String(port)], env);
  t.after(killAfterTest(daemon.child));
  try {
    await waitForDaemonReady(daemon.child, daemon.stderr);
    const token = fileToken(home);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });

    const req = httpRequest({
      host: "127.0.0.1",
      port,
      path: "/mcp",
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        Authorization: "Bearer " + token,
        "Content-Length": String(Buffer.byteLength(body)),
      },
    });
    const respond = new Promise<IncomingMessage>((resolve, reject) => {
      req.once("response", resolve);
      req.once("error", reject);
    });
    // Send headers + a partial body: the request is in flight (counted before
    // body parsing) and stays open past two idle windows.
    req.write(body.slice(0, 4));
    await delay(1300);
    assert.equal(daemon.child.exitCode, null, "no idle exit while the /mcp request is in flight: " + daemon.stderr());
    assert.equal(existsSync(discoveryPath(home)), true, "discovery stays while busy");

    req.end(body.slice(4));
    const res = await respond;
    await new Promise<void>((resolve) => {
      res.resume();
      res.once("end", () => resolve());
    });
    assert.equal(res.statusCode, 200);
    const finishedAt = Date.now();

    const result = await waitForExit(daemon.child, 30000);
    assert.equal(result.code, 0, "idle exit after the request finished: " + daemon.stderr());
    assert.ok(result.at - finishedAt >= 250,
      "the countdown restarted after the request finished (waited " + (result.at - finishedAt) + " ms)");
  } finally {
    await stopDaemon(daemon.child);
  }
});

test("an upgrade pause record keeps the daemon alive until it is cleared", { timeout: 90000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("pause");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath, { ANS_MCP_IDLE_MS: "500" });
  const port = await freePort();
  const daemon = spawnDaemon(["--port", String(port)], env);
  t.after(killAfterTest(daemon.child));
  try {
    await waitForDaemonReady(daemon.child, daemon.stderr);
    writePauseRecord(home);
    await delay(1500);
    assert.equal(daemon.child.exitCode, null, "no idle exit while the pause record exists: " + daemon.stderr());
    assert.equal(existsSync(discoveryPath(home)), true);

    rmSync(pauseRecordPath(home), { force: true });
    const result = await waitForExit(daemon.child, 30000);
    assert.equal(result.code, 0, "idle exit after the pause record cleared: " + daemon.stderr());
    assert.equal(existsSync(discoveryPath(home)), false);
  } finally {
    await stopDaemon(daemon.child);
  }
});

test("an upgrade admission gate keeps the daemon alive until it closes", { timeout: 90000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("gate");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath, { ANS_MCP_IDLE_MS: "500" });
  const port = await freePort();
  const daemon = spawnDaemon(["--port", String(port)], env);
  t.after(killAfterTest(daemon.child));
  try {
    await waitForDaemonReady(daemon.child, daemon.stderr);
    const registry = openTaskRegistry(dbPath);
    try {
      registry.openGate({ note: "idle exit test" });
      await delay(1500);
      assert.equal(daemon.child.exitCode, null, "no idle exit while the admission gate is open: " + daemon.stderr());
      assert.equal(existsSync(discoveryPath(home)), true);

      registry.closeGate();
    } finally {
      registry.close();
    }
    const result = await waitForExit(daemon.child, 30000);
    assert.equal(result.code, 0, "idle exit after the gate closed: " + daemon.stderr());
  } finally {
    await stopDaemon(daemon.child);
  }
});

test("idle exit clears only its own discovery record", { timeout: 90000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("own-discovery");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath, { ANS_MCP_IDLE_MS: "500" });
  const port = await freePort();
  const daemon = spawnDaemon(["--port", String(port)], env);
  t.after(killAfterTest(daemon.child));
  try {
    await waitForDaemonReady(daemon.child, daemon.stderr);
    const original = readDiscovery(home);
    const foreign: Discovery = { ...original, pid: 999_999, instanceId: "another-daemon" };
    writeFileSync(discoveryPath(home), JSON.stringify(foreign) + "\n", "utf8");

    const result = await waitForExit(daemon.child, 30000);
    assert.equal(result.code, 0, daemon.stderr());
    assert.equal(existsSync(discoveryPath(home)), true, "another pid's discovery record is left alone");
    assert.equal(readDiscovery(home).pid, 999_999);
  } finally {
    await stopDaemon(daemon.child);
  }
});

test("idle exit force-closes a stuck half-sent request instead of hanging", { timeout: 90000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("stuck-conn");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath, { ANS_MCP_IDLE_MS: "500" });
  const port = await freePort();
  const daemon = spawnDaemon(["--port", String(port)], env);
  t.after(killAfterTest(daemon.child));
  try {
    await waitForDaemonReady(daemon.child, daemon.stderr);
    const socket = connect({ port, host: "127.0.0.1" });
    t.after(() => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("error", reject);
    });
    // Headers never finish: the request is not counted as activity, but the
    // open socket keeps server.close() waiting until the forced-close fallback.
    socket.write("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:" + port + "\r\n");

    const result = await waitForExit(daemon.child, 30000);
    assert.equal(result.code, 0, "a stuck connection must not hang idle exit: " + daemon.stderr());
    assert.equal(existsSync(discoveryPath(home)), false, "discovery is still cleared");
    assert.equal(existsSync(discoveryPath(home) + ".lock"), false, "the lock is still released");
  } finally {
    await stopDaemon(daemon.child);
  }
});

test("in-process idle exit ends the process record, runs teardown to zero and releases the lock before exit(0)", { timeout: 30000 }, async (t) => {
  const { home, cleanup } = tempHome("in-process");
  t.after(cleanup);
  const env = { HOME: home, USERPROFILE: home, ANS_MCP_IDLE_MS: "150" } as NodeJS.ProcessEnv;
  const events: string[] = [];
  let teardownsAtExit = -1;
  const { promise: exited, resolve: resolveExit } = Promise.withResolvers<number>();
  const handle = await startDaemon(createMockEngine() as never, createMcpToolState(), {
    port: 0,
    portSpecified: true,
    env,
    warn: () => {},
    idleExit: {
      endProcessRecord: () => { events.push("endRecord"); },
      exit: (code) => {
        events.push("exit");
        teardownsAtExit = pendingTeardowns();
        resolveExit(code);
      },
    },
  });
  try {
    const code = await exited;
    assert.equal(code, 0);
    assert.equal(teardownsAtExit, 0, "pendingTeardowns() === 0 before exit(0)");
    assert.deepEqual(events, ["endRecord", "exit"]);
    assert.equal(existsSync(discoveryPath(home)), false, "discovery is already cleared at exit(0)");
    assert.equal(existsSync(discoveryPath(home) + ".lock"), false, "the singleton lock is released before exit(0)");
    assert.equal(handle.server.listening, false);
  } finally {
    await handle.close();
  }
});

test("an idle daemon exits 0 when a different valid build appears on disk", { timeout: 30000 }, async (t) => {
  const { home, cleanup } = tempHome("build-switch");
  t.after(cleanup);
  const buildFile = join(home, "build-info.json");
  writeBuildFile(buildFile, "0.4.0", "aaaaaaaa");
  const env = { HOME: home, USERPROFILE: home, ANS_MCP_IDLE_MS: "120", ANS_SERVER_TOKEN: "build-switch-token" } as NodeJS.ProcessEnv;
  const { promise: exited, resolve: resolveExit } = Promise.withResolvers<number>();
  const handle = await startDaemon(createMockEngine() as never, createMcpToolState(), {
    port: 0,
    portSpecified: true,
    env,
    warn: () => {},
    buildInfoFile: buildFile,
    idleExit: {
      endProcessRecord: () => {},
      exit: (code) => resolveExit(code),
    },
  });
  try {
    assert.equal(handle.health.buildId, "0.4.0+aaaaaaaa");
    writeBuildFile(buildFile, "0.5.0", "bbbbbbbb");
    const code = await exited;
    assert.equal(code, 0);
    assert.equal(existsSync(discoveryPath(home)), false, "discovery cleared on build self-exit");
    assert.equal(existsSync(discoveryPath(home) + ".lock"), false, "lock released on build self-exit");
  } finally {
    await handle.close();
  }
});

test("a different disk build waits for an in-flight /mcp request before exiting", { timeout: 30000 }, async (t) => {
  const { home, cleanup } = tempHome("build-busy");
  t.after(cleanup);
  const buildFile = join(home, "build-info.json");
  writeBuildFile(buildFile, "0.4.0", "aaaaaaaa");
  const token = "build-busy-token";
  const env = { HOME: home, USERPROFILE: home, ANS_MCP_IDLE_MS: "120", ANS_SERVER_TOKEN: token } as NodeJS.ProcessEnv;
  let exitCode: number | undefined;
  const { promise: exited, resolve: resolveExit } = Promise.withResolvers<number>();
  const handle = await startDaemon(createMockEngine() as never, createMcpToolState(), {
    port: 0,
    portSpecified: true,
    env,
    warn: () => {},
    buildInfoFile: buildFile,
    idleExit: {
      endProcessRecord: () => {},
      exit: (code) => { exitCode = code; resolveExit(code); },
    },
  });
  try {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const req = httpRequest({
      host: "127.0.0.1",
      port: handle.port,
      path: "/mcp",
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        Authorization: "Bearer " + token,
        "Content-Length": String(Buffer.byteLength(body)),
      },
    });
    const respond = new Promise<IncomingMessage>((resolve, reject) => {
      req.once("response", resolve);
      req.once("error", reject);
    });
    req.write(body.slice(0, 4));
    writeBuildFile(buildFile, "0.5.0", "bbbbbbbb");
    await delay(450);
    assert.equal(exitCode, undefined, "no self-exit while the request runs on the old build");
    assert.equal(existsSync(discoveryPath(home)), true, "discovery stays while busy");

    req.end(body.slice(4));
    const res = await respond;
    await new Promise<void>((resolve) => {
      res.resume();
      res.once("end", () => resolve());
    });
    assert.equal(res.statusCode, 200);
    const finishedAt = Date.now();
    const code = await exited;
    assert.equal(code, 0);
    assert.ok(Date.now() - finishedAt >= 150, "exit waits for the post-request idle confirmation");
    assert.equal(existsSync(discoveryPath(home)), false);
  } finally {
    await handle.close();
  }
});

test("an open upgrade_gate refuses new calls and blocks build self-exit until it closes", { timeout: 30000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("build-gate");
  t.after(cleanup);
  const buildFile = join(home, "build-info.json");
  writeBuildFile(buildFile, "0.4.0", "aaaaaaaa");
  const env = { HOME: home, USERPROFILE: home, ANS_MCP_IDLE_MS: "120", ANS_SERVER_TOKEN: "build-gate-token" } as NodeJS.ProcessEnv;
  const registry = openTaskRegistry(dbPath);
  const engine = createMockEngine();
  Object.defineProperty(engine.store, "createTaskRegistry", { value: () => registry });
  let exitCode: number | undefined;
  const { promise: exited, resolve: resolveExit } = Promise.withResolvers<number>();
  const handle = await startDaemon(engine as never, createMcpToolState(), {
    port: 0,
    portSpecified: true,
    env,
    warn: () => {},
    buildInfoFile: buildFile,
    idleExit: {
      endProcessRecord: () => {},
      exit: (code) => { exitCode = code; resolveExit(code); },
    },
  });
  try {
    registry.openGate({ note: "build gate test" });
    writeBuildFile(buildFile, "0.5.0", "bbbbbbbb");
    const refused = await withMcpTask<{ isError: true; structuredContent: Record<string, unknown> }>(engine, "probe_tool", async () => {
      throw new Error("the handler must not run while admission is closed");
    });
    assert.equal(refused.isError, true);
    assert.equal(refused.structuredContent.errorKind, "upgrade-in-progress");
    await delay(400);
    assert.equal(exitCode, undefined, "the daemon stays alive while the gate is closed");
    assert.equal(existsSync(discoveryPath(home)), true);

    registry.closeGate();
    const code = await exited;
    assert.equal(code, 0, "after admission reopens it exits on the build change");
    assert.equal(existsSync(discoveryPath(home)), false);
  } finally {
    registry.close();
    await handle.close();
  }
});

test("withMcpTask keeps the in-flight count balanced on normal, refused, throwing and unreadable calls", { timeout: 30000 }, async () => {
  assert.equal(inFlightMcpTaskCount(), 0, "baseline");
  let inside = -1;
  const ok = await withMcpTask(createMockEngine(), "probe_tool", async () => {
    inside = inFlightMcpTaskCount();
    return { isError: false };
  });
  assert.equal(inside, 1, "the handler runs while the call counts as in flight");
  assert.equal(ok.isError, false);
  assert.equal(inFlightMcpTaskCount(), 0, "a normal call releases its count");

  const refused = await withMcpTask({
    store: {
      createTaskRegistry: () => ({
        registerTask: () => {
          throw new AdmissionClosedError({
            gateId: "g1",
            openedAt: new Date().toISOString(),
            openedByPid: process.pid,
            openedByHost: "test-host",
            note: null,
          });
        },
      }),
    },
  } as never, "probe_tool", async (): Promise<{ isError?: boolean }> => {
    throw new Error("the handler must not run for a refused call");
  });
  assert.equal(refused.isError, true);
  assert.equal(inFlightMcpTaskCount(), 0, "a refused call never counts");

  await assert.rejects(
    withMcpTask(createMockEngine(), "probe_tool", async () => { throw new Error("handler boom"); }),
    /handler boom/,
  );
  assert.equal(inFlightMcpTaskCount(), 0, "a throwing handler still releases its count");

  const hostile = { get isError(): boolean { throw new Error("unreadable result"); } };
  const passed = await withMcpTask(createMockEngine(), "probe_tool", async () => hostile);
  assert.equal(passed, hostile);
  assert.equal(inFlightMcpTaskCount(), 0, "an unreadable result still releases its count");
});

test("a pending background memory write blocks idle exit until it lands", { timeout: 30000 }, async (t) => {
  const { home, cleanup } = tempHome("pending-write");
  t.after(cleanup);
  const env = { HOME: home, USERPROFILE: home, ANS_MCP_IDLE_MS: "120" } as NodeJS.ProcessEnv;
  let exitedAt: number | undefined;
  const { promise: exited, resolve: resolveExit } = Promise.withResolvers<number>();
  const handle = await startDaemon(createMockEngine() as never, createMcpToolState(), {
    port: 0,
    portSpecified: true,
    env,
    warn: () => {},
    idleExit: {
      endProcessRecord: () => {},
      exit: (code) => { exitedAt = Date.now(); resolveExit(code); },
    },
  });
  try {
    const { promise: anchorGate, resolve: releaseAnchor } = Promise.withResolvers<void>();
    const store = {
      getAnchors() { return []; },
      async saveAnchor(_s: string, type: string) { if (type === "l2_recall") await anchorGate; },
      searchMemory() { return Promise.resolve([{ content: "hit" }]); },
    };
    const retriever = {
      async search(q: { query: string; mode?: string }) {
        return {
          query: q.query,
          mode: q.mode || "fast",
          results: [{ url: "https://example.com/1", title: "R1", snippet: "S1", source: "tavily", score: 1 }],
        };
      },
    };
    const domain = {
      sources: { enabled: ["tavily"] },
      prompts: [],
      skills: { active: ["search"] },
      hooks: { toolWhitelist: ["search"] },
      rag: { adapter: "none" },
    };
    const streamFn = () => ({
      async *[Symbol.asyncIterator]() { yield { type: "text", text: "reuse" }; },
    });
    const pipeline = new MemoryPipeline({
      store: store as never,
      models: undefined,
      retriever: retriever as never,
      domain: domain as never,
      model: { id: "test" } as never,
      streamFn: streamFn as never,
      sessionId: "s1",
    });
    const msgs = [
      { role: "assistant", content: [{ type: "tool_use", name: "search", input: { query: "AI research" } }] },
      ...Array.from({ length: 5 }, (_, j) => ({ role: "user", content: "msg" + j })),
    ];
    await pipeline.consolidate(msgs as never, 1000, true);
    assert.ok(pendingMemoryWrites() > 0, "the in-flight background write is process activity");
    await delay(500);
    assert.equal(exitedAt, undefined, "the pending background write blocks idle exit");
    assert.equal(existsSync(discoveryPath(home)), true);

    releaseAnchor();
    await pipeline.flush();
    const code = await exited;
    assert.equal(code, 0);
    assert.ok(exitedAt !== undefined);
  } finally {
    await handle.close();
  }
});

test("an in-flight MCP task blocks idle exit until withMcpTask returns", { timeout: 30000 }, async (t) => {
  const { home, cleanup } = tempHome("in-flight-task");
  t.after(cleanup);
  const env = { HOME: home, USERPROFILE: home, ANS_MCP_IDLE_MS: "120" } as NodeJS.ProcessEnv;
  let exitedAt: number | undefined;
  const { promise: exited, resolve: resolveExit } = Promise.withResolvers<number>();
  const handle = await startDaemon(createMockEngine() as never, createMcpToolState(), {
    port: 0,
    portSpecified: true,
    env,
    warn: () => {},
    idleExit: {
      endProcessRecord: () => {},
      exit: (code) => { exitedAt = Date.now(); resolveExit(code); },
    },
  });
  try {
    const gate = Promise.withResolvers<void>();
    const running = withMcpTask(createMockEngine(), "idle_probe", () => gate.promise);
    await delay(500);
    assert.equal(exitedAt, undefined, "the in-flight task blocks idle exit");
    assert.equal(existsSync(discoveryPath(home)), true);

    const startedRelease = Date.now();
    gate.resolve();
    await running;
    const code = await exited;
    assert.equal(code, 0);
    assert.ok(exitedAt! - startedRelease >= 70, "exit happened after the window restarted post-task");
  } finally {
    await handle.close();
  }
});
