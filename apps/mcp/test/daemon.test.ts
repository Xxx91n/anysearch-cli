// #1122: spawn the real shared daemon entry and check the external contract:
// loopback listener, per-domain discovery, strict bearer precedence, singleton
// refusal, port failure/fallback, one entry=mcp process row, and exit cleanup.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { captureHostEnv } from "@anysearch-cli/kernel";
import { enterDaemonNeutralCwd } from "../src/daemon.js";
import { anchorDaemonPathEnv } from "../src/daemon-env.js";

const MCP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(MCP_DIR, "src", "index.ts");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Resolve tsx from this package once; a spawned daemon launched from another
// cwd (the neutral-cwd test) can no longer resolve the bare `tsx` specifier.
const TSX_IMPORT = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

interface ProcessRow {
  pid: number;
  entry: string;
  build: string | null;
  endedAt: string | null;
}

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
  const home = mkdtempSync(join(tmpdir(), "ans-mcp-daemon-" + tag + "-"));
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

function spawnDaemon(
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string = MCP_DIR,
): { child: ChildProcess; stderr: () => string } {
  const child = spawn(process.execPath, ["--import", TSX_IMPORT, ENTRY, "--transport", "http", "--daemon", ...args], {
    cwd,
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

// A cold tsx daemon start on a busy Windows runner has taken >30 s (and the
// probe never fired before the old limit killed it); give spawn+exit 60 s
// while the per-test timeouts stay at 90–120 s.
const DAEMON_EXIT_TIMEOUT_MS = 60000;

function waitForExit(child: ChildProcess, timeoutMs = DAEMON_EXIT_TIMEOUT_MS): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const { promise, resolve } = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  if (child.exitCode !== null || child.signalCode !== null) {
    resolve({ code: child.exitCode, signal: child.signalCode });
    return promise;
  }
  const timer = setTimeout(() => { child.kill(); }, timeoutMs);
  child.once("exit", (code, signal) => {
    clearTimeout(timer);
    resolve({ code, signal });
  });
  return promise;
}

async function stopDaemon(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  const exited = waitForExit(child, DAEMON_EXIT_TIMEOUT_MS);
  child.kill("SIGTERM");
  return exited;
}

async function runDaemonToExit(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
  const { child, stderr } = spawnDaemon(args, env);
  const timer = setTimeout(() => { child.kill(); }, DAEMON_EXIT_TIMEOUT_MS);
  try {
    const result = await waitForExit(child, DAEMON_EXIT_TIMEOUT_MS);
    return { ...result, stderr: stderr() };
  } finally {
    clearTimeout(timer);
  }
}

function processRows(dbPath: string): ProcessRow[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (db.prepare("SELECT pid, entry, build, ended_at AS endedAt FROM process_records ORDER BY id").all() as Array<Record<string, unknown>>)
      .map((row) => ({
        pid: Number(row.pid),
        entry: String(row.entry),
        build: typeof row.build === "string" ? row.build : null,
        endedAt: typeof row.endedAt === "string" ? row.endedAt : null,
      }));
  } finally {
    db.close();
  }
}

function discoveryPath(home: string, domain = "default"): string {
  return join(home, ".ans", "mcp", domain + ".json");
}

function readDiscovery(home: string, domain = "default", override?: string): Discovery {
  return JSON.parse(readFileSync(override ?? discoveryPath(home, domain), "utf8")) as Discovery;
}

function fileToken(home: string): string {
  return readFileSync(join(home, ".ans", "server-token"), "utf8").trim();
}

async function health(port: number, token?: string): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const response = await fetch("http://127.0.0.1:" + port + "/health", {
    headers: token === undefined ? {} : { Authorization: "Bearer " + token },
  });
  const body = await response.json().catch(() => null) as Record<string, unknown> | null;
  return { status: response.status, body };
}

