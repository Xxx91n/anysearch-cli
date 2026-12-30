// #1121 Phase 1 — `ans mcp` routes to the MCP entry in the product launcher.
//
// These tests spawn the built product through bin/ans.cjs (apps/cli's pretest
// builds it), so they cover the public command: routing, help/version/
// installation, config.env backfill, strict argument errors, and process rows.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { buildId, readBuildInfo } from "@anysearch-cli/store";
import { isRecord } from "../src/type-guards.js";

const here = dirname(fileURLToPath(import.meta.url));
const APP = resolve(here, "..");
const BIN = join(APP, "bin", "ans.cjs");
const MCP_BIN = join(APP, "bin", "ans-mcp.cjs");
const BUILD_INFO_PATH = join(APP, "dist", "build-info.json");
const TOOL_NAMES = ["search_web", "research_web", "recall_memory", "query_knowledge", "ans_chat"];
const LEGACY_PROTOCOL = "2025-11-25";

interface ProcessRow {
  pid: number;
  entry: string;
  build: string | null;
  endedAt: string | null;
}

function parseJson(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) throw new Error("expected a JSON object");
  return value;
}

function buildInfo(): { version: string; commit: string } {
  const raw = parseJson(readFileSync(BUILD_INFO_PATH, "utf8"));
  const version = raw.version;
  const commit = raw.commit;
  if (typeof version !== "string" || typeof commit !== "string") {
    throw new Error("dist/build-info.json is missing version/commit");
  }
  return { version, commit };
}

function sandboxEnv(home: string, dbPath?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(ANS_|ANYSEARCH_|EXA_|TAVILY_)/i.test(key)) continue;
    env[key] = value;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  if (dbPath !== undefined) env.ANS_DB_PATH = dbPath;
  return env;
}

function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* best effort */ }
  });
  return dir;
}

function runLauncher(args: string[], env: NodeJS.ProcessEnv, cwd: string = APP) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 30000,
  });
}

function processRows(dbPath: string): ProcessRow[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.prepare(
      "SELECT pid, entry, build, ended_at AS endedAt FROM process_records ORDER BY id",
    ).all();
    return rows.map((row) => {
      if (!isRecord(row)) throw new Error("process_records row is not an object");
      return {
        pid: Number(row.pid),
        entry: String(row.entry),
        build: typeof row.build === "string" ? row.build : null,
        endedAt: typeof row.endedAt === "string" ? row.endedAt : null,
      };
    });
  } finally {
    db.close();
  }
}

function spawnStdio(env: NodeJS.ProcessEnv, cwd: string) {
  const child = spawn(process.execPath, [BIN, "mcp", "--transport", "stdio"], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let buffer = "";
  let nextId = 1;
  const pending = new Map<number, {
    resolve: (value: Record<string, unknown>) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }>();

  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (!line.trim()) continue;
      let message: unknown;
      try { message = JSON.parse(line); } catch { continue; }
      if (!isRecord(message) || typeof message.id !== "number") continue;
      const entry = pending.get(message.id);
      if (!entry) continue;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      entry.resolve(message);
    }
  });
  child.once("exit", (code, signal) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(
        "MCP entry exited before replying (code=" + String(code) + ", signal=" + String(signal) + "): " + stderr.slice(-400),
      ));
    }
    pending.clear();
  });

  const rpc = (method: string, params: unknown) => {
    const deferred = Promise.withResolvers<Record<string, unknown>>();
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      deferred.reject(new Error(method + " timed out; stderr: " + stderr.slice(-400)));
    }, 30000);
    pending.set(id, { resolve: deferred.resolve, reject: deferred.reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return deferred.promise;
  };
  const notify = (method: string) =>
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");

  const stop = () => {
    const deferred = Promise.withResolvers<number | null>();
    if (child.exitCode !== null) {
      deferred.resolve(child.exitCode);
      return deferred.promise;
    }
    const timer = setTimeout(() => { child.kill(); }, 15000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      deferred.resolve(code);
    });
    child.stdin.end();
    return deferred.promise;
  };

  return { child, rpc, notify, stop, stderr: () => stderr };
}