test("daemon publishes discovery, serves daemon /health, and registers one entry=mcp row", { timeout: 90000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("lifecycle");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath);
  const port = await freePort();
  const daemon = spawnDaemon(["--port", String(port)], env);
  const exitAfterTest = () => { if (daemon.child.exitCode === null) daemon.child.kill(); };
  t.after(exitAfterTest);
  try {
    const readyPort = await waitForDaemonReady(daemon.child, daemon.stderr);
    assert.equal(readyPort, port, daemon.stderr());
    assert.equal(daemon.stderr().includes("HTTP daemon on port " + port), true);

    const token = fileToken(home);
    if (process.platform !== "win32") {
      assert.equal(statSync(join(home, ".ans", "server-token")).mode & 0o777, 0o600, "token file is owner-only");
    }

    const discovery = readDiscovery(home);
    assert.deepEqual(Object.keys(discovery).sort(), [
      "buildId", "domain", "host", "instanceId", "pid", "startedAt", "url", "version",
    ]);
    assert.equal(discovery.version, 1);
    assert.equal(discovery.url, "http://127.0.0.1:" + port);
    assert.equal(discovery.pid, daemon.child.pid);
    assert.equal(Number.isFinite(Date.parse(discovery.startedAt)), true, discovery.startedAt);
    assert.equal(discovery.buildId, null, "a source-level run has no stamped build-info.json");
    assert.equal(discovery.domain, "default");
    assert.equal(discovery.host, hostname());
    assert.match(discovery.instanceId, UUID_RE);
    if (process.platform !== "win32") {
      assert.equal(statSync(discoveryPath(home)).mode & 0o777, 0o600, "discovery file is owner-only");
    }
    assert.equal(existsSync(discoveryPath(home) + ".lock"), true, "the singleton lock is held while running");

    const unauthenticated = await health(port);
    assert.equal(unauthenticated.status, 401, "daemon /health is never anonymous");
    const served = await health(port, token);
    assert.equal(served.status, 200);
    assert.deepEqual(Object.keys(served.body ?? {}).sort(), [
      "buildId", "builtAt", "commit", "domain", "instanceId", "pid", "server", "startedAt", "status", "version",
    ]);
    assert.equal(served.body?.status, "ok");
    assert.equal(served.body?.server, "anysearch-mcp");
    assert.equal(served.body?.version, "0.0.0");
    assert.equal(served.body?.buildId, null);
    assert.equal(served.body?.commit, null);
    assert.equal(served.body?.builtAt, null);
    assert.equal(served.body?.pid, daemon.child.pid);
    assert.equal(served.body?.startedAt, discovery.startedAt);
    assert.equal(served.body?.instanceId, discovery.instanceId);
    assert.equal(served.body?.domain, "default");

    const openRows = processRows(dbPath);
    assert.equal(openRows.length, 1, JSON.stringify(openRows));
    assert.equal(openRows[0]!.entry, "mcp");
    assert.equal(openRows[0]!.pid, daemon.child.pid);
    assert.equal(openRows[0]!.endedAt, null);
    assert.equal(openRows[0]!.build, null);

    await stopDaemon(daemon.child);
    if (process.platform !== "win32") {
      // POSIX SIGTERM runs the exit drain; Windows kill() is TerminateProcess.
      const ended = processRows(dbPath);
      assert.equal(ended.length, 1, JSON.stringify(ended));
      assert.equal(typeof ended[0]!.endedAt, "string", "the process row is ended on signal exit");
      assert.equal(existsSync(discoveryPath(home)), false, "our own discovery record is cleared on exit");
      assert.equal(existsSync(discoveryPath(home) + ".lock"), false, "the singleton lock is released on exit");
    }
  } finally {
    await stopDaemon(daemon.child);
  }
});

test("ANS_MCP_KEY strictly overrides ANS_SERVER_TOKEN for both /health and /mcp", { timeout: 90000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("mcp-key");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath, { ANS_MCP_KEY: "  mcp-key  ", ANS_SERVER_TOKEN: "server-key" });
  const port = await freePort();
  const daemon = spawnDaemon(["--port", String(port)], env);
  t.after(() => { if (daemon.child.exitCode === null) daemon.child.kill(); });
  try {
    await waitForDaemonReady(daemon.child, daemon.stderr);

    const withKey = await health(port, "mcp-key");
    assert.equal(withKey.status, 200, "trimmed ANS_MCP_KEY is accepted");
    const withServerToken = await health(port, "server-key");
    assert.equal(withServerToken.status, 401, "ANS_SERVER_TOKEN is not accepted when ANS_MCP_KEY is set");
    assert.equal(existsSync(join(home, ".ans", "server-token")), false, "strict override does not mint the install token");

    const mcp = await fetch("http://127.0.0.1:" + port + "/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        Authorization: "Bearer mcp-key",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(mcp.status, 200, "/mcp accepts the same strict key");
  } finally {
    await stopDaemon(daemon.child);
  }
});

async function daemonOutcome(handle: { child: ChildProcess; stderr: () => string }):
  Promise<{ kind: "ready"; port: number } | { kind: "exit"; code: number | null; signal: NodeJS.Signals | null }> {
  // A losing daemon exits before ready; its waitForDaemonReady rejects on that
  // exit and must resolve to the exit outcome instead of failing the race.
  const ready = waitForDaemonReady(handle.child, handle.stderr).then(
    (port) => ({ kind: "ready" as const, port }),
    () => ({ kind: "exited-early" as const }),
  );
  const exited = waitForExit(handle.child, 60000).then(({ code, signal }) => ({ kind: "exit" as const, code, signal }));
  const outcome = await Promise.race([ready, exited]);
  return outcome.kind === "exited-early" ? exited : outcome;
}

test("simultaneous starts for the same domain leave exactly one daemon", { timeout: 120000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("race");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath);
  const portA = await freePort();
  const portB = await freePort();
  const first = spawnDaemon(["--port", String(portA)], env);
  const second = spawnDaemon(["--port", String(portB)], env);
  t.after(() => {
    if (first.child.exitCode === null && first.child.signalCode === null) first.child.kill();
    if (second.child.exitCode === null && second.child.signalCode === null) second.child.kill();
  });
  try {
    const [a, b] = await Promise.all([daemonOutcome(first), daemonOutcome(second)]);
    const winner = a.kind === "ready" ? a : b.kind === "ready" ? b : null;
    assert.ok(winner !== null, "one starter must reach ready: A=" + a.kind + " B=" + b.kind);
    const winnerHandle = winner === a ? first : second;
    const loserHandle = winner === a ? second : first;
    const loser = winner === a ? b : a;
    assert.equal(loser.kind, "exit");
    assert.equal(loser.kind === "exit" ? loser.code : null, 1, loserHandle.stderr());
    assert.match(loserHandle.stderr(), /shared MCP daemon|already running/i);
    const discovery = readDiscovery(home);
    assert.equal(discovery.pid, winnerHandle.child.pid);
    assert.equal(discovery.url, "http://127.0.0.1:" + (winner.kind === "ready" ? winner.port : 0));
  } finally {
    await Promise.all([stopDaemon(first.child), stopDaemon(second.child)]);
  }
});

test("an unhealthy discovery record with a live pid lets the new daemon take over its lock", { timeout: 120000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("stale-takeover");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath);
  const staleDiscovery = discoveryPath(home);
  mkdirSync(dirname(staleDiscovery), { recursive: true });
  writeFileSync(staleDiscovery, JSON.stringify({
    version: 1,
    url: "http://127.0.0.1:1",
    pid: process.pid,
    startedAt: new Date().toISOString(),
    buildId: null,
    domain: "default",
    host: hostname(),
    instanceId: randomUUID(),
  }) + "\n", "utf8");
  writeFileSync(staleDiscovery + ".lock", JSON.stringify({
    pid: process.pid,
    host: hostname(),
    startedAt: new Date().toISOString(),
    instanceId: randomUUID(),
  }) + "\n", "utf8");
  const port = await freePort();
  const daemon = spawnDaemon(["--port", String(port)], env);
  t.after(() => { if (daemon.child.exitCode === null && daemon.child.signalCode === null) daemon.child.kill(); });
  try {
    const readyPort = await waitForDaemonReady(daemon.child, daemon.stderr);
    assert.equal(readyPort, port, daemon.stderr());
    const discovery = readDiscovery(home);
    assert.equal(discovery.pid, daemon.child.pid, "the stale record is replaced by the new daemon");
    assert.equal(discovery.url, "http://127.0.0.1:" + port);
    const served = await health(port, fileToken(home));
    assert.equal(served.status, 200);
  } finally {
    await stopDaemon(daemon.child);
  }
});