function stopChild(child: ChildProcess): Promise<void> {
  const deferred = Promise.withResolvers<void>();
  if (child.exitCode !== null || child.signalCode !== null) {
    deferred.resolve();
    return deferred.promise;
  }
  const timer = setTimeout(() => { child.kill(); }, 10000);
  child.once("exit", () => {
    clearTimeout(timer);
    deferred.resolve();
  });
  child.kill();
  return deferred.promise;
}

function freePort(): Promise<number> {
  const deferred = Promise.withResolvers<number>();
  const server = createServer();
  server.once("error", deferred.reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    server.close((error) => error ? deferred.reject(error) : deferred.resolve(port));
  });
  return deferred.promise;
}

test("ans mcp --help/--version/--installation keep their product semantics without a process row", { timeout: 60000 }, (t) => {
  const home = tempDir(t, "ans-1121-queries-");
  const dbPath = join(home, "queries.db");
  const env = sandboxEnv(home, dbPath);

  for (const flag of ["--help", "-h"]) {
    const help = runLauncher(["mcp", flag], env);
    assert.equal(help.status, 0, help.stderr || String(help.error));
    assert.equal(help.stdout, "");
    assert.match(help.stderr, /Usage: ans-mcp/);
    assert.equal(existsSync(dbPath), false, flag + " must not create or register in the DB");
  }
  const bridgeHelp = runLauncher(["mcp", "--bridge", "--help"], env);
  assert.equal(bridgeHelp.status, 0, bridgeHelp.stderr || String(bridgeHelp.error));
  assert.match(bridgeHelp.stderr, /Usage: ans-mcp/);

  const info = buildInfo();
  for (const flag of ["--version", "-v"]) {
    const version = runLauncher(["mcp", flag], env);
    assert.equal(version.status, 0, version.stderr || String(version.error));
    assert.equal(version.stdout.trim(), info.version);
    assert.equal(version.stderr, "");
    assert.equal(existsSync(dbPath), false, flag + " must not register a process row");
  }

  const installation = runLauncher(["mcp", "--installation"], env);
  assert.equal(installation.status, 0, installation.stderr || String(installation.error));
  const parsed = parseJson(installation.stdout);
  assert.equal(parsed.entryRole, "ans-mcp");
  assert.equal(parsed.packageRoot, APP);
  assert.equal(parsed.executable, join(APP, "mcp", "dist", "index.js"));
  assert.equal(existsSync(String(parsed.executable)), true);
  assert.equal(parsed.version, info.version);
  assert.equal(parsed.node, process.versions.node);
  assert.equal(existsSync(dbPath), false, "--installation must not register a process row");

  const directInstallation = spawnSync(process.execPath, [MCP_BIN, "--installation"], {
    cwd: APP,
    env,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(directInstallation.status, 0, directInstallation.stderr || String(directInstallation.error));
  assert.equal(parseJson(directInstallation.stdout).entryRole, "ans-mcp");
  assert.equal(existsSync(dbPath), false, "direct ans-mcp --installation must not register a process row");
});

test("config.env backfills unset keys for ans mcp but never bakes ANS_DOMAIN", { timeout: 60000 }, (t) => {
  const home = tempDir(t, "ans-1121-config-");
  const fromFileDb = join(home, "from-file.db");
  mkdirSync(join(home, ".ans"), { recursive: true });
  writeFileSync(join(home, ".ans", "config.env"), [
    "ANS_DOMAIN=docs",
    "ANS_DB_PATH=" + fromFileDb,
    "ANS_LLM_MODEL=from-file",
    "ANS_LLM_API_KEY=from-file-key",
    "",
  ].join("\n"), "utf8");

  const preload = join(home, "record-env.cjs");
  writeFileSync(preload, [
    "const { writeFileSync } = require('node:fs');",
    "process.on('exit', () => {",
    "  writeFileSync(process.env.REPORT_PATH, JSON.stringify({",
    "    ANS_DOMAIN: process.env.ANS_DOMAIN,",
    "    ANS_DB_PATH: process.env.ANS_DB_PATH,",
    "    ANS_LLM_MODEL: process.env.ANS_LLM_MODEL,",
    "    ANS_LLM_API_KEY: process.env.ANS_LLM_API_KEY,",
    "  }));",
    "});",
    "",
  ].join("\n"), "utf8");

  const report = (name: string, extra: Record<string, string | undefined>) => {
    const reportPath = join(home, name);
    const env = sandboxEnv(home);
    delete env.ANS_DB_PATH;
    delete env.ANS_DOMAIN;
    env.REPORT_PATH = reportPath;
    env.ANS_LLM_MODEL = "";
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    const result = spawnSync(process.execPath, ["--require", preload, BIN, "mcp", "--help"], {
      cwd: APP,
      env,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    return parseJson(readFileSync(reportPath, "utf8"));
  };

  const unset = report("unset.json", {});
  assert.equal(Object.hasOwn(unset, "ANS_DOMAIN"), false, "ANS_DOMAIN must not be copied from config.env");
  assert.equal(unset.ANS_DB_PATH, fromFileDb);
  assert.equal(unset.ANS_LLM_MODEL, "", "an explicit empty env value is not overwritten");
  assert.equal(unset.ANS_LLM_API_KEY, "from-file-key");
  assert.equal(existsSync(fromFileDb), false, "--help does not start the server or touch the DB");

  const explicitEmpty = report("empty.json", { ANS_DOMAIN: "" });
  assert.equal(explicitEmpty.ANS_DOMAIN, "");

  const explicit = report("explicit.json", { ANS_DOMAIN: "research" });
  assert.equal(explicit.ANS_DOMAIN, "research");
});

test("ans mcp rejects invalid arguments with exit 2 and no process row", { timeout: 60000 }, (t) => {
  const home = tempDir(t, "ans-1121-args-");
  const dbPath = join(home, "args.db");
  const env = sandboxEnv(home, dbPath);
  const cases: Array<[string[], RegExp]> = [
    [["mcp", "--transport", "grpc"], /invalid --transport value/],
    [["mcp", "--port", "0"], /--port must be an integer between 1 and 65535/],
    [["mcp", "--port", "abc"], /--port must be an integer between 1 and 65535/],
    [["mcp", "--bogus"], /unknown argument: --bogus/],
    [["mcp", "stop"], /unknown argument: stop/],
    [["mcp", "--help", "--bogus"], /unknown argument: --bogus/],
    [["mcp", "--port", "0", "--help"], /--port must be an integer between 1 and 65535/],
    [["mcp", "--version", "--bogus"], /unknown argument: --version/],
    [["mcp", "--installation", "--bogus"], /unknown argument: --installation/],
    [["mcp", "--bridge", "--transport", "http"], /--bridge cannot be combined/],
    [["mcp", "--bridge", "--daemon"], /--bridge cannot be combined/],
    [["mcp", "--daemon", "--transport", "stdio"], /--daemon implies --transport http/],
  ];
  for (const [args, pattern] of cases) {
    const result = runLauncher(args, env);
    assert.equal(result.status, 2, JSON.stringify(args) + ": " + result.stderr);
    assert.match(result.stderr, pattern);
    assert.match(result.stderr, /Usage: ans-mcp/);
    assert.equal(existsSync(dbPath), false, JSON.stringify(args) + " must not register a process row");
  }

  const direct = spawnSync(process.execPath, [MCP_BIN, "--port", "0"], {
    cwd: APP,
    env,
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(direct.status, 2, direct.stderr);
  assert.match(direct.stderr, /Usage: ans-mcp/);
  assert.equal(existsSync(dbPath), false);
});

test("ans mcp stdio enters the MCP entry in-process and writes one entry=mcp row", { timeout: 60000 }, async (t) => {
  const home = tempDir(t, "ans-1121-stdio-");
  const work = tempDir(t, "ans-1121-stdio-cwd-");
  const dbPath = join(home, "from-config.db");
  // Prove the config.env backfill reaches the real MCP entry: ANS_DB_PATH comes
  // from config.env, not from the spawned environment.
  mkdirSync(join(home, ".ans"), { recursive: true });
  writeFileSync(join(home, ".ans", "config.env"), "ANS_DB_PATH=" + dbPath + "\n", "utf8");
  const client = spawnStdio(sandboxEnv(home), work);
  try {
    const init = await client.rpc("initialize", {
      protocolVersion: LEGACY_PROTOCOL,
      capabilities: {},
      clientInfo: { name: "mcp-route-test", version: "0" },
    });
    const initResult = isRecord(init.result) ? init.result : {};
    assert.equal(initResult.protocolVersion, LEGACY_PROTOCOL);
    client.notify("notifications/initialized");
    const list = await client.rpc("tools/list", {});
    const listResult = isRecord(list.result) ? list.result : {};
    const tools = Array.isArray(listResult.tools) ? listResult.tools : [];
    const names = tools
      .filter(isRecord)
      .map((tool) => tool.name)
      .filter((name): name is string => typeof name === "string");
    for (const name of TOOL_NAMES) assert.ok(names.includes(name), "tools/list lists " + name);

    const open = processRows(dbPath);
    assert.equal(open.length, 1, "exactly one process row while running: " + JSON.stringify(open));
    assert.equal(open[0]!.entry, "mcp");
    assert.equal(open[0]!.pid, client.child.pid, "the MCP entry runs in the spawned ans process, not a child node");
    assert.equal(open[0]!.endedAt, null);
    assert.match(open[0]!.build ?? "", /^\d+\.\d+\.\d+\+/, "the row records the running build");

    const code = await client.stop();
    assert.equal(code, 0, "closing stdin exits cleanly; stderr: " + client.stderr().slice(-400));
    const all = processRows(dbPath);
    assert.equal(all.length, 1, "no entry=cli row was ever written: " + JSON.stringify(all));
    assert.equal(all[0]!.entry, "mcp");
    assert.ok(typeof all[0]!.endedAt === "string" && all[0]!.endedAt.length > 0, "the record is ended on exit");
  } finally {
    client.child.kill();
  }
});

test("ans mcp --transport http serves /health and records one entry=mcp row", { timeout: 60000 }, async (t) => {
  const home = tempDir(t, "ans-1121-http-");
  const work = tempDir(t, "ans-1121-http-cwd-");
  const dbPath = join(home, "http.db");
  const port = await freePort();
  const child = spawn(process.execPath, [BIN, "mcp", "--transport", "http", "--port", String(port)], {
    cwd: work,
    env: sandboxEnv(home, dbPath),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  const ready = Promise.withResolvers<void>();
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
    if (stderr.includes("HTTP transport on port")) ready.resolve();
  });
  child.once("exit", (code, signal) => {
    ready.reject(new Error(
      "HTTP MCP exited before ready (code=" + String(code) + ", signal=" + String(signal) + "): " + stderr.slice(-400),
    ));
  });
  try {
    await ready.promise;
    const response = await fetch("http://127.0.0.1:" + port + "/health");
    assert.equal(response.status, 200);
    const health: unknown = await response.json();
    if (!isRecord(health)) throw new Error("/health did not return a JSON object");
    assert.equal(health.status, "ok");
    assert.equal(health.server, "anysearch-mcp");

    const open = processRows(dbPath);
    assert.equal(open.length, 1, JSON.stringify(open));
    assert.equal(open[0]!.entry, "mcp");
    assert.equal(open[0]!.pid, child.pid);
    assert.equal(open[0]!.endedAt, null);

    // A second server on the same port must fail through the async listen
    // error path, not as an uncaught exception, and still end its process row.
    const secondHome = tempDir(t, "ans-1121-http-busy-");
    const secondDb = join(secondHome, "busy.db");
    const second = spawn(process.execPath, [BIN, "mcp", "--transport", "http", "--port", String(port)], {
      cwd: work,
      env: sandboxEnv(secondHome, secondDb),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let secondStderr = "";
    second.stderr.on("data", (chunk) => { secondStderr += chunk.toString(); });
    const secondExit = Promise.withResolvers<number | null>();
    const secondTimer = setTimeout(() => { second.kill(); }, 30000);
    second.once("exit", (code) => {
      clearTimeout(secondTimer);
      secondExit.resolve(code);
    });
    assert.equal(await secondExit.promise, 1, "busy port exits 1: " + secondStderr);
    assert.match(secondStderr, /anysearch MCP server error: .*EADDRINUSE/i);
    const secondRows = processRows(secondDb);
    assert.equal(secondRows.length, 1, JSON.stringify(secondRows));
    assert.ok(typeof secondRows[0]!.endedAt === "string" && secondRows[0]!.endedAt.length > 0, "listen failure drains the row");
  } finally {
    await stopChild(child);
  }
  if (process.platform !== "win32") {
    // SIGTERM takes the same-process exit-drain path on POSIX; Windows kill()
    // is TerminateProcess and runs no handler.
    const ended = processRows(dbPath);
    assert.equal(ended.length, 1, JSON.stringify(ended));
    assert.ok(typeof ended[0]!.endedAt === "string" && ended[0]!.endedAt.length > 0, "SIGTERM ended the process record");
  }
});

test("ans mcp --daemon routes to the shared daemon with discovery, /health build fields, and one row", { timeout: 90000 }, async (t) => {
  const home = tempDir(t, "ans-1122-daemon-");
  const work = tempDir(t, "ans-1122-daemon-cwd-");
  const dbPath = join(home, "daemon.db");
  const port = await freePort();
  const child = spawn(process.execPath, [BIN, "mcp", "--daemon", "--port", String(port)], {
    cwd: work,
    env: sandboxEnv(home, dbPath),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  const ready = Promise.withResolvers<void>();
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
    if (stderr.includes("HTTP daemon on port " + port)) ready.resolve();
  });
  child.once("exit", (code, signal) => {
    ready.reject(new Error(
      "MCP daemon exited before ready (code=" + String(code) + ", signal=" + String(signal) + "): " + stderr.slice(-400),
    ));
  });
  try {
    await ready.promise;
    const info = readBuildInfo(BUILD_INFO_PATH);
    assert.ok(info, "dist/build-info.json is readable after the product build");
    const expectedBuild = buildId(info);
    const discoveryPath = join(home, ".ans", "mcp", "default.json");
    assert.equal(existsSync(discoveryPath), true, "daemon publishes ~/.ans/mcp/<domain>.json");
    const discovery = parseJson(readFileSync(discoveryPath, "utf8"));
    assert.equal(discovery.version, 1);
    assert.equal(discovery.url, "http://127.0.0.1:" + port);
    assert.equal(discovery.pid, child.pid);
    assert.equal(discovery.domain, "default");
    assert.equal(discovery.buildId, expectedBuild);
    assert.equal(discovery.host, hostname());
    assert.match(String(discovery.instanceId), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.equal(Number.isFinite(Date.parse(String(discovery.startedAt))), true);

    const token = readFileSync(join(home, ".ans", "server-token"), "utf8").trim();
    const response = await fetch(discovery.url + "/health", {
      headers: { Authorization: "Bearer " + token },
    });
    assert.equal(response.status, 200);
    const health = parseJson(await response.text());
    assert.equal(health.status, "ok");
    assert.equal(health.server, "anysearch-mcp");
    assert.equal(health.version, info.version);
    assert.equal(health.buildId, expectedBuild);
    assert.equal(health.commit, info.commit);
    assert.equal(health.builtAt, info.builtAt);
    assert.equal(health.pid, child.pid);
    assert.equal(health.startedAt, discovery.startedAt);
    assert.equal(health.instanceId, discovery.instanceId);
    assert.equal(health.domain, "default");
    assert.equal(health.dbPath, undefined);
    assert.equal(health.configHome, undefined);

    const open = processRows(dbPath);
    assert.equal(open.length, 1, JSON.stringify(open));
    assert.equal(open[0]!.entry, "mcp");
    assert.equal(open[0]!.pid, child.pid);
    assert.equal(open[0]!.endedAt, null);
    assert.equal(open[0]!.build, expectedBuild);

    await stopChild(child);
    if (process.platform !== "win32") {
      const ended = processRows(dbPath);
      assert.equal(ended.length, 1, JSON.stringify(ended));
      assert.ok(typeof ended[0]!.endedAt === "string" && ended[0]!.endedAt.length > 0, "SIGTERM ended the daemon row");
      assert.equal(existsSync(discoveryPath), false, "SIGTERM clears this daemon's discovery record");
    }
  } finally {
    await stopChild(child);
  }
});

test("ans mcp status is read-only on a fresh home and reports a running daemon", { timeout: 90000 }, async (t) => {
  const freshHome = tempDir(t, "ans-1126-status-fresh-");
  const freshDb = join(freshHome, "ans.db");
  const fresh = runLauncher(["mcp", "status"], sandboxEnv(freshHome, freshDb));
  assert.equal(fresh.status, 0, fresh.stderr || String(fresh.error));
  assert.match(fresh.stdout, /没有发现记录/);
  assert.match(fresh.stdout, /entry=mcp 进程行：0 条/);
  assert.match(fresh.stdout, /准入 gate：开/);
  assert.match(fresh.stdout, /暂停记录：无/);
  assert.equal(existsSync(freshDb), false, "status must not create the registry DB");
  assert.equal(existsSync(join(freshHome, ".ans", "server-token")), false, "status must not mint a token");

  const home = tempDir(t, "ans-1126-status-live-");
  const work = tempDir(t, "ans-1126-status-live-cwd-");
  const dbPath = join(home, "daemon.db");
  const port = await freePort();
  const child = spawn(process.execPath, [BIN, "mcp", "--daemon", "--port", String(port)], {
    cwd: work,
    env: sandboxEnv(home, dbPath),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  const ready = Promise.withResolvers<void>();
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
    if (stderr.includes("HTTP daemon on port " + port)) ready.resolve();
  });
  child.once("exit", (code, signal) => {
    ready.reject(new Error(
      "MCP daemon exited before ready (code=" + String(code) + ", signal=" + String(signal) + "): " + stderr.slice(-400),
    ));
  });
  try {
    await ready.promise;
    const status = runLauncher(["mcp", "status"], sandboxEnv(home, dbPath));
    assert.equal(status.status, 0, status.stderr || String(status.error));
    assert.ok(status.stdout.includes("/health：ok"), status.stdout);
    assert.match(status.stdout, /instanceId 一致/);
    assert.match(status.stdout, /entry=mcp 进程行：1 条/);
    assert.ok(status.stdout.includes("pid " + child.pid), status.stdout);
    assert.match(status.stdout, /准入 gate：开/);
    assert.match(status.stdout, /暂停记录：无/);

    const rows = processRows(dbPath);
    assert.equal(rows.length, 1, "status writes no process row: " + JSON.stringify(rows));
    assert.equal(rows[0]!.entry, "mcp");
    assert.equal(rows[0]!.pid, child.pid);
  } finally {
    await stopChild(child);
  }
});