test("a healthy responder with another instanceId is treated as a stale record", { timeout: 120000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("healthy-mismatch");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath);
  const fakePort = await freePort();
  const fake = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      status: "ok",
      server: "anysearch-mcp",
      version: "0.0.0",
      buildId: null,
      commit: null,
      builtAt: null,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      instanceId: randomUUID(),
      domain: "default",
    }));
  });
  await new Promise<void>((resolve, reject) => {
    fake.once("error", reject);
    fake.listen(fakePort, "127.0.0.1", () => resolve());
  });
  t.after(() => new Promise<void>((resolve) => fake.close(() => resolve())));
  const staleDiscovery = discoveryPath(home);
  mkdirSync(dirname(staleDiscovery), { recursive: true });
  writeFileSync(staleDiscovery, JSON.stringify({
    version: 1,
    url: "http://127.0.0.1:" + fakePort,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    buildId: null,
    domain: "default",
    host: hostname(),
    instanceId: randomUUID(),
  }) + "\n", "utf8");
  const port = await freePort();
  const daemon = spawnDaemon(["--port", String(port)], env);
  t.after(() => { if (daemon.child.exitCode === null && daemon.child.signalCode === null) daemon.child.kill(); });
  try {
    const readyPort = await waitForDaemonReady(daemon.child, daemon.stderr);
    assert.equal(readyPort, port, daemon.stderr());
    const discovery = readDiscovery(home);
    assert.equal(discovery.pid, daemon.child.pid, "the mismatched record is replaced");
    assert.equal(discovery.url, "http://127.0.0.1:" + port);
  } finally {
    await stopDaemon(daemon.child);
  }
});

test("one unhealthy /health probe is retried before a live discovery record is taken over", { timeout: 120000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("health-retry");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath);
  const fakePort = await freePort();
  const existingInstance = randomUUID();
  let probes = 0;
  const fake = createHttpServer((_req, res) => {
    probes++;
    if (probes === 1) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "unhealthy" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      status: "ok",
      server: "anysearch-mcp",
      version: "0.0.0",
      buildId: null,
      commit: null,
      builtAt: null,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      instanceId: existingInstance,
      domain: "default",
    }));
  });
  await new Promise<void>((resolve, reject) => {
    fake.once("error", reject);
    fake.listen(fakePort, "127.0.0.1", () => resolve());
  });
  t.after(() => new Promise<void>((resolve) => fake.close(() => resolve())));
  const staleDiscovery = discoveryPath(home);
  mkdirSync(dirname(staleDiscovery), { recursive: true });
  const record = {
    version: 1,
    url: "http://127.0.0.1:" + fakePort,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    buildId: null,
    domain: "default",
    host: hostname(),
    instanceId: existingInstance,
  };
  writeFileSync(staleDiscovery, JSON.stringify(record) + "\n", "utf8");
  const before = readFileSync(staleDiscovery, "utf8");
  const second = await runDaemonToExit(["--port", String(await freePort())], env);
  assert.equal(probes, 2, "the daemon retries one failed health probe");
  assert.equal(second.code, 1, second.stderr);
  assert.match(second.stderr, /shared MCP daemon|already running/i);
  assert.equal(readFileSync(staleDiscovery, "utf8"), before, "the live record is left untouched");
});

test("a different bearer refuses without stealing the healthy daemon's lock or discovery", { timeout: 120000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("token-mismatch");
  t.after(cleanup);
  const envA = sandboxEnv(home, dbPath, { ANS_MCP_KEY: "key-a" });
  const envB = sandboxEnv(home, dbPath, { ANS_MCP_KEY: "key-b" });
  const portA = await freePort();
  const first = spawnDaemon(["--port", String(portA)], envA);
  t.after(() => { if (first.child.exitCode === null && first.child.signalCode === null) first.child.kill(); });
  try {
    await waitForDaemonReady(first.child, first.stderr);
    const before = readDiscovery(home);
    const lockPath = discoveryPath(home) + ".lock";
    const lockBefore = readFileSync(lockPath, "utf8");
    const second = await runDaemonToExit(["--port", String(await freePort())], envB);
    assert.equal(second.code, 1, second.stderr);
    assert.match(second.stderr, /shared MCP daemon|rejected|already running/i);
    assert.deepEqual(readDiscovery(home), before, "the healthy daemon's discovery record is untouched");
    assert.equal(readFileSync(lockPath, "utf8"), lockBefore, "the healthy daemon's lock is untouched");
    assert.equal((await health(portA, "key-a")).status, 200);
    assert.equal((await health(portA, "key-b")).status, 401);
  } finally {
    await stopDaemon(first.child);
  }
});

test("a second daemon for the same domain refuses while the first is healthy", { timeout: 120000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("singleton");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath);
  const port = await freePort();
  const first = spawnDaemon(["--port", String(port)], env);
  t.after(() => { if (first.child.exitCode === null) first.child.kill(); });
  try {
    await waitForDaemonReady(first.child, first.stderr);
    const firstDiscovery = readDiscovery(home);
    const secondPort = await freePort();
    const second = await runDaemonToExit(["--port", String(secondPort)], env);
    assert.equal(second.code, 1, second.stderr);
    assert.match(second.stderr, /already running|shared MCP daemon/i);
    assert.deepEqual(readDiscovery(home), firstDiscovery, "the healthy daemon's record is not overwritten");

    const rows = processRows(dbPath);
    assert.equal(rows.length, 2, JSON.stringify(rows));
    assert.equal(rows.filter((row) => row.pid === first.child.pid && row.endedAt === null).length, 1);
    const secondRow = rows.find((row) => row.pid !== first.child.pid);
    assert.equal(secondRow?.entry, "mcp");
    assert.equal(typeof secondRow?.endedAt, "string", "the refused daemon ends its own process row");
  } finally {
    await stopDaemon(first.child);
  }
});

test("explicit busy --port fails exit 1; default port falls back to an ephemeral port", { timeout: 150000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("ports");
  t.after(cleanup);
  const env = sandboxEnv(home, dbPath);

  // Explicit port: occupied means failure, not fallback.
  const busyPort = await freePort();
  const blocker = createServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(busyPort, "127.0.0.1", () => resolve());
  });
  t.after(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
  const explicit = await runDaemonToExit(["--port", String(busyPort)], env);
  assert.equal(explicit.code, 1, explicit.stderr);
  assert.match(explicit.stderr, /EADDRINUSE|address already in use/i);
  assert.equal(existsSync(discoveryPath(home)), false, "no discovery file on explicit-port failure");
  assert.equal(existsSync(discoveryPath(home) + ".lock"), false, "listen failure releases the singleton lock");
  const explicitRows = processRows(dbPath);
  assert.equal(explicitRows.length, 1, JSON.stringify(explicitRows));
  assert.equal(explicitRows[0]!.entry, "mcp");
  assert.equal(typeof explicitRows[0]!.endedAt, "string", "listen failure drains the process row");

  // Default 3001 taken: bind an ephemeral port and publish the actual one.
  const defaultBlocker = createHttpServer((_req, res) => { res.writeHead(404); res.end(); });
  await new Promise<void>((resolve) => {
    defaultBlocker.once("error", () => resolve());
    defaultBlocker.listen(3001, "127.0.0.1", () => resolve());
  });
  t.after(() => new Promise<void>((resolve) => {
    try { defaultBlocker.close(() => resolve()); } catch { resolve(); }
  }));
  const daemon = spawnDaemon([], env);
  t.after(() => { if (daemon.child.exitCode === null) daemon.child.kill(); });
  try {
    const actualPort = await waitForDaemonReady(daemon.child, daemon.stderr);
    assert.notEqual(actualPort, 3001, "default port fallback must not claim 3001");
    const discovery = readDiscovery(home);
    assert.equal(discovery.url, "http://127.0.0.1:" + actualPort);
    const served = await health(actualPort, fileToken(home));
    assert.equal(served.status, 200);
  } finally {
    await stopDaemon(daemon.child);
  }
});

test("multi-domain daemons publish separate discovery files and honor ANS_MCP_SERVER_REGISTRY", { timeout: 120000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("domains");
  t.after(cleanup);
  const envDefault = sandboxEnv(home, dbPath);
  const override = join(home, "custom", "docs.json");
  const envDocs = sandboxEnv(home, dbPath, { ANS_DOMAIN: "docs", ANS_MCP_SERVER_REGISTRY: override });
  const portDefault = await freePort();
  const portDocs = await freePort();
  const first = spawnDaemon(["--port", String(portDefault)], envDefault);
  const second = spawnDaemon(["--port", String(portDocs)], envDocs);
  t.after(() => { if (first.child.exitCode === null) first.child.kill(); if (second.child.exitCode === null) second.child.kill(); });
  try {
    await Promise.all([
      waitForDaemonReady(first.child, first.stderr),
      waitForDaemonReady(second.child, second.stderr),
    ]);
    const defaultDiscovery = readDiscovery(home, "default");
    assert.equal(defaultDiscovery.domain, "default");
    assert.equal(defaultDiscovery.pid, first.child.pid);
    assert.equal(defaultDiscovery.url, "http://127.0.0.1:" + portDefault);

    const docsDiscovery = readDiscovery(home, "docs", override);
    assert.equal(docsDiscovery.domain, "docs");
    assert.equal(docsDiscovery.pid, second.child.pid);
    assert.equal(docsDiscovery.url, "http://127.0.0.1:" + portDocs);
    assert.equal(existsSync(discoveryPath(home, "docs")), false, "the override path replaces the default docs path");
    assert.equal(existsSync(discoveryPath(home, "default")), true);

    const docsHealth = await health(portDocs, fileToken(home));
    assert.equal(docsHealth.status, 200);
    assert.equal(docsHealth.body?.domain, "docs");
    const defaultHealth = await health(portDefault, fileToken(home));
    assert.equal(defaultHealth.body?.domain, "default");

    const rows = processRows(dbPath);
    assert.equal(rows.filter((row) => row.entry === "mcp" && row.endedAt === null).length, 2, JSON.stringify(rows));
  } finally {
    await Promise.all([stopDaemon(first.child), stopDaemon(second.child)]);
  }
});

test("anchorDaemonPathEnv resolves relative path env vars against the launch dir", () => {
  const base = join(tmpdir(), "ans-launch-anchor");
  const rel: NodeJS.ProcessEnv = {
    HOME: "rel-home",
    USERPROFILE: "rel-profile",
    ANS_DB_PATH: "data/ans.db",
    ANS_DOMAINS_DIR: "domains",
    ANS_PI_SESSION_DIR: "./sessions",
    ANS_MODEL_CACHE: "models",
    ANS_MCP_SERVER_REGISTRY: "mcp.json",
    ANS_SERVER_REGISTRY: "server.json",
    ANS_PROJECT_DB: "project-index.db",
    ANS_ATTRIBUTION_GOLD_REVISION_ROOT: "attr-gold",
    ANS_DOMAIN: "docs",
    ANS_LLM_PROVIDER: "openai",
  };
  anchorDaemonPathEnv(rel, base);
  assert.equal(rel.HOME, join(base, "rel-home"), "relative HOME is anchored too");
  assert.equal(rel.USERPROFILE, join(base, "rel-profile"), "relative USERPROFILE is anchored too");
  assert.equal(rel.ANS_DB_PATH, join(base, "data", "ans.db"));
  assert.equal(rel.ANS_DOMAINS_DIR, join(base, "domains"));
  assert.equal(rel.ANS_PI_SESSION_DIR, join(base, "sessions"));
  assert.equal(rel.ANS_MODEL_CACHE, join(base, "models"));
  assert.equal(rel.ANS_MCP_SERVER_REGISTRY, join(base, "mcp.json"));
  assert.equal(rel.ANS_SERVER_REGISTRY, join(base, "server.json"));
  assert.equal(rel.ANS_PROJECT_DB, join(base, "project-index.db"));
  assert.equal(rel.ANS_ATTRIBUTION_GOLD_REVISION_ROOT, join(base, "attr-gold"));
  assert.equal(rel.ANS_DOMAIN, "docs", "non-path env is untouched");
  assert.equal(rel.ANS_LLM_PROVIDER, "openai", "non-path env is untouched");

  const untouched: NodeJS.ProcessEnv = {
    ANS_DB_PATH: "  " + join(base, "abs.db") + "  ",
    ANS_DOMAINS_DIR: "   ",
    ANS_PROJECT_DB: " :memory: ",
  };
  anchorDaemonPathEnv(untouched, base);
  assert.equal(untouched.ANS_DB_PATH, join(base, "abs.db"), "absolute paths stay as given, trimmed");
  assert.equal(untouched.ANS_DOMAINS_DIR, "", "blank values trim to empty");
  assert.equal(untouched.ANS_PROJECT_DB, ":memory:", ":memory: stays in-memory, trimmed");

  const special: NodeJS.ProcessEnv = {
    ANS_DOMAINS_DIR: ":memory:",
    ANS_PI_SESSION_DIR: " :memory: ",
  };
  anchorDaemonPathEnv(special, base);
  assert.equal(special.ANS_DOMAINS_DIR, join(base, ":memory:"),
    "only SQLite DB paths treat :memory: specially");
  assert.equal(special.ANS_PI_SESSION_DIR, join(base, ":memory:"),
    "non-DB path keys anchor :memory: like any other relative name");
});

test("enterDaemonNeutralCwd creates ~/.ans/mcp-neutral owner-only and moves process cwd", { timeout: 60000 }, () => {
  const { home, cleanup } = tempHome("neutral-unit");
  const previous = process.cwd();
  try {
    const env = sandboxEnv(home, join(home, "ans.db"));
    const dir = join(home, ".ans", "mcp-neutral");
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    if (process.platform !== "win32") chmodSync(dir, 0o755);
    assert.equal(enterDaemonNeutralCwd(env, () => {}), dir);
    assert.equal(existsSync(dir), true);
    assert.equal(realpathSync(process.cwd()), realpathSync(dir), "process.cwd() is the neutral dir");
    assert.equal(realpathSync(captureHostEnv().cwd), realpathSync(dir),
      "a HostEnv captured after the switch sees the neutral dir");
    if (process.platform !== "win32") {
      assert.equal(statSync(dir).mode & 0o777, 0o700, "the neutral dir is owner-only");
    }
  } finally {
    process.chdir(previous);
    cleanup();
  }
});

test("daemon runs in ~/.ans/mcp-neutral: launch project config is ignored and relative paths anchor to the launch dir", { timeout: 90000 }, async (t) => {
  const { home, dbPath, cleanup } = tempHome("neutral");
  t.after(cleanup);
  const project = join(home, "launch-project");
  mkdirSync(join(project, ".ans"), { recursive: true });
  // If the daemon kept the launch cwd, this project config would supply a
  // provider/model and ans_chat would not report "LLM not configured".
  writeFileSync(join(project, ".ans", "config.toml"), '[llm]\nprovider = "openai"\nmodel = "gpt-5"\n', "utf8");
  const relativeDomains = join(project, "rel-domains");
  mkdirSync(relativeDomains, { recursive: true });
  writeFileSync(join(relativeDomains, "rel.toml"), [
    'name = "rel"',
    "[sources]",
    "enabled = []",
    "[skills]",
    'active = ["search"]',
    "[hooks]",
    'toolWhitelist = ["search"]',
    "[rag]",
    'adapter = "none"',
    "",
  ].join("\n"), "utf8");
  const env = sandboxEnv(home, dbPath, {
    ANS_DOMAIN: "rel",
    ANS_DOMAINS_DIR: "rel-domains",
    ANS_DB_PATH: "rel.db",
  });
  const port = await freePort();
  const daemon = spawnDaemon(["--port", String(port)], env, project);
  t.after(() => { if (daemon.child.exitCode === null) daemon.child.kill(); });
  try {
    await waitForDaemonReady(daemon.child, daemon.stderr);
    const neutral = join(home, ".ans", "mcp-neutral");
    assert.equal(existsSync(neutral), true, "daemon startup created the neutral dir");
    if (process.platform !== "win32") {
      assert.equal(statSync(neutral).mode & 0o777, 0o700, "the neutral dir is owner-only");
    }
    const discovery = readDiscovery(home, "rel");
    assert.equal(discovery.domain, "rel", "relative ANS_DOMAINS_DIR resolved against the launch dir");
    assert.equal(discovery.pid, daemon.child.pid);

    const launchDb = join(project, "rel.db");
    assert.equal(existsSync(launchDb), true, "relative ANS_DB_PATH resolved against the launch dir");
    assert.equal(existsSync(join(neutral, "rel.db")), false, "no second DB in the neutral dir");
    const rows = processRows(launchDb);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0]!.entry, "mcp");
    assert.equal(rows[0]!.endedAt, null);

    const token = fileToken(home);
    const response = await fetch("http://127.0.0.1:" + port + "/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "ans_chat", arguments: { message: "hi" } },
      }),
    });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    assert.match(body, /LLM not configured/,
      "the daemon read its neutral cwd (no model), not the launch project's config: " + body.slice(0, 400));
    assert.match(body, /~\/\.ans\/config\.toml \(user\)/, "missing-config hint names the user file");
    assert.doesNotMatch(body, /\.ans\/config\.toml \(project\)/,
      "the shared daemon hint does not mention a project config");
  } finally {
    await stopDaemon(daemon.child);
  }
});
